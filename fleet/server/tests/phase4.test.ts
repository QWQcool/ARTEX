import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { FleetDB } from '../db.js';
import {
  buildMultiGroupDispatchPlan,
  deriveSessionKeyFromActivity,
  formatAttachmentsDescriptionBlock,
  normalizeDispatchGroups,
  renderSessionArchiveMarkdown,
} from '../phase3.js';
import type { BatchDispatchParams, DispatchGroupInput, NodePublic } from '../types.js';

function makeFakeNode(id: string, name: string, tags: string[] = []): NodePublic {
  return {
    id,
    name,
    host: `10.0.0.${id}`,
    ssh_port: 22,
    ssh_user: 'root',
    auth_type: 'password',
    has_ssh_password: true,
    has_ssh_private_key: false,
    has_ssh_passphrase: false,
    use_sudo: false,
    has_sudo_password: false,
    tags,
    deploy_dir: '/opt/artex',
    deploy_mode: 'image',
    artex_bind_addr: '127.0.0.1',
    artex_port: 8787,
    artex_url: '',
    access_mode: 'tunnel',
    status: 'running',
    os_info: {},
    docker_info: {},
    artex_version: 'latest',
    artex_initialized: true,
    has_artex_password: true,
    has_artex_jwt: true,
    last_seen_at: '',
    last_error: '',
    created_at: '',
    updated_at: '',
  };
}

test('normalizeDispatchGroups and buildMultiGroupDispatchPlan split templates across node pools cleanly', () => {
  const legacy: BatchDispatchParams = {
    targets_text: 'https://a.example.com',
    strategy: 'round_robin',
    description_template: 'desc {target}',
    goal_template: 'goal {target}',
    scope_mode: 'auto',
  };
  const single = normalizeDispatchGroups(legacy);
  assert.equal(single.length, 1);
  assert.equal(single[0].targets_text, 'https://a.example.com');

  const n1 = makeFakeNode('n1', 'hk-node-1', ['web']);
  const n2 = makeFakeNode('n2', 'hk-node-2', ['web']);
  const n3 = makeFakeNode('n3', 'jp-node-1', ['api']);

  const groups: DispatchGroupInput[] = [
    {
      label: 'Web 组',
      template_name: 'Web 综合渗透',
      targets_text: 'https://web1.test\nhttps://web2.test\nhttps://web3.test',
      node_ids: ['n1', 'n2'],
      strategy: 'least_busy',
      description_template: 'web {target}',
      goal_template: 'web goal {target}',
      scope_mode: 'auto',
    },
    {
      label: 'API 组',
      template_name: 'API 审计',
      targets_text: 'https://api1.test',
      node_ids: ['n2', 'n3'],
      strategy: 'least_busy',
      description_template: 'api {target}',
      goal_template: 'api goal {target}',
      scope_mode: 'subdomain',
    },
  ];

  // Start n1 with 0 tasks, n2 with 2 tasks, n3 with 0 tasks -> Web group puts 2 on n1, 1 on n2 (n1=2, n2=3), API puts api1 on n3 (n3=1)
  const plan = buildMultiGroupDispatchPlan(groups, [n1, n2, n3], { n1: 0, n2: 2, n3: 0 });
  assert.equal(plan.totalTargets, 4);
  assert.equal(plan.assignments.length, 4);
  assert.equal(plan.overlapNodes.length, 0);

  // Force overlap by letting API group target n2 specifically
  const overlapPlan = buildMultiGroupDispatchPlan(
    [groups[0], { ...groups[1], node_ids: ['n2'] }],
    [n1, n2, n3],
    { n1: 0, n2: 0, n3: 0 },
  );
  assert.equal(overlapPlan.overlapNodes.length, 1);
  assert.equal(overlapPlan.overlapNodes[0].node_id, 'n2');
  assert.deepEqual(overlapPlan.overlapNodes[0].groups, ['Web 组', 'API 组']);
});

test('attachment formatting, session key mapping, and session archive markdown work', () => {
  assert.equal(formatAttachmentsDescriptionBlock([]), '');
  const block = formatAttachmentsDescriptionBlock([
    { name: 'openapi.json', path: 'uploads/openapi.json', abs: '/app/data/drafts/g0/uploads/openapi.json' },
  ]);
  assert.ok(block.includes('/app/data/drafts/g0/uploads/openapi.json'));

  assert.equal(deriveSessionKeyFromActivity({ worker: 'mainagent' }), 'main');
  assert.equal(deriveSessionKeyFromActivity({ worker: 'planner' }), 'plan');
  assert.equal(deriveSessionKeyFromActivity({ worker: 'work#12', intent_id: 42 }), 'intent:42');

  const md = renderSessionArchiveMarkdown(
    { nodeName: 'hk-node-1', taskId: '7', taskName: 'Example Pentest' },
    [
      {
        node_id: 'n1',
        task_id: '7',
        seq: 1,
        node_name: 'hk-node-1',
        session_key: 'main',
        intent_id: '',
        worker: 'mainagent',
        main_seg: 1,
        ts: '2026-12-04T00:00:00Z',
        kind: 'tool_use',
        tool: 'Bash',
        is_error: false,
        summary: 'curl -I https://example.com',
        detail: 'HTTP/1.1 200 OK',
        input_tokens: 10,
        output_tokens: 5,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        raw_json: '{}',
        archived_at: '2026-12-04T00:00:01Z',
      },
    ],
  );
  assert.ok(md.includes('Example Pentest'));
  assert.ok(md.includes('curl -I https://example.com'));
  assert.ok(md.includes('HTTP/1.1 200 OK'));
});

test('FleetDB manages task_templates, template_attachments, session_index, and archived_activities + legacy migration', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p4-test-'));
  const dbPath = path.join(dir, 'fleet.db');

  // Seed legacy dispatch_records table without group_label / template_name
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE dispatch_records (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      node_name TEXT NOT NULL,
      target TEXT NOT NULL,
      remote_task_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);
  legacy.close();

  const db = new FleetDB(dbPath, crypto.randomBytes(32));
  const node = db.createNode({ name: 'node-alpha', host: '10.0.0.1' });

  // Attachment + TaskTemplate CRUD & linking
  const att = db.addAttachment({
    id: 'att-1',
    template_id: '',
    original_name: 'swagger_v2.yaml',
    stored_path: '/tmp/swagger_v2.yaml',
    mime_type: 'application/yaml',
    size_bytes: 512,
    sha256: 'deadbeef',
  });

  const tpl = db.createTaskTemplate({
    name: 'API 越权模板',
    category: 'API 安全',
    name_template: '{target} · API',
    description: '审计 {target} 接口',
    goal: '对 {target} 进行全面的 API 越权、认证绕过与敏感信息泄露评估并留存完整复现证据链条。',
    intercept_rules: [
      { action: 'block', kind: 'domain_suffix', pattern: '.gov.cn', note: '禁止越界', enabled: true },
    ],
    credentials: [{ domain: 'api.example.com', username: 'tester', password: 'secret', note: '普通用户' }],
    linked_task_hint: '1, 2',
    scope_mode: 'subdomain',
    timeout_seconds: 1800,
    target_gate: true,
    seed_first_intent: false,
    llm_rotate: true,
    coverage_enabled: true,
    attachment_ids: [att.id],
  });

  assert.equal(tpl.attachments.length, 1);
  assert.equal(tpl.attachments[0].original_name, 'swagger_v2.yaml');
  assert.equal(tpl.intercept_rules.length, 1);
  assert.equal(tpl.credentials.length, 1);

  const updated = db.updateTaskTemplate(tpl.id, { category: '接口安全' });
  assert.equal(updated?.category, '接口安全');
  assert.equal(db.listTaskTemplates().length, 1);

  // Dispatch record with migrated columns
  db.addDispatchRecord({
    job_id: 'job-1',
    node_id: node.id,
    node_name: node.name,
    target: 'https://api.example.com',
    remote_task_id: '11',
    status: 'success',
    error: '',
    group_label: 'API 分组',
    template_name: tpl.name,
  });
  const records = db.listDispatchRecords(10);
  assert.equal(records[0].group_label, 'API 分组');
  assert.equal(records[0].template_name, 'API 越权模板');

  // Session Index & Archived Activities
  db.upsertSessionIndex({
    node_id: node.id,
    task_id: '11',
    node_name: node.name,
    task_name: 'api.example.com',
    task_status: 'running',
    goal_preview: '审计 API',
    main_session_count: 1,
    current_main_seg: 1,
    worker_count: 3,
    active_worker_count: 2,
    failed_worker_count: 0,
    input_tokens: 5000,
    output_tokens: 1200,
    cache_read_tokens: 800,
    cache_write_tokens: 0,
    last_activity_seq: 20,
    last_activity_ts: '2026-12-04T01:00:00Z',
    last_activity_summary: 'Discovered IDOR on /api/v1/users/2',
    last_worker: 'mainagent',
    has_pending_intercept: false,
    archived_count: 0,
    collected_at: '2026-12-04T01:00:05Z',
    error: '',
  });
  assert.equal(db.listSessionIndex().length, 1);

  const countInserted = db.upsertArchivedActivities([
    {
      node_id: node.id,
      task_id: '11',
      seq: 1,
      node_name: node.name,
      session_key: 'main',
      intent_id: '',
      worker: 'mainagent',
      main_seg: 1,
      ts: '2026-12-04T00:59:00Z',
      kind: 'user',
      tool: '',
      is_error: false,
      summary: 'Check user 100%_leak endpoint',
      detail: '',
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      raw_json: '{}',
      archived_at: '2026-12-04T01:01:00Z',
    },
    {
      node_id: node.id,
      task_id: '11',
      seq: 2,
      node_name: node.name,
      session_key: 'main',
      intent_id: '',
      worker: 'mainagent',
      main_seg: 1,
      ts: '2026-12-04T01:00:00Z',
      kind: 'text',
      tool: '',
      is_error: false,
      summary: 'Found IDOR token disclosure sk-ant-demo123',
      detail: 'Full detail response body',
      input_tokens: 100,
      output_tokens: 50,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      raw_json: '{}',
      archived_at: '2026-12-04T01:01:00Z',
    },
  ]);
  assert.equal(countInserted, 2);
  assert.equal(db.getArchivedMaxSeq(node.id, '11', 'main'), 2);
  assert.equal(db.countArchivedActivities(node.id, '11'), 2);

  // Case-insensitive literal search (with % wildcard safely handled via INSTR)
  const hitsWildcard = db.searchArchivedActivities({ q: '100%_leak' });
  assert.equal(hitsWildcard.length, 1);
  assert.equal(hitsWildcard[0].seq, 1);

  const hitsKey = db.searchArchivedActivities({ q: 'IDOR TOKEN' });
  assert.equal(hitsKey.length, 1);
  assert.equal(hitsKey[0].seq, 2);

  // Delete template cascades attachments & returns stored paths
  const del = db.deleteTaskTemplate(tpl.id);
  assert.equal(del.deleted, true);
  assert.deepEqual(del.attachmentPaths, ['/tmp/swagger_v2.yaml']);
  assert.equal(db.getAttachment(att.id), null);

  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
