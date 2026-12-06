import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { CredentialClassifierManager } from '../credential-classifier.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { NodeProxyManager } from '../node-proxy.js';
import { ReconForgeManager, type ReconHttpOptions, type ReconHttpResponse } from '../recon-forge.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';
import { buildMultiSheetXlsxBuffer, inspectXlsxSheets } from '../xlsx-scope.js';

test('Global end-to-end acceptance gate: auth -> test-shodan auto-save -> reveal-key -> custom template xlsx run -> pure root registry -> stack dispatch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-global-gate-'));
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
    adminPassword: 'gate-admin-pass-2026',
    defaultSkillsDir: '',
    defaultImagePrefix: 'ghcr.io/qwqcool/artex',
    defaultGitRepo: 'https://github.com/QWQcool/ARTEX.git',
    defaultGitBranch: 'main',
  };
  fs.mkdirSync(config.attachmentsDir, { recursive: true });

  // Strict mock Shodan server enforcing:
  // 1) facets<=100 (edu subscription guard)
  // 2) clean JSON API headers without browser-spoofing User-Agent or text/html Accept
  // 3) gzip compressed JSON responses + cloud infra noise filtering
  const mockShodan = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const key = u.searchParams.get('key');
    if (key !== 'DEMOKEY1234567890ABCDEF9999') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid key' }));
      return;
    }
    if (u.pathname === '/api-info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ plan: 'edu', query_credits: 180000, scan_credits: 60000, unlocked: true }));
      return;
    }
    if (u.pathname === '/shodan/host/count') {
      const facets = u.searchParams.get('facets') || '';
      const sizeMatch = /domain:(\d+)/.exec(facets);
      if (sizeMatch && Number(sizeMatch[1]) > 100) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Facet size too big for current subscription (limit: 100)' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          total: 3,
          facets: {
            domain: [
              { value: 'amazonaws.com', count: 500 },
              { value: 'your-server.de', count: 200 },
              { value: 'workflow-alpha.org', count: 4 },
              { value: 'team-beta.co.uk', count: 2 },
            ],
          },
        }),
      );
      return;
    }
    if (u.pathname === '/shodan/host/search') {
      const ua = String(req.headers['user-agent'] || '');
      const accept = String(req.headers.accept || '');
      if (ua.includes('Mozilla/5.0') || accept.includes('text/html')) {
        res.writeHead(403, { 'Content-Type': 'text/html' });
        res.end('<!DOCTYPE html><title>Blocked</title>');
        return;
      }
      const payload = JSON.stringify({
        matches: [
          {
            ip_str: '203.0.113.10',
            port: 443,
            hostnames: ['n8n.workflow-alpha.org'],
            domains: ['workflow-alpha.org'],
            location: { country_code: 'US' },
          },
          {
            ip_str: '203.0.113.20',
            port: 443,
            hostnames: ['ec2-203-0-113-20.compute-1.amazonaws.com'],
            domains: ['amazonaws.com'],
            ssl: { cert: { subject: { CN: '*.team-beta.co.uk' } } },
            http: { host: 'litellm.team-beta.co.uk' },
            location: { country_code: 'GB' },
          },
        ],
      });
      const gz = zlib.gzipSync(Buffer.from(payload, 'utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      res.end(gz);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mockShodan.listen(0, '127.0.0.1', () => resolve()));
  const shodanPort = (mockShodan.address() as { port: number }).port;
  const shodanBaseUrl = `http://127.0.0.1:${shodanPort}`;
  db.saveReconConfig({ shodan_base_url: shodanBaseUrl });

  // Custom HTTP + DNS responder for target verification (fast, local-only, exercises wildcard DNS dedup)
  let wildcardProbeCount = 0;
  const mockReconHttp = async (url: string, opts?: ReconHttpOptions): Promise<ReconHttpResponse> => {
    if (url.startsWith(shodanBaseUrl)) {
      const { defaultReconHttpRequest } = await import('../recon-forge.js');
      return defaultReconHttpRequest(url, opts);
    }
    const u = new URL(url);
    if (u.hostname.endsWith('workflow-alpha.org')) {
      if (!u.hostname.startsWith('n8n.') && u.hostname !== 'workflow-alpha.org') {
        wildcardProbeCount++;
      }
      if (u.pathname === '/rest/settings') {
        return {
          status: 200,
          headers: {},
          finalUrl: url,
          body: JSON.stringify({ data: { versionCli: '1.76.1', authenticationMethod: 'oidc' } }),
        };
      }
      return {
        status: 200,
        headers: {},
        finalUrl: url,
        body: '<html><head><title>Alpha Automation</title></head><body>n8n-editor-ui ready</body></html>',
      };
    }
    if (u.hostname.endsWith('team-beta.co.uk')) {
      return {
        status: 200,
        headers: {},
        finalUrl: url,
        body: '<html><head><title>Beta LiteLLM Gateway</title></head><body>LiteLLM Swagger UI</body></html>',
      };
    }
    return { status: 404, headers: {}, finalUrl: url, body: '' };
  };

  const mockDns = async (host: string): Promise<string[]> => {
    // Simulate wildcard DNS on *.workflow-alpha.org all resolving to 203.0.113.10
    if (host.endsWith('workflow-alpha.org')) return ['203.0.113.10'];
    if (host === 'litellm.team-beta.co.uk' || host === 'team-beta.co.uk') return ['203.0.113.20'];
    throw new Error('NXDOMAIN');
  };

  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('global-gate-proxy').digest('hex');
  const nodeProxies = new NodeProxyManager('127.0.0.1', proxySecret);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const reconForge = new ReconForgeManager(db, config, {
    httpRequest: mockReconHttp,
    dnsResolve4: mockDns,
  });

  const capturedClassifierPrompts: string[] = [];
  const credentialClassifier = new CredentialClassifierManager(db, async (_sys, userPrompt) => {
    capturedClassifierPrompts.push(userPrompt);
    const jsonIdx = userPrompt.indexOf('[');
    const items = JSON.parse(userPrompt.slice(jsonIdx)) as Array<{
      idx: number;
      group: string;
      context: string;
    }>;
    const out = items.map((it) => {
      const ctx = it.context || '';
      // Evaluate clause specifically tied to <<TARGET_KEY>> (or masked target) rather than <OTHER_KEY>
      const clauses = ctx.split(/[；;|]/);
      const targetClause =
        clauses.find((cl) => cl.includes('<<TARGET_KEY>>') || (!cl.includes('<OTHER_KEY>') && /实测|复测/.test(cl))) ||
        ctx;
      if (/Tier\s*3|付费可用/i.test(targetClause)) {
        const m = /(https?:\/\/[A-Za-z0-9.-]+\/v1)/.exec(ctx);
        return {
          idx: it.idx,
          tier: 'paid',
          sub_provider: m ? 'NewAPI中转' : 'OpenAI',
          base_url: m ? m[1] : '',
          summary: 'Tier3付费可用',
        };
      }
      if (/is_free_tier|免费层|insufficient_quota/i.test(targetClause)) {
        return {
          idx: it.idx,
          tier: 'free',
          sub_provider: it.group === 'or' ? 'OpenRouter' : 'OpenAI',
          base_url: '',
          summary: 'Free层零余额受限',
        };
      }
      if (/401|invalid_api_key|已失效/i.test(targetClause)) {
        return {
          idx: it.idx,
          tier: 'invalid',
          sub_provider: 'OpenAI',
          base_url: '',
          summary: '401已吊销失效',
        };
      }
      return {
        idx: it.idx,
        tier: 'unverified',
        sub_provider: '通用中转',
        base_url: '',
        summary: '仅配置提取待测',
      };
    });
    return JSON.stringify(out);
  });
  db.setCredentialAiAutoEnabled(false);

  const app = createApiApp({
    config,
    db,
    masterKey,
    tunnels,
    nodeProxies,
    artexClient,
    orchestrator,
    reconForge,
    credentialClassifier,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    // Step 1: Unauthenticated access to reveal-key must be rejected
    const unauthReveal = await fetch(`${baseUrl}/api/recon/config/reveal-key`, {
      headers: { 'X-Fleet-API': '1' },
    });
    assert.equal(unauthReveal.status, 401);

    // Step 2: Panel admin login
    const loginRes = await fetch(`${baseUrl}/api/panel-auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ password: 'gate-admin-pass-2026' }),
    });
    assert.equal(loginRes.status, 200);
    const { token } = (await loginRes.json()) as { token: string };
    assert.ok(token);
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'X-Fleet-API': '1',
    };

    // Step 3: Frontend flow — click "测连通" WITHOUT clicking "保存配置", verify key is auto-saved & revealable!
    const testKeyRes = await fetch(`${baseUrl}/api/recon/test-shodan`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ shodan_api_key: 'DEMOKEY1234567890ABCDEF9999', save: true }),
    });
    assert.equal(testKeyRes.status, 200);
    const testKeyJson = (await testKeyRes.json()) as { ok: boolean; saved: boolean; plan: string };
    assert.equal(testKeyJson.ok, true);
    assert.equal(testKeyJson.saved, true);
    assert.equal(testKeyJson.plan, 'edu');

    // Public config masks the key, while reveal-key returns the full saved plaintext key to authenticated admin
    const pubCfgRes = await fetch(`${baseUrl}/api/recon/config`, { headers: authHeaders });
    const pubCfgJson = (await pubCfgRes.json()) as { config: { has_shodan_api_key: boolean; shodan_api_key_hint: string } };
    assert.equal(pubCfgJson.config.has_shodan_api_key, true);
    assert.ok(!pubCfgJson.config.shodan_api_key_hint.includes('1234567890'));

    const revealRes = await fetch(`${baseUrl}/api/recon/config/reveal-key`, { headers: authHeaders });
    assert.equal(revealRes.status, 200);
    const revealJson = (await revealRes.json()) as { has_shodan_api_key: boolean; shodan_api_key: string };
    assert.equal(revealJson.has_shodan_api_key, true);
    assert.equal(revealJson.shodan_api_key, 'DEMOKEY1234567890ABCDEF9999');

    // Step 4: Upload a custom 3-Sheet .xlsx template and verify output strictly matches template sheets & headers
    const customTplBuf = buildMultiSheetXlsxBuffer([
      { name: '批次概览', headers: ['指标名', '统计结果'], rows: [['a', 'b']] },
      { name: '精选Top5', headers: ['排名', '主域', '认证方式', '国家'], rows: [[1, 'demo.org', 'oidc', 'US']] },
      { name: '实例清单', headers: ['主域', '访问地址', '版本', 'SSO'], rows: [['demo.org', 'https://demo.org/', '1.0', '是']] },
    ]);
    const upTplAtt = await (
      await fetch(`${baseUrl}/api/attachments/upload?filename=custom_3sheet_tpl.xlsx`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(customTplBuf),
      })
    ).json() as { attachment: { id: string } };

    const impTplRes = await fetch(`${baseUrl}/api/recon/asset-templates/import-xlsx`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ attachment_id: upTplAtt.attachment.id, name: '自定义三表模板' }),
    });
    assert.equal(impTplRes.status, 201);
    const impTplJson = (await impTplRes.json()) as { template: { id: string } };

    // Step 5: Start run WITHOUT re-sending shodan_api_key (relies on auto-saved key from Step 3!)
    const startRes = await fetch(`${baseUrl}/api/recon/runs`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '全局门禁批次',
        prompt_text: '盘点 n8n 与 LiteLLM 服务实例',
        asset_template_id: impTplJson.template.id,
        shodan_pages: 1,
        use_llm_scoring: false,
        push_to_stack: true,
      }),
    });
    assert.equal(startRes.status, 201);
    const startJson = (await startRes.json()) as { run: { id: string } };

    let finishedRun: { status: string; attachment_id: string; error: string } | null = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 80));
      const poll = (await (
        await fetch(`${baseUrl}/api/recon/runs/${startJson.run.id}`, { headers: authHeaders })
      ).json()) as { run: { status: string; attachment_id: string; error: string } };
      if (poll.run.status !== 'running') {
        finishedRun = poll.run;
        break;
      }
    }
    assert.ok(finishedRun);
    assert.equal(finishedRun.status, 'completed', `Run failed: ${finishedRun.error}`);
    // Wildcard DNS dedup ensured synthetic prefixes on the same IP were collapsed to <= 1 synthetic probe
    assert.ok(wildcardProbeCount <= 2, `Wildcard DNS probes were not deduplicated: ${wildcardProbeCount}`);

    // Verify generated .xlsx strictly matches the uploaded 3-Sheet template structure!
    const dlBuf = Buffer.from(
      await (
        await fetch(`${baseUrl}/api/attachments/${finishedRun.attachment_id}/download`, { headers: authHeaders })
      ).arrayBuffer(),
    );
    const generatedSheets = inspectXlsxSheets('out.xlsx', dlBuf, 'auto');
    assert.deepEqual(
      generatedSheets.map((s) => s.name),
      ['批次概览', '精选Top5', '实例清单'],
    );
    assert.deepEqual(generatedSheets[1].sample_headers, ['排名', '主域', '认证方式', '国家']);
    assert.deepEqual(generatedSheets[2].sample_headers, ['主域', '访问地址', '版本', 'SSO']);
    assert.ok(generatedSheets[2].row_count >= 3); // header + at least 2 verified instances

    // Verify global asset registry contains ONLY pure root domains (no amazonaws.com, no subdomains, no IPs)
    const regJson = (await (
      await fetch(`${baseUrl}/api/recon/asset-registry`, { headers: authHeaders })
    ).json()) as { total_unique_targets: number; items: Array<{ display_value: string }> };
    assert.deepEqual(
      regJson.items.map((i) => i.display_value).sort(),
      ['team-beta.co.uk', 'workflow-alpha.org'],
    );

    // Step 6: Configurable stack_capacity (up to 100) + Auto-Feeder quota_mode, reserve_idle_nodes & max_concurrent_nodes
    const capRes = await fetch(`${baseUrl}/api/recon/config`, {
      method: 'PUT',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack_capacity: 85 }),
    });
    assert.equal(capRes.status, 200);
    const stackCapCheck = (await (
      await fetch(`${baseUrl}/api/recon/stack?status=ready`, { headers: authHeaders })
    ).json()) as { capacity: number; ready_count: number };
    assert.equal(stackCapCheck.capacity, 85);

    // Push 2 more ready bullets so stack has >= 3 items
    for (const extraName of ['extra_batch_2.xlsx', 'extra_batch_3.xlsx']) {
      db.pushAmmoStackItem({
        attachment_id: finishedRun.attachment_id,
        file_name: extraName,
        domain_count: 2,
        instance_count: 2,
        top_preview: ['workflow-alpha.org'],
      });
    }

    // Spin up 3 lightweight mock idle ARTEX nodes
    const mockNodeServers: http.Server[] = [];
    const createdTasksByNode = new Map<string, Array<{ id: number; name: string; status: string }>>();
    try {
      for (const nodeLabel of ['sim-node-1', 'sim-node-2', 'sim-node-3']) {
        createdTasksByNode.set(nodeLabel, []);
        const ns = http.createServer((req, res) => {
          const u = new URL(req.url || '/', 'http://127.0.0.1');
          let raw = '';
          req.on('data', (c) => { raw += c.toString('utf8'); });
          req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (u.pathname === '/api/auth/login') {
              res.end(JSON.stringify({ token: `jwt-${nodeLabel}` }));
              return;
            }
            if (u.pathname === '/api/stats' || u.pathname === '/api/health') {
              res.end(JSON.stringify({ ok: true }));
              return;
            }
            if (u.pathname === '/api/llm/profiles') {
              res.end(JSON.stringify({ profiles: [{ id: 1, name: 'deepseek', model: 'deepseek-v4.1-flash', is_default: true }] }));
              return;
            }
            if (u.pathname === '/api/chat/upload') {
              res.end(JSON.stringify({ attachments: [{ name: 'batch.xlsx', path: '/tmp/batch.xlsx', abs: '/tmp/batch.xlsx', size: 128 }] }));
              return;
            }
            if (u.pathname === '/api/tasks' && req.method === 'GET') {
              res.end(JSON.stringify({ tasks: createdTasksByNode.get(nodeLabel) || [] }));
              return;
            }
            if (u.pathname === '/api/tasks' && req.method === 'POST') {
              const parsed = JSON.parse(raw || '{}') as { name?: string };
              const list = createdTasksByNode.get(nodeLabel)!;
              const nextTask = { id: list.length + 1, name: parsed.name || 'task', status: 'running' };
              list.push(nextTask);
              res.end(JSON.stringify(nextTask));
              return;
            }
            res.end(JSON.stringify({ ok: true }));
          });
        });
        ns.listen(0, '127.0.0.1');
        await new Promise<void>((resolve) => ns.once('listening', resolve));
        mockNodeServers.push(ns);
        const port = (ns.address() as { port: number }).port;
        const n = db.createNode({
          name: nodeLabel,
          host: '127.0.0.1',
          ssh_port: 22,
          ssh_user: 'root',
          artex_port: port,
          artex_url: `http://127.0.0.1:${port}`,
          access_mode: 'direct',
          artex_password: 'mock-artex-pass',
        });
        db.updateNodeRuntime(n.id, { status: 'running', artex_initialized: true });
      }

      // Configure Auto-Feeder: quota_mode='quota', quota_total=2, reserve_idle_nodes=1 (out of 3 idle nodes -> max 2 can fire!)
      const putFeederRes = await fetch(`${baseUrl}/api/dispatch/auto-feeder`, {
        method: 'PUT',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: false,
          quota_mode: 'quota',
          quota_total: 2,
          reserve_idle_nodes: 1,
          max_concurrent_nodes: 0,
        }),
      });
      assert.equal(putFeederRes.status, 200);

      // Enable directly in DB and run deterministic tickAutoFeeder()
      db.saveAutoFeederConfig({ enabled: true });
      const firedCount = await orchestrator.tickAutoFeeder();
      assert.equal(firedCount, 2, 'Should fire 2 tasks (leaving 1 reserved idle node untouched)');

      const afterQuotaCfg = db.getAutoFeederConfig();
      assert.equal(afterQuotaCfg.dispatched_in_session, 2);
      assert.equal(afterQuotaCfg.enabled, false, 'Auto-Feeder must automatically turn OFF upon hitting quota_total=2');

      // Re-enabling via PUT /api/dispatch/auto-feeder after completed quota automatically starts fresh round (0/2)
      const reEnableRes = await fetch(`${baseUrl}/api/dispatch/auto-feeder`, {
        method: 'PUT',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          reserve_idle_nodes: 0,
          max_concurrent_nodes: 2, // 2 nodes are already running -> concurrent cap blocks 3rd node!
        }),
      });
      const reEnableJson = (await reEnableRes.json()) as { config: { dispatched_in_session: number; enabled: boolean } };
      assert.equal(reEnableJson.config.dispatched_in_session, 0);
      assert.equal(reEnableJson.config.enabled, true);

      const blockedByCap = await orchestrator.tickAutoFeeder();
      assert.equal(blockedByCap, 0, 'Should not exceed max_concurrent_nodes=2 when 2 nodes are already running');
      assert.match(db.getAutoFeederConfig().last_note, /自动占机上限 2 台/);
    } finally {
      for (const ns of mockNodeServers) {
        ns.close();
        ns.closeAllConnections?.();
      }
    }

    // Step 7: Credential Pool AI Semantic Classification (paid/free/invalid/unverified + relay base_url + secret redaction + CSV exclude_invalid)
    const paidRelaySecret = 'sk-9A8b7C6d5E4f3G2h1J0k9L8m7N6p5Q4r';
    const freeOrSecret = 'sk-or-v1-' + 'ab12cd34'.repeat(6);
    const deadOaiSecret = 'sk-proj-Z9y8X7w6V5u4T3s2R1q0P9o8DEAD';
    const unverifiedSecret = 'sk-11223344556677889900AaBbCcDdUNVR';
    const nowTs = new Date().toISOString();

    const credNode = db.createNode({
      name: 'cred-node-1',
      host: '127.0.0.1',
      ssh_user: 'root',
    });

    db.upsertSessionIndex({
      node_id: credNode.id,
      task_id: '88',
      node_name: '192.3.8.154',
      task_name: 'S8-cred-check',
      task_status: 'done',
      goal_preview: 'audit',
      main_session_count: 1,
      current_main_seg: 0,
      worker_count: 1,
      active_worker_count: 0,
      failed_worker_count: 0,
      input_tokens: 100,
      output_tokens: 50,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      last_activity_seq: 4,
      last_activity_ts: nowTs,
      last_activity_summary: 'done',
      last_worker: 'mainagent',
      has_pending_intercept: false,
      archived_count: 4,
      credentials: [],
      milestones: [],
      collected_at: nowTs,
      error: '',
    });

    db.upsertArchivedActivities([
      {
        node_id: credNode.id,
        task_id: '88',
        seq: 1,
        node_name: '192.3.8.154',
        session_key: 'main:0',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        ts: nowTs,
        kind: 'tool_result',
        tool: 'Bash',
        is_error: false,
        summary: '读取配置',
        detail: `OPENAI_BASE_URL=https://relay-alpha.org/v1\nOPENAI_API_KEY=${paidRelaySecret}\nBACKUP_KEY=${unverifiedSecret}`,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: nowTs,
      },
      {
        node_id: credNode.id,
        task_id: '88',
        seq: 2,
        node_name: '192.3.8.154',
        session_key: 'main:0',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        ts: nowTs,
        kind: 'text',
        tool: '',
        is_error: false,
        summary: '验活中转 Key',
        detail: '实测 sk-9A8b...5Q4r 为 Tier 3 付费可用，gpt-4o 正常响应。',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: nowTs,
      },
      {
        node_id: credNode.id,
        task_id: '88',
        seq: 3,
        node_name: '192.3.8.154',
        session_key: 'main:0',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        ts: nowTs,
        kind: 'text',
        tool: '',
        is_error: false,
        summary: 'OpenRouter 与 OpenAI 结论',
        detail: `发现 ${freeOrSecret} 实测 is_free_tier=true 属于免费层；另外 ${deadOaiSecret} 返回 401 invalid_api_key 已失效。`,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: nowTs,
      },
    ]);

    const clsRes = await fetch(`${baseUrl}/api/sessions/credentials/ai-classify`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync: true }),
    });
    assert.equal(clsRes.status, 200);

    // Ensure full plaintext secrets were NEVER sent in the LLM classification prompt
    assert.equal(capturedClassifierPrompts.length, 1);
    assert.ok(!capturedClassifierPrompts[0].includes(paidRelaySecret), 'Raw secret must be redacted as [KEY] before LLM call');
    assert.ok(!capturedClassifierPrompts[0].includes(freeOrSecret), 'Raw secret must be redacted as [KEY] before LLM call');

    const hlCredRes = (await (
      await fetch(`${baseUrl}/api/sessions/highlights?node_id=${encodeURIComponent(credNode.id)}`, { headers: authHeaders })
    ).json()) as {
      credentials: Array<{
        secret: string;
        ai_tag?: { tier: string; sub_provider: string; base_url: string; summary: string };
      }>;
    };
    const bySecret = new Map(hlCredRes.credentials.map((c) => [c.secret, c.ai_tag]));
    assert.equal(bySecret.get(paidRelaySecret)?.tier, 'paid');
    assert.equal(bySecret.get(paidRelaySecret)?.sub_provider, 'NewAPI中转');
    assert.equal(bySecret.get(paidRelaySecret)?.base_url, 'https://relay-alpha.org/v1');
    assert.equal(bySecret.get(freeOrSecret)?.tier, 'free');
    assert.equal(bySecret.get(deadOaiSecret)?.tier, 'invalid');
    assert.equal(bySecret.get(unverifiedSecret)?.tier, 'unverified');

    // CSV export with exclude_invalid=1 excludes the 401 dead key while keeping paid/free/unverified
    const csvText = await (
      await fetch(
        `${baseUrl}/api/sessions/credentials/export?format=csv&exclude_invalid=1&node_id=${encodeURIComponent(credNode.id)}`,
        { headers: authHeaders },
      )
    ).text();
    assert.ok(csvText.includes(paidRelaySecret));
    assert.ok(csvText.includes('https://relay-alpha.org/v1'));
    assert.ok(csvText.includes(freeOrSecret));
    assert.ok(!csvText.includes(deadOaiSecret), 'CSV export with exclude_invalid=1 must omit invalid keys');

    // When new verification context arrives for an 'unverified' key, incremental classify upgrades it automatically!
    db.upsertArchivedActivities([
      {
        node_id: credNode.id,
        task_id: '88',
        seq: 5,
        node_name: '192.3.8.154',
        session_key: 'main:0',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 0,
        ts: nowTs,
        kind: 'text',
        tool: '',
        is_error: false,
        summary: '补充复测',
        detail: `复测 sk-1122...UNVR 返回 401 invalid_api_key 已失效`,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: nowTs,
      },
    ]);
    await fetch(`${baseUrl}/api/sessions/credentials/ai-classify`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync: true, force: false }),
    });
    const hlAfterUpgrade = (await (
      await fetch(`${baseUrl}/api/sessions/highlights?node_id=${encodeURIComponent(credNode.id)}`, { headers: authHeaders })
    ).json()) as { credentials: Array<{ secret: string; ai_tag?: { tier: string } }> };
    assert.equal(
      hlAfterUpgrade.credentials.find((c) => c.secret === unverifiedSecret)?.ai_tag?.tier,
      'invalid',
      'Incremental classify should re-evaluate unverified item once new session verdict arrives',
    );
  } finally {
    nodeProxies.closeAll();
    tunnels.closeAll();
    server.close();
    server.closeAllConnections?.();
    mockShodan.close();
    mockShodan.closeAllConnections?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
