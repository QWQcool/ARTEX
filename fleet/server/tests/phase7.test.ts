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
import { NodeProxyManager, isFleetExclusiveApiPath } from '../node-proxy.js';
import { createApiApp } from '../routes.js';
import { deriveArtexTemplateFromSub2Api, normalizeSub2ApiOrigin } from '../sub2api.js';
import { TunnelManager } from '../tunnel.js';

test('normalizeSub2ApiOrigin and deriveArtexTemplateFromSub2Api follow ARTEX Anthropic vs OpenAI base_url rules', () => {
  assert.equal(normalizeSub2ApiOrigin('https://sub.example.com/'), 'https://sub.example.com');
  assert.equal(normalizeSub2ApiOrigin('https://sub.example.com/v1/'), 'https://sub.example.com');
  assert.equal(normalizeSub2ApiOrigin('https://sub.example.com/api/v1/'), 'https://sub.example.com');

  const claude = deriveArtexTemplateFromSub2Api('https://sub.example.com/v1/', 'claude-sonnet-4-5', {
    platform: 'anthropic',
    groupName: 'claude-vip',
  });
  assert.equal(claude.format, 'anthropic');
  assert.equal(claude.base_url, 'https://sub.example.com');
  assert.equal(claude.name, 'sub2api/claude-vip/claude-sonnet-4-5');

  const gpt = deriveArtexTemplateFromSub2Api('https://sub.example.com/v1', 'gpt-4o', {
    platform: 'openai',
    groupName: 'oai',
  });
  assert.equal(gpt.format, 'openai');
  assert.equal(gpt.base_url, 'https://sub.example.com/v1');

  const codex = deriveArtexTemplateFromSub2Api('https://sub.example.com', 'gpt-5-codex', {
    platform: 'openai',
  });
  assert.equal(codex.format, 'openai-responses');
  assert.equal(codex.base_url, 'https://sub.example.com/v1');
});

test('FleetDB encrypts/masks Sub2API secrets cleanly and upserts LLM templates by name', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p7-db-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  try {
    const c1 = db.saveSub2ApiConfig({
      base_url: 'https://sub.example.com/',
      email: 'alice@example.com',
      admin_api_key: 'adm-secret-key-9999',
      password: 'login-pass-8888',
      client_api_key: 'sk-client-secret-7777',
    });
    assert.equal(c1.base_url, 'https://sub.example.com');
    assert.equal(c1.email, 'alice@example.com');
    assert.equal(c1.has_admin_api_key, true);
    assert.equal(c1.has_password, true);
    assert.equal(c1.has_client_api_key, true);
    assert.ok(!JSON.stringify(c1).includes('adm-secret-key-9999'));
    assert.ok(!JSON.stringify(c1).includes('login-pass-8888'));
    assert.ok(!JSON.stringify(c1).includes('sk-client-secret-7777'));

    // Partial update preserves existing secrets
    const c2 = db.saveSub2ApiConfig({ email: 'bob@example.com' });
    assert.equal(c2.email, 'bob@example.com');
    assert.equal(c2.has_admin_api_key, true);
    const sec = db.getSub2ApiSecrets();
    assert.equal(sec.admin_api_key, 'adm-secret-key-9999');
    assert.equal(sec.password, 'login-pass-8888');
    assert.equal(sec.client_api_key, 'sk-client-secret-7777');

    // Empty string clears individual secret
    const c3 = db.saveSub2ApiConfig({ admin_api_key: '' });
    assert.equal(c3.has_admin_api_key, false);
    assert.equal(c3.has_password, true);

    // Idempotent upsert by name
    const u1 = db.upsertLLMTemplateByName({
      name: 'sub2api/claude-sonnet',
      format: 'anthropic',
      base_url: 'https://sub.example.com',
      model: 'claude-sonnet-4-5',
      api_key: 'sk-first-1111',
      priority: 10,
    });
    assert.equal(u1.action, 'created');

    const u2 = db.upsertLLMTemplateByName({
      name: 'sub2api/claude-sonnet',
      format: 'anthropic',
      base_url: 'https://sub.example.com',
      model: 'claude-sonnet-4-5-updated',
      api_key: 'sk-second-2222',
      priority: 5,
    });
    assert.equal(u2.action, 'updated');
    assert.equal(u2.template.id, u1.template.id);
    assert.equal(u2.template.model, 'claude-sonnet-4-5-updated');
    assert.equal(db.getLLMTemplate(u2.template.id)?.api_key, 'sk-second-2222');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Full Wei-Shaw/sub2api Admin + User JWT + /v1/models + Key Create + Import Templates & proxy isolation', async () => {
  assert.equal(isFleetExclusiveApiPath('/api/sub2api/overview'), true);
  assert.equal(isFleetExclusiveApiPath('/api/sub2api/import-templates'), true);

  let createdKeyCounter = 0;
  const userKeys: Array<Record<string, unknown>> = [
    {
      id: 101,
      user_id: 7,
      key: 'sk-sub2api-user-key-alpha-123456',
      name: 'default-claude',
      group_id: 1,
      status: 'active',
      quota: 50,
      quota_used: 4.25,
      current_concurrency: 1,
      group: { id: 1, name: 'claude-pool', platform: 'anthropic' },
    },
  ];

  const mockSub2Api = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};

    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    const adminAuth =
      req.headers['x-api-key'] === 'adm-token-valid' ||
      req.headers.authorization === 'Bearer jwt-admin-token';
    const userAuth = req.headers.authorization === 'Bearer jwt-admin-token';

    if (req.method === 'POST' && url.pathname === '/api/v1/auth/login') {
      if (body.email === 'admin@sub2api.local' && body.password === 'pw-123456') {
        json(200, {
          code: 0,
          message: 'success',
          data: {
            access_token: 'jwt-admin-token',
            token_type: 'Bearer',
            user: {
              id: 7,
              email: 'admin@sub2api.local',
              username: 'admin',
              role: 'admin',
              balance: 128.5,
              frozen_balance: 0,
              concurrency: 20,
              status: 'active',
              total_recharged: 200,
            },
          },
        });
        return;
      }
      json(401, { code: 401, message: 'invalid credentials' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/user/profile') {
      if (!userAuth) return json(401, { code: 401, message: 'unauthorized' });
      json(200, {
        code: 0,
        data: {
          id: 7,
          email: 'admin@sub2api.local',
          username: 'admin',
          role: 'admin',
          balance: 128.5,
          frozen_balance: 0,
          concurrency: 20,
          status: 'active',
          total_recharged: 200,
        },
      });
      return;
    }

    if (url.pathname === '/api/v1/keys') {
      if (!userAuth) return json(401, { code: 401, message: 'unauthorized' });
      if (req.method === 'GET') {
        json(200, { code: 0, data: { items: userKeys, total: userKeys.length, page: 1, page_size: 100 } });
        return;
      }
      if (req.method === 'POST') {
        createdKeyCounter++;
        const k = {
          id: 200 + createdKeyCounter,
          user_id: 7,
          key: `sk-sub2api-created-${createdKeyCounter}-xyz98765`,
          name: String(body.name || 'new-key'),
          group_id: body.group_id ?? 2,
          status: 'active',
          quota: 0,
          quota_used: 0,
          current_concurrency: 0,
          group: { id: 2, name: 'openai-pool', platform: 'openai' },
        };
        userKeys.push(k);
        json(200, { code: 0, data: k });
        return;
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/groups/available') {
      if (!userAuth) return json(401, { code: 401, message: 'unauthorized' });
      json(200, {
        code: 0,
        data: [{ id: 1, name: 'claude-pool', platform: 'anthropic', rate_multiplier: 1, status: 'active' }],
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/subscriptions/active') {
      json(200, { code: 0, data: [] });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/admin/system/version') {
      if (!adminAuth) return json(401, { code: 401, message: 'unauthorized' });
      json(200, { code: 0, data: { version: '0.1.99', commit: 'abc123' } });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/admin/dashboard/stats') {
      if (!adminAuth) return json(401, { code: 401, message: 'unauthorized' });
      json(200, {
        code: 0,
        data: {
          total_requests: 1520,
          today_requests: 88,
          total_tokens: 900000,
          today_tokens: 45000,
          total_cost: 34.12,
          today_cost: 1.5,
          active_accounts: 2,
          total_accounts: 3,
          error_accounts: 1,
          total_users: 4,
          total_api_keys: 2,
          active_api_keys: 2,
        },
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/admin/dashboard/models') {
      if (!adminAuth) return json(401, { code: 401, message: 'unauthorized' });
      json(200, {
        code: 0,
        data: {
          models: [
            { model: 'claude-sonnet-4-5', requests: 1200, input_tokens: 600000, output_tokens: 200000, cost: 29.0 },
          ],
        },
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/admin/groups/all') {
      if (!adminAuth) return json(401, { code: 401, message: 'unauthorized' });
      json(200, {
        code: 0,
        data: [
          { id: 1, name: 'claude-pool', platform: 'anthropic', rate_multiplier: 1.2, status: 'active' },
          { id: 2, name: 'openai-pool', platform: 'openai', rate_multiplier: 1.0, status: 'active' },
        ],
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/admin/accounts') {
      if (!adminAuth) return json(401, { code: 401, message: 'unauthorized' });
      json(200, {
        code: 0,
        data: {
          items: [
            { id: 1, name: 'claude-max-01', platform: 'anthropic', type: 'oauth', concurrency: 5, priority: 1, status: 'active' },
            { id: 2, name: 'oai-codex-01', platform: 'openai', type: 'oauth', concurrency: 10, priority: 2, status: 'active' },
            { id: 3, name: 'backup-key-02', platform: 'gemini', type: 'apikey', concurrency: 3, priority: 5, status: 'error', error_message: 'quota exceeded' },
          ],
        },
      });
      return;
    }

    const groupKeysMatch = /^\/api\/v1\/admin\/groups\/(\d+)\/api-keys$/.exec(url.pathname);
    if (req.method === 'GET' && groupKeysMatch) {
      if (!adminAuth) return json(401, { code: 401, message: 'unauthorized' });
      const gid = Number(groupKeysMatch[1]);
      const items = userKeys.filter((k) => Number(k.group_id) === gid);
      json(200, { code: 0, data: { items, total: items.length } });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const auth = req.headers.authorization || '';
      const xk = String(req.headers['x-api-key'] || '');
      if (auth.includes('sk-sub2api-created-') || xk.includes('sk-sub2api-created-')) {
        json(200, {
          object: 'list',
          data: [
            { id: 'gpt-4o', owned_by: 'openai' },
            { id: 'gpt-5-codex', owned_by: 'openai' },
          ],
        });
        return;
      }
      if (auth.includes('sk-sub2api-user-key-alpha') || xk.includes('sk-sub2api-user-key-alpha')) {
        json(200, {
          object: 'list',
          data: [
            { id: 'claude-sonnet-4-5', owned_by: 'anthropic' },
            { id: 'claude-opus-4-5', owned_by: 'anthropic' },
          ],
        });
        return;
      }
      json(401, { error: { message: 'invalid gateway key' } });
      return;
    }

    json(404, { code: 404, message: `not found: ${url.pathname}` });
  });

  await new Promise<void>((resolve) => mockSub2Api.listen(0, '127.0.0.1', resolve));
  const subAddr = mockSub2Api.address();
  assert.ok(subAddr && typeof subAddr !== 'string');
  const subUrl = `http://127.0.0.1:${subAddr.port}`;

  // Minimal mock upstream ARTEX for cookie proxy isolation verification
  const mockArtex = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => mockArtex.listen(0, '127.0.0.1', resolve));
  const artexAddr = mockArtex.address();
  assert.ok(artexAddr && typeof artexAddr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p7-api-'));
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
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-p7-proxy').digest('hex');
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
    // 1. Test Admin Key + User JWT live overview via PUT /config & GET /overview
    const saveRes = await fetch(`${baseUrl}/api/sub2api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        base_url: `${subUrl}/`,
        admin_api_key: 'adm-token-valid',
        email: 'admin@sub2api.local',
        password: 'pw-123456',
      }),
    });
    assert.equal(saveRes.status, 200);

    const ovRes = await fetch(`${baseUrl}/api/sub2api/overview`, { headers: { 'X-Fleet-API': '1' } });
    assert.equal(ovRes.status, 200);
    const ovJson = (await ovRes.json()) as {
      overview: {
        connected: boolean;
        version: string;
        profile: { balance: number };
        dashboard_stats: { total_requests: number };
        groups: Array<{ id: number; name: string }>;
        accounts: Array<{ id: number; status: string }>;
        api_keys: Array<{ id: string; key_hint: string; has_key: boolean }>;
        models: Array<{ id: string; suggested_format: string; suggested_base_url: string }>;
      };
    };
    assert.equal(ovJson.overview.connected, true);
    assert.equal(ovJson.overview.version, '0.1.99');
    assert.equal(ovJson.overview.profile.balance, 128.5);
    assert.equal(ovJson.overview.dashboard_stats.total_requests, 1520);
    assert.equal(ovJson.overview.groups.length, 2);
    assert.equal(ovJson.overview.accounts.length, 3);
    assert.equal(ovJson.overview.api_keys.length, 1);
    assert.ok(!ovJson.overview.api_keys[0].key_hint.includes('123456'));
    assert.equal(ovJson.overview.api_keys[0].has_key, true);
    assert.deepEqual(
      ovJson.overview.models.map((m) => m.id),
      ['claude-opus-4-5', 'claude-sonnet-4-5'],
    );
    assert.equal(ovJson.overview.models[0].suggested_format, 'anthropic');
    assert.equal(ovJson.overview.models[0].suggested_base_url, subUrl);

    // 2. Create a new Key in Sub2API & probe /v1/models with it via cached server-side key
    const createKeyRes = await fetch(`${baseUrl}/api/sub2api/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ name: 'artex-oai-key', group_id: 2 }),
    });
    assert.equal(createKeyRes.status, 201);
    const createKeyJson = (await createKeyRes.json()) as { key: { id: string; name: string; key_hint: string } };
    assert.equal(createKeyJson.key.name, 'artex-oai-key');
    assert.ok(!createKeyJson.key.key_hint.includes('xyz98765'));

    const probeOaiRes = await fetch(`${baseUrl}/api/sub2api/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ api_key_id: createKeyJson.key.id, platform: 'openai', group_name: 'openai-pool' }),
    });
    assert.equal(probeOaiRes.status, 200);
    const probeOaiJson = (await probeOaiRes.json()) as {
      models: Array<{ id: string; suggested_format: string; suggested_base_url: string }>;
    };
    assert.deepEqual(
      probeOaiJson.models.map((m) => m.id),
      ['gpt-4o', 'gpt-5-codex'],
    );
    assert.equal(probeOaiJson.models[0].suggested_format, 'openai');
    assert.equal(probeOaiJson.models[0].suggested_base_url, `${subUrl}/v1`);
    assert.equal(probeOaiJson.models[1].suggested_format, 'openai-responses');

    // 3. Import both models into ArtexFleet DB & verify real decrypted keys + deduplication on re-import
    const imp1Res = await fetch(`${baseUrl}/api/sub2api/import-templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        items: [
          { model: 'claude-sonnet-4-5', platform: 'anthropic', group_name: 'claude-pool', api_key_id: '101' },
          { model: 'gpt-4o', platform: 'openai', group_name: 'openai-pool', api_key_id: createKeyJson.key.id },
        ],
      }),
    });
    assert.equal(imp1Res.status, 200);
    const imp1Json = (await imp1Res.json()) as {
      created_count: number;
      updated_count: number;
      imported: Array<{ id: string; format: string; base_url: string }>;
    };
    assert.equal(imp1Json.created_count, 2);
    assert.equal(imp1Json.updated_count, 0);
    assert.equal(imp1Json.imported[0].base_url, subUrl);
    assert.equal(imp1Json.imported[1].base_url, `${subUrl}/v1`);
    assert.equal(db.getLLMTemplate(imp1Json.imported[0].id)?.api_key, 'sk-sub2api-user-key-alpha-123456');
    assert.equal(db.getLLMTemplate(imp1Json.imported[1].id)?.api_key, 'sk-sub2api-created-1-xyz98765');

    // Repeat import updates instead of duplicating
    const imp2Res = await fetch(`${baseUrl}/api/sub2api/import-templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        items: [{ model: 'claude-sonnet-4-5', platform: 'anthropic', group_name: 'claude-pool', api_key_id: '101' }],
      }),
    });
    const imp2Json = (await imp2Res.json()) as { created_count: number; updated_count: number };
    assert.equal(imp2Json.created_count, 0);
    assert.equal(imp2Json.updated_count, 1);

    // 4. Verify /api/sub2api/* stays on ArtexFleet even when __fleet_proxy_node cookie is active
    const node = db.createNode({
      name: 'proxy-test-node',
      host: '127.0.0.1',
      artex_port: artexAddr.port,
      artex_url: `http://127.0.0.1:${artexAddr.port}`,
      access_mode: 'direct',
    });
    const ssoRes = await fetch(`${baseUrl}/api/nodes/${node.id}/sso-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ next_path: '/function/tasks/' }),
    });
    const proxyCookie = (ssoRes.headers.get('set-cookie') || '').split(';')[0];
    const fleetSubWithCookie = await fetch(`${baseUrl}/api/sub2api/config`, {
      headers: { Cookie: proxyCookie },
    });
    assert.equal(fleetSubWithCookie.status, 200);
    const fleetSubJson = (await fleetSubWithCookie.json()) as { config: { base_url: string } };
    assert.equal(fleetSubJson.config.base_url, subUrl);
  } finally {
    nodeProxies.closeAll();
    tunnels.closeAll();
    server.close();
    server.closeAllConnections?.();
    mockSub2Api.close();
    mockSub2Api.closeAllConnections?.();
    mockArtex.close();
    mockArtex.closeAllConnections?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('QuantumNous/new-api dual-protocol auto-detection, Cookie/AccessToken auth, tokens, channels, pricing & key create', async () => {
  const newApiTokens: Array<Record<string, unknown>> = [
    {
      id: 11,
      name: 'prod-default-key',
      key: 'rawnewapitokenabcdef123456',
      status: 1,
      remain_quota: 2500000,
      used_quota: 500000,
      unlimited_quota: false,
      group: 'default',
      expired_time: -1,
    },
  ];
  let tokenSeq = 11;

  const mockNewApi = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};

    const json = (status: number, data: unknown, extraHeaders: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(JSON.stringify(data));
    };

    if (req.method === 'GET' && url.pathname === '/api/status') {
      json(200, {
        success: true,
        message: '',
        data: { system_name: 'New API', version: 'v1.0.0-rc.52', quota_per_unit: 500000 },
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/pricing') {
      json(200, {
        success: true,
        auto_groups: ['default', 'vip'],
        group_ratio: { default: 1, vip: 0.8 },
        usable_group: { default: '默认分组', vip: 'VIP 分组' },
        data: [
          { model_name: 'deepseek-v4.1-flash', owner_by: 'openai', supported_endpoint_types: ['openai'] },
          { model_name: 'custom-claude-gateway', owner_by: '', supported_endpoint_types: ['anthropic'] },
        ],
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/user/login') {
      if (body.username === 'root' && body.password === 'root-pass-123') {
        json(
          200,
          { success: true, message: '', data: { id: 1, username: 'root', role: 100, status: 1 } },
          { 'Set-Cookie': 'session=newapi-sess-ok; Path=/; HttpOnly' },
        );
        return;
      }
      json(200, { success: false, message: '用户名或密码错误' });
      return;
    }

    const cookieOk = String(req.headers.cookie || '').includes('session=newapi-sess-ok');
    const tokenOk =
      req.headers.authorization === 'Bearer sys-admin-tok' &&
      req.headers['new-api-user'] === '1';

    if (req.method === 'GET' && url.pathname === '/api/user/self') {
      if (!cookieOk && !tokenOk) return json(401, { success: false, message: 'unauthorized' });
      json(200, {
        success: true,
        data: { id: 1, username: 'root', email: 'root@local', role: 100, quota: 5000000, used_quota: 1000000, status: 1 },
      });
      return;
    }

    if (url.pathname === '/api/token/') {
      if (!cookieOk && !tokenOk) return json(401, { success: false, message: 'unauthorized' });
      if (req.method === 'GET') {
        json(200, { success: true, data: { items: newApiTokens, total: newApiTokens.length } });
        return;
      }
      if (req.method === 'POST') {
        tokenSeq += 1;
        newApiTokens.unshift({
          id: tokenSeq,
          name: String(body.name || 'created-tok'),
          key: `createdtoken_${tokenSeq}_raw999`,
          status: 1,
          remain_quota: 0,
          used_quota: 0,
          unlimited_quota: true,
          group: String(body.group || 'default'),
          expired_time: -1,
        });
        json(200, { success: true, message: '' });
        return;
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/channel/') {
      if (!cookieOk && !tokenOk) return json(401, { success: false, message: 'unauthorized' });
      json(200, {
        success: true,
        data: {
          items: [
            { id: 1, name: 'deepseek-upstream', type: 1, status: 1, priority: 10, test_time: 1796380000 },
            { id: 2, name: 'claude-upstream', type: 14, status: 2, priority: 5, test_time: 0 },
          ],
          total: 2,
        },
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const auth = String(req.headers.authorization || '');
      if (auth.includes('sk-rawnewapitokenabcdef123456') || auth.includes('sk-createdtoken_') || auth.includes('sk-direct-client-only')) {
        json(200, {
          object: 'list',
          data: [
            { id: 'deepseek-v4.1-flash', owned_by: 'openai', supported_endpoint_types: ['openai'] },
            { id: 'custom-claude-gateway', owned_by: 'custom', supported_endpoint_types: ['anthropic'] },
          ],
        });
        return;
      }
      json(401, { error: { message: 'invalid key' } });
      return;
    }

    json(404, { success: false, message: `not found: ${url.pathname}` });
  });

  await new Promise<void>((resolve) => mockNewApi.listen(0, '127.0.0.1', resolve));
  const naAddr = mockNewApi.address();
  assert.ok(naAddr && typeof naAddr !== 'string');
  const naUrl = `http://127.0.0.1:${naAddr.port}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p7-newapi-'));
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
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-p7-na').digest('hex');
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
    // 1. Save with gateway_type='auto' + username/password cookie login -> auto-detects New API
    const saveRes = await fetch(`${baseUrl}/api/sub2api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        gateway_type: 'auto',
        user_id: '1',
        base_url: `${naUrl}/v1`,
        email: 'root',
        password: 'root-pass-123',
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = (await saveRes.json()) as { config: { gateway_type: string; base_url: string } };
    assert.equal(saveJson.config.gateway_type, 'auto');
    assert.equal(saveJson.config.base_url, naUrl);

    const ovRes = await fetch(`${baseUrl}/api/sub2api/overview`, { headers: { 'X-Fleet-API': '1' } });
    assert.equal(ovRes.status, 200);
    const ovJson = (await ovRes.json()) as {
      overview: {
        connected: boolean;
        gateway_type: string;
        system_name: string;
        mode: string;
        version: string;
        profile: { username: string; role: string; balance: number; total_recharged: number };
        groups: Array<{ name: string; rate_multiplier: number }>;
        accounts: Array<{ name: string; platform: string; status: string }>;
        api_keys: Array<{ id: string; name: string; quota: number; quota_used: number; has_key: boolean }>;
        models: Array<{ id: string; suggested_format: string; suggested_base_url: string }>;
      };
    };
    assert.equal(ovJson.overview.connected, true);
    assert.equal(ovJson.overview.gateway_type, 'new-api');
    assert.equal(ovJson.overview.system_name, 'New API');
    assert.equal(ovJson.overview.mode, 'jwt_admin');
    assert.equal(ovJson.overview.version, '1.0.0-rc.52');
    assert.equal(ovJson.overview.profile.balance, 10);
    assert.equal(ovJson.overview.profile.total_recharged, 12);
    assert.equal(ovJson.overview.groups.length, 2);
    assert.equal(ovJson.overview.accounts.length, 2);
    assert.equal(ovJson.overview.accounts[1].platform, 'anthropic');
    assert.equal(ovJson.overview.accounts[1].status, 'disabled');
    assert.equal(ovJson.overview.api_keys[0].quota, 5);
    assert.equal(ovJson.overview.api_keys[0].quota_used, 1);

    const dsModel = ovJson.overview.models.find((m) => m.id === 'deepseek-v4.1-flash');
    const clModel = ovJson.overview.models.find((m) => m.id === 'custom-claude-gateway');
    assert.equal(dsModel?.suggested_format, 'openai');
    assert.equal(dsModel?.suggested_base_url, `${naUrl}/v1`);
    assert.equal(clModel?.suggested_format, 'anthropic');
    assert.equal(clModel?.suggested_base_url, naUrl);

    // 2. Test Access Token mode via /api/sub2api/test + create token via /api/sub2api/keys
    const testRes = await fetch(`${baseUrl}/api/sub2api/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        gateway_type: 'new-api',
        user_id: '1',
        base_url: naUrl,
        admin_api_key: 'sys-admin-tok',
      }),
    });
    assert.equal(testRes.status, 200);
    const testJson = (await testRes.json()) as { ok: boolean; overview: { mode: string; connected: boolean } };
    assert.equal(testJson.ok, true);
    assert.equal(testJson.overview.mode, 'admin_key');

    const keyCreateRes = await fetch(`${baseUrl}/api/sub2api/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ name: 'fleet-newapi-tok', group_name: 'vip' }),
    });
    assert.equal(keyCreateRes.status, 201);
    const keyCreateJson = (await keyCreateRes.json()) as {
      key: { id: string; name: string; group_name: string; has_key: boolean };
    };
    assert.equal(keyCreateJson.key.name, 'fleet-newapi-tok');
    assert.equal(keyCreateJson.key.group_name, 'vip');
    assert.equal(keyCreateJson.key.has_key, true);

    // 3. Import model with created New API key & verify sk- normalized secret persisted
    const impRes = await fetch(`${baseUrl}/api/sub2api/import-templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        items: [
          {
            model: 'deepseek-v4.1-flash',
            format: 'openai',
            group_name: 'vip',
            api_key_id: keyCreateJson.key.id,
          },
        ],
      }),
    });
    assert.equal(impRes.status, 200);
    const impJson = (await impRes.json()) as { imported: Array<{ id: string; base_url: string }> };
    assert.equal(impJson.imported[0].base_url, `${naUrl}/v1`);
    assert.equal(db.getLLMTemplate(impJson.imported[0].id)?.api_key, 'sk-createdtoken_12_raw999');

    // 4. Client-key-only mode works even with no email/admin_api_key
    await fetch(`${baseUrl}/api/sub2api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        gateway_type: 'new-api',
        base_url: naUrl,
        email: '',
        password: '',
        admin_api_key: '',
        client_api_key: 'sk-direct-client-only',
      }),
    });
    const clientOvRes = await fetch(`${baseUrl}/api/sub2api/overview`, { headers: { 'X-Fleet-API': '1' } });
    const clientOvJson = (await clientOvRes.json()) as {
      overview: { connected: boolean; mode: string; models: Array<{ id: string }> };
    };
    assert.equal(clientOvJson.overview.connected, true);
    assert.equal(clientOvJson.overview.mode, 'client_key');
    assert.equal(clientOvJson.overview.models.length, 2);
  } finally {
    nodeProxies.closeAll();
    tunnels.closeAll();
    server.close();
    server.closeAllConnections?.();
    mockNewApi.close();
    mockNewApi.closeAllConnections?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
