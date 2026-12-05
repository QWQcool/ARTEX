import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import type { FleetConfig } from '../config.js';
import { DEFAULT_ENABLED_MODULES, FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { NodeProxyManager } from '../node-proxy.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p13-'));
  const masterKey = crypto.randomBytes(32);
  const dbPath = path.join(dir, 'fleet.db');
  const db = new FleetDB(dbPath, masterKey);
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
  return { dir, dbPath, masterKey, db, config };
}

test('FleetDB enforces single default LLM template and self-heals duplicate defaults on open', () => {
  const { dir, dbPath, masterKey, db } = createTempEnv();
  let reopened: FleetDB | null = null;
  try {
    const a = db.createLLMTemplate({
      name: 'model-a',
      format: 'openai',
      base_url: 'https://gw.example.com/v1',
      model: 'deepseek-v4.1-flash',
      api_key: 'sk-aaa',
      is_default: true,
      priority: 10,
    });
    assert.equal(a.is_default, true);

    const b = db.createLLMTemplate({
      name: 'model-b',
      format: 'openai',
      base_url: 'https://gw.example.com/v1',
      model: 'glm-5.3-flash',
      api_key: 'sk-bbb',
      is_default: true,
      priority: 5,
    });
    assert.equal(b.is_default, true);

    let list = db.listLLMTemplates();
    assert.equal(list.filter((t) => t.is_default).length, 1);
    assert.equal(list.find((t) => t.id === a.id)?.is_default, false);
    assert.equal(list.find((t) => t.id === b.id)?.is_default, true);

    const flippedA = db.updateLLMTemplate(a.id, { is_default: true });
    assert.equal(flippedA?.is_default, true);
    list = db.listLLMTemplates();
    assert.equal(list.filter((t) => t.is_default).length, 1);
    assert.equal(list.find((t) => t.id === b.id)?.is_default, false);

    db.close();

    // Simulate legacy DB state with multiple is_default = 1 rows
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec('UPDATE llm_templates SET is_default = 1');
    rawDb.close();

    reopened = new FleetDB(dbPath, masterKey);
    const healed = reopened.listLLMTemplates();
    assert.equal(healed.filter((t) => t.is_default).length, 1);
    // Highest priority row (a, priority=10) survives as default
    assert.equal(healed.find((t) => t.is_default)?.id, a.id);
  } finally {
    if (reopened) {
      reopened.close();
    } else {
      try {
        db.close();
      } catch {
        // already closed above
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FleetSettings defaults ui_mode to simple and persists simple/pro transitions via API', async () => {
  const { dir, masterKey, db, config } = createTempEnv();
  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-p13-proxy').digest('hex');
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
    const initial = db.getFleetSettings();
    assert.equal(initial.ui_mode, 'simple');
    assert.deepEqual(initial.enabled_modules, DEFAULT_ENABLED_MODULES);

    const getRes1 = await fetch(`${baseUrl}/api/settings/fleet`, { headers: { 'X-Fleet-API': '1' } });
    assert.equal(getRes1.status, 200);
    const getJson1 = (await getRes1.json()) as { settings: { ui_mode: string } };
    assert.equal(getJson1.settings.ui_mode, 'simple');

    const putPro = await fetch(`${baseUrl}/api/settings/fleet`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ ui_mode: 'pro' }),
    });
    assert.equal(putPro.status, 200);
    const proJson = (await putPro.json()) as {
      settings: { ui_mode: string; enabled_modules: Record<string, boolean> };
    };
    assert.equal(proJson.settings.ui_mode, 'pro');
    assert.deepEqual(proJson.settings.enabled_modules, DEFAULT_ENABLED_MODULES);

    // Unrelated update must preserve ui_mode = 'pro'
    const putInterval = await fetch(`${baseUrl}/api/settings/fleet`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ auto_sync_interval_sec: 45 }),
    });
    assert.equal(putInterval.status, 200);
    const intervalJson = (await putInterval.json()) as {
      settings: { ui_mode: string; auto_sync_interval_sec: number };
    };
    assert.equal(intervalJson.settings.ui_mode, 'pro');
    assert.equal(intervalJson.settings.auto_sync_interval_sec, 45);

    const putSimple = await fetch(`${baseUrl}/api/settings/fleet`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ ui_mode: 'simple' }),
    });
    assert.equal(putSimple.status, 200);
    const simpleJson = (await putSimple.json()) as { settings: { ui_mode: string } };
    assert.equal(simpleJson.settings.ui_mode, 'simple');
  } finally {
    nodeProxies.closeAll();
    tunnels.closeAll();
    server.close();
    server.closeAllConnections?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
