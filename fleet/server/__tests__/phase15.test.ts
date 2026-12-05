import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient, probeDirectArtexUrl } from '../artex-client.js';
import { loadConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { ReconForgeManager } from '../recon-forge.js';
import { createApiApp } from '../routes.js';
import { taskTiming } from '../task-time.js';
import { TunnelManager } from '../tunnel.js';
import { buildMultiSheetXlsxBuffer } from '../xlsx-scope.js';

const created = '2026-12-04T10:00:00.000Z';
const started = '2026-12-04T11:00:00.000Z';
const finished = '2026-12-04T12:00:00.000Z';

test('running clocks advance from start, with creation as the fallback', () => {
  const now = Date.parse(finished);
  const task = { status: 'running', created_at: created, started_at: started, updated_at: started };
  assert.equal(taskTiming(task, now).runtime_seconds, 3600);
  assert.equal(taskTiming(task, now + 65_999).runtime_seconds, 3665);
  assert.equal(taskTiming({ ...task, started_at: 'invalid' }, now).runtime_seconds, 7200);
  assert.equal(taskTiming(task, Date.parse(created)).runtime_seconds, 0);
});

test('paused and terminal clocks stay fixed and support older ARTEX timestamps', () => {
  for (const status of ['paused', 'done', 'completed', 'failed', 'stopped']) {
    const task = { status, created_at: created, updated_at: started };
    assert.equal(taskTiming(task, Date.parse(finished)).runtime_seconds, 3600);
    assert.equal(taskTiming({ ...task, finished_at: finished }).runtime_seconds, 7200);
    assert.equal(taskTiming({ ...task, completed_at: finished }).runtime_seconds, 7200);
  }
  const legacy = {
    status: 'paused',
    created_unix: Date.parse(created) / 1000,
    last_activity_unix: Date.parse(started) / 1000,
  };
  assert.equal(taskTiming(legacy).runtime_seconds, 3600);
  assert.equal(taskTiming({ task_status: 'done', runtime_seconds: 90 }).runtime_seconds, 90);
  assert.equal(taskTiming({ status: 'queued', created_at: created }).runtime_seconds, 0);
});

async function listen(server: http.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('the local sequence survives reopening SQLite', () => {
  const dir = fs.mkdtempSync(path.resolve('fleet-sequence-'));
  const filename = path.join(dir, 'test.db');
  const key = randomBytes(32);
  let db = new FleetDB(filename, key);
  try {
    assert.equal(db.getDispatchSeq(), 0);
    assert.equal(db.allocateNextDispatchSeq(), 1);
    db.close();
    db = new FleetDB(filename, key);
    assert.equal(db.getDispatchSeq(), 1);
    assert.equal(db.allocateNextDispatchSeq(), 2);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('10-slot LIFO workbook stack, asset registry xlsx import dedup, and auto-pause at capacity', async (t) => {
  const tmpDir = fs.mkdtempSync(path.resolve('fleet-stack-'));
  const masterKey = randomBytes(32);
  const db = new FleetDB(':memory:', masterKey);
  t.after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Built-in templates & prompts match reference 6-sheet baseline (20 / 573 / 2231)
  assert.ok(db.listReconPrompts().length >= 2);
  const [template] = db.listReconAssetTemplates();
  assert.equal(template.sheets.length, 6);
  assert.deepEqual(
    [template.default_top_n, template.default_target_domains, template.default_max_candidates],
    [20, 573, 2231],
  );

  const config = {
    ...loadConfig(),
    dataDir: tmpDir,
    attachmentsDir: path.join(tmpDir, 'attachments'),
    backupsDir: path.join(tmpDir, 'backups'),
    adminPassword: randomBytes(16).toString('hex'),
  };
  fs.mkdirSync(config.attachmentsDir, { recursive: true });

  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const reconForge = new ReconForgeManager(db, config);
  const panel = http.createServer(createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator, reconForge }));
  const url = await listen(panel);
  t.after(() => {
    panel.close();
  });

  // Unauthenticated access rejected
  assert.equal((await fetch(`${url}/api/recon/stack`)).status, 401);

  const login = await fetch(`${url}/api/panel-auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: config.adminPassword }),
  });
  const { token } = (await login.json()) as { token: string };
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const makeWorkbook = (fileName: string, domains: string[]) => {
    const buf = buildMultiSheetXlsxBuffer([
      { name: '概览', headers: ['项目', '说明'], rows: [['批次', fileName]] },
      { name: '域名汇总_新批', headers: ['#', '域名'], rows: domains.map((d, i) => [i + 1, d]) },
    ]);
    const id = randomBytes(8).toString('hex');
    const dir = path.join(config.attachmentsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const stored = path.join(dir, fileName);
    fs.writeFileSync(stored, buf);
    return db.addAttachment({
      id,
      template_id: '',
      original_name: fileName,
      stored_path: stored,
      mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size_bytes: buf.length,
      sha256: randomBytes(16).toString('hex'),
    });
  };

  // Import historical workbook into Global Asset Registry and verify dedup count
  const histAtt = makeWorkbook('history_batch1.xlsx', ['alpha-corp.io', 'beta-labs.de']);
  const regRes1 = await fetch(`${url}/api/recon/asset-registry/import-xlsx`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ attachment_id: histAtt.id }),
  });
  assert.equal(regRes1.status, 200);
  const regJson1 = (await regRes1.json()) as { added_unique_targets: number; total_unique_targets: number };
  assert.equal(regJson1.added_unique_targets, 2);

  // Re-importing overlapping domains adds only fresh ones
  const histAtt2 = makeWorkbook('history_batch2.xlsx', ['beta-labs.de', 'gamma-studio.fr']);
  const regRes2 = await fetch(`${url}/api/recon/asset-registry/import-xlsx`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ attachment_id: histAtt2.id }),
  });
  const regJson2 = (await regRes2.json()) as { added_unique_targets: number; total_unique_targets: number };
  assert.equal(regJson2.added_unique_targets, 1);
  assert.equal(regJson2.total_unique_targets, 3);

  // Push two workbooks onto stack -> LIFO order puts second workbook at stack top
  const attA = makeWorkbook('batch_a.xlsx', ['one-team.org']);
  const attB = makeWorkbook('batch_b.xlsx', ['two-team.org']);
  await fetch(`${url}/api/recon/stack/upload`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ attachment_id: attA.id }),
  });
  await fetch(`${url}/api/recon/stack/upload`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ attachment_id: attB.id }),
  });

  const stkRes = await fetch(`${url}/api/recon/stack?status=ready`, { headers });
  const stkJson = (await stkRes.json()) as { items: Array<{ id: string; file_name: string }>; ready_count: number };
  assert.equal(stkJson.ready_count, 2);
  assert.equal(stkJson.items[0].file_name, 'batch_b.xlsx');

  // Move batch_a to stack top
  await fetch(`${url}/api/recon/stack/${stkJson.items[1].id}/top`, { method: 'POST', headers });
  assert.equal(db.peekTopAmmoStackItem()?.file_name, 'batch_a.xlsx');

  // Auto-forge pauses automatically when ready stack reaches capacity
  db.saveReconConfig({ auto_forge_enabled: true, stack_capacity: 2, shodan_api_key: 'dummy_key' });
  const autoCheck = reconForge.maybeTriggerAutoForge();
  assert.equal(autoCheck.triggered, false);
  assert.match(autoCheck.reason, /已满/);
});

test('fire-stack dispatches top workbook to idle-only nodes with monotonic S1 and S2 naming', async (t) => {
  const tmpDir = fs.mkdtempSync(path.resolve('fleet-fire-'));
  const masterKey = randomBytes(32);
  const db = new FleetDB(':memory:', masterKey);
  t.after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const config = {
    ...loadConfig(),
    dataDir: tmpDir,
    attachmentsDir: path.join(tmpDir, 'attachments'),
    backupsDir: path.join(tmpDir, 'backups'),
    adminPassword: randomBytes(16).toString('hex'),
  };
  fs.mkdirSync(config.attachmentsDir, { recursive: true });

  const busyNode = db.createNode({ name: 'busy-node', host: '127.0.0.1', ssh_user: 'root' });
  const idleNode = db.createNode({ name: 'idle-node', host: '127.0.0.2', ssh_user: 'root' });
  db.updateNodeRuntime(busyNode.id, { status: 'running', artex_initialized: true });
  db.updateNodeRuntime(idleNode.id, { status: 'running', artex_initialized: true });

  const tpl = db.createTaskTemplate({
    name: '标准核查模板',
    description: '基于挂载清单开展评估',
    goal: '对清单内目标开展安全检查并输出总结报告',
  });

  const addStackWorkbook = (fileName: string, domain: string) => {
    const buf = buildMultiSheetXlsxBuffer([
      { name: '域名汇总_新批', headers: ['#', '域名'], rows: [[1, domain]] },
    ]);
    const id = randomBytes(8).toString('hex');
    const dir = path.join(config.attachmentsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const stored = path.join(dir, fileName);
    fs.writeFileSync(stored, buf);
    const att = db.addAttachment({
      id,
      template_id: '',
      original_name: fileName,
      stored_path: stored,
      mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size_bytes: buf.length,
      sha256: randomBytes(16).toString('hex'),
    });
    return db.pushAmmoStackItem({
      file_name: fileName,
      attachment_id: att.id,
      domain_count: 1,
      instance_count: 1,
    });
  };

  addStackWorkbook('first_wave.xlsx', 'wave1.example.org');
  addStackWorkbook('second_wave.xlsx', 'wave2.example.org');

  const tunnels = new TunnelManager(db);
  const client = new ArtexClient(db, tunnels);
  let createdTasksOnIdle = 0;
  const createdTaskPayloads: Array<{ nodeName: string; name: string }> = [];

  client.listTasks = async (node) => {
    if (node.id === busyNode.id) {
      return [{ id: '99', status: 'running', name: 'existing' }];
    }
    return [];
  };
  client.uploadChatFiles = async (_node, _taskId, _seg, files) =>
    files.map((f) => ({ name: f.name, path: `/tmp/${f.name}`, abs: `/tmp/${f.name}`, size: f.buffer.length }));
  client.listLLMProfiles = async () => [];
  client.createTask = async (node, payload) => {
    createdTasksOnIdle++;
    createdTaskPayloads.push({ nodeName: node.name, name: String(payload.name) });
    return { id: String(100 + createdTasksOnIdle) };
  };
  client.addTaskScope = async () => {};

  const orchestrator = new FleetOrchestrator(db, config, tunnels, client);
  const panel = http.createServer(createApiApp({ config, db, masterKey, tunnels, artexClient: client, orchestrator }));
  const url = await listen(panel);
  t.after(() => {
    panel.close();
  });

  const login = await fetch(`${url}/api/panel-auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: config.adminPassword }),
  });
  const { token } = (await login.json()) as { token: string };
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const seq0 = (await (await fetch(`${url}/api/dispatch/next-seq`, { headers })).json()) as { prefix: string };
  assert.equal(seq0.prefix, 'S1');

  // Fire #1 -> pops top of LIFO stack ('second_wave.xlsx'), names task S1-second_wave, sends ONLY to idle-node
  const fire1 = await fetch(`${url}/api/dispatch/fire-stack`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ template_id: tpl.id }),
  });
  assert.equal(fire1.status, 201);
  const fire1Json = (await fire1.json()) as { dispatched: Array<{ node_name: string; task_name: string }>; next_seq: number };
  assert.equal(fire1Json.dispatched.length, 1);
  assert.equal(fire1Json.dispatched[0].node_name, 'idle-node');
  assert.equal(fire1Json.dispatched[0].task_name, 'S1-second_wave');
  assert.equal(fire1Json.next_seq, 2);

  // Fire #2 -> pops remaining item ('first_wave.xlsx'), names task S2-first_wave
  const fire2 = await fetch(`${url}/api/dispatch/fire-stack`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ template_id: tpl.id }),
  });
  assert.equal(fire2.status, 201);
  const fire2Json = (await fire2.json()) as { dispatched: Array<{ task_name: string }>; next_seq: number };
  assert.equal(fire2Json.dispatched[0].task_name, 'S2-first_wave');
  assert.equal(fire2Json.next_seq, 3);
  assert.equal(db.countReadyAmmoStack(), 0);
});

test('session collection, pause/resume actions, and grouped credential audit state work consistently', async (t) => {
  const masterKey = randomBytes(32);
  const db = new FleetDB(':memory:', masterKey);
  t.after(() => db.close());
  const node = db.createNode({ name: 'local', host: '127.0.0.1', ssh_user: 'test' });
  db.updateNodeRuntime(node.id, { status: 'running' });
  const config = { ...loadConfig(), adminPassword: randomBytes(16).toString('hex') };
  const tunnels = new TunnelManager(db);
  const client = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, client);
  const tasks = [
    { id: '1', status: 'running', created_at: created, started_at: started, in_flight: 0 },
    { id: '2', status: 'running', created_at: created, started_at: started, in_flight: 1 },
    { id: '3', status: 'done', created_at: created, completed_at: finished, in_flight: 0 },
  ];
  db.upsertSnapshot({
    node_id: node.id,
    synced_at: finished,
    tasks,
    stats: {},
    findings: [],
    finding_stats: {},
    pending_intercepts: [],
    token_usage: {},
    llm_pool: {},
    sync_error: '',
  });

  const sampleOai = 'sk-proj-' + 'A'.repeat(24);
  const sampleAnt = 'sk-ant-api03-' + 'B'.repeat(24);
  const sampleGem = 'AIza' + 'C'.repeat(35);

  client.listTasks = async () => tasks;
  client.listPendingIntercepts = async () => [];
  client.listMainSessions = async () => ({ current: 0, sessions: [] });
  client.listTaskIntents = async () => ({ items: [], has_more: false });
  client.getTaskTokenStats = async () => ({});
  client.listExplorationNodes = async () => [];
  client.getActivityHistory = async (_node, taskId) => ({
    items: [
      {
        seq: 1,
        worker: 'mainagent',
        kind: 'text',
        detail: taskId === '1' ? `${sampleOai} ${sampleAnt} ${sampleGem} 是否继续？` : 'ok',
      },
    ],
    snapshot_cursor: 1,
    earliest_cursor: 1,
    has_more: false,
  });

  const result = await orchestrator.collectSessionIndex();
  assert.deepEqual(result.errors, []);
  const read = (taskId: string) => db.listSessionIndex({ nodeId: node.id, taskId })[0];
  assert.equal(read('1').needs_human_decision, true);
  assert.equal(read('2').needs_human_decision, false);
  assert.equal(read('3').runtime_seconds, 7200);

  const calls: string[] = [];
  const remote = http.createServer((req, res) => {
    calls.push(req.url || '');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tasks/1/pause') return res.end(JSON.stringify({ status: 'paused' }));
    if (req.url === '/api/tasks/1/resume') return res.end(JSON.stringify({ status: 'running' }));
    res.statusCode = 404;
    res.end('{}');
  });
  const remoteUrl = await listen(remote);
  t.after(() => {
    remote.close();
  });
  client.resolveBaseUrl = async () => remoteUrl;
  client.ensureJWT = async () => randomBytes(16).toString('hex');

  const panel = http.createServer(createApiApp({ config, db, masterKey, tunnels, artexClient: client, orchestrator }));
  const url = await listen(panel);
  t.after(() => {
    panel.close();
  });
  const post = (p: string, body: object, token = '') =>
    fetch(url + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: token ? `Bearer ${token}` : '' },
      body: JSON.stringify(body),
    });

  const login = await post('/api/panel-auth/login', { password: config.adminPassword });
  const { token } = (await login.json()) as { token: string };

  // Verify grouped credentials extraction and harvest state marking
  const hlRes = await fetch(`${url}/api/sessions/highlights`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const hlJson = (await hlRes.json()) as {
    credentials: Array<{ provider_group?: string; secret: string; is_harvested?: boolean }>;
  };
  const groups = new Set(hlJson.credentials.map((c) => c.provider_group));
  assert.ok(groups.has('oai'));
  assert.ok(groups.has('ant'));
  assert.ok(groups.has('gemini'));
  assert.ok(hlJson.credentials.every((c) => c.is_harvested === false));

  const markRes = await post('/api/sessions/credentials/harvest', { secrets: [sampleOai] }, token);
  assert.equal(markRes.status, 200);
  const hlRes2 = await fetch(`${url}/api/sessions/highlights`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const hlJson2 = (await hlRes2.json()) as {
    credentials: Array<{ provider_group?: string; secret: string; is_harvested?: boolean }>;
  };
  assert.equal(hlJson2.credentials.find((c) => c.secret === sampleOai)?.is_harvested, true);

  const unmarkRes = await post('/api/sessions/credentials/unharvest', { secrets: [sampleOai] }, token);
  assert.equal(unmarkRes.status, 200);
  const hlRes3 = await fetch(`${url}/api/sessions/highlights`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const hlJson3 = (await hlRes3.json()) as {
    credentials: Array<{ provider_group?: string; secret: string; is_harvested?: boolean }>;
  };
  assert.equal(hlJson3.credentials.find((c) => c.secret === sampleOai)?.is_harvested, false);

  // Verify pause -> paused, then resume -> running
  const endpoint = (id: string) => `/api/nodes/${node.id}/tasks/${id}/action`;
  assert.equal((await post(endpoint('1'), { action: 'pause' }, token)).status, 200);
  assert.equal(read('1').task_status, 'paused');

  assert.equal((await post(endpoint('1'), { action: 'resume' }, token)).status, 200);
  assert.equal(read('1').task_status, 'running');
});

test('per-node S-sequence rule and status transition auto-prompt hooks work accurately', async (t) => {
  const tmpDir = fs.mkdtempSync(path.resolve('fleet-hooks-'));
  const masterKey = randomBytes(32);
  const db = new FleetDB(':memory:', masterKey);
  t.after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const config = {
    ...loadConfig(),
    dataDir: tmpDir,
    attachmentsDir: path.join(tmpDir, 'attachments'),
    adminPassword: randomBytes(16).toString('hex'),
  };
  fs.mkdirSync(config.attachmentsDir, { recursive: true });

  const node = db.createNode({ name: 'node-alpha', host: '127.0.0.1', ssh_user: 'admin' });
  db.updateNodeRuntime(node.id, { status: 'running', artex_initialized: true });

  const addWorkbook = (fileName: string) => {
    const buf = buildMultiSheetXlsxBuffer([
      { name: '域名汇总_新批', headers: ['#', '域名'], rows: [[1, 'alpha.example.org']] },
    ]);
    const id = randomBytes(8).toString('hex');
    const dir = path.join(config.attachmentsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const stored = path.join(dir, fileName);
    fs.writeFileSync(stored, buf);
    const att = db.addAttachment({
      id,
      template_id: '',
      original_name: fileName,
      stored_path: stored,
      mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size_bytes: buf.length,
      sha256: randomBytes(16).toString('hex'),
    });
    db.pushAmmoStackItem({
      file_name: fileName,
      attachment_id: att.id,
      domain_count: 1,
      instance_count: 1,
    });
  };

  addWorkbook('wave_one.xlsx');
  addWorkbook('wave_two.xlsx');

  let remoteTasks: Array<Record<string, unknown>> = [
    { id: '10', name: 'legacy-item', status: 'done' },
    { id: '11', name: 's2', status: 'done' },
    { id: '12', name: 's4', status: 'done' },
  ];
  const sentMessages: Array<{ taskId: string; message: string }> = [];

  const tunnels = new TunnelManager(db);
  const client = new ArtexClient(db, tunnels);
  client.listTasks = async () => remoteTasks;
  client.uploadChatFiles = async (_n, _tid, _seg, files) =>
    files.map((f) => ({ name: f.name, path: `/tmp/${f.name}`, abs: `/tmp/${f.name}`, size: f.buffer.length }));
  client.listLLMProfiles = async () => [];
  client.createTask = async (_n, payload) => {
    const id = String(100 + remoteTasks.length);
    remoteTasks.push({ id, name: String(payload.name), status: 'done' });
    return { id };
  };
  client.addTaskScope = async () => {};
  client.sendChatMessage = async (_n, taskId, message) => {
    sentMessages.push({ taskId, message });
    return { reply: 'ok', mode: 'llm' };
  };

  const orchestrator = new FleetOrchestrator(db, config, tunnels, client);
  const panel = http.createServer(createApiApp({ config, db, masterKey, tunnels, artexClient: client, orchestrator }));
  const url = await listen(panel);
  t.after(() => panel.close());

  const login = await fetch(`${url}/api/panel-auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: config.adminPassword }),
  });
  const { token } = (await login.json()) as { token: string };
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // 1. Verify idle-status computes next_seq = 5 (ignoring legacy-item and skipping gap between s2 and s4)
  const idleRes = await fetch(`${url}/api/dispatch/idle-status`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ paused_as_idle: false }),
  });
  const idleJson = (await idleRes.json()) as { nodes: Array<{ next_seq?: number }> };
  assert.equal(idleJson.nodes[0].next_seq, 5);

  // 2. Dispatch with use_seq_rule=true -> S5-wave_two
  const fireRuleOn = await fetch(`${url}/api/dispatch/fire-stack`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'wave_two', use_seq_rule: true }),
  });
  assert.equal(fireRuleOn.status, 201);
  const fireRuleOnJson = (await fireRuleOn.json()) as { dispatched: Array<{ task_name: string }> };
  assert.equal(fireRuleOnJson.dispatched[0].task_name, 'S5-wave_two');

  // 3. Dispatch with use_seq_rule=false -> plain title without S-prefix
  const fireRuleOff = await fetch(`${url}/api/dispatch/fire-stack`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'plain_custom_title', use_seq_rule: false }),
  });
  assert.equal(fireRuleOff.status, 201);
  const fireRuleOffJson = (await fireRuleOff.json()) as { dispatched: Array<{ task_name: string }> };
  assert.equal(fireRuleOffJson.dispatched[0].task_name, 'plain_custom_title');

  // 4. Verify status transition hook: seed baseline (s2=done, s3=running), enable running->done, flip s3->done
  remoteTasks = [
    { id: '11', name: 's2', status: 'done' },
    { id: '13', name: 's3', status: 'running' },
  ];
  orchestrator.evaluateTaskStatusTransitions(node, remoteTasks);

  const saveHookRes = await fetch(`${url}/api/sessions/status-hooks`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      id: 'hook-running-to-done',
      name: '完成自动汇总',
      from_status: 'running',
      to_status: 'done',
      enabled: true,
      prompt: '任务 {task_name} 已完成，请输出汇总表',
      auto_collect_after: false,
      skip_manual_action: true,
    }),
  });
  assert.equal(saveHookRes.status, 200);
  assert.equal(sentMessages.length, 0);

  // Flip s3 from running -> done; s2 remains done (must not fire for s2)
  remoteTasks = [
    { id: '11', name: 's2', status: 'done' },
    { id: '13', name: 's3', status: 'done' },
  ];
  orchestrator.evaluateTaskStatusTransitions(node, remoteTasks);
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].taskId, '13');
  assert.equal(sentMessages[0].message, '任务 s3 已完成，请输出汇总表');

  // Re-evaluating with unchanged status must not re-send
  orchestrator.evaluateTaskStatusTransitions(node, remoteTasks);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sentMessages.length, 1);
});

test('node onboarding deduplicates same-IP hosts, supports deduplicate cleanup, and falls back to artex_gate cookie', async (t) => {
  const masterKey = randomBytes(32);
  const db = new FleetDB(':memory:', masterKey);
  t.after(() => db.close());

  const config = { ...loadConfig(), adminPassword: randomBytes(16).toString('hex') };
  const tunnels = new TunnelManager(db);
  const client = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, client);

  // Mock legacy gate-cookie server: /mygate/api/health -> 404, but /api/health with Cookie: artex_gate=mygate -> 200
  const gateServer = http.createServer((req, res) => {
    const cookie = String(req.headers.cookie || '');
    if (req.url === '/api/health' && cookie.includes('artex_gate=mygate')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: 'gate-v1' }));
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });
  gateServer.listen(0, '127.0.0.1');
  await once(gateServer, 'listening');
  t.after(() => gateServer.close());
  const gatePort = (gateServer.address() as { port: number }).port;

  const gateProbe = await probeDirectArtexUrl(`http://127.0.0.1:${gatePort}/mygate/`);
  assert.equal(gateProbe.ok, true);
  assert.equal(gateProbe.version, 'gate-v1');

  const panel = http.createServer(createApiApp({ config, db, masterKey, tunnels, artexClient: client, orchestrator }));
  panel.listen(0, '127.0.0.1');
  await once(panel, 'listening');
  t.after(() => panel.close());
  const url = `http://127.0.0.1:${(panel.address() as { port: number }).port}`;

  const login = await fetch(`${url}/api/panel-auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: config.adminPassword }),
  });
  const { token } = (await login.json()) as { token: string };
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // Seed an existing SSH node on 10.20.30.40 with custom alias 'prod-104-artex'
  const n1Res = await fetch(`${url}/api/nodes`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'prod-104-artex', host: '10.20.30.40', access_mode: 'tunnel' }),
  });
  assert.equal(n1Res.status, 201);
  const n1 = (await n1Res.json()) as { node: { id: string; name: string }; merged: boolean };
  assert.equal(n1.merged, false);

  // Onboarding direct URL on same IP 10.20.30.40 merges into existing node and preserves 'prod-104-artex' name
  const n2Res = await fetch(`${url}/api/nodes`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ artex_url: 'http://10.20.30.40/suffix99/', access_mode: 'direct' }),
  });
  assert.equal(n2Res.status, 201);
  const n2 = (await n2Res.json()) as { node: { id: string; name: string; access_mode: string; artex_url: string }; merged: boolean };
  assert.equal(n2.merged, true);
  assert.equal(n2.node.id, n1.node.id);
  assert.equal(n2.node.name, 'prod-104-artex');
  assert.equal(n2.node.access_mode, 'direct');
  assert.equal(n2.node.artex_url, 'http://10.20.30.40/suffix99');

  // If historical duplicate rows existed (e.g. created with allow_duplicate=true), /api/nodes/deduplicate merges them
  await fetch(`${url}/api/nodes`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: '10.20.30.40', artex_url: 'http://10.20.30.40/suffix99/', allow_duplicate: true }),
  });
  assert.equal(db.listNodes().length, 2);

  const dedupRes = await fetch(`${url}/api/nodes/deduplicate`, { method: 'POST', headers });
  const dedupJson = (await dedupRes.json()) as { removed_ids: string[]; kept_nodes: Array<{ name: string }> };
  assert.equal(dedupJson.removed_ids.length, 1);
  assert.equal(dedupJson.kept_nodes.length, 1);
  assert.equal(dedupJson.kept_nodes[0].name, 'prod-104-artex');
});
