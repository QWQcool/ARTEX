import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ArtexClient,
  normalizeArtexBaseUrl,
  probeDirectArtexUrl,
} from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import {
  NodeProxyManager,
  PROXY_NODE_COOKIE,
  joinUpstreamPath,
  rewriteUpstreamLocationHeader,
  rewriteUpstreamSetCookieHeaders,
} from '../node-proxy.js';
import { createApiApp } from '../routes.js';
import { AutoSyncScheduler } from '../scheduler.js';
import {
  generateNginxRandomSuffix,
  parseBulkNodesText,
  renderArtexNginxConfig,
  renderNginxSetupScript,
  sanitizeNginxSuffix,
} from '../templates.js';
import { renderCredentialsExport } from '../phase3.js';
import { TunnelManager } from '../tunnel.js';
import type { DeployParams } from '../types.js';
import {
  buildSimpleXlsxBuffer,
  canonicalizeAssetTarget,
  extractCanonicalTargetsFromBuffer,
  extractTextTokensFromXlsx,
} from '../xlsx-scope.js';

function createTestConfig(dir: string): FleetConfig {
  fs.mkdirSync(path.join(dir, 'backups'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'attachments'), { recursive: true });
  return {
    host: '127.0.0.1',
    port: 0,
    fleetRoot: dir,
    webDistDir: path.join(dir, 'nonexistent-web-dist'),
    dataDir: dir,
    backupsDir: path.join(dir, 'backups'),
    attachmentsDir: path.join(dir, 'attachments'),
    masterKey: '',
    adminPassword: '',
    defaultSkillsDir: '',
    defaultImagePrefix: 'ghcr.io/qwqcool/artex',
    defaultGitRepo: 'https://github.com/QWQcool/ARTEX.git',
    defaultGitBranch: 'main',
  };
}

test('normalizeArtexBaseUrl, joinUpstreamPath, and upstream header rewriters handle subpath prefixes cleanly', () => {
  const n1 = normalizeArtexBaseUrl('http://192.0.2.10/lxr17ohs7de2f0/');
  assert.equal(n1.ok, true);
  if (n1.ok) {
    assert.equal(n1.url, 'http://192.0.2.10/lxr17ohs7de2f0');
    assert.equal(n1.basePath, '/lxr17ohs7de2f0');
    assert.equal(n1.host, '192.0.2.10');
    assert.equal(n1.port, 80);
  }

  const n2 = normalizeArtexBaseUrl('https://artex.example.com:8443/team/a/function/tasks/?id=1');
  assert.equal(n2.ok, true);
  if (n2.ok) {
    assert.equal(n2.url, 'https://artex.example.com:8443/team/a');
    assert.equal(n2.basePath, '/team/a');
    assert.equal(n2.port, 8443);
  }

  const bad = normalizeArtexBaseUrl('ftp://192.0.2.10/sub');
  assert.equal(bad.ok, false);

  assert.equal(joinUpstreamPath('/lxr17ohs7de2f0', '/function/tasks/'), '/lxr17ohs7de2f0/function/tasks/');
  assert.equal(
    joinUpstreamPath('/lxr17ohs7de2f0', '/lxr17ohs7de2f0/function/tasks/?page=1'),
    '/lxr17ohs7de2f0/function/tasks/?page=1',
  );
  assert.equal(joinUpstreamPath('', '/function/tasks/'), '/function/tasks/');

  const up = new URL('http://192.0.2.10/lxr17ohs7de2f0');
  assert.equal(
    rewriteUpstreamLocationHeader('http://192.0.2.10/lxr17ohs7de2f0/function/tasks/', up),
    '/function/tasks/',
  );
  assert.equal(
    rewriteUpstreamLocationHeader('/lxr17ohs7de2f0/login?next=%2F', up),
    '/login?next=%2F',
  );
  assert.equal(
    rewriteUpstreamLocationHeader('http://127.0.0.1:8787/system/llm/', up),
    '/system/llm/',
  );

  const nested = new URL('https://node.example/team/a');
  assert.equal(joinUpstreamPath('/team/a', '/team/a?q=a%2Fb'), '/team/a/?q=a%2Fb');
  assert.equal(joinUpstreamPath('/team/a', '/team/ab/x'), '/team/a/team/ab/x');
  assert.equal(rewriteUpstreamLocationHeader('//node.example/team/a?x=1#here', nested), '/?x=1#here');
  assert.equal(rewriteUpstreamLocationHeader('/team/a#here', nested), '/#here');
  assert.equal(rewriteUpstreamLocationHeader('/team/a//other.example', nested), '/');
  assert.equal(rewriteUpstreamLocationHeader('https://other.example/team/a/', nested), 'https://other.example/team/a/');
  assert.deepEqual(rewriteUpstreamSetCookieHeaders([
    'session=abc; Path=/team/a/api; Domain=node.example; HttpOnly',
    'other=1; Path=/team/ab; Secure',
    'artex_gate=private; Path=/',
    '__fleet_proxy_node=bad; Path=/',
  ], '/team/a'), ['session=abc; Path=/api; HttpOnly', 'other=1; Path=/team/ab; Secure']);
});

test('Path-prefixed ARTEX direct probe, node CRUD, same-port HTTP/WS subpanel proxy, and static root fallback', async () => {
  const prefix = '/lxr17ohs7de2f0';
  let wsUpgradePathSeen = '';
  let wsCookies = '';

  const mockNginxArtex = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    // Strictly return 404 on root /function/tasks/ and /api/health just like nginx subpath reverse proxy
    if (reqUrl === '/_next/static/root-only.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('console.log("root-fallback-ok");');
      return;
    }

    if (!reqUrl.startsWith(prefix)) {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>404 Not Found</title></head><body><h1>404 Not Found</h1><hr><center>nginx</center></body></html>');
      return;
    }

    const inner = reqUrl.slice(prefix.length) || '/';
    if (inner === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '0.3.15-nginx' }));
      return;
    }
    if (inner === '/api/auth/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ initialized: true }));
      return;
    }
    if (inner === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-subpath-ok' }));
      return;
    }
    if (inner === '/api/tasks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tasks: [{ id: 101 }, { id: 102 }] }));
      return;
    }
    if (inner === '/function/tasks/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Frame-Options': 'SAMEORIGIN',
        'Set-Cookie': [`session_id=abc; Path=${prefix}; HttpOnly`, 'artex_gate=private; Path=/', '__fleet_proxy_node=bad'],
      });
      res.end('<html><body>Subpath ARTEX Tasks Ready</body></html>');
      return;
    }
    if (inner === '/_next/static/chunks/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end('console.log("subpath-chunk-ok");');
      return;
    }
    if (inner === '/system/redirect-test') {
      res.writeHead(302, {
        Location: `${req.headers.host ? `http://${req.headers.host}` : ''}${prefix}/function/tasks/`,
      });
      res.end();
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end('<html><body>404 Not Found / nginx</body></html>');
  });

  mockNginxArtex.on('upgrade', (req, socket) => {
    wsUpgradePathSeen = req.url || '';
    wsCookies = req.headers.cookie || '';
    const key = req.headers['sec-websocket-key'] || 'dGhlIHNhbXBsZSBub25jZQ==';
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nSet-Cookie: artex_gate=private\r\nSet-Cookie: sid=abc; Path=${prefix}/api\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.write('hello-ws');
    socket.end();
  });

  await new Promise<void>((resolve) => mockNginxArtex.listen(0, '127.0.0.1', resolve));
  const upAddr = mockNginxArtex.address();
  assert.ok(upAddr && typeof upAddr !== 'string');
  const subpathUrl = `http://127.0.0.1:${upAddr.port}${prefix}/`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p10-proxy-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-p10-proxy').digest('hex');
  const nodeProxies = new NodeProxyManager('127.0.0.1', proxySecret);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const app = createApiApp({ config, db, masterKey, tunnels, nodeProxies, artexClient, orchestrator });

  const fleetServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => fleetServer.once('listening', resolve));
  nodeProxies.attachUpgradeHandler(fleetServer);
  const fleetAddr = fleetServer.address();
  assert.ok(fleetAddr && typeof fleetAddr !== 'string');
  const fleetBase = `http://127.0.0.1:${fleetAddr.port}`;
  config.port = fleetAddr.port;

  try {
    // 1. Direct URL probe keeps /lxr17ohs7de2f0
    const probe = await probeDirectArtexUrl(subpathUrl, 'valid-pass-123');
    assert.equal(probe.ok, true);
    assert.equal(probe.normalized_url, `http://127.0.0.1:${upAddr.port}${prefix}`);
    assert.equal(probe.tasks_count, 2);

    // 2. POST /api/nodes and PUT /api/nodes/:id keep subpath prefix
    const createRes = await fetch(`${fleetBase}/api/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        name: 'nginx-subpath-node',
        artex_url: `${subpathUrl}function/tasks/`,
        access_mode: 'direct',
        artex_password: 'valid-pass-123',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { node: { id: string; artex_url: string } };
    assert.equal(created.node.artex_url, `http://127.0.0.1:${upAddr.port}${prefix}`);

    const putRes = await fetch(`${fleetBase}/api/nodes/${created.node.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ artex_url: subpathUrl }),
    });
    assert.equal(putRes.status, 200);
    const updated = (await putRes.json()) as { node: { artex_url: string } };
    assert.equal(updated.node.artex_url, `http://127.0.0.1:${upAddr.port}${prefix}`);

    // 3. Open SSO session and request subpanel paths (previously caused Nginx 404!)
    const ssoRes = await fetch(`${fleetBase}/api/nodes/${created.node.id}/sso-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ next_path: '/function/tasks/' }),
    });
    assert.equal(ssoRes.status, 200);
    const ssoJson = (await ssoRes.json()) as { auto_logged_in: boolean; sso_url: string };
    assert.equal(ssoJson.auto_logged_in, true);
    const setCookie = ssoRes.headers.get('set-cookie') || '';
    const cookiePair = setCookie.split(';')[0];
    assert.ok(cookiePair.startsWith(`${PROXY_NODE_COOKIE}=`));

    const pageRes = await fetch(`${fleetBase}/function/tasks/`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(pageRes.status, 200);
    const pageHtml = await pageRes.text();
    assert.ok(pageHtml.includes('Subpath ARTEX Tasks Ready'));
    assert.equal(pageRes.headers.get('x-frame-options'), null);
    const upstreamSetCookie = pageRes.headers.get('set-cookie') || '';
    assert.ok(upstreamSetCookie.includes('Path=/'));
    assert.ok(!upstreamSetCookie.includes(`Path=${prefix}`));
    assert.deepEqual(pageRes.headers.getSetCookie(), ['session_id=abc; Path=/; HttpOnly']);

    // 4. Prefixed asset path works without double-prefixing
    nodeProxies.unregisterTarget(created.node.id); // cold in-memory cache, valid signed cookie
    const prefixedAssetRes = await fetch(`${fleetBase}${prefix}/_next/static/chunks/app.js`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(prefixedAssetRes.status, 200);
    assert.ok((await prefixedAssetRes.text()).includes('subpath-chunk-ok'));

    // 5. Root-only static asset falls back transparently if upstream serves /_next at root
    const rootFallbackRes = await fetch(`${fleetBase}/_next/static/root-only.js`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(rootFallbackRes.status, 200);
    assert.ok((await rootFallbackRes.text()).includes('root-fallback-ok'));

    // 6. Location redirect header strips upstream origin + basePath
    const redirRes = await fetch(`${fleetBase}/system/redirect-test`, {
      headers: { Cookie: cookiePair },
      redirect: 'manual',
    });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get('location'), '/function/tasks/');

    // 7. WebSocket upgrade prepends basePath
    await new Promise<void>((resolve, reject) => {
      const client = net.connect(fleetAddr.port, '127.0.0.1', () => {
        client.write(
          `GET /api/ws HTTP/1.1\r\nHost: 127.0.0.1:${fleetAddr.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nCookie: ${cookiePair}; artex_gate=old; theme=dark\r\n\r\n`,
        );
      });
      let chunks = '';
      client.on('data', (buf) => {
        chunks += buf.toString('utf8');
        if (chunks.includes('hello-ws')) {
          if (chunks.includes('artex_gate=') || !chunks.includes('sid=abc; Path=/api')) {
            reject(new Error('WebSocket response exposed a reserved cookie or lost the path rewrite'));
          }
          client.destroy();
          resolve();
        }
      });
      client.on('error', reject);
    });
    assert.equal(wsUpgradePathSeen, `${prefix}/api/ws`);
    assert.equal(wsCookies, 'theme=dark');

    assert.ok(db.getNode(created.node.id)?.has_artex_jwt);
    const changed = await fetch(`${fleetBase}/api/nodes/${created.node.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ artex_url: `http://127.0.0.1:${upAddr.port}/another-node` }),
    });
    assert.equal(changed.status, 200);
    assert.equal(db.getNode(created.node.id)?.has_artex_jwt, false);
    assert.equal(nodeProxies.getTargetBasePath(created.node.id), undefined);
  } finally {
    nodeProxies.closeAll();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => fleetServer.close(() => r()));
    await new Promise<void>((r) => mockNginxArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Nginx random-suffix templates, whitespace bulk SSH import, and deploy preview', async () => {
  const s1 = generateNginxRandomSuffix(14);
  const s2 = generateNginxRandomSuffix(14);
  assert.equal(s1.length, 14);
  assert.match(s1, /^[a-z0-9]{14}$/);
  assert.notEqual(s1, s2);

  assert.equal(sanitizeNginxSuffix(' /lxr17ohs7de2f0/ '), 'lxr17ohs7de2f0');
  assert.equal(sanitizeNginxSuffix('api'), '');
  assert.equal(sanitizeNginxSuffix('_next'), '');

  const nginxConf = renderArtexNginxConfig({
    suffix: 'lxr17ohs7de2f0',
    artexPort: 8787,
    nginxPort: 80,
  });
  assert.ok(nginxConf.includes('location = /lxr17ohs7de2f0'));
  assert.ok(nginxConf.includes('location /lxr17ohs7de2f0/'));
  assert.ok(nginxConf.includes('proxy_pass http://127.0.0.1:8787/;'));
  assert.ok(nginxConf.includes('artex_gate=lxr17ohs7de2f0'));
  assert.ok(nginxConf.includes('if ($cookie_artex_gate != "lxr17ohs7de2f0")'));
  assert.ok(!nginxConf.includes('sub_filter'));
  assert.ok(nginxConf.includes('return 308 /lxr17ohs7de2f0/$is_args$args'));
  assert.throws(() => renderArtexNginxConfig({ suffix: 'entry', artexPort: 80 }));
  const ipv6Conf = renderArtexNginxConfig({ suffix: 'entry', artexPort: 8787, listenIPv6: true });
  assert.ok(ipv6Conf.includes('listen [::]:80;'));

  const script = renderNginxSetupScript({
    suffix: 'lxr17ohs7de2f0',
    artexPort: 8787,
    nginxPort: 80,
  });
  assert.ok(script.includes('nginx -t'));
  assert.ok(script.includes("cat <<'ARTEX_NGINX_EOF'"));

  const bulkParsed = parseBulkNodesText(
    [
      'host port user password',
      '192.0.2.10:2221:root:pass1:node-a',
      '192.0.2.11 2222 ops pass2 node-b',
      '192.0.2.12,22,root,pass3,node-c',
    ].join('\n'),
  );
  assert.equal(bulkParsed.errors.length, 0);
  assert.equal(bulkParsed.items.length, 3);
  assert.equal(bulkParsed.items[1].host, '192.0.2.11');
  assert.equal(bulkParsed.items[1].ssh_port, 2222);
  assert.equal(bulkParsed.items[1].ssh_user, 'ops');
  assert.equal(bulkParsed.items[1].use_sudo, true);

  const ipv6 = parseBulkNodesText([
    '[2001:db8::1],22,ops,"p:a,ss"',
    '2001:db8::2 2222 ops p:a,ss',
    'host:22junk:ops:pass',
  ].join('\n'));
  assert.deepEqual(ipv6.errors.map((e) => e.line), [3]);
  assert.deepEqual(ipv6.items.map((n) => [n.host, n.ssh_port, n.ssh_password]), [
    ['2001:db8::1', 22, 'p:a,ss'],
    ['2001:db8::2', 2222, 'p:a,ss'],
  ]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p10-prev-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => srv.once('listening', resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/deploy/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deploy_mode: 'image',
        artex_port: 8787,
        expose_nginx_random_path: true,
        nginx_port: 8080,
        nginx_path_prefix: 'edge-node-01',
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { nginx_preview?: string };
    assert.ok(body.nginx_preview && body.nginx_preview.includes('listen 8080;'));
    assert.ok(body.nginx_preview.includes('location /edge-node-01/'));
  } finally {
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Deploy retry restores encrypted credentials after restart and checks job membership', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p10-retry-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const file = path.join(dir, 'fleet.db');
  let db = new FleetDB(file, masterKey);
  const secrets = {
    shared_artex_password: 'test-shared-secret',
    registry_password: 'test-registry-secret',
    git_token: 'test-git-secret',
  };
  const attempts: DeployParams[] = [];
  const createRunner = () => {
    const tunnels = new TunnelManager(db);
    const runner = new FleetOrchestrator(db, config, tunnels, new ArtexClient(db, tunnels));
    // Replace only the SSH operation, keeping job execution, storage and retry intact.
    const worker = runner as unknown as {
      runDeployNode: (jobId: string, node: unknown, steps: unknown, params: DeployParams) => Promise<void>;
    };
    worker.runDeployNode = async (_jobId, _node, _steps, params) => {
      attempts.push(params);
      if (attempts.length === 1) throw new Error('simulated deployment failure');
    };
    return runner;
  };

  try {
    const node = db.createNode({ name: 'first', host: '192.0.2.1', ssh_user: 'root', ssh_port: 22 });
    const other = db.createNode({ name: 'other', host: '192.0.2.2', ssh_user: 'root', ssh_port: 22 });
    const job = createRunner().startDeployJob({
      node_ids: [node.id], deploy_mode: 'image', password_mode: 'shared', ...secrets,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(db.getJobNode(job.id, node.id)?.status, 'failed');
    const stored = db.db.prepare('SELECT encrypted FROM deploy_retry_secrets WHERE job_id = ?').get(job.id);
    assert.ok(stored);
    for (const secret of Object.values(secrets)) {
      assert.ok(!JSON.stringify([db.getJob(job.id), stored]).includes(secret));
    }

    db.close();
    db = new FleetDB(file, masterKey);
    const restarted = createRunner();
    assert.throws(() => restarted.retryDeployNode(job.id, other.id), /不属于/);
    restarted.retryDeployNode(job.id, node.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(db.getJobNode(job.id, node.id)?.status, 'success');
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[1], attempts[0]);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenXML and CSV preserve case-sensitive paths and literal text without executing formulas', () => {
  const literal = '中文🚀 &lt; &#65; <tag> "quoted" \' =1+1';
  const long = '文'.repeat(32767);
  const buf = buildSimpleXlsxBuffer('表/格', ['text'], [[literal + '\u0001\uffff'], [long]]);
  assert.deepEqual(extractTextTokensFromXlsx(buf), ['text', literal, long]);
  assert.throws(() => buildSimpleXlsxBuffer('T', [], [['x'.repeat(32768)]]), /A2.*32767/);
  const csv = Buffer.from('target,kind\nhttps://EXAMPLE.test/A,url\nhttps://example.test/a,url\n"https://example.test/a,b",url');
  assert.deepEqual(extractCanonicalTargetsFromBuffer('test.csv', csv).targets.map((t) => t.key), [
    'url:https://example.test/A', 'url:https://example.test/a', 'url:https://example.test/a,b',
  ]);
  const item: Parameters<typeof renderCredentialsExport>[0][number] = {
    id: 'fixture', source: 'session_extract', kind: 'test', label: '<img src=x>', domain: 'test',
    username: '  =1+1', secret: '@SUM(1,2)', note: 'x|y\n[test](javascript:alert)', sources: [],
  };
  const exported = renderCredentialsExport([item], 'csv');
  assert.ok(exported.includes("'  =1+1"));
  assert.ok(exported.includes(`"'@SUM(1,2)"`));
  const md = renderCredentialsExport([item], 'md');
  assert.ok(!md.includes('<img') && !md.includes('[test](') && md.includes('x\\|y'));
  assert.equal(JSON.parse(renderCredentialsExport([item], 'json')).credentials[0].secret, item.secret);
});

test('Zero-dep .xlsx writer, cross-batch canonical deduplication, rolling queue cap 10, append & export APIs', async () => {
  const c1 = canonicalizeAssetTarget('HTTPS://App.Example.com:443/');
  const c2 = canonicalizeAssetTarget('https://app.example.com');
  assert.ok(c1 && c2);
  assert.equal(c1.key, c2.key);

  const xlsx1 = buildSimpleXlsxBuffer('Assets', ['target', 'note'], [
    ['https://app-a.example.com/', 'alpha'],
    ['198.51.100.10', 'beta'],
    ['api-b.example.com', 'gamma'],
  ]);
  const tokens = extractTextTokensFromXlsx(xlsx1);
  assert.ok(tokens.includes('https://app-a.example.com/'));
  const canon = extractCanonicalTargetsFromBuffer('batch1.xlsx', xlsx1);
  assert.equal(canon.parsed, true);
  assert.equal(canon.targets.length, 3);

  const xlsx2 = buildSimpleXlsxBuffer('Assets', ['target'], [
    ['https://APP-A.example.com:443'], // duplicate of xlsx1!
    ['198.51.100.10'], // duplicate of xlsx1!
    ['https://new-c.example.com'], // brand new!
  ]);
  const xlsx3AllDup = buildSimpleXlsxBuffer('Assets', ['target'], [
    ['https://app-a.example.com'],
    ['198.51.100.10'],
  ]);
  const xlsx4Append = buildSimpleXlsxBuffer('Assets', ['target'], [
    ['https://new-c.example.com/'], // duplicate of xlsx2
    ['203.0.113.25'], // brand new
  ]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p10-pool-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const scheduler = new AutoSyncScheduler(db, orchestrator);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator, scheduler });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => srv.once('listening', resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const uploadBuf = async (name: string, buf: Buffer): Promise<string> => {
    const r = await fetch(`${baseUrl}/api/attachments/upload?filename=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(buf),
    });
    assert.equal(r.status, 201);
    const j = (await r.json()) as { attachment: { id: string } };
    return j.attachment.id;
  };

  try {
    const id1 = await uploadBuf('batch1.xlsx', xlsx1);
    const id2 = await uploadBuf('batch2.xlsx', xlsx2);
    const id3 = await uploadBuf('batch3.xlsx', xlsx3AllDup);
    const id4 = await uploadBuf('batch4.xlsx', xlsx4Append);

    // 1. Inspect with intra-batch dedup preview
    const insRes = await fetch(`${baseUrl}/api/dispatch/attachments/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attachment_ids: [id1, id2, id3], check_dedup: true }),
    });
    assert.equal(insRes.status, 200);
    const insJson = (await insRes.json()) as {
      results: Record<string, { new_targets_count?: number; duplicate_targets_count?: number }>;
    };
    assert.equal(insJson.results[id1].new_targets_count, 3);
    assert.equal(insJson.results[id2].duplicate_targets_count, 2);
    assert.equal(insJson.results[id2].new_targets_count, 1);
    assert.equal(insJson.results[id3].new_targets_count, 0);

    // 2. Create file batch with dedup_targets=true & dispatch_immediately=false
    const batchRes = await fetch(`${baseUrl}/api/dispatch/file-batches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'authorized-pool-batch',
        attachment_ids: [id1, id2, id3],
        auto_watch: true,
        dedup_targets: true,
        max_pending_queue: 10,
        dispatch_immediately: false,
        config: {
          description_template: 'Authorized scope check {file}',
          goal_template: 'Verify authorized scope from {file_path} and output reproducible findings.',
        },
      }),
    });
    assert.equal(batchRes.status, 201);
    const batchJson = (await batchRes.json()) as {
      batch: {
        id: string;
        counts: { total: number; pending: number };
        items: Array<{ file_name: string; attachment_id: string }>;
      };
      dedup_summary: { original_targets: number; new_targets: number; skipped_targets: number; skipped_files: string[] };
    };
    assert.equal(batchJson.batch.counts.pending, 2); // batch3 skipped because 100% duplicate
    assert.deepEqual(batchJson.dedup_summary.skipped_files, ['batch3.xlsx']);
    assert.equal(batchJson.dedup_summary.new_targets, 4);
    assert.equal(batchJson.dedup_summary.skipped_targets, 4);
    assert.equal(batchJson.batch.items[1].file_name, 'batch2_dedup.xlsx');

    // Re-read generated dedup attachment from DB -> only contains https://new-c.example.com
    const dedupAtt = db.getAttachment(batchJson.batch.items[1].attachment_id);
    assert.ok(dedupAtt);
    const dedupExtracted = extractCanonicalTargetsFromBuffer(
      dedupAtt.original_name,
      fs.readFileSync(dedupAtt.stored_path),
    );
    assert.deepEqual(
      dedupExtracted.targets.map((t) => t.display),
      ['https://new-c.example.com'],
    );

    // 3. Re-submitting an all-duplicate batch returns 400 clearly
    const id3Retry = await uploadBuf('dup-only.xlsx', xlsx3AllDup);
    const allDupRes = await fetch(`${baseUrl}/api/dispatch/file-batches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attachment_ids: [id3Retry],
        dedup_targets: true,
        dispatch_immediately: false,
      }),
    });
    assert.equal(allDupRes.status, 400);

    // 4. Append new file to existing queue batch & enforce max_pending_queue cap
    const filesBefore = fs.readdirSync(config.attachmentsDir).sort();
    const overCapRes = await fetch(`${baseUrl}/api/dispatch/file-batches/${batchJson.batch.id}/append`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attachment_ids: [id4],
        dedup_targets: true,
        max_pending_queue: 2, // already 2 pending -> cap prevents 3rd
        dispatch_immediately: false,
      }),
    });
    assert.equal(overCapRes.status, 400);
    assert.deepEqual(fs.readdirSync(config.attachmentsDir).sort(), filesBefore);
    assert.equal(db.getAssetPoolSummary().total_targets, 4);

    const appendRes = await fetch(`${baseUrl}/api/dispatch/file-batches/${batchJson.batch.id}/append`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attachment_ids: [id4],
        dedup_targets: true,
        max_pending_queue: 10,
        dispatch_immediately: false,
      }),
    });
    assert.equal(appendRes.status, 200);
    const appendJson = (await appendRes.json()) as {
      batch: { counts: { total: number; pending: number }; items: Array<{ seq: number; file_name: string }> };
      dedup_summary: { new_targets: number; skipped_targets: number };
    };
    assert.equal(appendJson.batch.counts.pending, 3);
    assert.equal(appendJson.batch.items[2].seq, 3);
    assert.equal(appendJson.batch.items[2].file_name, 'batch4_dedup.xlsx');
    assert.equal(appendJson.dedup_summary.new_targets, 1);

    // 5. Pool summary & exports (.xlsx and .csv)
    const poolRes = await fetch(`${baseUrl}/api/dispatch/asset-pool`);
    assert.equal(poolRes.status, 200);
    const poolJson = (await poolRes.json()) as { total_targets: number; pending_queue_files: number; default_queue_cap: number };
    assert.equal(poolJson.total_targets, 5);
    assert.equal(poolJson.pending_queue_files, 3);
    assert.equal(poolJson.default_queue_cap, 10);

    const expXlsxRes = await fetch(`${baseUrl}/api/dispatch/asset-pool/export?format=xlsx`);
    assert.equal(expXlsxRes.status, 200);
    const expBuf = Buffer.from(await expXlsxRes.arrayBuffer());
    const expParsed = extractCanonicalTargetsFromBuffer('export.xlsx', expBuf);
    assert.equal(expParsed.targets.length, 5);

    const expCsvRes = await fetch(`${baseUrl}/api/dispatch/asset-pool/export?format=csv`);
    assert.equal(expCsvRes.status, 200);
    const csvText = await expCsvRes.text();
    assert.ok(csvText.includes('203.0.113.25'));

    // 6. Clear asset pool dedup memory
    const delRes = await fetch(`${baseUrl}/api/dispatch/asset-pool`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { ok: boolean; deleted: number };
    assert.equal(delJson.ok, true);
    assert.equal(delJson.deleted, 5);

    const repeated = await uploadBuf('repeated.csv', Buffer.from(
      'target\nhttps://EXAMPLE.test/A\nhttps://example.test/A\nhttps://example.test/a\n',
    ));
    const enqueueRepeated = () => fetch(`${baseUrl}/api/dispatch/file-batches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attachment_ids: [repeated], dedup_targets: true, dispatch_immediately: false }),
    });

    // Fail after the new attachment and batch have been written. A retry must see both targets.
    const directories = fs.readdirSync(config.attachmentsDir).sort();
    db.db.exec(`CREATE TEMP TRIGGER fail_record BEFORE INSERT ON dispatched_asset_targets
      BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`);
    const rejected = await enqueueRepeated();
    assert.match(await rejected.text(), /simulated write failure/);
    assert.equal(db.countPendingFileDispatchItems(), 3);
    assert.deepEqual(fs.readdirSync(config.attachmentsDir).sort(), directories);
    db.db.exec('DROP TRIGGER fail_record');

    const accepted = await enqueueRepeated();
    assert.equal(accepted.status, 201);
    const dedup = (await accepted.json()) as typeof batchJson;
    assert.equal(dedup.dedup_summary.new_targets, 2);
    assert.equal(dedup.dedup_summary.skipped_targets, 1);
    const csv = db.getAttachment(dedup.batch.items[0].attachment_id)!;
    assert.equal(csv.original_name, 'repeated_dedup.csv');
    const parsed = extractCanonicalTargetsFromBuffer(csv.original_name, fs.readFileSync(csv.stored_path));
    assert.equal(parsed.rawCount, 2);
    assert.deepEqual(parsed.targets.map((t) => t.key), ['url:https://example.test/A', 'url:https://example.test/a']);
    const repeatedItem = db.getFileDispatchBatch(dedup.batch.id)!.items[0];
    db.updateFileDispatchItem(repeatedItem.id, { status: 'failed' });

    const enqueue = (limit?: number) => fetch(`${baseUrl}/api/dispatch/file-batches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attachment_ids: Array(7).fill(id1), max_pending_queue: limit, dispatch_immediately: false,
      }),
    });
    const contenders = await Promise.all([enqueue(), enqueue(999)]);
    assert.deepEqual(contenders.map((r) => r.status).sort(), [201, 400]);
    assert.equal(db.countPendingFileDispatchItems(), 10);
    assert.throws(() => db.resetFailedItemsToPending(dedup.batch.id), /上限/);
    assert.equal(db.getFileDispatchBatch(dedup.batch.id)?.counts.failed, 1);

    const batch = db.getFileDispatchBatch(batchJson.batch.id)!;
    const node = db.createNode({ name: 'test', host: '127.0.0.1', ssh_user: 'root', ssh_port: 22 });
    assert.ok(db.claimFileDispatchItem(batch.items[0].id, node));
    const other = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
    try {
      assert.equal(other.claimFileDispatchItem(batch.items[0].id, node), false);
      assert.equal(other.claimFileDispatchItem(batch.items[1].id, node), false);
      assert.equal(other.deleteFileDispatchBatch(batch.id), false);
      other.cancelPendingItems(batch.id);
      db.updateFileDispatchItem(batch.items[0].id, { status: 'dispatched' });
      assert.equal(db.claimFileDispatchItem(batch.items[1].id, node), false);
    } finally {
      other.close();
    }

    // Simulate interrupted legacy dispatches with and without a known remote ID.
    db.updateFileDispatchItem(batch.items[0].id, { status: 'dispatching', remote_task_id: 'already-created' });
    db.updateFileDispatchItem(repeatedItem.id, { status: 'dispatching' });
    db.db.exec('ALTER TABLE file_dispatch_items DROP COLUMN owner_pid');
    const upgraded = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
    try {
      assert.equal(upgraded.getFileDispatchBatch(batch.id)?.items[0].status, 'dispatched');
      assert.equal(upgraded.getFileDispatchBatch(dedup.batch.id)?.items[0].status, 'failed');
      assert.equal(upgraded.resetFailedItemsToPending(dedup.batch.id), 1);
    } finally {
      upgraded.close();
    }
  } finally {
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
