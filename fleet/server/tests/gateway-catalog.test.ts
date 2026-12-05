import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { ArtexClient } from '../artex-client.js';
import { loadConfig } from '../config.js';
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';

test('gateway cleanup checks the exact origin and subpath, rejects stale previews and repairs references', () => {
  const db = new FleetDB(':memory:', crypto.randomBytes(32));
  try {
    const add = (name: string, base_url: string, is_default = false) =>
      db.createLLMTemplate({ name, model: name, base_url, is_default, format: 'openai', api_key: '' });
    const old = add('old', 'https://models.example.test/team-two/v1', true);
    assert.throws(() => db.cleanupNonGatewayTemplates('', [old.id]));
    const gateway = 'https://models.example.test/team';
    db.saveSub2ApiConfig({ gateway_type: 'new-api', base_url: gateway });
    assert.throws(() => db.cleanupNonGatewayTemplates(gateway, [old.id]));
    const kept = add('custom name', 'https://MODELS.example.test:443/team/v1/');
    const task = db.createTaskTemplate({
      name: 'example', description: '', goal: '', llm_template_ids: [old.id, kept.id],
    });
    const other = add('new-api/old', 'https://models.example.test.invalid/team/v1');
    assert.deepEqual(db.gatewayTemplateCatalog().templates.map(t => t.id), [kept.id]);
    assert.throws(() => db.cleanupNonGatewayTemplates(gateway, [old.id]));
    assert.equal(db.listLLMTemplates().length, 3);
    assert.equal(db.cleanupNonGatewayTemplates(gateway, [old.id, other.id]), 2);
    assert.equal(db.getLLMTemplate(kept.id)?.is_default, true);
    assert.deepEqual(db.getTaskTemplate(task.id)?.llm_template_ids, [kept.id]);
    assert.equal(db.cleanupNonGatewayTemplates(gateway, []), 0);
  } finally {
    db.close();
  }
});

test('authenticated gateway imports use chat completions, honor the chosen default and avoid exposing secrets', async () => {
  const masterKey = crypto.randomBytes(32);
  const clientKey = crypto.randomUUID();
  const config = { ...loadConfig(), adminPassword: crypto.randomUUID() };
  const db = new FleetDB(':memory:', masterKey);
  const tunnels = new TunnelManager(db);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const app = createApiApp({ config, db, masterKey, tunnels, artexClient, orchestrator });
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const api = `http://127.0.0.1:${address.port}/api`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const post = (path: string, body: unknown) =>
      fetch(api + path, { method: 'POST', headers, body: JSON.stringify(body) });
    const cleanup = '/llm-templates/cleanup-non-gateway';
    assert.equal((await post(cleanup, {})).status, 401);
    const login = await post('/panel-auth/login', { password: config.adminPassword });
    headers.Authorization = `Bearer ${(await login.json() as { token: string }).token}`;
    const gateway = 'https://models.example.test';
    db.saveSub2ApiConfig({ gateway_type: 'new-api', base_url: gateway, client_api_key: clientKey });
    const old = db.createLLMTemplate({ name: 'legacy', model: 'x', format: 'openai', base_url: '', api_key: '' });
    const importPath = '/sub2api/import-templates';
    const items = [{ model: 'claude-example' }, { model: 'chat-example', is_default: true }];
    const failed = await post(importPath, { items: [...items, { model: 'wrong', base_url: 'https://elsewhere.invalid' }] });
    assert.equal(failed.status, 400);
    assert.equal(db.listLLMTemplates().length, 1);
    for (let i = 0; i < 2; i++) {
      const imported = await post(importPath, { items });
      assert.equal(imported.status, 200);
      assert.ok(!(await imported.text()).includes(clientKey));
    }
    const response = await fetch(api + '/llm-templates', { headers });
    const catalog = await response.json() as ReturnType<FleetDB['gatewayTemplateCatalog']>;
    assert.deepEqual(catalog.templates.map(t => t.model), ['chat-example', 'claude-example']);
    assert.equal(catalog.templates[0].is_default, true);
    assert.ok(catalog.templates.every(t => t.format === 'openai' && t.base_url === gateway + '/v1'));
    assert.deepEqual(catalog.legacy, [{ id: old.id, name: old.name }]);
    assert.equal((await post(cleanup, {})).status, 400);
    assert.equal((await post(cleanup, { gateway, ids: [old.id] })).status, 200);
    assert.equal(db.getLLMTemplate(old.id), null);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    tunnels.closeAll();
    db.close();
  }
});
