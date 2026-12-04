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
import { FleetDB } from '../db.js';
import { FleetOrchestrator } from '../deployer.js';
import { NodeProxyManager } from '../node-proxy.js';
import { createApiApp } from '../routes.js';
import { AutoSyncScheduler } from '../scheduler.js';
import { TunnelManager } from '../tunnel.js';
import { ensureGoalPassesArtexGate, extractScopesFromAttachmentBuffer } from '../xlsx-scope.js';

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Build a valid ZIP/.xlsx archive buffer using Node built-in zlib (zero extra deps). */
function buildTestZip(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, 'utf8');
    const compressed = zlib.deflateRawSync(raw);
    const sum = crc32(raw);

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(sum, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    nameBuf.copy(lfh, 30);

    const localChunk = Buffer.concat([lfh, compressed]);
    localParts.push(localChunk);

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(sum, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdh, 46);
    cdParts.push(cdh);

    offset += localChunk.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeSampleXlsx(targets: string[], linkUrl?: string, inlineTarget?: string): Buffer {
  const shared = targets.map((t) => `<si><t>${t}</t></si>`).join('');
  const cells = targets
    .map((_, i) => `<c r="A${i + 1}" t="s"><v>${i}</v></c>`)
    .join('');
  const inlineCell = inlineTarget ? `<c r="B1" t="inlineStr"><is><t>${inlineTarget}</t></is></c>` : '';
  const entries = [
    {
      name: 'xl/sharedStrings.xml',
      content: `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${shared}</sst>`,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">${cells}${inlineCell}</row></sheetData></worksheet>`,
    },
  ];
  if (linkUrl) {
    entries.push({
      name: 'xl/worksheets/_rels/sheet1.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${linkUrl}" TargetMode="External"/></Relationships>`,
    });
  }
  return buildTestZip(entries);
}

test('extractScopesFromAttachmentBuffer parses .xlsx, .csv, falls back gracefully, and ensureGoalPassesArtexGate adds anchor', () => {
  const xlsx = makeSampleXlsx(
    ['https://portal.acme.com/login', '10.20.30.0/24', '192.168.50.8', 'ignored-file.xlsx'],
    'https://admin.acme.com:8443',
    'inline-api.acme.org',
  );
  const res = extractScopesFromAttachmentBuffer('targets-batch.xlsx', xlsx, 'auto');
  assert.equal(res.parsed, true);
  assert.equal(res.fallback_to_agent, false);
  const keys = res.scopes.map((s) => `${s.kind}:${s.value}`);
  assert.ok(keys.includes('subdomain:portal.acme.com'));
  assert.ok(keys.includes('subdomain:inline-api.acme.org'));
  assert.ok(keys.includes('subdomain:admin.acme.com'));
  assert.ok(keys.includes('cidr:10.20.30.0/24'));
  assert.ok(!keys.includes('ip:10.20.30.0'));
  assert.ok(keys.includes('ip:192.168.50.8'));
  assert.ok(!keys.some((k) => k.includes('schemas.openxmlformats.org')));
  assert.ok(!keys.some((k) => k.includes('ignored-file.xlsx')));

  const csvRes = extractScopesFromAttachmentBuffer(
    'hosts.csv',
    Buffer.from('target,note\napi.demo.net,primary\n172.16.0.10,internal\n', 'utf8'),
  );
  assert.equal(csvRes.parsed, true);
  assert.ok(csvRes.scopes.some((s) => s.value === 'api.demo.net'));
  assert.ok(csvRes.scopes.some((s) => s.value === '172.16.0.10'));

  const badBin = extractScopesFromAttachmentBuffer('legacy.xls', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x00, 0x01]));
  assert.equal(badBin.parsed, false);
  assert.equal(badBin.fallback_to_agent, true);
  assert.equal(badBin.scopes.length, 0);

  const shortGoal = ensureGoalPassesArtexGate('根据表格开展全面渗透测试', '/opt/artex/drafts/g1/uploads/a.xlsx', 'a.xlsx');
  assert.ok(Buffer.byteLength(shortGoal, 'utf8') >= 80);
  assert.ok(shortGoal.includes('/opt/artex/drafts/g1/uploads/a.xlsx'));

  const longChineseGoal = '根据附带清单开展全量资产安全渗透测试，重点验证未授权访问、越权与高危注入问题并输出完整可复现验证报告。';
  const gatedChinese = ensureGoalPassesArtexGate(
    longChineseGoal,
    '/opt/artex/drafts/g1/uploads/目标资产清单2026.xlsx',
    '目标资产清单2026.xlsx',
  );
  assert.ok(/(^|\s)\/[a-z0-9_-]+(\/[a-z0-9_.-]+)+/i.test(gatedChinese));

  const formulaZip = buildTestZip([
    {
      name: 'xl/worksheets/worksheet1.xml',
      content:
        '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="str"><f>HYPERLINK(&quot;https://hyper.acme.net/admin&quot;,&quot;后台&quot;)</f><v>后台</v></c></row></sheetData></worksheet>',
    },
  ]);
  const formulaRes = extractScopesFromAttachmentBuffer('worksheet-custom.xlsx', formulaZip, 'auto');
  assert.equal(formulaRes.parsed, true);
  assert.ok(formulaRes.scopes.some((s) => s.kind === 'subdomain' && s.value === 'hyper.acme.net'));
});

interface MockNodeState {
  name: string;
  tasks: Array<{ id: number; status: string; name?: string }>;
  uploadedFiles: string[];
  createdTasks: Array<Record<string, unknown>>;
  addedScopes: Array<{ taskId: string; kind: string; value: string }>;
  templates: Array<{ id: number; name: string; description: string; goal: string; category_id: number | null; intercept_rules: unknown[] }>;
  categories?: Array<{ id: number; name: string }>;
}

async function startMockArtexNode(initial: Partial<MockNodeState> & { name: string }): Promise<{
  state: MockNodeState;
  url: string;
  server: http.Server;
}> {
  const state: MockNodeState = {
    name: initial.name,
    tasks: initial.tasks ? [...initial.tasks] : [],
    uploadedFiles: [],
    createdTasks: [],
    addedScopes: [],
    templates: initial.templates ? [...initial.templates] : [],
    categories: initial.categories,
  };
  let nextTaskId = 100;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyBuf = Buffer.concat(chunks);
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (url.pathname === '/api/health') {
      json(200, { ok: true, version: '0.3.16', initialized: true });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      json(200, { token: 'mock-jwt' });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/tasks') {
      json(200, { tasks: state.tasks });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/task-categories') {
      json(200, { categories: state.categories ?? [{ id: 9, name: 'Web 专项' }] });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/task-templates') {
      json(200, { templates: state.templates });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/llm-profiles') {
      json(200, { profiles: [] });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/chat/upload') {
      const raw = bodyBuf.toString('latin1');
      const matches = Array.from(raw.matchAll(/filename="([^"]+)"/g)).map((m) => m[1]);
      const names = matches.length > 0 ? matches : ['file.xlsx'];
      for (const fname of names) {
        state.uploadedFiles.push(fname);
      }
      json(200, {
        attachments: names.map((fname) => ({
          name: fname,
          path: `uploads/${fname}`,
          size: bodyBuf.length,
          abs: `/work/drafts/staging/uploads/${fname}`,
        })),
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/tasks') {
      const body = JSON.parse(bodyBuf.toString('utf8')) as Record<string, unknown>;
      nextTaskId++;
      state.createdTasks.push(body);
      state.tasks.push({ id: nextTaskId, status: 'running', name: String(body.name || '') });
      json(201, { id: nextTaskId, ...body });
      return;
    }
    const scopeMatch = /^\/api\/tasks\/(\d+)\/scope$/.exec(url.pathname);
    if (req.method === 'POST' && scopeMatch) {
      const body = JSON.parse(bodyBuf.toString('utf8')) as { kind: string; value: string };
      state.addedScopes.push({ taskId: scopeMatch[1], kind: body.kind, value: body.value });
      json(201, { ok: true });
      return;
    }
    json(200, {});
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  return { state, url: `http://127.0.0.1:${addr.port}`, server };
}

test('End-to-end remote template pull, idle-only 1:1 .xlsx dispatch, scope writing, and background auto-watch queue', async () => {
  const nIdle = await startMockArtexNode({
    name: 'node-idle-1',
    tasks: [],
    templates: [
      {
        id: 5,
        name: 'ARTEX 原生 Web 资产盘点模板',
        description: '对目标清单开展综合梳理 {file}',
        goal: '全面梳理附件 {file_path} 中列出的资产并验证核心高危漏洞与越权问题，提交可复现证据链。',
        category_id: 9,
        intercept_rules: [{ action: 'block', kind: 'domain_suffix', pattern: 'gov.cn', note: 'no gov', enabled: true }],
      },
    ],
  });
  const nPaused = await startMockArtexNode({
    name: 'node-paused-2',
    tasks: [{ id: 1, status: 'paused', name: 'old paused' }],
  });
  const nBusy = await startMockArtexNode({
    name: 'node-busy-3',
    tasks: [{ id: 2, status: 'running', name: 'active scan' }],
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p8-api-'));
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
  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-p8-proxy').digest('hex');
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
    // Register all 3 mock ARTEX nodes via URL direct mode
    for (const m of [nIdle, nPaused, nBusy]) {
      const u = new URL(m.url);
      db.createNode({
        name: m.state.name,
        host: u.hostname,
        artex_port: Number(u.port),
        artex_url: m.url,
        access_mode: 'direct',
        artex_password: 'test-password',
      });
    }

    // 1. Pull remote templates from ARTEX nodes
    const remoteRes = await fetch(`${baseUrl}/api/task-templates/remote`, { headers: { 'X-Fleet-API': '1' } });
    assert.equal(remoteRes.status, 200);
    const remoteJson = (await remoteRes.json()) as {
      nodes: Array<{ node_name: string; templates: Array<{ name: string; category: string }> }>;
    };
    const foundTpl = remoteJson.nodes.flatMap((n) => n.templates)[0];
    assert.equal(foundTpl.name, 'ARTEX 原生 Web 资产盘点模板');
    assert.equal(foundTpl.category, 'Web 专项');

    const pullRes = await fetch(`${baseUrl}/api/task-templates/pull-from-nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ templates: [foundTpl] }),
    });
    assert.equal(pullRes.status, 200);
    const pullJson = (await pullRes.json()) as { imported_count: number; templates: Array<{ id: string; name: string }> };
    assert.equal(pullJson.imported_count, 1);
    const pulledTplId = pullJson.templates[0].id;

    // 2. Idle check with paused_as_idle=0 vs paused_as_idle=1
    const idleStrict = (await (
      await fetch(`${baseUrl}/api/dispatch/idle-nodes?paused_as_idle=0`, { headers: { 'X-Fleet-API': '1' } })
    ).json()) as { nodes: Array<{ node_name: string; is_idle: boolean }> };
    assert.deepEqual(
      idleStrict.nodes.filter((n) => n.is_idle).map((n) => n.node_name),
      ['node-idle-1'],
    );

    const idleLenient = (await (
      await fetch(`${baseUrl}/api/dispatch/idle-nodes?paused_as_idle=1`, { headers: { 'X-Fleet-API': '1' } })
    ).json()) as { nodes: Array<{ node_name: string; is_idle: boolean }> };
    assert.deepEqual(
      idleLenient.nodes.filter((n) => n.is_idle).map((n) => n.node_name).sort(),
      ['node-idle-1', 'node-paused-2'],
    );

    // 3. Upload 3 files: 2 valid .xlsx + 1 unreadable .xls fallback
    const uploadOne = async (filename: string, buf: Buffer): Promise<string> => {
      const res = await fetch(`${baseUrl}/api/attachments/upload`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Fleet-API': '1',
          'X-File-Name': encodeURIComponent(filename),
        },
        body: new Uint8Array(buf),
      });
      assert.equal(res.status, 201);
      const j = (await res.json()) as { attachment: { id: string } };
      return j.attachment.id;
    };

    const att1 = await uploadOne('batch-a.xlsx', makeSampleXlsx(['app-a.example.com', '10.1.1.5']));
    const att2 = await uploadOne('batch-b.xlsx', makeSampleXlsx(['api-b.example.org']));
    const att3 = await uploadOne('legacy-c.xls', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x99]));

    // Inspect endpoints check
    const inspRes = await fetch(`${baseUrl}/api/dispatch/attachments/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ attachment_ids: [att1, att2, att3] }),
    });
    assert.equal(inspRes.status, 200);
    const inspJson = (await inspRes.json()) as { results: Record<string, { scopes: unknown[]; fallback_to_agent: boolean }> };
    assert.equal(inspJson.results[att1].scopes.length, 2);
    assert.equal(inspJson.results[att3].fallback_to_agent, true);

    // 4. Create file batch with paused_as_idle=false & auto_watch=true -> only 1 idle node receives batch-a.xlsx!
    const createBatchRes = await fetch(`${baseUrl}/api/dispatch/file-batches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        template_id: pulledTplId,
        attachment_ids: [att1, att2, att3],
        paused_as_idle: false,
        auto_watch: true,
        dispatch_immediately: true,
      }),
    });
    assert.equal(createBatchRes.status, 201);
    const b1 = (await createBatchRes.json()) as {
      dispatched_now: number;
      skipped_pending: number;
      batch: {
        id: string;
        status: string;
        counts: { dispatched: number; pending: number };
        items: Array<{ file_name: string; status: string; assigned_node_name: string; parsed_scopes_count: number }>;
      };
    };
    assert.equal(b1.dispatched_now, 1);
    assert.equal(b1.skipped_pending, 2);
    assert.equal(b1.batch.status, 'active');
    assert.deepEqual(nIdle.state.uploadedFiles, ['batch-a.xlsx']);
    assert.equal(nPaused.state.uploadedFiles.length, 0);
    assert.equal(nBusy.state.uploadedFiles.length, 0);
    assert.equal(nIdle.state.addedScopes.length, 2);

    // 5. Complete nBusy's running task and run background auto-watch tick -> nBusy receives ONLY batch-b.xlsx!
    nBusy.state.tasks[0].status = 'completed';
    const dispatchedTick1 = await orchestrator.tickAutoWatchFileBatches();
    assert.equal(dispatchedTick1, 1);
    assert.deepEqual(nBusy.state.uploadedFiles, ['batch-b.xlsx']);
    assert.equal(nBusy.state.addedScopes.length, 1);
    assert.equal(nPaused.state.uploadedFiles.length, 0);

    // 6. Toggle paused_as_idle=true -> nPaused receives unreadable legacy-c.xls cleanly & batch completes!
    const patchRes = await fetch(`${baseUrl}/api/dispatch/file-batches/${b1.batch.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({ paused_as_idle: true }),
    });
    assert.equal(patchRes.status, 200);

    const dispatchedTick2 = await orchestrator.tickAutoWatchFileBatches();
    assert.equal(dispatchedTick2, 1);
    assert.deepEqual(nPaused.state.uploadedFiles, ['legacy-c.xls']);
    assert.equal(nPaused.state.addedScopes.length, 0);
    assert.ok(Buffer.byteLength(String(nPaused.state.createdTasks[0].goal || ''), 'utf8') >= 80);

    const finalBatchesRes = await fetch(`${baseUrl}/api/dispatch/file-batches`, { headers: { 'X-Fleet-API': '1' } });
    const finalJson = (await finalBatchesRes.json()) as {
      batches: Array<{ status: string; counts: { dispatched: number; pending: number } }>;
    };
    assert.equal(finalJson.batches[0].status, 'completed');
    assert.equal(finalJson.batches[0].counts.dispatched, 3);
    assert.equal(finalJson.batches[0].counts.pending, 0);
  } finally {
    scheduler.stop();
    nodeProxies.closeAll();
    tunnels.closeAll();
    server.close();
    server.closeAllConnections?.();
    for (const m of [nIdle, nPaused, nBusy]) {
      m.server.close();
      m.server.closeAllConnections?.();
    }
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Round 4: plan_heartbeat_seconds, 3-state target_gate_mode, shared template_attachment_ids, and multi-node task-categories', async () => {
  const nA = await startMockArtexNode({
    name: 'cat-node-a',
    tasks: [],
    categories: [
      { id: 1, name: 'Web 安全' },
      { id: 2, name: 'API 安全' },
    ],
  });
  const nB = await startMockArtexNode({
    name: 'cat-node-b',
    tasks: [],
    categories: [
      { id: 10, name: 'API 安全' },
      { id: 11, name: '内网渗透' },
    ],
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-round4-'));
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
  const tunnels = new TunnelManager(db);
  const proxySecret = crypto.createHmac('sha256', masterKey).update('test-p8-round4').digest('hex');
  const nodeProxies = new NodeProxyManager('127.0.0.1', proxySecret);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const scheduler = new AutoSyncScheduler(db, orchestrator);
  const app = createApiApp({ config, db, masterKey, tunnels, nodeProxies, artexClient, orchestrator, scheduler });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));

  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const addNode = (name: string, artexUrl: string) => {
      const u = new URL(artexUrl);
      return db.createNode({
        name,
        host: u.hostname,
        artex_port: Number(u.port),
        artex_url: artexUrl,
        access_mode: 'direct',
        artex_password: 'test-password',
      });
    };
    const nodeA = addNode('node-a', nA.url);
    addNode('node-b', nB.url);
    addNode('node-dead', 'http://127.0.0.1:1');

    // 1. Create template with <600 heartbeat -> clamps to 600, then update to 900 + off/auto
    const createTplRes = await fetch(`${baseUrl}/api/task-templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        name: '原生对齐测试模板',
        category: 'API 安全',
        description: '测试模板描述 {target}',
        goal: '对目标 {target} 开展安全测试并核查权限控制与输入校验漏洞。',
        plan_heartbeat_seconds: 300,
        target_gate_mode: 'auto',
      }),
    });
    assert.equal(createTplRes.status, 201);
    const createdTpl = ((await createTplRes.json()) as { template: Record<string, unknown> }).template;
    assert.equal(createdTpl.plan_heartbeat_seconds, 600);
    assert.equal(createdTpl.target_gate_mode, 'auto');
    assert.equal(createdTpl.target_gate, true);
    assert.equal(createdTpl.timeout_seconds, 0);

    const updTplRes = await fetch(`${baseUrl}/api/task-templates/${createdTpl.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
      body: JSON.stringify({
        plan_heartbeat_seconds: 900,
        target_gate_mode: 'off',
      }),
    });
    assert.equal(updTplRes.status, 200);
    const updatedTpl = ((await updTplRes.json()) as { template: Record<string, unknown> }).template;
    assert.equal(updatedTpl.plan_heartbeat_seconds, 900);
    assert.equal(updatedTpl.target_gate_mode, 'off');
    assert.equal(updatedTpl.target_gate, false);

    // 2. Unified multi-node category endpoint aggregates, deduplicates & ignores offline nodes
    const catRes = await fetch(`${baseUrl}/api/cluster/task-categories`, { headers: { 'X-Fleet-API': '1' } });
    assert.equal(catRes.status, 200);
    const catJson = (await catRes.json()) as {
      categories: Array<{ name: string; template_count: number; nodes: Array<{ id: string; name: string }> }>;
    };
    const apiCat = catJson.categories.find((c) => c.name === 'API 安全');
    assert.ok(apiCat);
    assert.equal(apiCat.nodes.length, 2);
    assert.equal(apiCat.template_count, 1);
    assert.ok(catJson.categories.some((c) => c.name === 'Web 安全' && c.nodes.length === 1));
    assert.ok(catJson.categories.some((c) => c.name === '内网渗透' && c.nodes.length === 1));

    // 3. Shared template attachment + 3-state target_gate_mode ('auto' omits, 'on' sends true, 'off' sends false)
    const uploadRaw = async (fname: string, buf: Buffer) => {
      const r = await fetch(`${baseUrl}/api/attachments/upload?filename=${encodeURIComponent(fname)}`, {
        method: 'POST',
        headers: { 'X-Fleet-API': '1', 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(buf),
      });
      assert.equal(r.status, 201);
      return ((await r.json()) as { attachment: { id: string } }).attachment.id;
    };
    const xlsxAtt = await uploadRaw('targets.xlsx', makeSampleXlsx(['app.r4.example.com']));
    const sharedAtt = await uploadRaw('rules-readme.txt', Buffer.from('scope notes', 'utf8'));

    const postFileBatch = async (gateMode: 'auto' | 'on' | 'off', heartbeatSeconds: number) => {
      nA.state.tasks = [];
      const r = await fetch(`${baseUrl}/api/dispatch/file-batches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Fleet-API': '1' },
        body: JSON.stringify({
          template_id: String(createdTpl.id),
          attachment_ids: [xlsxAtt],
          dispatch_immediately: true,
          config: {
            node_ids: [nodeA.id],
            template_attachment_ids: [sharedAtt],
            plan_heartbeat_seconds: heartbeatSeconds,
            target_gate_mode: gateMode,
            goal_template: '请依据附件 {file_path} 对全部目标开展安全检查并提交可复现验证报告。',
          },
        }),
      });
      assert.equal(r.status, 201);
      return (await r.json()) as { dispatched_now: number };
    };

    const rAuto = await postFileBatch('auto', 900);
    assert.equal(rAuto.dispatched_now, 1);
    assert.deepEqual(nA.state.uploadedFiles, ['targets.xlsx', 'rules-readme.txt']);
    assert.equal('target_gate' in nA.state.createdTasks[0], false);
    assert.equal(nA.state.createdTasks[0].plan_heartbeat_seconds, 900);

    await postFileBatch('off', 120);
    assert.equal(nA.state.createdTasks[1].target_gate, false);
    assert.equal(nA.state.createdTasks[1].plan_heartbeat_seconds, 600);

    await postFileBatch('on', 1200);
    assert.equal(nA.state.createdTasks[2].target_gate, true);
    assert.equal(nA.state.createdTasks[2].plan_heartbeat_seconds, 1200);
  } finally {
    scheduler.stop();
    nodeProxies.closeAll();
    tunnels.closeAll();
    server.close();
    server.closeAllConnections?.();
    for (const m of [nA, nB]) {
      m.server.close();
      m.server.closeAllConnections?.();
    }
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
