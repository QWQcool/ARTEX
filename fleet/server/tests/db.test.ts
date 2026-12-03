import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { FleetDB } from '../db.js';

test('FleetDB manages nodes, secrets encryption, templates, jobs, backups, and snapshots', () => {
  const key = crypto.randomBytes(32);
  const db = new FleetDB(':memory:', key);

  try {
    const node = db.createNode({
      name: 'edge-1',
      host: '1.2.3.4',
      ssh_port: 2222,
      ssh_user: 'ops',
      ssh_password: 'ssh-secret-password',
      use_sudo: true,
      sudo_password: 'sudo-secret-password',
      tags: ['hk', 'prod'],
    });

    assert.equal(node.name, 'edge-1');
    assert.equal(node.has_ssh_password, true);
    assert.equal((node as unknown as Record<string, unknown>).ssh_password, undefined);

    const secrets = db.getNodeSecrets(node.id)!;
    assert.equal(secrets.ssh_password, 'ssh-secret-password');
    assert.equal(secrets.sudo_password, 'sudo-secret-password');

    db.updateNodeRuntime(node.id, {
      status: 'running',
      artex_initialized: true,
      artex_password: 'artex-admin-password-123',
      artex_jwt: 'jwt.token.abc',
    });

    const updated = db.getNode(node.id)!;
    assert.equal(updated.status, 'running');
    assert.equal(updated.artex_initialized, true);
    assert.equal(updated.has_artex_password, true);

    const tpl = db.createLLMTemplate({
      name: 'claude-prod',
      format: 'anthropic',
      model: 'claude-sonnet-4-5',
      api_key: 'sk-ant-api03-secret-9999',
      is_default: true,
    });
    assert.equal(tpl.has_api_key, true);
    assert.equal(tpl.api_key_hint, 'sk-a...9999');

    const job = db.createJob('deploy', { deploy_mode: 'image' }, [
      {
        node_id: node.id,
        node_name: node.name,
        steps: [{ key: 'preflight', label: '环境预检', status: 'pending' }],
      },
      {
        node_id: 'missing-2',
        node_name: 'edge-2',
        steps: [{ key: 'preflight', label: '环境预检', status: 'pending' }],
      },
    ]);

    db.updateJobNode(job.id, node.id, { status: 'success' });
    db.appendJobNodeLog(job.id, node.id, 'step ok\n');
    db.updateJobNode(job.id, 'missing-2', { status: 'failed', error: 'timeout' });
    const recomputed = db.recomputeJobStatus(job.id)!;
    assert.equal(recomputed.status, 'partial');
    assert.equal(recomputed.succeeded_nodes, 1);
    assert.equal(recomputed.failed_nodes, 1);
    assert.equal(recomputed.nodes?.[0].log_text, 'step ok\n');

    const bkp = db.addBackup({
      node_id: node.id,
      node_name: node.name,
      file_path: '/tmp/bkp.tar.gz',
      file_name: 'bkp.tar.gz',
      size_bytes: 1024,
      sha256: 'deadbeef',
      includes_keys: true,
    });
    assert.equal(db.listBackups().length, 1);
    assert.equal(db.getBackup(bkp.id)?.includes_keys, true);

    db.upsertSnapshot({
      node_id: node.id,
      synced_at: new Date().toISOString(),
      stats: { engine_mode: 'idle' },
      tasks: [{ id: '1', status: 'done' }],
      findings: [{ finding_id: 1, severity: 'high' }],
      finding_stats: { total: 1 },
      pending_intercepts: [],
      token_usage: {},
      llm_pool: {},
      sync_error: '',
    });
    assert.equal(db.listSnapshots().length, 1);

    db.deleteNode(node.id);
    assert.equal(db.listNodes().length, 0);
    assert.equal(db.listSnapshots().length, 0);
  } finally {
    db.close();
  }
});
