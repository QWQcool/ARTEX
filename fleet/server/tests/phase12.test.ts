import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { createApiApp } from '../routes.js';
import { AutoSyncScheduler } from '../scheduler.js';
import { TunnelManager } from '../tunnel.js';
import {
  buildDeduplicatedAssetFile,
  buildSimpleXlsxBuffer,
  canonicalizeAssetTarget,
  extractCanonicalTargetsFromBuffer,
  extractCredentialsFromBuffer,
  extractScopesFromAttachmentBuffer,
  extractTableRowsFromBuffer,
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

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

test('extractTableRowsFromBuffer & extractCredentialsFromBuffer parse EN/ZH .xlsx/.csv and preserve creds through dedup', () => {
  const xlsxZh = buildSimpleXlsxBuffer(
    'AuthorizedAssets',
    ['资产地址', '登录账号', '测试密码', '备注'],
    [
      ['https://portal.example.com:8443/login', 'alice@mail-only.test', 'Pass!1234', 'admin'],
      ['https://dup.example.com/', 'dup_user', 'DupPass99', 'skip-on-dedup'],
      ['198.51.100.77', '-', 'IgnoredNoUser', 'placeholder-skip'],
      ['198.51.100.88', 'bob', 'BobSecret#1', 'api-user'],
    ],
  );

  const rows = extractTableRowsFromBuffer('targets_zh.xlsx', xlsxZh);
  assert.equal(rows.length, 5);
  assert.equal(rows[1][1], 'alice@mail-only.test');

  // Emails in username columns must NOT leak into asset Scopes
  const scopesRes = extractScopesFromAttachmentBuffer('targets_zh.xlsx', xlsxZh, 'auto');
  assert.equal(scopesRes.parsed, true);
  assert.ok(!scopesRes.scopes.some((s) => s.value === 'mail-only.test'));

  const creds = extractCredentialsFromBuffer('targets_zh.xlsx', xlsxZh);
  assert.equal(creds.length, 3);
  assert.deepEqual(creds[0], {
    domain: 'portal.example.com:8443',
    username: 'alice@mail-only.test',
    password: 'Pass!1234',
    note: 'admin',
  });
  assert.deepEqual(creds[2], {
    domain: '198.51.100.88',
    username: 'bob',
    password: 'BobSecret#1',
    note: 'api-user',
  });

  // CSV RFC-4180 alignment & credential extraction
  const csvBuf = Buffer.from(
    'url,username,password,remark\n"https://app.example.org/a",u1,"p,1",roleA\nhttps://app.example.org/b,u2,N/A,invalid\n',
  );
  const csvCreds = extractCredentialsFromBuffer('creds.csv', csvBuf);
  assert.equal(csvCreds.length, 1);
  assert.equal(csvCreds[0].password, 'p,1');

  // Dedup keeps fresh target credentials while excluding filtered duplicate host credentials
  const freshTargets = [
    canonicalizeAssetTarget('https://portal.example.com:8443/login')!,
    canonicalizeAssetTarget('198.51.100.88')!,
  ];
  const dedupFile = buildDeduplicatedAssetFile('targets_zh.xlsx', freshTargets, creds);
  const roundTripTargets = extractCanonicalTargetsFromBuffer(dedupFile.fileName, dedupFile.buffer);
  assert.equal(roundTripTargets.targets.length, 2);
  const roundTripCreds = extractCredentialsFromBuffer(dedupFile.fileName, dedupFile.buffer);
  assert.equal(roundTripCreds.length, 2);
  assert.ok(roundTripCreds.some((c) => c.username === 'alice@mail-only.test' && c.password === 'Pass!1234'));
  assert.ok(roundTripCreds.some((c) => c.username === 'bob' && c.password === 'BobSecret#1'));
  assert.ok(!roundTripCreds.some((c) => c.username === 'dup_user'));
});

test('New API / Sub2API auto-imports preferred chat model as default LLM template when library is empty', async () => {
  const mockGateway = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    if (reqUrl === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: true,
          data: { system_name: 'New API', version: '1.0.0-rc.52' },
        }),
      );
      return;
    }
    if (reqUrl === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'text-embedding-3-small', owned_by: 'openai' },
            { id: 'deepseek-v4.1-flash', owned_by: 'deepseek' },
          ],
        }),
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Unhandled ${reqUrl}` }));
  });

  await new Promise<void>((resolve) => mockGateway.listen(0, '127.0.0.1', resolve));
  const gwAddr = mockGateway.address();
  assert.ok(gwAddr && typeof gwAddr !== 'string');
  const gwBase = `http://127.0.0.1:${gwAddr.port}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p12-gw-'));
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
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Respect opt-out flag when saving config
    const optOutRes = await fetch(`${baseUrl}/api/sub2api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gateway_type: 'new-api',
        base_url: gwBase,
        client_api_key: 'sk-gateway-client-test-1234',
        auto_import_default_llm: false,
      }),
    });
    assert.equal(optOutRes.status, 200);
    const optOutJson = (await optOutRes.json()) as { auto_imported_template?: unknown };
    assert.equal(optOutJson.auto_imported_template, null);
    assert.equal(db.listLLMTemplates().length, 0);

    // 2. Test & sync with auto_import_default_llm=true imports preferred non-embedding model as default
    const testRes = await fetch(`${baseUrl}/api/sub2api/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        gateway_type: 'new-api',
        base_url: gwBase,
        client_api_key: 'sk-gateway-client-test-1234',
        auto_import_default_llm: true,
      }),
    });
    assert.equal(testRes.status, 200);
    const testJson = (await testRes.json()) as {
      ok: boolean;
      auto_imported_template?: { model: string; is_default: boolean; base_url: string; format: string } | null;
    };
    assert.equal(testJson.ok, true);
    assert.ok(testJson.auto_imported_template);
    assert.equal(testJson.auto_imported_template.model, 'deepseek-v4.1-flash');
    assert.equal(testJson.auto_imported_template.is_default, true);
    assert.equal(testJson.auto_imported_template.format, 'openai');
    assert.equal(testJson.auto_imported_template.base_url, `${gwBase}/v1`);
    assert.equal(db.listLLMTemplates().length, 1);

    // 3. Subsequent probes never override existing operator templates
    const secondTest = await fetch(`${baseUrl}/api/sub2api/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auto_import_default_llm: true }),
    });
    assert.equal(secondTest.status, 200);
    const secondJson = (await secondTest.json()) as { auto_imported_template?: unknown };
    assert.equal(secondJson.auto_imported_template, null);
    assert.equal(db.listLLMTemplates().length, 1);
  } finally {
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => mockGateway.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Attachment inspect redacts passwords and file batch merges template rules, creds & .xlsx credentials', async () => {
  let capturedCreateTaskBody: Record<string, unknown> | null = null;
  const capturedScopes: Array<Record<string, unknown>> = [];

  const mockArtex = http.createServer(async (req, res) => {
    const reqUrl = req.url || '/';
    const parsed = new URL(reqUrl, 'http://127.0.0.1');
    const pathname = parsed.pathname;

    if (pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-p12-artex' }));
      return;
    }
    if (pathname === '/api/tasks' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tasks: [] }));
      return;
    }
    if (pathname === '/api/llm/profiles' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          profiles: [
            {
              id: 7,
              name: 'gw/deepseek-v4.1-flash',
              format: 'openai',
              base_url: 'https://gw.example.com/v1',
              model: 'deepseek-v4.1-flash',
              is_default: true,
              priority: 10,
            },
          ],
        }),
      );
      return;
    }
    if (pathname === '/api/chat/upload' && req.method === 'POST') {
      // consume stream
      for await (const _chunk of req) {
        // noop
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          attachments: [
            { name: 'bullets.xlsx', path: '/work/uploads/bullets.xlsx', size: 1024, abs: '/work/uploads/bullets.xlsx' },
          ],
        }),
      );
      return;
    }
    if (pathname === '/api/tasks' && req.method === 'POST') {
      capturedCreateTaskBody = await readJsonBody(req);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 55, status: 'running' }));
      return;
    }
    if (/^\/api\/tasks\/55\/scope$/.test(pathname) && req.method === 'POST') {
      capturedScopes.push(await readJsonBody(req));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (pathname === '/api/stats') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }
    if (pathname === '/api/findings') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ findings: [] }));
      return;
    }
    if (pathname === '/api/findings/stats') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }
    if (pathname === '/api/intercepts') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ intercepts: [] }));
      return;
    }
    if (pathname === '/api/llm/pool') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ chain: [] }));
      return;
    }
    if (pathname === '/api/tokens/usage' || pathname.startsWith('/api/llm/context/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Unhandled ${reqUrl}` }));
  });

  await new Promise<void>((resolve) => mockArtex.listen(0, '127.0.0.1', resolve));
  const artexAddr = mockArtex.address();
  assert.ok(artexAddr && typeof artexAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p12-batch-'));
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

  try {
    const node = db.createNode({
      name: 'idle-node-p12',
      host: '127.0.0.1',
      ssh_port: 2221,
      ssh_user: 'root',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${artexAddr.port}`,
      artex_password: 'artex-pass-123',
    });
    db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true });

    const llmTpl = db.createLLMTemplate({
      name: 'gw/deepseek-v4.1-flash',
      format: 'openai',
      base_url: 'https://gw.example.com/v1',
      model: 'deepseek-v4.1-flash',
      api_key: 'sk-test-123',
      is_default: true,
    });

    const xlsxBuf = buildSimpleXlsxBuffer(
      'Bullets',
      ['target', 'username', 'password', 'note'],
      [
        ['https://app1.example.com', 'tester1', 'SuperSecretOne!', 'user-account'],
        ['https://app2.example.com', 'tester2', 'SuperSecretTwo!', 'admin-account'],
      ],
    );

    const upRes = await fetch(`${baseUrl}/api/attachments/upload?filename=bullets.xlsx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(xlsxBuf),
    });
    assert.equal(upRes.status, 201);
    const { attachment } = (await upRes.json()) as { attachment: { id: string } };

    // 1. Inspect returns counts + sample_credentials WITHOUT exposing passwords
    const insRes = await fetch(`${baseUrl}/api/dispatch/attachments/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attachment_ids: [attachment.id], check_dedup: true }),
    });
    assert.equal(insRes.status, 200);
    const insRaw = await insRes.text();
    assert.ok(!insRaw.includes('SuperSecretOne!'));
    assert.ok(!insRaw.includes('SuperSecretTwo!'));
    const insJson = JSON.parse(insRaw) as {
      results: Record<
        string,
        {
          extracted_credentials_count?: number;
          sample_credentials?: Array<{ domain: string; username: string; note?: string }>;
        }
      >;
    };
    assert.equal(insJson.results[attachment.id].extracted_credentials_count, 2);
    assert.equal(insJson.results[attachment.id].sample_credentials?.[0]?.username, 'tester1');

    // 2. Dispatch batch with inherited rules, template creds, LLM template & extract_credentials_from_file=true
    const batchRes = await fetch(`${baseUrl}/api/dispatch/file-batches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'Ammo Batch P12',
        attachment_ids: [attachment.id],
        dedup_targets: true,
        auto_watch: false,
        dispatch_immediately: true,
        config: {
          name_template: '{filename}',
          description_template: 'Assess authorized targets cleanly',
          goal_template: 'Test {file_path} targets cleanly and archive PoCs.',
          intercept_rules: [{ action: 'block', kind: 'exact_domain', pattern: 'forbidden.example.com', enabled: true }],
          credentials: [{ domain: 'shared.example.com', username: 'shared_u', password: 'SharedPass!', note: 'tpl' }],
          llm_template_ids: [llmTpl.id],
          auto_sync_missing_llm: true,
          extract_credentials_from_file: true,
          parse_scope_from_file: true,
        },
      }),
    });
    assert.equal(batchRes.status, 201);
    const batchJson = (await batchRes.json()) as { dispatched_now: number };
    assert.equal(batchJson.dispatched_now, 1);
    const sentTask = capturedCreateTaskBody as Record<string, unknown> | null;
    assert.ok(sentTask);

    assert.deepEqual(sentTask.llm_profile_ids, [7]);
    assert.deepEqual(sentTask.intercept_rules, [
      { action: 'block', kind: 'exact_domain', pattern: 'forbidden.example.com', enabled: true },
    ]);
    const sentCreds = sentTask.credentials as Array<{
      domain: string;
      username: string;
      password: string;
      note: string;
    }>;
    assert.equal(sentCreds.length, 3);
    assert.ok(sentCreds.some((c) => c.domain === 'shared.example.com' && c.username === 'shared_u'));
    assert.ok(sentCreds.some((c) => c.domain === 'app1.example.com' && c.username === 'tester1' && c.password === 'SuperSecretOne!'));
    assert.ok(sentCreds.some((c) => c.domain === 'app2.example.com' && c.username === 'tester2' && c.password === 'SuperSecretTwo!'));
    assert.equal(capturedScopes.length, 2);
  } finally {
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => srv.close(() => r()));
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
