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
import { NodeProxyManager } from '../node-proxy.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';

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

test('Per-task session isolation: main:<seg>, audit channel, archive isolation, and task-scoped highlights/credentials', async () => {
  const seenUrls: string[] = [];
  const taskActivities: Record<string, Array<Record<string, unknown>>> = {
    '10': [
      { seq: 100, worker: 'mainagent', kind: 'text', summary: 'Original segment' },
      {
        seq: 101,
        ts: '2026-12-05T00:01:00Z',
        worker: 'mainagent',
        main_seg: 1,
        kind: 'text',
        summary: 'Task 10 Segment 1 Summary',
        detail:
          '## Task 10 Seg 1 Findings\nValidated auth bypass endpoint /admin/export\n| Endpoint | Status |\n| --- | --- |\n| /admin/export | 200 |\n',
      },
      {
        seq: 102,
        ts: '2026-12-05T00:02:00Z',
        worker: 'mainagent',
        main_seg: 1,
        kind: 'llm_switch',
        summary: 'Switched mainagent profile to claude-sonnet-4-5',
        detail: '{"from":1,"to":2}',
      },
      {
        seq: 103,
        ts: '2026-12-05T01:00:00Z',
        worker: 'mainagent',
        main_seg: 2,
        kind: 'result',
        summary: 'Task 10 Segment 2 Final Conclusion',
        detail:
          'Task 10 segment 2 conclusion reached without reading segment 1 context. Token gsk_Task10OnlySecretTokenValue987654321 verified.',
      },
      {
        seq: 104,
        ts: '2026-12-05T01:05:00Z',
        worker: 'planner',
        kind: 'text',
        summary: 'Planner breakdown for Task 10',
        detail: 'Planner step output',
      },
      {
        seq: 105,
        ts: '2026-12-05T01:10:00Z',
        worker: 'work#w1',
        intent_id: 'w1',
        kind: 'llm_failover',
        summary: 'Worker w1 transient 429 failover to backup profile',
        detail: '{"worker":"work#w1","reason":"429"}',
      },
      {
        seq: 106,
        ts: '2026-12-05T01:12:00Z',
        worker: 'work#w1',
        intent_id: 'w1',
        kind: 'intercept_request',
        summary: 'Awaiting operator approval for lateral command',
        detail: '{"tool":"bash"}',
      },
    ],
    '20': [
      {
        seq: 201,
        ts: '2026-12-05T02:00:00Z',
        worker: 'mainagent',
        main_seg: 1,
        kind: 'text',
        summary: 'Task 20 Exclusive Findings',
        detail:
          '## Task 20 Exclusive Vuln Summary\nFound internal key sk-ant-api03-TASKTWENTYONLYSECRETKEY9999999 in environment dump.',
      },
    ],
  };

  const mockArtex = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    seenUrls.push(`${req.method} ${reqUrl}`);
    const parsed = new URL(reqUrl, 'http://127.0.0.1');
    const pathname = parsed.pathname;

    if (pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'jwt-p11-session-test' }));
      return;
    }
    if (pathname === '/api/tasks') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tasks: [
            { id: 10, name: 'Task 10 Alpha', status: 'running', goal: 'Test Task 10' },
            { id: 20, name: 'Task 20 Beta', status: 'completed', goal: 'Test Task 20' },
          ],
        }),
      );
      return;
    }
    if (pathname === '/api/intercepts') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ intercepts: [] }));
      return;
    }
    if (pathname === '/api/exploration/main-sessions') {
      const taskId = parsed.searchParams.get('task') || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (taskId === '10') {
        res.end(
          JSON.stringify({
            sessions: [
              { seq: 2, created_at: '2026-12-05T01:00:00Z' },
              { seq: 1, created_at: '2026-12-05T00:00:00Z' },
              { seq: 0, created_at: '' },
            ],
            current: 2,
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            sessions: [{ seq: 1, created_at: '2026-12-05T02:00:00Z' }],
            current: 1,
          }),
        );
      }
      return;
    }
    if (pathname === '/api/exploration/intents') {
      const taskId = parsed.searchParams.get('task') || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          items: taskId === '10' ? [{ id: 'w1', target: '10.0.0.10', title: 'worker-w1', status: 'done' }] : [],
          has_more: false,
        }),
      );
      return;
    }
    if (pathname === '/api/exploration/tokens') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ total: { input_tokens: 1200, output_tokens: 340 } }));
      return;
    }
    if (pathname.endsWith('/credentials')) {
      const taskId = pathname.split('/')[3];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          credentials:
            taskId === '10'
              ? [{ domain: 'task10.internal', username: 'alice10', password: 'pw-task-10-only', source: 'web' }]
              : [{ domain: 'task20.internal', username: 'bob20', password: 'pw-task-20-only', source: 'web' }],
        }),
      );
      return;
    }
    if (pathname === '/api/exploration/nodes') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: [] }));
      return;
    }
    if (pathname === '/api/exploration/activity/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`id: 801\ndata: {"seq":801,"since":${parsed.searchParams.get('since')}}\n\n`);
      return;
    }
    if (pathname === '/api/exploration/activity') {
      const taskId = parsed.searchParams.get('task') || '';
      const since = Number(parsed.searchParams.get('since'));
      const all = (taskActivities[taskId] || []).filter((a) => Number(a.seq) > since).slice(0, 500);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          items: all,
          cursor: all[all.length - 1]?.seq ?? 0,
        }),
      );
      return;
    }
    if (pathname === '/api/exploration/activity/history') {
      const taskId = parsed.searchParams.get('task') || '';
      const session = parsed.searchParams.get('session') || 'main';
      const all = taskActivities[taskId] || [];
      let items: Array<Record<string, unknown>> = [];
      if (session === 'main') {
        items = all.filter((a) => a.worker === 'mainagent' && a.main_seg === (taskId === '10' ? 2 : 1));
      } else if (session.startsWith('main:')) {
        const seg = Number(session.slice('main:'.length));
        items = all.filter((a) => String(a.worker || '') === 'mainagent' && Number(a.main_seg || 0) === seg);
      } else if (session === 'plan') {
        items = all.filter((a) => String(a.worker || '') === 'planner');
      } else if (session.startsWith('intent:')) {
        const iid = session.slice('intent:'.length);
        items = all.filter((a) => String(a.intent_id || '') === iid);
      }
      const seqs = items.map((i) => Number(i.seq || 0));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          items,
          snapshot_cursor: seqs[seqs.length - 1] ?? 0,
          earliest_cursor: seqs[0] ?? 0,
          has_more: false,
        }),
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Unhandled ${reqUrl}` }));
  });

  await new Promise<void>((resolve) => mockArtex.listen(0, '127.0.0.1', resolve));
  const addr = mockArtex.address();
  assert.ok(addr && typeof addr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p11-sessions-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-p11-s').digest('hex');
  const nodeProxies = new NodeProxyManager('127.0.0.1', proxySecret);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const app = createApiApp({ config, db, masterKey, tunnels, nodeProxies, artexClient, orchestrator });

  const fleetServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => fleetServer.once('listening', resolve));
  const fleetAddr = fleetServer.address();
  assert.ok(fleetAddr && typeof fleetAddr !== 'string');
  const fleetBase = `http://127.0.0.1:${fleetAddr.port}`;
  config.port = fleetAddr.port;

  try {
    const node = db.createNode({
      name: 'p11-session-node',
      host: '127.0.0.1',
      ssh_port: 2221,
      ssh_user: 'root',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${addr.port}`,
      artex_password: 'test-pass-123',
    });
    db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true });

    // 1. Live main:1 and main:2 segment isolation
    const seg1Res = await fetch(
      `${fleetBase}/api/nodes/${node.id}/tasks/10/sessions/history?session=${encodeURIComponent('main:1')}&source=live`,
    );
    assert.equal(seg1Res.status, 200);
    const seg1Json = (await seg1Res.json()) as { source: string; items: Array<{ seq: number; main_seg?: number }> };
    assert.equal(seg1Json.source, 'live');
    assert.deepEqual(
      seg1Json.items.map((i) => i.seq),
      [101, 102],
    );
    assert.ok(seenUrls.some((u) => u.includes('/api/exploration/activity/history?task=10&session=main%3A1')));

    const seg2Res = await fetch(
      `${fleetBase}/api/nodes/${node.id}/tasks/10/sessions/history?session=${encodeURIComponent('main:2')}&source=live`,
    );
    assert.equal(seg2Res.status, 200);
    const seg2Json = (await seg2Res.json()) as { source: string; items: Array<{ seq: number; main_seg?: number }> };
    assert.deepEqual(
      seg2Json.items.map((i) => i.seq),
      [103],
    );

    // 2. Live audit channel captures llm_switch, llm_failover, intercept_request across all workers
    const auditLiveRes = await fetch(
      `${fleetBase}/api/nodes/${node.id}/tasks/10/sessions/history?session=audit&source=live`,
    );
    assert.equal(auditLiveRes.status, 200);
    const auditLiveJson = (await auditLiveRes.json()) as {
      source: string;
      items: Array<{ seq: number; kind: string; worker: string }>;
    };
    assert.equal(auditLiveJson.source, 'live');
    assert.deepEqual(
      auditLiveJson.items.map((i) => i.seq),
      [102, 105, 106],
    );
    assert.ok(auditLiveJson.items.some((i) => i.worker === 'work#w1' && i.kind === 'llm_failover'));

    taskActivities['30'] = Array.from({ length: 505 }, (_, i) => ({
      seq: i + 1, worker: 'planner', kind: [1, 501, 504].includes(i + 1) ? 'llm_switch' : 'text',
    }));
    const auditUrl = `${fleetBase}/api/nodes/${node.id}/tasks/30/sessions/history?session=audit&limit=2`;
    const tail = await (await fetch(auditUrl)).json() as {
      items: Array<{ seq: number }>; snapshot_cursor: number; has_more: boolean;
    };
    assert.deepEqual(tail.items.map((a) => a.seq), [501, 504]);
    assert.equal(tail.snapshot_cursor, 505);
    assert.equal(tail.has_more, true);
    const older = await (await fetch(auditUrl + '&before=501')).json() as { items: Array<{ seq: number }> };
    assert.deepEqual(older.items.map((a) => a.seq), [1]);
    const stream = await fetch(`${fleetBase}/api/nodes/${node.id}/tasks/10/sessions/stream?since=100`, {
      headers: { 'Last-Event-ID': '800' },
    });
    assert.equal(stream.headers.get('x-accel-buffering'), 'no');
    assert.match(await stream.text(), /"since":800/);

    // 3. Archive task 10 & task 20 (including all main:<seq> segments & workers)
    const archRes = await fetch(`${fleetBase}/api/sessions/archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targets: [
          { node_id: node.id, task_id: '10', include_workers: true },
          { node_id: node.id, task_id: '20', include_workers: false },
        ],
      }),
    });
    assert.equal(archRes.status, 200);
    const archJson = (await archRes.json()) as {
      results: Array<{ task_id: string; archived_new: number; error?: string }>;
    };
    assert.equal(archJson.results.length, 2);
    const arch10 = archJson.results.find((r) => r.task_id === '10');
    const arch20 = archJson.results.find((r) => r.task_id === '20');
    assert.equal(arch10?.archived_new, 7);
    assert.deepEqual(db.archivedMainSegments(node.id, '10'), [2, 1, 0]);
    const original = await fetch(`${fleetBase}/api/nodes/${node.id}/tasks/10/sessions/history?session=main:0&source=archive`);
    const originalPage = await original.json() as { items: Array<{ seq: number; main_seg: number }> };
    assert.deepEqual(originalPage.items.map((a) => [a.seq, a.main_seg]), [[100, 0]]);
    const current = await fetch(`${fleetBase}/api/nodes/${node.id}/tasks/10/sessions/history?session=main&source=archive`);
    assert.deepEqual(((await current.json()) as { items: Array<{ seq: number }> }).items.map((a) => a.seq), [103]);
    assert.equal(arch20?.archived_new, 1);

    // 4. Query archived main:1, main:2, and audit separately
    const archSeg1 = await fetch(
      `${fleetBase}/api/nodes/${node.id}/tasks/10/sessions/history?session=${encodeURIComponent('main:1')}&source=archive`,
    );
    const archSeg1Json = (await archSeg1.json()) as { source: string; items: Array<{ seq: number }> };
    assert.equal(archSeg1Json.source, 'archive');
    assert.deepEqual(
      archSeg1Json.items.map((i) => i.seq),
      [101, 102],
    );

    const archSeg2 = await fetch(
      `${fleetBase}/api/nodes/${node.id}/tasks/10/sessions/history?session=${encodeURIComponent('main:2')}&source=archive`,
    );
    const archSeg2Json = (await archSeg2.json()) as { source: string; items: Array<{ seq: number }> };
    assert.deepEqual(
      archSeg2Json.items.map((i) => i.seq),
      [103],
    );

    const archAudit = await fetch(
      `${fleetBase}/api/nodes/${node.id}/tasks/10/sessions/history?session=audit&source=archive`,
    );
    const archAuditJson = (await archAudit.json()) as {
      source: string;
      items: Array<{ seq: number; kind: string }>;
    };
    assert.deepEqual(
      archAuditJson.items.map((i) => i.seq),
      [102, 105, 106],
    );

    // 5. Collect session index and verify task_id filtering on highlights & credentials export
    const colRes = await fetch(`${fleetBase}/api/sessions/collect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ node_ids: [node.id] }),
    });
    assert.equal(colRes.status, 200);

    const hlTask10Res = await fetch(
      `${fleetBase}/api/sessions/highlights?node_id=${encodeURIComponent(node.id)}&task_id=10`,
    );
    assert.equal(hlTask10Res.status, 200);
    const hlTask10Json = (await hlTask10Res.json()) as {
      highlights: Array<{ task_id: string; seq: number; title: string }>;
      credentials: Array<{ username?: string; secret: string; sources: Array<{ task_id: string }> }>;
      totals: { sessions: number; highlights: number; credentials: number };
    };
    assert.equal(hlTask10Json.totals.sessions, 1);
    assert.ok(hlTask10Json.highlights.length >= 2);
    assert.ok(hlTask10Json.highlights.every((h) => h.task_id === '10'));
    assert.ok(!hlTask10Json.highlights.some((h) => h.title.includes('Task 20')));

    // Task 10 credentials export must contain ZERO secrets from Task 20
    const credExportRes = await fetch(
      `${fleetBase}/api/sessions/credentials/export?node_id=${encodeURIComponent(node.id)}&task_id=10&format=json`,
    );
    assert.equal(credExportRes.status, 200);
    const credExportText = await credExportRes.text();
    const credExportJson = JSON.parse(credExportText) as {
      credentials: Array<{ username: string; secret: string; sources: Array<{ task_id: string }> }>;
    };
    assert.ok(credExportJson.credentials.some((c) => c.username === 'alice10'));
    assert.ok(credExportJson.credentials.some((c) => c.secret === 'gsk_Task10OnlySecretTokenValue987654321'));
    assert.ok(!credExportText.includes('bob20'));
    assert.ok(!credExportText.includes('TASKTWENTYONLYSECRETKEY'));
    for (const route of ['highlights', 'credentials/export', 'archive/search']) {
      assert.equal((await fetch(`${fleetBase}/api/sessions/${route}?task_id=10&task_id=20`)).status, 400);
    }
    db.updateNode(node.id, { name: '节点一' });
    const download = await fetch(`${fleetBase}/api/sessions/archive/export?node_id=${node.id}&task_id=10`);
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-disposition') || '', /filename\*=UTF-8''/i);
    assert.ok(!(await download.text()).includes('Task 20'));
  } finally {
    nodeProxies.closeAll();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => fleetServer.close(() => r()));
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Per-task LLM isolation, hot-switch with auto-sync template, IDOR-safe raw records, and cluster batch hot-switch', async () => {
  interface MockProfile {
    id: number;
    name: string;
    format: string;
    base_url: string;
    model: string;
    is_default: boolean;
    priority: number;
  }
  let nextProfileId = 3;
  const profiles: MockProfile[] = [
    {
      id: 1,
      name: 'pool-deepseek',
      format: 'openai',
      base_url: 'https://api.example.com/v1',
      model: 'deepseek-chat',
      is_default: true,
      priority: 10,
    },
    {
      id: 2,
      name: 'task-claude',
      format: 'anthropic',
      base_url: 'https://anthropic.example.com',
      model: 'claude-sonnet-4-5',
      is_default: false,
      priority: 20,
    },
  ];
  const tasksMap: Record<string, Record<string, unknown>> = {
    '10': {
      id: 10,
      name: 'Task 10 Isolated',
      description: 'Task 10',
      status: 'running',
      llm_profile_ids: [1],
      active_llm_profile_id: 1,
      llm_rotate: false,
      llm_failover_state: 'idle',
      llm_failover_reason: '',
      tokens: { input_tokens: 4500, output_tokens: 900, cache_read_tokens: 1200 },
    },
    '20': {
      id: 20,
      name: 'Task 20 Baseline',
      description: 'Task 20',
      status: 'running',
      llm_profile_ids: [1],
      active_llm_profile_id: 1,
      llm_rotate: false,
      llm_failover_state: 'idle',
      llm_failover_reason: '',
      tokens: { input_tokens: 2100, output_tokens: 400, cache_read_tokens: 0 },
    },
  };
  let llmRecords: Array<Record<string, unknown>> = [
    {
      id: 901,
      task_id: '10',
      session: 'planner',
      iteration: 3,
      model: 'claude-sonnet-4-5',
      format: 'anthropic',
      input_tokens: 1800,
      output_tokens: 320,
      cache_read_tokens: 500,
      latency_ms: 910,
      stop_reason: 'end_turn',
      request: '{"messages":[{"role":"user","content":"Analyze Task 10"}]}',
      response: '{"content":[{"type":"text","text":"Task 10 response only"}]}',
      created_at: '2026-12-05T03:00:00Z',
    },
    {
      id: 902,
      task_id: '20',
      session: 'mainagent',
      iteration: 1,
      model: 'deepseek-chat',
      format: 'openai',
      input_tokens: 900,
      output_tokens: 150,
      latency_ms: 420,
      stop_reason: 'stop',
      request: '{"messages":[{"role":"user","content":"Analyze Task 20"}]}',
      response: '{"choices":[]}',
      created_at: '2026-12-05T03:05:00Z',
    },
  ];
  let lastRecordsQuery = '';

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
      res.end(JSON.stringify({ token: 'jwt-p11-llm-test' }));
      return;
    }
    if (pathname === '/api/llm/profiles' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ profiles }));
      return;
    }
    if (pathname === '/api/llm/profiles' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const id = body.id ? Number(body.id) : nextProfileId++;
      const existingIdx = profiles.findIndex((p) => p.id === id || p.name === String(body.name || ''));
      const saved: MockProfile = {
        id: existingIdx >= 0 ? profiles[existingIdx].id : id,
        name: String(body.name || ''),
        format: String(body.format || 'openai'),
        base_url: String(body.base_url || ''),
        model: String(body.model || ''),
        is_default: Boolean(body.is_default),
        priority: Number(body.priority || 0),
      };
      if (existingIdx >= 0) profiles[existingIdx] = saved;
      else profiles.push(saved);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, profile: saved }));
      return;
    }
    if (pathname.startsWith('/api/tasks/') && pathname.endsWith('/llm') && req.method === 'PUT') {
      const taskId = pathname.split('/')[3];
      const task = tasksMap[taskId];
      if (!task) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'task not found' }));
        return;
      }
      const body = await readJsonBody(req);
      const ids = Array.isArray(body.llm_profile_ids)
        ? body.llm_profile_ids.map((x) => Number(x)).filter((n) => n > 0)
        : [];
      task.llm_profile_ids = ids;
      if (body.active_llm_profile_id !== undefined) {
        task.active_llm_profile_id = Number(body.active_llm_profile_id) || null;
      } else {
        task.active_llm_profile_id = ids[0] ?? null;
      }
      if (typeof body.llm_rotate === 'boolean') {
        task.llm_rotate = body.llm_rotate;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          llm_profile_ids: task.llm_profile_ids,
          active_llm_profile_id: task.active_llm_profile_id,
          llm_rotate: task.llm_rotate,
        }),
      );
      return;
    }
    if (pathname.startsWith('/api/tasks/') && req.method === 'GET') {
      const taskId = pathname.split('/')[3];
      const task = tasksMap[taskId];
      if (!task) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(task));
      return;
    }
    if (pathname === '/api/llm/records/by-model') {
      const taskId = parsed.searchParams.get('task') || '';
      const taskRecs = llmRecords.filter((r) => r.task_id === taskId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: taskRecs.map((r) => ({
            model: r.model,
            calls: 1,
            input_tokens: r.input_tokens,
            output_tokens: r.output_tokens,
            cache_read_tokens: r.cache_read_tokens || 0,
            cache_write_tokens: 0,
          })),
        }),
      );
      return;
    }
    if (pathname === '/api/llm/context/summary') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ enabled: true, by_worker_model: [], top_tasks: [] }));
      return;
    }
    if (pathname === '/api/llm/records' && req.method === 'GET') {
      lastRecordsQuery = parsed.search;
      const taskId = parsed.searchParams.get('task') || '';
      const sessionFilter = parsed.searchParams.get('session') || '';
      const modelFilter = (parsed.searchParams.get('model') || '').toLowerCase();
      if (modelFilter === 'mixed') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ records: [...llmRecords, { id: 999 }], total: 3 }));
        return;
      }
      const filtered = llmRecords.filter(
        (r) =>
          (!taskId || r.task_id === taskId) &&
          (!sessionFilter || r.session === sessionFilter) &&
          (!modelFilter || String(r.model || '').toLowerCase().includes(modelFilter)),
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ records: filtered, total: filtered.length }));
      return;
    }
    if (pathname === '/api/llm/records' && req.method === 'DELETE') {
      const taskId = parsed.searchParams.get('task') || '';
      const before = llmRecords.length;
      llmRecords = llmRecords.filter((r) => r.task_id !== taskId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: before - llmRecords.length }));
      return;
    }
    if (pathname.startsWith('/api/llm/records/') && req.method === 'GET') {
      const recId = Number(pathname.split('/')[4]);
      if (recId >= 910 && recId <= 914) {
        const owner = ['', undefined, null, ['10'], 10][recId - 910];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: recId, task_id: owner, raw_request: 'private-fixture' }));
        return;
      }
      const rec = llmRecords.find((r) => Number(r.id) === recId);
      if (!rec) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'record not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rec));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Unhandled ${reqUrl}` }));
  });

  await new Promise<void>((resolve) => mockArtex.listen(0, '127.0.0.1', resolve));
  const addr = mockArtex.address();
  assert.ok(addr && typeof addr !== 'string');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p11-llm-'));
  const config = createTestConfig(dir);
  const masterKey = crypto.randomBytes(32);
  const db = new FleetDB(path.join(dir, 'fleet.db'), masterKey);
  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-p11-l').digest('hex');
  const nodeProxies = new NodeProxyManager('127.0.0.1', proxySecret);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const app = createApiApp({ config, db, masterKey, tunnels, nodeProxies, artexClient, orchestrator });

  const fleetServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => fleetServer.once('listening', resolve));
  const fleetAddr = fleetServer.address();
  assert.ok(fleetAddr && typeof fleetAddr !== 'string');
  const fleetBase = `http://127.0.0.1:${fleetAddr.port}`;
  config.port = fleetAddr.port;

  try {
    const node = db.createNode({
      name: 'p11-llm-node',
      host: '127.0.0.1',
      ssh_port: 2222,
      ssh_user: 'root',
      access_mode: 'direct',
      artex_url: `http://127.0.0.1:${addr.port}`,
      artex_password: 'test-pass-123',
    });
    db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true });

    // 1. Inspect Task 10 initial LLM state
    const get10Res = await fetch(`${fleetBase}/api/nodes/${node.id}/tasks/10/llm`);
    assert.equal(get10Res.status, 200);
    const get10Json = (await get10Res.json()) as {
      llm_profile_ids: number[];
      active_llm_profile_id: number | null;
      available_profiles: Array<{ id: number; name: string }>;
      by_model: Array<{ model: string }>;
    };
    assert.deepEqual(get10Json.llm_profile_ids, [1]);
    assert.equal(get10Json.active_llm_profile_id, 1);
    assert.equal(get10Json.available_profiles.length, 2);
    assert.equal(get10Json.by_model[0]?.model, 'claude-sonnet-4-5');

    // 2. Hot-switch Task 10 ONLY to profile 2 + rotate=true; Task 20 must remain [1]
    const put10Res = await fetch(`${fleetBase}/api/nodes/${node.id}/tasks/10/llm`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        llm_profile_ids: [2],
        active_llm_profile_id: 2,
        llm_rotate: true,
      }),
    });
    assert.equal(put10Res.status, 200);
    const put10Json = (await put10Res.json()) as {
      llm_profile_ids: number[];
      active_llm_profile_id: number | null;
      llm_rotate: boolean;
    };
    assert.deepEqual(put10Json.llm_profile_ids, [2]);
    assert.equal(put10Json.active_llm_profile_id, 2);
    assert.equal(put10Json.llm_rotate, true);

    const get20Res = await fetch(`${fleetBase}/api/nodes/${node.id}/tasks/20/llm`);
    const get20Json = (await get20Res.json()) as {
      llm_profile_ids: number[];
      active_llm_profile_id: number | null;
      llm_rotate: boolean;
    };
    assert.deepEqual(get20Json.llm_profile_ids, [1]);
    assert.equal(get20Json.active_llm_profile_id, 1);
    assert.equal(get20Json.llm_rotate, false);

    // 3. Hot-switch via Fleet LLM Template ID with auto_sync_missing_llm=true
    const newTpl = db.createLLMTemplate({
      name: 'tpl-auto-gpt',
      format: 'openai',
      base_url: 'https://openrouter.example.com/v1',
      model: 'gpt-4o-mini',
      api_key: 'sk-test-auto-sync-key',
      priority: 30,
    });
    const syncPutRes = await fetch(`${fleetBase}/api/nodes/${node.id}/tasks/10/llm`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        llm_template_ids: [newTpl.id],
        auto_sync_missing_llm: true,
        llm_rotate: false,
      }),
    });
    assert.equal(syncPutRes.status, 200);
    const syncPutJson = (await syncPutRes.json()) as {
      llm_profile_ids: number[];
      available_profiles: Array<{ id: number; name: string }>;
    };
    assert.deepEqual(syncPutJson.llm_profile_ids, [3]);
    assert.ok(syncPutJson.available_profiles.some((p) => p.id === 3 && p.name === 'tpl-auto-gpt'));

    const updateUrl = `${fleetBase}/api/nodes/${node.id}/tasks/10/llm`;
    for (const payload of [{}, { llm_profile_ids: ['bad'] }, { llm_template_ids: ['missing'] }]) {
      const invalid = await fetch(updateUrl, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      assert.ok(!invalid.ok);
      assert.deepEqual(tasksMap['10'].llm_profile_ids, [3]);
    }
    const concurrentTpl = db.createLLMTemplate({
      name: 'concurrent', format: 'openai', model: 'example', base_url: 'https://example.test', api_key: 'test',
    });
    const resolved = await Promise.all([
      orchestrator.resolveRemoteLlmProfileIds(node, [newTpl.id, concurrentTpl.id], true),
      orchestrator.resolveRemoteLlmProfileIds(node, [concurrentTpl.id, newTpl.id], true),
    ]);
    assert.deepEqual(resolved, [[3, 4], [4, 3]]);
    assert.equal(nextProfileId, 5);

    // 4. Per-task raw LLM records listing, cross-task IDOR rejection (404), and task-scoped DELETE
    const listRecRes = await fetch(
      `${fleetBase}/api/nodes/${node.id}/tasks/10/llm-records?session=planner&model=claude`,
    );
    assert.equal(listRecRes.status, 200);
    const listRecJson = (await listRecRes.json()) as {
      task_id: string;
      records: Array<{ id: number; task_id: string }>;
      total: number;
    };
    assert.equal(listRecJson.task_id, '10');
    assert.equal(listRecJson.total, 1);
    assert.equal(listRecJson.records[0]?.id, 901);
    assert.ok(lastRecordsQuery.includes('task=10'));
    assert.ok(lastRecordsQuery.includes('session=planner'));
    assert.ok(lastRecordsQuery.includes('model=claude'));

    const okDetailRes = await fetch(`${fleetBase}/api/nodes/${node.id}/tasks/10/llm-records/901`);
    assert.equal(okDetailRes.status, 200);
    const okDetailJson = (await okDetailRes.json()) as { record: { id: number; request?: string } };
    assert.equal(okDetailJson.record.id, 901);
    assert.ok(okDetailJson.record.request?.includes('Analyze Task 10'));

    // Cross-task IDOR attempt: querying Task 20 record #902 under Task 10 route MUST return 404
    const idorRes = await fetch(`${fleetBase}/api/nodes/${node.id}/tasks/10/llm-records/902`);
    assert.equal(idorRes.status, 404);

    for (const id of [910, 911, 912, 913, 999]) {
      const denied = await fetch(`${updateUrl}-records/${id}`);
      assert.equal(denied.status, 404);
      assert.ok(!(await denied.text()).includes('private-fixture'));
    }
    assert.equal((await fetch(`${updateUrl}-records/914`)).status, 200);
    const mixed = await fetch(`${updateUrl}-records?model=mixed`);
    assert.equal(mixed.status, 502);
    assert.ok(!(await mixed.text()).includes('902'));

    // Deleting Task 10 LLM records deletes 901 ONLY and preserves Task 20 record 902
    const delRes = await fetch(`${fleetBase}/api/nodes/${node.id}/tasks/10/llm-records`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { ok: boolean; deleted: number };
    assert.equal(delJson.ok, true);
    assert.equal(delJson.deleted, 1);
    assert.equal(llmRecords.length, 1);
    assert.equal(llmRecords[0]?.id, 902);

    // 5. Cluster per-task LLM distribution & batch hot-switch across tasks
    db.upsertSnapshot({
      node_id: node.id,
      synced_at: new Date().toISOString(),
      stats: {},
      tasks: [tasksMap['10'], tasksMap['20']],
      findings: [],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {
        chain: profiles.map((p) => ({
          profile_id: p.id,
          name: p.name,
          model: p.model,
          format: p.format,
          active: p.is_default,
          priority: p.priority,
        })),
      },
      sync_error: '',
    });

    const clusterListRes = await fetch(`${fleetBase}/api/cluster/task-llm?node_id=${encodeURIComponent(node.id)}`);
    assert.equal(clusterListRes.status, 200);
    const clusterListJson = (await clusterListRes.json()) as {
      tasks: Array<{ task_id: string; active_model: string; llm_profile_ids: number[] }>;
    };
    assert.equal(clusterListJson.tasks.length, 2);
    const row10 = clusterListJson.tasks.find((r) => r.task_id === '10');
    assert.ok(row10);
    assert.deepEqual(row10.llm_profile_ids, [3]);
    assert.equal(row10.active_model, 'gpt-4o-mini');

    // Hold a pre-switch snapshot until after both tasks have changed. A delayed
    // refresh must not overwrite the newer per-task patches.
    const stale = db.listSnapshots()[0];
    const originalFetch = artexClient.fetchClusterSnapshot.bind(artexClient);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    artexClient.fetchClusterSnapshot = async () => {
      await pending;
      return { ...stale, pending_intercepts: [], token_usage: {}, llm_pool: {} };
    };
    const oldSync = orchestrator.syncClusterQuiet([node.id]);
    artexClient.fetchClusterSnapshot = originalFetch;

    const batchRes = await fetch(`${fleetBase}/api/cluster/task-llm/batch-update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targets: [
          { node_id: node.id, task_id: '10' },
          { node_id: node.id, task_id: 10 },
          { node_id: node.id, task_id: '20' },
        ],
        llm_profile_ids: [2],
        active_llm_profile_id: 2,
        llm_rotate: true,
      }),
    });
    assert.equal(batchRes.status, 200);
    release();
    await oldSync;
    const batchJson = (await batchRes.json()) as {
      results: Array<{ task_id: string; ok: boolean; llm_profile_ids?: number[]; active_llm_profile_id?: number | null }>;
    };
    assert.equal(batchJson.results.length, 2);
    assert.ok(batchJson.results.every((r) => r.ok));
    assert.deepEqual(tasksMap['10'].llm_profile_ids, [2]);
    assert.deepEqual(tasksMap['20'].llm_profile_ids, [2]);
    assert.equal(tasksMap['20'].llm_rotate, true);

    // 6. Verify cached snapshot was patched synchronously so cluster/task-llm reflects changes immediately
    const postBatchRes = await fetch(`${fleetBase}/api/cluster/task-llm?node_id=${encodeURIComponent(node.id)}`);
    assert.equal(postBatchRes.status, 200);
    const postBatchJson = (await postBatchRes.json()) as {
      tasks: Array<{ task_id: string; active_model: string; llm_profile_ids: number[]; llm_rotate: boolean }>;
    };
    const patched10 = postBatchJson.tasks.find((r) => r.task_id === '10');
    const patched20 = postBatchJson.tasks.find((r) => r.task_id === '20');
    assert.ok(patched10 && patched20);
    assert.deepEqual(patched10.llm_profile_ids, [2]);
    assert.deepEqual(patched20.llm_profile_ids, [2]);
    assert.equal(patched10.active_model, 'claude-sonnet-4-5');
    assert.equal(patched20.active_model, 'claude-sonnet-4-5');
    assert.equal(patched20.llm_rotate, true);

    // A newly synced profile may precede the next full pool refresh.
    db.patchSnapshotTask(node.id, '10', { llm_profile_ids: [99], active_llm_profile_id: 99 });
    const pendingPool = await fetch(`${fleetBase}/api/cluster/task-llm`);
    const rows = (await pendingPool.json()) as {
      tasks: Array<{ task_id: string; active_profile_name: string; active_model: string }>;
    };
    const unknown = rows.tasks.find((r) => r.task_id === '10');
    assert.equal(unknown?.active_profile_name, '#99');
    assert.equal(unknown?.active_model, '-');
  } finally {
    nodeProxies.closeAll();
    tunnels.closeAll();
    db.close();
    await new Promise<void>((r) => fleetServer.close(() => r()));
    await new Promise<void>((r) => mockArtex.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
