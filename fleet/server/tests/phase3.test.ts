import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { FleetDB } from '../db.js';
import {
  assignTargetsToNodes,
  deduplicateFindings,
  inferTaskScope,
  parseTargetsText,
  renderClusterHtmlReport,
  renderClusterMarkdownReport,
} from '../phase3.js';
import type { NodePublic } from '../types.js';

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

test('parseTargetsText and inferTaskScope handle URLs, domains, IPs, CIDRs', () => {
  const targets = parseTargetsText(`
# ignore comment
https://api.app.example.com:8443/v1
example.com | 官网评估 | 探测公开资产
192.168.10.5
10.10.0.0/24 | 内网段
`);
  assert.equal(targets.length, 4);
  assert.equal(targets[1].name, '官网评估');
  assert.equal(targets[1].goal, '探测公开资产');

  assert.deepEqual(inferTaskScope(targets[0].target, 'auto'), {
    kind: 'subdomain',
    value: 'api.app.example.com',
  });
  assert.deepEqual(inferTaskScope(targets[0].target, 'root_domain'), {
    kind: 'root_domain',
    value: 'example.com',
  });
  assert.deepEqual(inferTaskScope('portal.example.com.cn', 'root_domain'), {
    kind: 'root_domain',
    value: 'example.com.cn',
  });
  assert.deepEqual(inferTaskScope('192.168.10.5', 'auto'), {
    kind: 'ip',
    value: '192.168.10.5',
  });
  assert.deepEqual(inferTaskScope('192.168.10.5', 'cidr'), {
    kind: 'cidr',
    value: '192.168.10.5/32',
  });
  assert.deepEqual(inferTaskScope('10.10.0.0/24', 'auto'), {
    kind: 'cidr',
    value: '10.10.0.0/24',
  });
  assert.equal(inferTaskScope('example.com', 'none'), null);
});

test('assignTargetsToNodes implements least_busy, round_robin, by_tag, broadcast', () => {
  const n1 = makeFakeNode('1', 'hk-1', ['hk', 'prod']);
  const n2 = makeFakeNode('2', 'jp-2', ['jp', 'prod']);
  const n3 = makeFakeNode('3', 'us-3', ['us']);
  const targets = parseTargetsText('t1.com\nt2.com\nt3.com');

  const leastBusy = assignTargetsToNodes(targets, [n1, n2, n3], 'least_busy', {
    '1': 3,
    '2': 0,
    '3': 1,
  });
  assert.deepEqual(
    leastBusy.map((a) => a.node.id),
    ['2', '2', '3'],
  );

  const rr = assignTargetsToNodes(targets, [n1, n2], 'round_robin');
  assert.deepEqual(
    rr.map((a) => a.node.id),
    ['1', '2', '1'],
  );

  const byTag = assignTargetsToNodes(targets, [n1, n2, n3], 'by_tag', {}, 'hk');
  assert.deepEqual(
    byTag.map((a) => a.node.id),
    ['1', '1', '1'],
  );

  const broadcast = assignTargetsToNodes(targets, [n1, n2], 'broadcast');
  assert.equal(broadcast.length, 6);
});

test('deduplicateFindings merges cross-node duplicates and reports escape HTML cleanly', () => {
  const findings = [
    {
      _node_id: 'n1',
      _node_name: 'node-1',
      finding_id: 10,
      severity: 'high',
      vuln_class: 'sqli',
      title: 'SQL Injection <script>alert(1)</script>',
      status: 'confirmed',
      assets: [{ value: 'https://a.test/login' }],
    },
    {
      _node_id: 'n2',
      _node_name: 'node-2',
      finding_id: 22,
      severity: 'HIGH',
      vuln_class: 'sqli',
      title: 'SQL Injection <script>alert(1)</script>',
      status: 'confirmed',
      assets: [{ value: 'https://a.test/login' }],
    },
    {
      _node_id: 'n2',
      _node_name: 'node-2',
      finding_id: 23,
      severity: 'medium',
      vuln_class: 'xss',
      title: 'Reflected XSS',
      status: 'confirmed',
      assets: [{ value: 'https://b.test/q' }],
    },
  ];

  const deduped = deduplicateFindings(findings);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0]._occurrence_count, 2);
  assert.equal((deduped[0]._sources as unknown[]).length, 2);

  const md = renderClusterMarkdownReport({
    generatedAt: '2026-12-03T12:00:00Z',
    nodesSynced: 2,
    tasks: [{ _node_name: 'node-1', id: '1', status: 'running', description: 'scan', goals_met: 1, goals_total: 2 }],
    findings: deduped,
    severityCounts: { critical: 0, high: 2, medium: 1, low: 0, info: 0 },
    deduplicated: true,
  });
  assert.ok(md.includes('node-1, node-2'));

  const html = renderClusterHtmlReport({
    generatedAt: '2026-12-03T12:00:00Z',
    nodesSynced: 2,
    tasks: [],
    findings: deduped,
    severityCounts: { critical: 0, high: 2, medium: 1, low: 0, info: 0 },
    deduplicated: true,
  });
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('FleetDB migrates legacy node_snapshots table and persists Phase 3 settings & dispatches', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-p3-db-'));
  const dbFile = path.join(tmpDir, 'fleet.db');
  try {
    // Simulate a Phase 2 database without the 3 new snapshot columns
    const rawDb = new DatabaseSync(dbFile);
    rawDb.exec(`
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL,
        ssh_port INTEGER NOT NULL DEFAULT 22, ssh_user TEXT NOT NULL DEFAULT 'root',
        auth_type TEXT NOT NULL DEFAULT 'password', ssh_password_enc TEXT NOT NULL DEFAULT '',
        ssh_private_key_enc TEXT NOT NULL DEFAULT '', ssh_passphrase_enc TEXT NOT NULL DEFAULT '',
        use_sudo INTEGER NOT NULL DEFAULT 0, sudo_password_enc TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]', deploy_dir TEXT NOT NULL DEFAULT '/opt/artex',
        deploy_mode TEXT NOT NULL DEFAULT 'image', artex_bind_addr TEXT NOT NULL DEFAULT '127.0.0.1',
        artex_port INTEGER NOT NULL DEFAULT 8787, access_mode TEXT NOT NULL DEFAULT 'tunnel',
        status TEXT NOT NULL DEFAULT 'unknown', os_info_json TEXT NOT NULL DEFAULT '{}',
        docker_info_json TEXT NOT NULL DEFAULT '{}', artex_version TEXT NOT NULL DEFAULT '',
        artex_initialized INTEGER NOT NULL DEFAULT 0, artex_password_enc TEXT NOT NULL DEFAULT '',
        artex_jwt_enc TEXT NOT NULL DEFAULT '', postgres_password_enc TEXT NOT NULL DEFAULT '',
        runner_token_enc TEXT NOT NULL DEFAULT '', last_seen_at TEXT NOT NULL DEFAULT '',
        last_error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE node_snapshots (
        node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        synced_at TEXT NOT NULL DEFAULT '', stats_json TEXT NOT NULL DEFAULT '{}',
        tasks_json TEXT NOT NULL DEFAULT '[]', findings_json TEXT NOT NULL DEFAULT '[]',
        finding_stats_json TEXT NOT NULL DEFAULT '{}', sync_error TEXT NOT NULL DEFAULT ''
      );
    `);
    rawDb.close();

    const db = new FleetDB(dbFile, crypto.randomBytes(32));
    try {
      const node = db.createNode({ name: 'sim-1', host: '127.0.0.1' });
      db.upsertSnapshot({
        node_id: node.id,
        synced_at: '2026-12-03T12:00:00Z',
        stats: {},
        tasks: [],
        findings: [],
        finding_stats: {},
        pending_intercepts: [{ id: 7, tool_name: 'bash', agent_name: 'worker' }],
        token_usage: { by_profile: [{ profile_name: 'p1', calls: 5, input_tokens: 100, output_tokens: 50 }] },
        llm_pool: { enabled: true, chain: [] },
        sync_error: '',
      });
      const snaps = db.listSnapshots();
      assert.equal(snaps.length, 1);
      assert.equal(snaps[0].pending_intercepts.length, 1);

      const saved = db.saveFleetSettings({
        auto_sync_enabled: true,
        auto_sync_interval_sec: 5, // should clamp to >= 10
        notify_webhook_url: 'https://example.invalid/hook',
      });
      assert.equal(saved.auto_sync_interval_sec, 10);
      assert.equal(db.getFleetSettings().notify_webhook_url, 'https://example.invalid/hook');

      db.addDispatchRecord({
        job_id: 'j1',
        node_id: node.id,
        node_name: node.name,
        target: 'example.com',
        remote_task_id: '42',
        status: 'success',
        error: '',
      });
      assert.equal(db.listDispatchRecords().length, 1);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
