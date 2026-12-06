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
import { ReconForgeManager, type ReconHttpResponse } from '../recon-forge.js';
import { createApiApp } from '../routes.js';
import { TunnelManager } from '../tunnel.js';
import {
  buildMultiSheetXlsxBuffer,
  canonicalizeAssetTarget,
  extractCanonicalTargetsFromBuffer,
  inspectXlsxSheets,
} from '../xlsx-scope.js';

function createTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p14-'));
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

test('buildMultiSheetXlsxBuffer & inspectXlsxSheets exclude 概览/排除清单/全量候选域名 automatically', () => {
  const buf = buildMultiSheetXlsxBuffer([
    { name: '概览', headers: ['维度', '值'], rows: [['主题', 'ignored-overview.example']] },
    { name: 'Top20新资产', headers: ['#', '域名'], rows: [[1, 'pipingrock.com']] },
    { name: '域名汇总_新批', headers: ['#', '域名'], rows: [[1, 'murfy.fr']] },
    { name: '实例明细_新批', headers: ['域名', '访问地址'], rows: [['alpha.io', 'https://app.alpha.io/']] },
    { name: '排除清单', headers: ['域名', '原因'], rows: [['excluded-cn-only.com', '中文站点']] },
    { name: '全量候选域名', headers: ['域名', '在线'], rows: [['unverified-candidate.org', '否']] },
  ]);

  const sheets = inspectXlsxSheets('multi_report.xlsx', buf, 'auto');
  assert.equal(sheets.length, 6);
  assert.equal(sheets.find((s) => s.name === '概览')?.excluded_by_default, true);
  assert.equal(sheets.find((s) => s.name === '排除清单')?.excluded_by_default, true);
  assert.equal(sheets.find((s) => s.name === '全量候选域名')?.excluded_by_default, true);
  assert.equal(sheets.find((s) => s.name === '实例明细_新批')?.excluded_by_default, false);

  const smartCanon = extractCanonicalTargetsFromBuffer('multi_report.xlsx', buf, 'auto');
  const hosts = smartCanon.targets.map((t) => t.display.toLowerCase());
  assert.ok(hosts.includes('pipingrock.com'));
  assert.ok(hosts.includes('murfy.fr'));
  assert.ok(hosts.includes('https://app.alpha.io/'));
  assert.ok(!hosts.some((h) => h.includes('excluded-cn-only.com')));
  assert.ok(!hosts.some((h) => h.includes('unverified-candidate.org')));
  assert.ok(smartCanon.note.includes('排除清单'));

  // Explicit sheet override still allows targeting an excluded sheet intentionally
  const forcedExcl = extractCanonicalTargetsFromBuffer('multi_report.xlsx', buf, 'auto', {
    selectedSheets: ['排除清单'],
  });
  assert.deepEqual(
    forcedExcl.targets.map((t) => t.scope_value),
    ['excluded-cn-only.com'],
  );
});

test('ReconForgeManager executes full 5-stage Shodan + DNS + Probe pipeline and writes 6-sheet .xlsx', async () => {
  const { dir, db, config } = createTempEnv();
  try {
    db.saveReconConfig({
      shodan_api_key: 'mock-shodan-key',
      shodan_base_url: 'https://shodan.mock',
    });

    const alreadyRun = canonicalizeAssetTarget('already-run.com', 'auto')!;
    db.recordAssetTargets([
      {
        target_key: alreadyRun.key,
        display_value: alreadyRun.display,
        scope_kind: alreadyRun.scope_kind,
        source_file: 'batch1.xlsx',
        batch_id: 'b1',
        item_id: 'i1',
      },
    ]);

    const seenShodanQueries: string[] = [];
    const mockHttp = async (rawUrl: string): Promise<ReconHttpResponse> => {
      const u = new URL(rawUrl);
      if (u.hostname === 'shodan.mock') {
        const q = u.searchParams.get('query') || '';
        if (q) seenShodanQueries.push(q);
        if (u.pathname === '/shodan/host/count') {
          return {
            status: 200,
            headers: {},
            finalUrl: rawUrl,
            body: JSON.stringify({
              total: 100,
              facets: {
                domain: [
                  { value: 'already-run.com', count: 12 },
                  { value: 'cn-entity.com', count: 9 },
                  { value: 'pipingrock.com', count: 10 },
                  { value: 'murfy.fr', count: 8 },
                  { value: 'ai-target.ai', count: 7 },
                  { value: 'test.duckdns.org', count: 6 },
                  { value: 'cn-site.com', count: 5 },
                ],
              },
            }),
          };
        }
        if (u.pathname === '/shodan/host/search') {
          return {
            status: 200,
            headers: {},
            finalUrl: rawUrl,
            body: JSON.stringify({
              matches: [
                { ip_str: '1.1.1.1', port: 443, hostnames: ['n8n.pipingrock.com'], domains: ['pipingrock.com'], location: { country_code: 'US' } },
                { ip_str: '2.2.2.2', port: 443, hostnames: ['automate.murfy.fr'], domains: ['murfy.fr'], location: { country_code: 'FR' } },
                { ip_str: '3.3.3.3', port: 443, hostnames: ['n8n.cn-site.com'], domains: ['cn-site.com'], location: { country_code: 'CN' } },
                { ip_str: '4.4.4.4', port: 443, hostnames: ['n8n.cn-entity.com'], domains: ['cn-entity.com'], location: { country_code: 'DE' } },
              ],
            }),
          };
        }
      }

      if (u.hostname === 'n8n.pipingrock.com' && u.pathname === '/') {
        return { status: 200, headers: {}, finalUrl: rawUrl, body: '<title>n8n</title><div>n8n-editor-ui</div>' };
      }
      if (u.hostname === 'n8n.pipingrock.com' && u.pathname === '/rest/settings') {
        return {
          status: 200,
          headers: {},
          finalUrl: rawUrl,
          body: JSON.stringify({ data: { versionCli: '2.49.7', userManagement: { authenticationMethod: 'saml' } } }),
        };
      }
      if (u.hostname === 'pipingrock.com' && u.pathname === '/') {
        const longCopy = Array.from({ length: 140 }, (_, i) => `supplement${i}`).join(' ');
        return {
          status: 200,
          headers: {},
          finalUrl: rawUrl,
          body: `<title>Highest Quality Supplements &amp; Vitamins</title><p>${longCopy}</p>`,
        };
      }

      if (u.hostname === 'automate.murfy.fr' && u.pathname === '/') {
        return {
          status: 200,
          headers: {},
          finalUrl: rawUrl,
          body: '<title>n8n.io - Workflow Automation</title><meta name="n8n:config:sentry" content="n8n@2.49.6">',
        };
      }
      if (u.hostname === 'automate.murfy.fr' && u.pathname === '/rest/settings') {
        return {
          status: 200,
          headers: {},
          finalUrl: rawUrl,
          body: JSON.stringify({ data: { versionCli: '2.49.6', userManagement: { authenticationMethod: 'email' } } }),
        };
      }
      if (u.hostname === 'murfy.fr' && u.pathname === '/') {
        return { status: 200, headers: {}, finalUrl: rawUrl, body: '<title>Murfy Home Appliance Repair</title>' };
      }

      if (u.hostname === 'n8n.cn-entity.com' && u.pathname === '/') {
        return { status: 200, headers: {}, finalUrl: rawUrl, body: '<title>n8n.io</title><div>n8n-editor-ui</div>' };
      }
      if (u.hostname === 'n8n.cn-entity.com' && u.pathname === '/rest/settings') {
        return { status: 200, headers: {}, finalUrl: rawUrl, body: JSON.stringify({ data: { versionCli: '2.40.0' } }) };
      }
      if (u.hostname === 'cn-entity.com' && u.pathname === '/') {
        return { status: 200, headers: {}, finalUrl: rawUrl, body: '<title>中国某自动化科技有限公司</title>' };
      }

      throw new Error('Not found');
    };

    const mockDns = async (hostname: string): Promise<string[]> => {
      if (hostname === 'n8n.pipingrock.com') return ['1.1.1.1', '1.1.1.2'];
      if (hostname === 'automate.murfy.fr') return ['2.2.2.2'];
      if (hostname === 'n8n.cn-entity.com') return ['4.4.4.4'];
      throw new Error('NXDOMAIN');
    };

    const forge = new ReconForgeManager(db, config, {
      httpRequest: mockHttp,
      dnsResolve4: mockDns,
    });

    const initial = forge.startRun({
      preset: 'n8n',
      title: '第二批 n8n 测绘测试',
      exclude_tlds: ['ai'],
      shodan_pages: 1,
    });
    assert.equal(initial.status, 'running');

    let finalRun = initial;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 25));
      const cur = db.getReconRun(initial.id)!;
      finalRun = cur;
      if (cur.status !== 'running') break;
    }

    assert.equal(finalRun.status, 'completed', finalRun.error);
    assert.ok(seenShodanQueries.every((q) => q.includes('-country:CN -country:HK -country:MO -country:TW')));
    assert.equal(finalRun.funnel.dedup_skipped_count, 1);
    assert.equal(finalRun.funnel.excluded_tld_count, 1);
    assert.equal(finalRun.funnel.excluded_ddns_count, 1);
    assert.equal(finalRun.funnel.excluded_cn_region_count, 1);
    assert.equal(finalRun.funnel.excluded_cn_entities_count, 1);
    assert.equal(finalRun.funnel.verified_domains, 2);
    assert.equal(finalRun.funnel.verified_instances, 2);
    assert.equal(finalRun.summary.top20[0].domain, 'pipingrock.com');
    assert.equal(finalRun.summary.top20[0].sso, '是');

    const att = db.getAttachment(finalRun.attachment_id)!;
    assert.ok(att && fs.existsSync(att.stored_path));
    const outBuf = fs.readFileSync(att.stored_path);
    const sheetMeta = inspectXlsxSheets(att.original_name, outBuf, 'auto');
    assert.deepEqual(
      sheetMeta.map((s) => s.name),
      ['概览', 'Top20新资产', '域名汇总_新批', '实例明细_新批', '排除清单', '全量候选域名'],
    );
    const outCanon = extractCanonicalTargetsFromBuffer(att.original_name, outBuf, 'auto');
    const outHosts = outCanon.targets.map((t) => t.display);
    assert.ok(outHosts.some((h) => h.includes('n8n.pipingrock.com')));
    assert.ok(outHosts.some((h) => h.includes('automate.murfy.fr')));
    assert.ok(!outHosts.some((h) => h.includes('cn-entity.com')));
    assert.ok(!outHosts.some((h) => h.includes('duckdns.org')));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Recon API config masking, Shodan test endpoint, inspect-sheets and split-xlsx chunking work end-to-end', async () => {
  const { dir, masterKey, db, config } = createTempEnv();
  const mockShodan = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/api-info' && u.searchParams.get('key') === 'shodan-secret-token-9999') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ plan: 'oss', query_credits: 980, scan_credits: 50, unlocked: true }));
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid API key' }));
  });
  await new Promise<void>((resolve) => mockShodan.listen(0, '127.0.0.1', resolve));
  const mAddr = mockShodan.address();
  assert.ok(mAddr && typeof mAddr !== 'string');
  const shodanBase = `http://127.0.0.1:${mAddr.port}`;

  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-p14-proxy').digest('hex');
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
    const presetsRes = await fetch(`${baseUrl}/api/recon/presets`, { headers: { 'X-Fleet-API': '1' } });
    assert.equal(presetsRes.status, 200);
    const presetsJson = (await presetsRes.json()) as { presets: Array<{ id: string }> };
    assert.ok(presetsJson.presets.some((p) => p.id === 'n8n'));

    const putCfg = await fetch(`${baseUrl}/api/recon/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        shodan_api_key: 'shodan-secret-token-9999',
        shodan_base_url: shodanBase,
      }),
    });
    assert.equal(putCfg.status, 200);
    const putText = await putCfg.text();
    assert.ok(!putText.includes('shodan-secret-token-9999'), 'Raw Shodan API key must never be returned');
    const cfgJson = JSON.parse(putText) as { config: { has_shodan_api_key: boolean; shodan_api_key_hint: string } };
    assert.equal(cfgJson.config.has_shodan_api_key, true);
    assert.equal(cfgJson.config.shodan_api_key_hint, 'shod...9999');

    const testShodanRes = await fetch(`${baseUrl}/api/recon/test-shodan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: '{}',
    });
    assert.equal(testShodanRes.status, 200);
    const testShodanJson = (await testShodanRes.json()) as { ok: boolean; plan: string; query_credits: number };
    assert.equal(testShodanJson.ok, true);
    assert.equal(testShodanJson.plan, 'oss');
    assert.equal(testShodanJson.query_credits, 980);

    // Record 1 historical target so split-xlsx filters it
    const seenRec = canonicalizeAssetTarget('https://seen.example.com/', 'auto')!;
    db.recordAssetTargets([
      {
        target_key: seenRec.key,
        display_value: seenRec.display,
        scope_kind: seenRec.scope_kind,
        source_file: 'old.xlsx',
        batch_id: 'b0',
        item_id: 'i0',
      },
    ]);

    const bigXlsx = buildMultiSheetXlsxBuffer([
      { name: '概览', headers: ['summary'], rows: [['ignore.example.org']] },
      {
        name: '实例明细_新批',
        headers: ['标签', '访问地址'],
        rows: [
          ['seen', 'https://seen.example.com/'],
          ['t1', 'https://t1.example.com/'],
          ['t2', 'https://t2.example.com/'],
          ['t3', 'https://t3.example.com/'],
          ['t4', 'https://t4.example.com/'],
          ['t5', 'https://t5.example.com/'],
        ],
      },
      { name: '排除清单', headers: ['域名'], rows: [['blocked.cn']] },
    ]);

    const upRes = await fetch(`${baseUrl}/api/attachments/upload?filename=big_batch.xlsx`, {
      method: 'POST',
      headers: { 'X-Fleet-API': '1', 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(bigXlsx),
    });
    assert.equal(upRes.status, 201);
    const upJson = (await upRes.json()) as { attachment: { id: string } };

    const inspRes = await fetch(`${baseUrl}/api/recon/inspect-sheets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ attachment_id: upJson.attachment.id }),
    });
    assert.equal(inspRes.status, 200);
    const inspJson = (await inspRes.json()) as { sheets: Array<{ name: string; excluded_by_default: boolean }> };
    assert.equal(inspJson.sheets.find((s) => s.name === '排除清单')?.excluded_by_default, true);
    assert.equal(inspJson.sheets.find((s) => s.name === '实例明细_新批')?.excluded_by_default, false);

    const splitRes = await fetch(`${baseUrl}/api/recon/split-xlsx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        attachment_id: upJson.attachment.id,
        selected_sheets: ['实例明细_新批'],
        chunk_size: 2,
        max_files: 10,
        dedup_targets: true,
      }),
    });
    assert.equal(splitRes.status, 200);
    const splitJson = (await splitRes.json()) as {
      parts: Array<{ attachment: { id: string; original_name: string }; targets_count: number }>;
      fresh_targets: number;
      skipped_duplicates: number;
    };
    assert.equal(splitJson.skipped_duplicates, 1);
    assert.equal(splitJson.fresh_targets, 5);
    assert.equal(splitJson.parts.length, 3);
    assert.deepEqual(
      splitJson.parts.map((p) => p.targets_count),
      [2, 2, 1],
    );

    const dlRes = await fetch(`${baseUrl}/api/attachments/${splitJson.parts[0].attachment.id}/download`);
    assert.equal(dlRes.status, 200);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    const parsedPart = extractCanonicalTargetsFromBuffer(splitJson.parts[0].attachment.original_name, dlBuf);
    assert.equal(parsedPart.targets.length, 2);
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

test('Asset registry keeps strictly root domains (eTLD+1) and drops subdomains and standalone pure IPs', () => {
  const { dir, db } = createTempEnv();
  try {
    db.recordAssetTargets([
      {
        target_key: 'domain:n8n.pipingrock.com',
        display_value: 'n8n.pipingrock.com',
        scope_kind: 'subdomain',
        source_file: 'legacy.xlsx',
        batch_id: 'stack-upload:1',
        item_id: '1',
      },
      {
        target_key: 'domain:auto.simple.biz',
        display_value: 'auto.simple.biz',
        scope_kind: 'subdomain',
        source_file: 'legacy.xlsx',
        batch_id: 'stack-upload:1',
        item_id: '1',
      },
      {
        target_key: 'url:https://n8n.simple.biz:5678/rest/settings',
        display_value: 'https://n8n.simple.biz:5678/rest/settings',
        scope_kind: 'subdomain',
        source_file: 'legacy.xlsx',
        batch_id: 'stack-upload:1',
        item_id: '1',
      },
      {
        target_key: 'domain:flow.acme.co.uk',
        display_value: 'flow.acme.co.uk',
        scope_kind: 'subdomain',
        source_file: 'legacy.xlsx',
        batch_id: 'registry-import:2',
        item_id: '2',
      },
      {
        target_key: 'ip:104.223.119.143',
        display_value: '104.223.119.143',
        scope_kind: 'ip',
        source_file: 'legacy.xlsx',
        batch_id: 'stack-upload:1',
        item_id: '1',
      },
    ]);

    const stats = db.normalizeAssetRegistryInPlace();
    assert.equal(stats.before, 5);
    assert.equal(stats.after, 3);
    assert.equal(stats.removed, 2);

    const reg = db.queryAssetRegistryRootItems(50);
    assert.equal(reg.total_unique_targets, 3);
    assert.deepEqual(
      reg.items.map((x) => x.display_value).sort(),
      ['acme.co.uk', 'pipingrock.com', 'simple.biz'],
    );

    const subUrl = canonicalizeAssetTarget('https://automate.murfy.fr/login', 'root_domain');
    assert.equal(subUrl?.key, 'domain:murfy.fr');
    assert.equal(subUrl?.display, 'murfy.fr');

    const pureIp = canonicalizeAssetTarget('http://192.3.8.154:8080/', 'root_domain');
    assert.equal(pureIp, null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('End-to-end simulated fire-stack dispatch: 6-sheet workbook -> ammo stack -> gate-cookie idle node (s2/s4 -> S5) -> upload & smart scopes', async () => {
  const { dir, masterKey, db, config } = createTempEnv();
  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-sim-fire').digest('hex');
  const nodeProxies = new NodeProxyManager('127.0.0.1', proxySecret);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);

  let uploadedFilesCount = 0;
  let uploadedBytes = 0;
  const createdTaskBodies: Array<Record<string, unknown>> = [];
  const receivedScopes: Array<{ kind: string; value: string }> = [];

  // Simulated subpath-gated ARTEX node (root API requires Cookie: artex_gate=sim_gate_123)
  const simNodeServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const cookieHdr = String(req.headers.cookie || '');
    // Subpath /sim_gate_123/api/health returns 404 so client exercises artex_gate root fallback
    if (u.pathname.startsWith('/sim_gate_123/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    if (!cookieHdr.includes('artex_gate=sim_gate_123')) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'missing gate cookie' }));
      return;
    }
    if (u.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: 'sim-1.0' }));
      return;
    }
    if (u.pathname === '/api/auth/login' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'sim-jwt-token' }));
      return;
    }
    if (u.pathname === '/api/tasks' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          { id: 1, name: 'legacy-manual-job', status: 'done' },
          { id: 2, name: 's2', status: 'paused' },
          { id: 3, name: 'S4-prev_batch', status: 'done' },
        ]),
      );
      return;
    }
    if (u.pathname === '/api/llm-profiles' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ id: 1, name: 'default-deepseek', model: 'deepseek-v4.1-flash', is_default: true }]));
      return;
    }
    if (u.pathname === '/api/chat/upload' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const total = Buffer.concat(chunks);
        uploadedFilesCount++;
        uploadedBytes = total.length;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            attachments: [
              {
                name: 'n8n_sim_batch_2026-12-06.xlsx',
                path: 'uploads/n8n_sim_batch_2026-12-06.xlsx',
                abs: '/opt/artex/data/uploads/n8n_sim_batch_2026-12-06.xlsx',
                size: total.length,
              },
            ],
          }),
        );
      });
      return;
    }
    if (u.pathname === '/api/tasks' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        createdTaskBodies.push(parsedBody);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 5, name: parsedBody.name, status: 'running' }));
      });
      return;
    }
    if (/^\/api\/tasks\/\d+\/scope$/.test(u.pathname) && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { kind: string; value: string };
        receivedScopes.push({ kind: b.kind, value: b.value });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise<void>((resolve) => simNodeServer.listen(0, '127.0.0.1', () => resolve()));
  const simPort = (simNodeServer.address() as { port: number }).port;

  const app = createApiApp({ config, db, masterKey, tunnels, nodeProxies, artexClient, orchestrator });
  const apiServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => apiServer.once('listening', resolve));
  const apiPort = (apiServer.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${apiPort}`;

  try {
    // 1. Onboard the simulated subpath-gated ARTEX node via batch-connect-url
    const connRes = await fetch(`${baseUrl}/api/nodes/batch-connect-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        urls_text: `http://127.0.0.1:${simPort}/sim_gate_123/`,
        artex_password: 'sim-password',
      }),
    });
    assert.equal(connRes.status, 200);
    const connJson = (await connRes.json()) as { results: Array<{ ok: boolean; node?: { id: string } }> };
    assert.equal(connJson.results[0]?.ok, true);
    const simNodeId = connJson.results[0].node!.id;

    // 2. Build a 6-sheet workbook and push it onto the ammo stack
    const xlsxBuf = buildMultiSheetXlsxBuffer([
      { name: '概览', headers: ['项目', '说明'], rows: [['说明', 'ignore-overview.example']] },
      { name: 'Top20新资产', headers: ['#', '域名'], rows: [[1, 'pipingrock.com']] },
      { name: '域名汇总_新批', headers: ['#', '域名'], rows: [[1, 'pipingrock.com'], [2, 'murfy.fr']] },
      {
        name: '实例明细_新批',
        headers: ['域名', '实例主机', '访问地址'],
        rows: [
          ['pipingrock.com', 'n8n.pipingrock.com', 'https://n8n.pipingrock.com/'],
          ['murfy.fr', 'automate.murfy.fr', 'https://automate.murfy.fr/'],
        ],
      },
      { name: '排除清单', headers: ['域名', '排除原因'], rows: [['blocked-cn.cn', '大中华区']] },
      { name: '全量候选域名', headers: ['域名', '在线'], rows: [['unverified-cand.org', '否']] },
    ]);

    const upRes = await fetch(`${baseUrl}/api/attachments/upload?filename=n8n_sim_batch_2026-12-06.xlsx`, {
      method: 'POST',
      headers: { 'X-Fleet-API': '1', 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(xlsxBuf),
    });
    const upJson = (await upRes.json()) as { attachment: { id: string } };

    const stkUpRes = await fetch(`${baseUrl}/api/recon/stack/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ attachment_id: upJson.attachment.id }),
    });
    assert.equal(stkUpRes.status, 201);

    // 3. Probe idle status (node has paused s2 + done S4 -> is_idle=true, next_seq=5)
    const idleRes = await fetch(`${baseUrl}/api/dispatch/idle-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ paused_as_idle: true }),
    });
    const idleJson = (await idleRes.json()) as {
      nodes: Array<{ node_id: string; is_idle: boolean; paused_count: number; next_seq: number }>;
    };
    const hitIdle = idleJson.nodes.find((n) => n.node_id === simNodeId)!;
    assert.equal(hitIdle.is_idle, true);
    assert.equal(hitIdle.paused_count, 1);
    assert.equal(hitIdle.next_seq, 5);

    // 4. Create task Template & Fire from stack (simulating clicking "创建并下发给空闲机器")
    const tpl = db.createTaskTemplate({
      name: '标准盘点模板',
      category: 'AI网关核查',
      description: '请读取附件 {file_path} 开展核查。',
      goal: '围绕 {target} 与清单 {file_path} 输出结构化结论。',
    });

    const fireRes = await fetch(`${baseUrl}/api/dispatch/fire-stack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        template_id: tpl.id,
        name: 'n8n_sim_batch_2026-12-06',
        use_seq_rule: true,
        max_count: 1,
      }),
    });
    assert.equal(fireRes.status, 201);
    const fireJson = (await fireRes.json()) as {
      dispatched: Array<{ task_name: string; remote_task_id: string; scopes_count: number }>;
    };
    assert.equal(fireJson.dispatched.length, 1);
    assert.equal(fireJson.dispatched[0].task_name, 'S5-n8n_sim_batch_2026-12-06');
    assert.equal(uploadedFilesCount, 1);
    assert.ok(uploadedBytes > 500);
    assert.equal(createdTaskBodies[0]?.name, 'S5-n8n_sim_batch_2026-12-06');
    assert.match(String(createdTaskBodies[0]?.description || ''), /\/opt\/artex\/data\/uploads\/n8n_sim_batch_2026-12-06\.xlsx/);

    // Verify smart sheet exclusion: blocked-cn.cn / unverified-cand.org / ignore-overview.example never entered scopes
    const scopeVals = receivedScopes.map((s) => s.value);
    assert.ok(scopeVals.includes('pipingrock.com'));
    assert.ok(scopeVals.includes('n8n.pipingrock.com'));
    assert.ok(!scopeVals.includes('blocked-cn.cn'));
    assert.ok(!scopeVals.includes('unverified-cand.org'));
    assert.ok(!scopeVals.includes('ignore-overview.example'));

    // Verify stack item popped to dispatched
    assert.equal(db.countReadyAmmoStack(), 0);
    const dispList = db.listAmmoStack({ status: 'dispatched', limit: 5 });
    assert.equal(dispList[0].dispatched_task_name, 'S5-n8n_sim_batch_2026-12-06');
  } finally {
    nodeProxies.closeAll();
    tunnels.closeAll();
    apiServer.close();
    apiServer.closeAllConnections?.();
    simNodeServer.close();
    simNodeServer.closeAllConnections?.();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
