import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import { loadConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { createApiApp } from '../routes.js';
import { AutoSyncScheduler } from '../scheduler.js';
import { taskTiming } from '../task-time.js';
import { TunnelManager } from '../tunnel.js';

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
    status: 'paused', created_unix: Date.parse(created) / 1000,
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

test('saved settings cannot restart background dispatch or online production', (t) => {
  const db = new FleetDB(':memory:', randomBytes(32));
  t.after(() => db.close());
  db.saveFleetSettings({ auto_sync_enabled: false });
  db.saveReconConfig({ auto_forge_enabled: true, use_llm_scoring: true });
  db.saveAutoFeederConfig({ enabled: true });
  const tunnels = new TunnelManager(db);
  const orchestrator = new FleetOrchestrator(db, loadConfig(), tunnels, new ArtexClient(db, tunnels));
  const scheduler = new AutoSyncScheduler(db, orchestrator);
  t.after(() => scheduler.stop());
  const intervals = t.mock.method(globalThis, 'setInterval');
  scheduler.start();
  assert.equal(intervals.mock.callCount(), 0);
  assert.equal(scheduler.getStatus().auto_watch_batches, 0);
  assert.equal(db.getReconConfig().auto_forge_enabled, false);
  assert.equal(db.getReconConfig().use_llm_scoring, false);
  assert.equal(db.listReconPrompts().length, 0);
  const [template] = db.listReconAssetTemplates();
  assert.equal(template.sheets.length, 6);
  assert.deepEqual([template.default_top_n, template.default_target_domains, template.default_max_candidates], [20, 573, 2231]);
});

test('isolated endpoints enforce panel authentication, reject writes and leave no runs or stack items', async (t) => {
  const masterKey = randomBytes(32);
  const db = new FleetDB(':memory:', masterKey);
  t.after(() => db.close());
  const config = { ...loadConfig(), adminPassword: randomBytes(16).toString('hex') };
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const panel = http.createServer(createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator }));
  const url = await listen(panel);
  t.after(() => { panel.close(); });
  const login = await fetch(url + '/api/panel-auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: config.adminPassword }),
  });
  const { token } = await login.json() as { token: string };
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  for (const [method, endpoint] of [
    ['POST', '/recon/runs'], ['POST', '/recon/stack/upload'], ['POST', '/recon/prompts'],
    ['POST', '/dispatch/fire-stack'], ['PUT', '/dispatch/auto-feeder'],
    ['POST', '/sessions/credentials/harvest'], ['DELETE', '/sessions/credentials/harvest'],
    ['GET', '/sessions/credentials/export'], ['GET', '/sessions/credentials/export?node_id=one'],
    ['GET', '/sessions/credentials/export?task_id=one'],
  ]) {
    const target = url + '/api' + endpoint;
    assert.equal((await fetch(target, { method })).status, 401, endpoint);
    assert.equal((await fetch(target, { method, headers })).status, 403, endpoint);
  }
  const diagnostic = await fetch(url + '/api/recon/test-shodan', {
    method: 'POST', headers,
    body: JSON.stringify({ shodan_base_url: 'https://example.invalid', shodan_api_key: randomBytes(8).toString('hex') }),
  });
  assert.equal(diagnostic.status, 403);
  assert.deepEqual(db.listReconRuns(), []);
  assert.deepEqual(db.listAmmoStack({ status: 'all' }), []);
});

test('session collection and authenticated pause keep index and snapshot clocks consistent', async (t) => {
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
    node_id: node.id, synced_at: finished, tasks, stats: {}, findings: [], finding_stats: {},
    pending_intercepts: [], token_usage: {}, llm_pool: {}, sync_error: '',
  });
  client.listTasks = async () => tasks;
  client.listPendingIntercepts = async () => [];
  client.listMainSessions = async () => ({ current: 0, sessions: [] });
  client.listTaskIntents = async () => ({ items: [], has_more: false });
  client.getTaskTokenStats = async () => ({});
  const credentialReads = t.mock.method(client, 'listTaskCredentials', async () => []);
  client.listExplorationNodes = async () => [];
  client.getActivityHistory = async () => ({
    items: [{ seq: 1, worker: 'mainagent', kind: 'text', detail: '是否继续？' }],
    snapshot_cursor: 1, earliest_cursor: 1, has_more: false,
  });
  const result = await orchestrator.collectSessionIndex();
  assert.deepEqual(result.errors, []);
  const read = (taskId: string) => db.listSessionIndex({ nodeId: node.id, taskId })[0];
  assert.equal(read('1').needs_human_decision, true);
  assert.equal(read('2').needs_human_decision, false);
  assert.equal(read('3').needs_human_decision, false);
  assert.equal(read('3').runtime_seconds, 7200);
  assert.equal(db.listSnapshots()[0].tasks[2].runtime_seconds, 7200);
  const snapshot = db.listSnapshots()[0];
  db.upsertSnapshot({
    ...snapshot, synced_at: new Date().toISOString(),
    tasks: [tasks[0], tasks[1], { ...tasks[2], completed_at: started }],
  });
  assert.equal(read('3').runtime_seconds, 3600);

  const calls: string[] = [];
  const remote = http.createServer((req, res) => {
    calls.push(req.url || '');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tasks/1/pause') return res.end(JSON.stringify({ status: 'paused' }));
    if (req.url === '/api/tasks/2/control') {
      res.statusCode = 409;
      return res.end(JSON.stringify({ error: 'state conflict' }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  const remoteUrl = await listen(remote);
  t.after(() => { remote.close(); });
  client.resolveBaseUrl = async () => remoteUrl;
  client.ensureJWT = async () => randomBytes(16).toString('hex');
  const panel = http.createServer(createApiApp({ config, db, masterKey, tunnels, artexClient: client, orchestrator }));
  const url = await listen(panel);
  t.after(() => { panel.close(); });
  const post = (path: string, body: object, token = '') => fetch(url + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: token ? `Bearer ${token}` : '' },
    body: JSON.stringify(body),
  });
  const endpoint = (id: string) => `/api/nodes/${node.id}/tasks/${id}/action`;
  assert.equal((await post(endpoint('1'), { action: 'pause' })).status, 401);
  const login = await post('/api/panel-auth/login', { password: config.adminPassword });
  const { token } = await login.json() as { token: string };
  const summary = await fetch(url + '/api/sessions/index?summary=1', {
    headers: { Authorization: `Bearer ${token}` },
  });
  const { sessions } = await summary.json() as { sessions: Record<string, unknown>[] };
  assert.equal(sessions.length, 3);
  assert.ok(sessions.every(row => !('credentials' in row) && !('milestones' in row)));
  const highlights = await fetch(url + '/api/sessions/highlights', {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.deepEqual((await highlights.json() as { credentials: unknown[] }).credentials, []);
  assert.equal(credentialReads.mock.callCount(), 0);
  assert.equal((await post(endpoint('1'), { action: 'delete' }, token)).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await post(endpoint('1'), { action: 'pause' }, token)).status, 200);
  assert.deepEqual(calls, ['/api/tasks/1/control', '/api/tasks/1/action', '/api/tasks/1/pause']);
  const paused = read('1');
  assert.equal(paused.task_status, 'paused');
  assert.equal(paused.needs_human_decision, false);
  assert.equal(paused.runtime_seconds, db.listSnapshots()[0].tasks[0].runtime_seconds);
  assert.equal((await post(endpoint('2'), { action: 'pause' }, token)).status, 502);
  assert.equal(calls.length, 4);
  assert.equal(read('2').task_status, 'running');
  assert.equal((await post(endpoint('1'), { action: 'stop' }, token)).status, 502);
  assert.equal(read('1').task_status, 'paused');
});
