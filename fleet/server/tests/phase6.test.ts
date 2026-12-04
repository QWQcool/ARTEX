import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ArtexClient, probeDirectArtexUrl } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { NodeProxyManager, isFleetExclusiveApiPath } from '../node-proxy.js';
import {
  buildMarkdownTarArchive,
  renderCombinedReportsHtml,
  renderCombinedReportsMarkdown,
} from '../reports.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';

function rawGet(
  urlStr: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port || 80),
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('FleetDB migrates nodes.artex_url & task_reports, persists encrypted custom source secrets, and ArtexClient resolves explicit URLs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p6-db-'));
  const dbPath = path.join(dir, 'fleet.db');

  // Seed legacy nodes table without artex_url column
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      ssh_port INTEGER NOT NULL DEFAULT 22,
      ssh_user TEXT NOT NULL DEFAULT 'root',
      auth_type TEXT NOT NULL DEFAULT 'password',
      ssh_password_enc TEXT NOT NULL DEFAULT '',
      ssh_private_key_enc TEXT NOT NULL DEFAULT '',
      ssh_passphrase_enc TEXT NOT NULL DEFAULT '',
      use_sudo INTEGER NOT NULL DEFAULT 0,
      sudo_password_enc TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      deploy_dir TEXT NOT NULL DEFAULT '/opt/artex',
      deploy_mode TEXT NOT NULL DEFAULT 'image',
      artex_bind_addr TEXT NOT NULL DEFAULT '127.0.0.1',
      artex_port INTEGER NOT NULL DEFAULT 8787,
      access_mode TEXT NOT NULL DEFAULT 'tunnel',
      status TEXT NOT NULL DEFAULT 'unknown',
      os_info_json TEXT NOT NULL DEFAULT '{}',
      docker_info_json TEXT NOT NULL DEFAULT '{}',
      artex_version TEXT NOT NULL DEFAULT '',
      artex_initialized INTEGER NOT NULL DEFAULT 0,
      artex_password_enc TEXT NOT NULL DEFAULT '',
      artex_jwt_enc TEXT NOT NULL DEFAULT '',
      postgres_password_enc TEXT NOT NULL DEFAULT '',
      runner_token_enc TEXT NOT NULL DEFAULT '',
      last_seen_at TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  legacy.close();

  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(dbPath, masterKey);
  try {
    const node = db.createNode({
      name: 'custom-https',
      host: 'artex.internal',
      artex_port: 443,
      artex_url: 'https://artex.internal/',
      access_mode: 'direct',
    });
    assert.equal(node.artex_url, 'https://artex.internal');

    const tunnels = new TunnelManager(db);
    const client = new ArtexClient(db, tunnels);
    assert.equal(await client.resolveBaseUrl(node), 'https://artex.internal');

    // Custom release source persistence & secret isolation
    const saved = db.saveFleetSettings({
      custom_deploy_mode: 'source',
      custom_image_prefix: 'ghcr.io/custom/artex',
      custom_image_tag: 'v1.2.3',
      custom_registry_user: 'ci-user',
      custom_registry_password: 'reg-secret-value',
      custom_git_repo: 'https://github.com/custom/ARTEX.git',
      custom_git_branch: 'feat/custom',
      custom_git_token: 'ghp_secret_pat_123',
    });
    assert.equal(saved.custom_deploy_mode, 'source');
    assert.equal(saved.custom_git_repo, 'https://github.com/custom/ARTEX.git');
    assert.equal(saved.has_custom_registry_password, true);
    assert.equal(saved.has_custom_git_token, true);
    assert.equal((saved as unknown as Record<string, unknown>).custom_git_token, undefined);

    const secrets = db.getFleetCustomSourceSecrets();
    assert.equal(secrets.registry_password, 'reg-secret-value');
    assert.equal(secrets.git_token, 'ghp_secret_pat_123');

    const afterClear = db.saveFleetSettings({ custom_git_token: '' });
    assert.equal(afterClear.has_custom_git_token, false);
    assert.equal(afterClear.has_custom_registry_password, true);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMarkdownTarArchive builds valid POSIX ustar archives and renderCombinedReports escapes HTML cleanly', () => {
  const tar = buildMarkdownTarArchive([
    { name: 'node1_task1_测试.md', content: '# 报告 1\n\n漏洞标题' },
    { name: 'node1_task1_测试.md', content: '# 报告 2' },
  ]);

  assert.equal(tar.length % 512, 0);
  // EOF two zero blocks
  assert.ok(tar.subarray(tar.length - 1024).every((b) => b === 0));

  // Verify first ustar header checksum & duplicate disambiguation on second header
  const firstHeader = tar.subarray(0, 512);
  assert.equal(firstHeader.subarray(257, 263).toString('ascii'), 'ustar\0');
  const recordedChecksum = Number.parseInt(firstHeader.subarray(148, 154).toString('ascii').trim(), 8);
  let computed = 0;
  for (let i = 0; i < 512; i += 1) {
    computed += i >= 148 && i < 156 ? 0x20 : firstHeader[i];
  }
  assert.equal(recordedChecksum, computed);

  const firstSize = Number.parseInt(firstHeader.subarray(124, 135).toString('ascii').trim(), 8);
  const bodyBlocks = Math.ceil(firstSize / 512) * 512;
  assert.equal(tar.subarray(512, 512 + firstSize).toString('utf8'), '# 报告 1\n\n漏洞标题');

  const secondHeader = tar.subarray(512 + bodyBlocks, 1024 + bodyBlocks);
  const secondName = secondHeader.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
  assert.equal(secondName, 'node1_task1_测试-2.md');

  const combinedMd = renderCombinedReportsMarkdown(
    [
      {
        node_id: 'n1',
        task_id: '5',
        node_name: 'edge-1',
        task_name: '<script>xss</script>',
        task_status: 'completed',
        findings_count: 2,
        markdown: '### Finding <img src=x>',
        fetched_at: '2026-12-04T09:00:00Z',
        error: '',
      },
    ],
    '2026-12-04T09:00:01Z',
  );
  assert.ok(combinedMd.includes('[edge-1] #5 <script>xss</script>'));

  const combinedHtml = renderCombinedReportsHtml(
    [
      {
        node_id: 'n1',
        task_id: '5',
        node_name: 'edge-1',
        task_name: '<script>xss</script>',
        task_status: 'completed',
        findings_count: 2,
        markdown: '### Heading\n\n- bullet <img onerror=1>',
        fetched_at: '2026-12-04T09:00:00Z',
        error: '',
      },
    ],
    '2026-12-04T09:00:01Z',
  );
  assert.ok(!combinedHtml.includes('<script>xss</script>'));
  assert.ok(combinedHtml.includes('&lt;script&gt;xss&lt;/script&gt;'));
  assert.ok(combinedHtml.includes('<h3>Heading</h3>'));
});

test('probeDirectArtexUrl and Reports Center endpoints work end-to-end without colliding with ARTEX /api/report', async () => {
  assert.equal(isFleetExclusiveApiPath('/api/reports'), true);
  assert.equal(isFleetExclusiveApiPath('/api/reports/export'), true);
  assert.equal(isFleetExclusiveApiPath('/api/report'), false);

  let reportCallCount = 0;
  const mockArtex = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/api/health') {
      const authed = req.headers.authorization === 'Bearer artex-jwt-ok';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(authed ? { ok: true, service: 'artex', version: '0.3.16' } : { ok: true }));
      return;
    }
    if (u.pathname === '/api/auth/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ initialized: true }));
      return;
    }
    if (u.pathname === '/api/auth/login' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { password?: string };
        if (body.password !== 'valid-pass-123') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid credentials' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token: 'artex-jwt-ok' }));
      });
      return;
    }
    if (u.pathname === '/api/tasks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tasks: [{ id: 1, description: 'Portal Audit', status: 'completed' }] }));
      return;
    }
    if (u.pathname === '/api/stats') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname === '/api/report') {
      reportCallCount += 1;
      const tid = u.searchParams.get('task') || '1';
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      res.end(`# ARTEX Native Report Task ${tid}\n\nVerified PoE #${reportCallCount}`);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockArtex.listen(0, '127.0.0.1', resolve));
  const mockAddr = mockArtex.address();
  assert.ok(mockAddr && typeof mockAddr !== 'string');
  const mockUrl = `http://127.0.0.1:${mockAddr.port}`;

  // Direct URL probe checks
  const badProto = await probeDirectArtexUrl('ftp://127.0.0.1:21');
  assert.equal(badProto.ok, false);

  const badAuth = await probeDirectArtexUrl(mockUrl, 'wrong-password');
  assert.equal(badAuth.ok, false);
  assert.equal(badAuth.auth_ok, false);

  const goodProbe = await probeDirectArtexUrl(mockUrl, 'valid-pass-123');
  assert.equal(goodProbe.ok, true);
  assert.equal(goodProbe.auth_ok, true);
  assert.equal(goodProbe.version, '0.3.16');
  assert.equal(goodProbe.tasks_count, 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p6-api-'));
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const config: FleetConfig = {
    host: '127.0.0.1',
    port: 0,
    fleetRoot: dir,
    webDistDir: path.join(dir, 'nonexistent-dist'),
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
  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-p6-proxy').digest('hex');
  const nodeProxies = new NodeProxyManager('127.0.0.1', proxySecret);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const app = createApiApp({ config, db, masterKey, tunnels, nodeProxies, artexClient, orchestrator });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Connect URL-only node without SSH credentials
    const addRes = await fetch(`${baseUrl}/api/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        name: 'url-only-node',
        artex_url: mockUrl,
        artex_password: 'valid-pass-123',
      }),
    });
    assert.equal(addRes.status, 201);
    const { node } = (await addRes.json()) as { node: { id: string; host: string; access_mode: string; artex_url: string } };
    assert.equal(node.host, '127.0.0.1');
    assert.equal(node.access_mode, 'direct');
    assert.equal(node.artex_url, mockUrl);

    // Zero-SSH direct preflight
    const preRes = await fetch(`${baseUrl}/api/nodes/${node.id}/preflight`, {
      method: 'POST',
      headers: { 'X-Fleet-API': '1' },
    });
    assert.equal(preRes.status, 200);
    const preJson = (await preRes.json()) as { node: { status: string; artex_version: string } };
    assert.equal(preJson.node.status, 'running');
    assert.equal(preJson.node.artex_version, '0.3.16');

    // Seed snapshot task & test Reports Center endpoints
    db.upsertSnapshot({
      node_id: node.id,
      synced_at: new Date().toISOString(),
      stats: {},
      tasks: [{ id: 1, description: 'Portal Audit', status: 'completed' }],
      findings: [{ id: 10, task_id: 1, severity: 'high' }],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });

    const catRes = await fetch(`${baseUrl}/api/reports`, { headers: { 'X-Fleet-API': '1' } });
    assert.equal(catRes.status, 200);
    const catJson = (await catRes.json()) as { items: Array<{ task_id: string; findings_count: number; has_report: boolean }> };
    assert.equal(catJson.items.length, 1);
    assert.equal(catJson.items[0].findings_count, 1);
    assert.equal(catJson.items[0].has_report, false);

    // Fetch live report, then confirm second fetch returns cached
    const r1 = await fetch(`${baseUrl}/api/nodes/${node.id}/tasks/1/report`, { headers: { 'X-Fleet-API': '1' } });
    assert.equal(r1.status, 200);
    const r1Json = (await r1.json()) as { cached: boolean; report: { markdown: string } };
    assert.equal(r1Json.cached, false);
    assert.ok(r1Json.report.markdown.includes('# ARTEX Native Report Task 1'));

    const r2 = await fetch(`${baseUrl}/api/nodes/${node.id}/tasks/1/report`, { headers: { 'X-Fleet-API': '1' } });
    const r2Json = (await r2.json()) as { cached: boolean };
    assert.equal(r2Json.cached, true);
    assert.equal(reportCallCount, 1);

    // Batch fetch & tar/md/html exports
    const batchRes = await fetch(`${baseUrl}/api/reports/batch-fetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ targets: [{ node_id: node.id, task_id: '1' }] }),
    });
    assert.equal(batchRes.status, 200);
    const batchJson = (await batchRes.json()) as { succeeded: number; failed: number };
    assert.equal(batchJson.succeeded, 1);
    assert.equal(batchJson.failed, 0);

    const tarRes = await rawGet(`${baseUrl}/api/reports/export?format=tar`);
    assert.equal(tarRes.status, 200);
    assert.equal(tarRes.headers['content-type'], 'application/x-tar');
    assert.ok(tarRes.body.length >= 1536);

    const mdRes = await rawGet(`${baseUrl}/api/reports/export?format=md`);
    assert.equal(mdRes.status, 200);
    assert.ok(mdRes.body.toString('utf8').includes('# ARTEX Native Report Task 1'));

    // Verify /api/report still proxies to upstream ARTEX when proxy cookie is set, while /api/reports hits Fleet
    const ssoRes = await fetch(`${baseUrl}/api/nodes/${node.id}/sso-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ next_path: '/function/tasks/' }),
    });
    const proxyCookie = (ssoRes.headers.get('set-cookie') || '').split(';')[0];
    const proxiedArtexReport = await rawGet(`${baseUrl}/api/report?task=9`, { Cookie: proxyCookie });
    assert.equal(proxiedArtexReport.status, 200);
    assert.ok(proxiedArtexReport.body.toString('utf8').includes('# ARTEX Native Report Task 9'));

    const fleetReportsWithCookie = await rawGet(`${baseUrl}/api/reports`, { Cookie: proxyCookie });
    assert.equal(fleetReportsWithCookie.status, 200);
    assert.ok(Array.isArray(JSON.parse(fleetReportsWithCookie.body.toString('utf8')).items));
  } finally {
    nodeProxies.closeAll();
    tunnels.closeAll();
    server.close();
    server.closeAllConnections?.();
    mockArtex.close();
    mockArtex.closeAllConnections?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
