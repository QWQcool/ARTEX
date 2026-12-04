import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { FleetDB } from '../db.js';
import { hydrateLazyActivityDetails } from '../deployer.js';
import {
  NodeProxyManager,
  renderSsoBootstrapHtml,
  sanitizeNextPath,
  stripFramingHeaders,
} from '../node-proxy.js';
import {
  extractCredentialsAndKeys,
  extractImportantHighlights,
  renderCredentialsExport,
} from '../phase3.js';
import { parseArtexHealthJson } from '../preflight.js';
import type { ArchivedActivityRecord, SessionIndexRecord } from '../types.js';

function makeSession(overrides: Partial<SessionIndexRecord> = {}): SessionIndexRecord {
  return {
    node_id: 'node-1',
    task_id: '10',
    node_name: 'hk-node-1',
    task_name: 'target.example.com',
    task_status: 'running',
    goal_preview: '全量评估目标站点',
    main_session_count: 1,
    current_main_seg: 1,
    worker_count: 2,
    active_worker_count: 1,
    failed_worker_count: 0,
    input_tokens: 1000,
    output_tokens: 500,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    last_activity_seq: 12,
    last_activity_ts: '2026-12-04T05:00:00Z',
    last_activity_summary: '阶段汇总',
    last_worker: 'mainagent',
    has_pending_intercept: false,
    archived_count: 5,
    credentials: [],
    milestones: [],
    collected_at: '2026-12-04T05:01:00Z',
    error: '',
    ...overrides,
  };
}

function makeActivity(overrides: Partial<ArchivedActivityRecord> = {}): ArchivedActivityRecord {
  return {
    node_id: 'node-1',
    task_id: '10',
    seq: 1,
    node_name: 'hk-node-1',
    session_key: 'main',
    intent_id: '',
    worker: 'mainagent',
    main_seg: 1,
    ts: '2026-12-04T05:00:00Z',
    kind: 'text',
    tool: '',
    is_error: false,
    summary: '',
    detail: '',
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    raw_json: '{}',
    archived_at: '2026-12-04T05:01:00Z',
    ...overrides,
  };
}

test('sanitizeNextPath, stripFramingHeaders, and renderSsoBootstrapHtml enforce safe framing & bootstrap', () => {
  assert.equal(sanitizeNextPath('/function/tasks/?id=1'), '/function/tasks/?id=1');
  assert.equal(sanitizeNextPath('//evil.com/steal'), '/');
  assert.equal(sanitizeNextPath('https://evil.com'), '/');
  assert.equal(sanitizeNextPath(''), '/');

  const mixed = stripFramingHeaders({
    'x-frame-options': 'SAMEORIGIN',
    'content-security-policy': "default-src 'self'; frame-ancestors 'self'; script-src 'self'",
    connection: 'keep-alive',
    'transfer-encoding': 'chunked',
    'x-custom': 'preserved',
  });
  assert.equal(mixed['x-frame-options'], undefined);
  assert.equal(mixed['connection'], undefined);
  assert.equal(mixed['transfer-encoding'], undefined);
  assert.equal(mixed['x-custom'], 'preserved');
  assert.equal(mixed['content-security-policy'], "default-src 'self'; script-src 'self'");

  const soleCsp = stripFramingHeaders({
    'Content-Security-Policy': "frame-ancestors 'self'",
  });
  assert.equal(soleCsp['content-security-policy'], undefined);

  const html = renderSsoBootstrapHtml('jwt</script>tok', '/function/tasks/?id=9');
  assert.ok(!html.includes('</script>tok'));
  assert.ok(html.includes('\\u003c/script>tok'));
  assert.ok(html.includes('localStorage.setItem("artex_token", token)'));
  assert.ok(html.includes('/function/tasks/?id=9'));
});

test('NodeProxyManager proxies HTTP responses without framing headers and enforces single-use SSO tickets', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'X-Frame-Options': 'SAMEORIGIN',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'self'",
    });
    res.end(JSON.stringify({ ok: true, path: req.url || '/' }));
  });

  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upAddr = upstream.address();
  assert.ok(upAddr && typeof upAddr !== 'string');
  const upstreamUrl = `http://127.0.0.1:${upAddr.port}`;

  const manager = new NodeProxyManager('127.0.0.1');
  try {
    const p1 = await manager.ensureProxy('node-1', upstreamUrl);
    assert.ok(p1.port > 0);
    const p2 = await manager.ensureProxy('node-1', upstreamUrl);
    assert.equal(p2.port, p1.port);

    const ticket = manager.issueSsoTicket(
      'node-1',
      'jwt-test-token',
      '/function/tasks/detail/?id=7&tab=sessions',
    );

    const ssoFirst = await fetch(`http://127.0.0.1:${p1.port}/__fleet_sso?ticket=${encodeURIComponent(ticket)}`);
    assert.equal(ssoFirst.status, 200);
    assert.equal(ssoFirst.headers.get('cache-control'), 'no-store');
    const ssoBody = await ssoFirst.text();
    assert.ok(ssoBody.includes('jwt-test-token'));
    assert.ok(ssoBody.includes('/function/tasks/detail/?id=7&tab=sessions'));

    const ssoReplay = await fetch(`http://127.0.0.1:${p1.port}/__fleet_sso?ticket=${encodeURIComponent(ticket)}`);
    assert.equal(ssoReplay.status, 410);

    const proxied = await fetch(`http://127.0.0.1:${p1.port}/api/health`);
    assert.equal(proxied.status, 200);
    assert.equal(proxied.headers.get('x-frame-options'), null);
    const csp = proxied.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("default-src 'self'"));
    assert.ok(!csp.toLowerCase().includes('frame-ancestors'));
    const json = (await proxied.json()) as { ok: boolean; path: string };
    assert.deepEqual(json, { ok: true, path: '/api/health' });
  } finally {
    manager.closeAll();
    upstream.close();
    upstream.closeAllConnections?.();
  }
});

test('extractImportantHighlights, extractCredentialsAndKeys, and renderCredentialsExport aggregate intel accurately', () => {
  const s1 = makeSession({
    node_id: 'node-1',
    node_name: 'hk-1',
    task_id: '11',
    task_name: 'API Target',
    credentials: [
      { domain: 'admin.example.com', username: 'ops', password: 'pw, "special"', source: 'panel', note: '后台管理员' },
    ],
  });
  const s2 = makeSession({
    node_id: 'node-2',
    node_name: 'jp-2',
    task_id: '22',
    task_name: 'Backup Target',
  });

  const mdTable = [
    '### 本轮战果与 Key 汇总清单',
    '',
    '| 服务 | 凭据 / Key | 状态 |',
    '| --- | --- | --- |',
    '| Anthropic | sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 | 已验证 |',
    '| Anthropic2 | sk-ant-api03-ZYXWVUTSRQPONMLKJIHGFEDCBA654321 | 已验证 |',
  ].join('\n');

  const activities: ArchivedActivityRecord[] = [
    makeActivity({ seq: 1, session_key: 'worker-1', kind: 'text', detail: 'worker chatter with table | a | b |\n| --- | --- | should be ignored' }),
    makeActivity({ seq: 2, session_key: 'main', kind: 'text', detail: 'short note' }),
    makeActivity({ seq: 3, session_key: 'main', kind: 'text', detail: mdTable, summary: '战果汇总' }),
    makeActivity({
      seq: 4,
      session_key: 'main',
      kind: 'result',
      detail: '发现高危 SQL 注入与未授权访问漏洞，同时存在 Groq Key gsk_AbCdEfGhIjKlMnOpQrStUvWxYz 和占位符 sk-xxxxxxxxxxxxxxxxxxxxxxxxxx 以及 GitHub Token ghp_1234567890abcdef1234567890abcdef',
    }),
    makeActivity({
      node_id: 'node-2',
      node_name: 'jp-2',
      task_id: '22',
      seq: 5,
      session_key: 'tool',
      kind: 'tool_result',
      worker: 'worker-2',
      summary: 'leaked env',
      detail: 'ANTHROPIC_API_KEY=sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 OPENAI=sk-proj-1234567890abcdefghij AWS=AKIA9876543210ABCDEF DUMMY=AKIAIOSFODNN7EXAMPLE',
    }),
  ];

  const metaMap = new Map<string, SessionIndexRecord>([
    [`${s1.node_id}:${s1.task_id}`, s1],
    [`${s2.node_id}:${s2.task_id}`, s2],
  ]);

  const highlights = extractImportantHighlights(activities, metaMap);
  assert.equal(highlights.length, 2);
  assert.equal(highlights[0].has_table, true);
  assert.ok(highlights[0].tags.includes('表格成果'));
  assert.ok(highlights[0].tags.includes('凭据/Key'));
  assert.ok(highlights[0].tags.includes('阶段汇总'));
  assert.ok(highlights[1].tags.includes('漏洞/权限'));

  const creds = extractCredentialsAndKeys([s1, s2], activities);
  assert.equal(creds.length, 7);

  const ant1 = creds.find((c) => c.secret === 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456');
  const ant2 = creds.find((c) => c.secret === 'sk-ant-api03-ZYXWVUTSRQPONMLKJIHGFEDCBA654321');
  assert.ok(ant1 && ant2);
  assert.notEqual(ant1.id, ant2.id);
  assert.equal(ant1.sources.length, 2);

  assert.ok(!creds.some((c) => c.secret.includes('sk-xxxxxxxx')));
  assert.ok(creds.some((c) => c.kind === 'openai_key'));
  assert.ok(creds.some((c) => c.kind === 'groq_key'));
  assert.ok(creds.some((c) => c.kind === 'github_token'));
  assert.ok(creds.some((c) => c.kind === 'aws_ak'));

  const csv = renderCredentialsExport(creds, 'csv');
  assert.ok(csv.startsWith('source,kind,label,domain,username,secret,sources,note\n'));
  assert.ok(csv.includes('"pw, ""special"""'));

  const md = renderCredentialsExport(creds, 'md');
  assert.ok(md.includes('# ARTEX 集群提取凭据与 Key 汇总'));
  assert.ok(md.includes('admin.example.com'));

  const parsedJson = JSON.parse(renderCredentialsExport(creds, 'json')) as {
    count: number;
    credentials: Array<{ id: string }>;
  };
  assert.equal(parsedJson.count, creds.length);
  assert.equal(parsedJson.credentials.length, creds.length);
});

test('FleetDB migrates Round 2 task_templates & session_index columns and filters recent intel activities', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p5-test-'));
  const dbPath = path.join(dir, 'fleet.db');

  // Seed legacy tables without llm_template_ids_json / credentials_json / milestones_json
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE task_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL DEFAULT '',
      name_template TEXT NOT NULL DEFAULT '{target}',
      description TEXT NOT NULL DEFAULT '',
      goal TEXT NOT NULL DEFAULT '',
      intercept_rules_json TEXT NOT NULL DEFAULT '[]',
      credentials_json TEXT NOT NULL DEFAULT '[]',
      linked_task_hint TEXT NOT NULL DEFAULT '',
      scope_mode TEXT NOT NULL DEFAULT 'auto',
      timeout_seconds INTEGER NOT NULL DEFAULT 3600,
      target_gate INTEGER NOT NULL DEFAULT 1,
      seed_first_intent INTEGER NOT NULL DEFAULT 0,
      llm_rotate INTEGER NOT NULL DEFAULT 0,
      coverage_enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE session_index (
      node_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      node_name TEXT NOT NULL DEFAULT '',
      task_name TEXT NOT NULL DEFAULT '',
      task_status TEXT NOT NULL DEFAULT '',
      goal_preview TEXT NOT NULL DEFAULT '',
      main_session_count INTEGER NOT NULL DEFAULT 0,
      current_main_seg INTEGER NOT NULL DEFAULT 0,
      worker_count INTEGER NOT NULL DEFAULT 0,
      active_worker_count INTEGER NOT NULL DEFAULT 0,
      failed_worker_count INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      last_activity_seq INTEGER NOT NULL DEFAULT 0,
      last_activity_ts TEXT NOT NULL DEFAULT '',
      last_activity_summary TEXT NOT NULL DEFAULT '',
      last_worker TEXT NOT NULL DEFAULT '',
      has_pending_intercept INTEGER NOT NULL DEFAULT 0,
      archived_count INTEGER NOT NULL DEFAULT 0,
      collected_at TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (node_id, task_id)
    );
  `);
  legacy.close();

  const db = new FleetDB(dbPath, crypto.randomBytes(32));
  try {
    const node = db.createNode({ name: 'node-r2', host: '10.0.1.10' });

    const tpl = db.createTaskTemplate({
      name: 'Multi-LLM 审计模板',
      description: 'audit {target}',
      goal: '对 {target} 进行多模型协作渗透测试，验证认证绕过、注入漏洞并沉淀完整证据与凭据。',
      llm_template_ids: ['llm-1', 'llm-2'],
    });
    const fetchedTpl = db.getTaskTemplate(tpl.id);
    assert.deepEqual(fetchedTpl?.llm_template_ids, ['llm-1', 'llm-2']);

    const credsPayload = [{ domain: 'app.test', username: 'alice', password: 'pw1', source: 'web' }];
    const milestonePayload = [{ id: 'm1', title: '拿到管理员会话' }];
    db.upsertSessionIndex(
      makeSession({
        node_id: node.id,
        node_name: node.name,
        task_id: '99',
        credentials: credsPayload,
        milestones: milestonePayload,
      }),
    );
    const sessions = db.listSessionIndex({ nodeId: node.id });
    assert.equal(sessions.length, 1);
    assert.deepEqual(sessions[0].credentials, credsPayload);
    assert.deepEqual(sessions[0].milestones, milestonePayload);

    db.upsertArchivedActivities([
      makeActivity({ node_id: node.id, node_name: node.name, task_id: '99', seq: 1, kind: 'tool_call', detail: 'bash ls' }),
      makeActivity({ node_id: node.id, node_name: node.name, task_id: '99', seq: 2, kind: 'text', detail: '发现目标接口存在认证绕过' }),
      makeActivity({ node_id: node.id, node_name: node.name, task_id: '99', seq: 3, kind: 'tool_result', detail: 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ999999' }),
      makeActivity({ node_id: node.id, node_name: node.name, task_id: '99', seq: 4, kind: 'result', detail: '任务阶段总结完毕' }),
    ]);

    const intel = db.listRecentActivitiesForIntel({ nodeId: node.id, limit: 50 });
    assert.equal(intel.length, 3);
    assert.ok(intel.every((a) => a.kind !== 'tool_call'));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseArtexHealthJson parses native ARTEX health payloads safely', () => {
  assert.deepEqual(parseArtexHealthJson('{"ok":true,"service":"artex","version":"0.3.15"}'), {
    ok: true,
    version: '0.3.15',
  });
  assert.deepEqual(parseArtexHealthJson('{"ok":true,"service":"other","version":"1.0"}'), {
    ok: false,
    version: '',
  });
  assert.deepEqual(parseArtexHealthJson(''), { ok: false, version: '' });
  assert.deepEqual(parseArtexHealthJson('not-json'), { ok: false, version: '' });
});

test('getArchivedDetailsMap and hydrateLazyActivityDetails backfill lazy empty details cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p5-detail-'));
  const db = new FleetDB(path.join(dir, 'fleet.db'), crypto.randomBytes(32));
  try {
    const node = db.createNode({ name: 'node-detail', host: '10.0.2.5' });

    // Seed lazy rows with empty detail plus one pre-hydrated row
    db.upsertArchivedActivities([
      makeActivity({ node_id: node.id, node_name: node.name, task_id: '7', seq: 10, kind: 'result', detail: '' }),
      makeActivity({ node_id: node.id, node_name: node.name, task_id: '7', seq: 11, kind: 'result', detail: 'already cached table' }),
      makeActivity({ node_id: node.id, node_name: node.name, task_id: '7', seq: 12, kind: 'tool_result', detail: '' }),
    ]);

    const existing = db.getArchivedDetailsMap(node.id, '7', [10, 11, 12, 999]);
    assert.equal(existing.has(10), true);
    assert.equal(existing.get(10), '');
    assert.equal(existing.get(11), 'already cached table');
    assert.equal(existing.has(999), false);

    const fetchedSeqs: number[] = [];
    const hydrated = await hydrateLazyActivityDetails(
      {
        async getActivityDetail(_n, _t, seq) {
          fetchedSeqs.push(seq);
          return `full-detail-${seq}`;
        },
      },
      node,
      '7',
      [
        { seq: 10, kind: 'result', detail: '' },
        { seq: 11, kind: 'result', detail: '' },
        { seq: 12, kind: 'tool_result', detail: '' },
      ],
      existing,
      { maxText: 5, maxToolResult: 5 },
    );

    assert.deepEqual(fetchedSeqs.sort((a, b) => a - b), [10, 12]);
    assert.equal(hydrated.get(10), 'full-detail-10');
    assert.equal(hydrated.get(11), 'already cached table');
    assert.equal(hydrated.get(12), 'full-detail-12');

    // Backfill seq 10 & verify later empty upsert preserves non-empty detail
    db.upsertArchivedActivities([
      makeActivity({ node_id: node.id, node_name: node.name, task_id: '7', seq: 10, kind: 'result', detail: 'full-detail-10' }),
    ]);
    db.upsertArchivedActivities([
      makeActivity({ node_id: node.id, node_name: node.name, task_id: '7', seq: 10, kind: 'result', detail: '' }),
    ]);
    const after = db.getArchivedDetailsMap(node.id, '7', [10, 11]);
    assert.equal(after.get(10), 'full-detail-10');
    assert.equal(after.get(11), 'already cached table');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
