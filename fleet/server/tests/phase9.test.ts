import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { DEFAULT_ENABLED_MODULES, FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { NodeProxyManager } from '../node-proxy.js';
import { buildNodeContainersCommand, buildNodeLogsCommand, createApiApp } from '../routes.js';
import { AutoSyncScheduler } from '../scheduler.js';
import { TunnelManager } from '../tunnel.js';

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p9-'));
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
  fs.mkdirSync(config.attachmentsDir, { recursive: true });
  return { dir, masterKey, db, config };
}

test('FleetDB manages fleet_logs filtering/pruning and partial enabled_modules settings', () => {
  const { dir, db } = createTempEnv();
  try {
    // 1. Default enabled_modules has all modules enabled
    const initial = db.getFleetSettings();
    assert.deepEqual(initial.enabled_modules, DEFAULT_ENABLED_MODULES);

    // 2. Partial update preserves untouched modules
    const updated1 = db.saveFleetSettings({
      enabled_modules: { command: false, deploy: false },
    });
    assert.equal(updated1.enabled_modules.command, false);
    assert.equal(updated1.enabled_modules.deploy, false);
    assert.equal(updated1.enabled_modules.logs, true);
    assert.equal(updated1.enabled_modules.ops, true);
    assert.equal(updated1.enabled_modules.cluster, true);

    // Unrelated auto_sync update preserves enabled_modules
    const updated2 = db.saveFleetSettings({ auto_sync_interval_sec: 45 });
    assert.equal(updated2.auto_sync_interval_sec, 45);
    assert.equal(updated2.enabled_modules.command, false);
    assert.equal(updated2.enabled_modules.logs, true);

    // 3. Log add/list/filter/clear
    db.addLog({ level: 'info', category: 'dispatch', node_id: 'n1', node_name: 'node-1', title: 'Dispatched batch A', detail: 'ok=2' });
    db.addLog({ level: 'warn', category: 'sync', node_id: 'n2', node_name: 'node-2', title: 'Timeout warning', detail: 'retry pending' });
    db.addLog({ level: 'error', category: 'file_watch', node_id: 'n1', node_name: 'node-1', title: 'Upload failed', detail: 'ECONNREFUSED' });

    const all = db.listLogs({ limit: 50 });
    assert.equal(all.total, 3);
    assert.equal(all.events[0].level, 'error');

    const filteredLvl = db.listLogs({ level: 'warn' });
    assert.equal(filteredLvl.total, 1);
    assert.equal(filteredLvl.events[0].category, 'sync');

    const filteredCat = db.listLogs({ category: 'file_watch' });
    assert.equal(filteredCat.total, 1);

    const filteredNode = db.listLogs({ node_id: 'n1' });
    assert.equal(filteredNode.total, 2);

    const filteredQ = db.listLogs({ q: 'ECONNREFUSED' });
    assert.equal(filteredQ.total, 1);

    const cleared = db.clearLogs();
    assert.equal(cleared, 3);
    assert.equal(db.listLogs({}).total, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Logs API, Settings API, and AutoSyncScheduler command toggle behave end-to-end', async () => {
  const { dir, masterKey, db, config } = createTempEnv();
  const webhookCalls: Array<Record<string, unknown>> = [];
  const webhookServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    if (req.method === 'POST') {
      webhookCalls.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
  const whAddr = webhookServer.address();
  assert.ok(whAddr && typeof whAddr !== 'string');
  const webhookUrl = `http://127.0.0.1:${whAddr.port}/hook`;

  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-p9-proxy').digest('hex');
  const nodeProxies = new NodeProxyManager('127.0.0.1', proxySecret);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const scheduler = new AutoSyncScheduler(db, orchestrator);
  const app = createApiApp({ config, db, masterKey, tunnels, nodeProxies, artexClient, orchestrator, scheduler });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. PUT /api/settings/fleet disables command module + configures webhook
    const putRes = await fetch(`${baseUrl}/api/settings/fleet`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        auto_sync_enabled: false,
        notify_webhook_url: webhookUrl,
        enabled_modules: { command: false, ops: false },
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = (await putRes.json()) as { settings: { enabled_modules: Record<string, boolean> } };
    assert.equal(putJson.settings.enabled_modules.command, false);
    assert.equal(putJson.settings.enabled_modules.ops, false);
    assert.equal(putJson.settings.enabled_modules.logs, true);

    const getSetRes = await fetch(`${baseUrl}/api/settings/fleet`, { headers: { 'X-Fleet-API': '1' } });
    assert.equal(getSetRes.status, 200);
    const getSetJson = (await getSetRes.json()) as { settings: { enabled_modules: Record<string, boolean> } };
    assert.equal(getSetJson.settings.enabled_modules.command, false);

    // 2. Creating a task template emits an audit event visible via GET /api/logs/events
    const tplRes = await fetch(`${baseUrl}/api/task-templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        name: 'Audit Log Template',
        category: 'Web 安全',
        description: 'Desc {target}',
        goal: 'Test {target} vulnerabilities thoroughly across endpoints.',
      }),
    });
    assert.equal(tplRes.status, 201);

    const logsRes = await fetch(`${baseUrl}/api/logs/events?category=template`, {
      headers: { 'X-Fleet-API': '1' },
    });
    assert.equal(logsRes.status, 200);
    const logsJson = (await logsRes.json()) as { events: Array<{ title: string }>; total: number };
    assert.ok(logsJson.total >= 1);
    assert.ok(logsJson.events.some((e) => e.title.includes('Audit Log Template')));

    const delRes = await fetch(`${baseUrl}/api/logs/events`, {
      method: 'DELETE',
      headers: { 'X-Fleet-API': '1' },
    });
    assert.equal(delRes.status, 200);
    const afterClear = (await (await fetch(`${baseUrl}/api/logs/events`, { headers: { 'X-Fleet-API': '1' } })).json()) as { total: number };
    assert.equal(afterClear.total, 0);

    // 3. Scheduler skips pending intercept webhook while command module is disabled, then fires when enabled
    const passiveNode = db.createNode({
      name: 'passive-test-node',
      host: '127.0.0.1',
      artex_port: 8787,
      access_mode: 'tunnel',
    });
    db.upsertSnapshot({
      node_id: passiveNode.id,
      synced_at: new Date().toISOString(),
      stats: {},
      tasks: [],
      findings: [],
      finding_stats: {},
      pending_intercepts: [{ id: 77, domain: 'scope-out.example.com' }],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });

    await scheduler.tick();
    assert.equal(webhookCalls.length, 0);

    await fetch(`${baseUrl}/api/settings/fleet`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ enabled_modules: { command: true } }),
    });
    await scheduler.tick();
    assert.equal(webhookCalls.length, 1);
    assert.equal(webhookCalls[0].event, 'artex_pending_intercepts');
    assert.equal(webhookCalls[0].count, 1);
  } finally {
    scheduler.stop();
    nodeProxies.closeAll();
    tunnels.closeAll();
    server.close();
    server.closeAllConnections?.();
    webhookServer.close();
    webhookServer.closeAllConnections?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Node logs/containers commands provide systemd fallback and task reports auto-invalidate stale cache', async () => {
  // 1. Native systemd fallback commands
  const defaultLogsCmd = buildNodeLogsCommand('/opt/agent-projects/artex', '-f docker-compose.yml', 200, '');
  assert.ok(defaultLogsCmd.includes('docker compose -f docker-compose.yml logs --no-color --tail=200'));
  assert.ok(defaultLogsCmd.includes('journalctl -u artex -n 200 --no-pager'));

  const pgLogsCmd = buildNodeLogsCommand('/opt/agent-projects/artex', '-f docker-compose.yml', 50, 'postgres');
  assert.ok(pgLogsCmd.includes('journalctl -u postgresql -n 50 --no-pager'));

  const containersCmd = buildNodeContainersCommand('/opt/agent-projects/artex', '-f docker-compose.yml');
  assert.ok(containersCmd.includes('[native-systemd]'));

  // 2. Concise task_name preference and stale report cache invalidation
  const { dir, masterKey, db, config } = createTempEnv();
  let fetchSeq = 0;
  const mockArtex = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'mock-jwt-token' }));
      return;
    }
    if (u.pathname === '/api/auth/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ initialized: true }));
      return;
    }
    if (u.pathname === '/api/report') {
      fetchSeq += 1;
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      res.end(`# Report v${fetchSeq}\n\nFindings snapshot ${fetchSeq}`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => mockArtex.listen(0, '127.0.0.1', resolve));
  const mAddr = mockArtex.address();
  assert.ok(mAddr && typeof mAddr !== 'string');
  const mockUrl = `http://127.0.0.1:${mAddr.port}`;

  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-p9-rep').digest('hex');
  const nodeProxies = new NodeProxyManager('127.0.0.1', proxySecret);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const scheduler = new AutoSyncScheduler(db, orchestrator);
  const app = createApiApp({ config, db, masterKey, tunnels, nodeProxies, artexClient, orchestrator, scheduler });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const node = db.createNode({
      name: 'native-report-node',
      host: '127.0.0.1',
      access_mode: 'direct',
      artex_url: mockUrl,
      artex_password: 'valid-password-123',
    });

    db.upsertSnapshot({
      node_id: node.id,
      synced_at: new Date().toISOString(),
      stats: {},
      tasks: [{ id: 17, name: 'VAmPI Short Title', description: 'Long detailed description paragraph...', status: 'running' }],
      findings: [],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });

    const catRes = await fetch(`${baseUrl}/api/reports`, { headers: { 'X-Fleet-API': '1' } });
    const catJson = (await catRes.json()) as { items: Array<{ task_id: string; task_name: string; findings_count: number }> };
    assert.equal(catJson.items[0].task_name, 'VAmPI Short Title');
    assert.equal(catJson.items[0].findings_count, 0);

    const firstRep = await fetch(`${baseUrl}/api/nodes/${node.id}/tasks/17/report`, { headers: { 'X-Fleet-API': '1' } });
    const firstJson = (await firstRep.json()) as { cached: boolean; report: { markdown: string; findings_count: number } };
    assert.equal(firstJson.cached, false);
    assert.ok(firstJson.report.markdown.includes('# Report v1'));

    // Unchanged snapshot hits cache
    const secondRep = await fetch(`${baseUrl}/api/nodes/${node.id}/tasks/17/report`, { headers: { 'X-Fleet-API': '1' } });
    const secondJson = (await secondRep.json()) as { cached: boolean };
    assert.equal(secondJson.cached, true);
    assert.equal(fetchSeq, 1);

    // Snapshot updates with done + 2 findings -> auto-invalidates stale cache without ?refresh=1
    db.upsertSnapshot({
      node_id: node.id,
      synced_at: new Date().toISOString(),
      stats: {},
      tasks: [{ id: 17, name: 'VAmPI Short Title', description: 'Long detailed description paragraph...', status: 'done' }],
      findings: [
        { id: 1, task_id: 17, severity: 'critical' },
        { id: 2, task_id: 17, severity: 'high' },
      ],
      finding_stats: {},
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });

    const thirdRep = await fetch(`${baseUrl}/api/nodes/${node.id}/tasks/17/report`, { headers: { 'X-Fleet-API': '1' } });
    const thirdJson = (await thirdRep.json()) as {
      cached: boolean;
      report: { markdown: string; task_status: string; findings_count: number };
    };
    assert.equal(thirdJson.cached, false);
    assert.equal(fetchSeq, 2);
    assert.equal(thirdJson.report.task_status, 'done');
    assert.equal(thirdJson.report.findings_count, 2);
    assert.ok(thirdJson.report.markdown.includes('# Report v2'));
  } finally {
    scheduler.stop();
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
