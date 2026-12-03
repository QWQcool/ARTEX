import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decryptSecret, encryptSecret, maskSecret } from './crypto.js';
import type {
  AccessMode,
  AuthType,
  BackupRecord,
  DeployMode,
  DispatchRecord,
  DockerInfo,
  FleetSettings,
  JobKind,
  JobNodeRecord,
  JobNodeStatus,
  JobRecord,
  JobStatus,
  JobStepState,
  LLMTemplateInput,
  LLMTemplatePublic,
  NodeInput,
  NodePublic,
  NodeSecrets,
  NodeSnapshotRecord,
  NodeStatus,
  OsInfo,
} from './types.js';

type Row = Record<string, unknown>;

function nowIso(): string {
  return new Date().toISOString();
}

function parseJsonObject<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class FleetDB {
  readonly db: DatabaseSync;
  private readonly masterKey: Buffer;

  constructor(dbPath: string, masterKey: Buffer) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.masterKey = masterKey;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        ssh_port INTEGER NOT NULL DEFAULT 22,
        ssh_user TEXT NOT NULL DEFAULT 'root',
        auth_type TEXT NOT NULL DEFAULT 'password',
        ssh_password_enc TEXT NOT NULL DEFAULT '',
        ssh_private_key_enc TEXT NOT NULL DEFAULT '',
        ssh_passphrase_enc TEXT NOT NULL DEFAULT '',
        use_sudo INTEGER NOT NULL DEFAULT 0,
        sudo_password_enc TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        deploy_dir TEXT NOT NULL DEFAULT '/opt/artex',
        deploy_mode TEXT NOT NULL DEFAULT 'image',
        artex_bind_addr TEXT NOT NULL DEFAULT '127.0.0.1',
        artex_port INTEGER NOT NULL DEFAULT 8787,
        access_mode TEXT NOT NULL DEFAULT 'tunnel',
        status TEXT NOT NULL DEFAULT 'unknown',
        os_info_json TEXT NOT NULL DEFAULT '{}',
        docker_info_json TEXT NOT NULL DEFAULT '{}',
        artex_version TEXT NOT NULL DEFAULT '',
        artex_initialized INTEGER NOT NULL DEFAULT 0,
        artex_password_enc TEXT NOT NULL DEFAULT '',
        artex_jwt_enc TEXT NOT NULL DEFAULT '',
        postgres_password_enc TEXT NOT NULL DEFAULT '',
        runner_token_enc TEXT NOT NULL DEFAULT '',
        last_seen_at TEXT NOT NULL DEFAULT '',
        last_error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS llm_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        format TEXT NOT NULL,
        base_url TEXT NOT NULL DEFAULT '',
        proxy TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL,
        api_key_enc TEXT NOT NULL DEFAULT '',
        is_default INTEGER NOT NULL DEFAULT 0,
        priority INTEGER NOT NULL DEFAULT 0,
        streaming INTEGER NOT NULL DEFAULT 1,
        context_window_k INTEGER NOT NULL DEFAULT 200,
        max_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        params_json TEXT NOT NULL DEFAULT '{}',
        total_nodes INTEGER NOT NULL DEFAULT 0,
        succeeded_nodes INTEGER NOT NULL DEFAULT 0,
        failed_nodes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        finished_at TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS job_nodes (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL,
        node_name TEXT NOT NULL,
        status TEXT NOT NULL,
        current_step TEXT NOT NULL DEFAULT '',
        steps_json TEXT NOT NULL DEFAULT '[]',
        log_text TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        started_at TEXT NOT NULL DEFAULT '',
        finished_at TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_job_nodes_job_id ON job_nodes(job_id);

      CREATE TABLE IF NOT EXISTS backups (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        node_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        file_name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT NOT NULL DEFAULT '',
        includes_keys INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS node_snapshots (
        node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        synced_at TEXT NOT NULL DEFAULT '',
        stats_json TEXT NOT NULL DEFAULT '{}',
        tasks_json TEXT NOT NULL DEFAULT '[]',
        findings_json TEXT NOT NULL DEFAULT '[]',
        finding_stats_json TEXT NOT NULL DEFAULT '{}',
        pending_intercepts_json TEXT NOT NULL DEFAULT '[]',
        token_usage_json TEXT NOT NULL DEFAULT '{}',
        llm_pool_json TEXT NOT NULL DEFAULT '{}',
        sync_error TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dispatch_records (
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

      CREATE INDEX IF NOT EXISTS idx_dispatch_records_created_at ON dispatch_records(created_at DESC);
    `);

    const cols = this.db.prepare('PRAGMA table_info(node_snapshots)').all() as Array<{ name: string }>;
    const existingCols = new Set(cols.map((c) => c.name));
    if (!existingCols.has('pending_intercepts_json')) {
      this.db.exec("ALTER TABLE node_snapshots ADD COLUMN pending_intercepts_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!existingCols.has('token_usage_json')) {
      this.db.exec("ALTER TABLE node_snapshots ADD COLUMN token_usage_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!existingCols.has('llm_pool_json')) {
      this.db.exec("ALTER TABLE node_snapshots ADD COLUMN llm_pool_json TEXT NOT NULL DEFAULT '{}'");
    }
  }

  close(): void {
    this.db.close();
  }

  private enc(plain: string | undefined): string {
    if (!plain) return '';
    return encryptSecret(plain, this.masterKey);
  }

  private dec(cipher: unknown): string {
    if (typeof cipher !== 'string' || cipher === '') return '';
    return decryptSecret(cipher, this.masterKey);
  }

  private toNodePublic(row: Row): NodePublic {
    return {
      id: String(row.id),
      name: String(row.name),
      host: String(row.host),
      ssh_port: Number(row.ssh_port),
      ssh_user: String(row.ssh_user),
      auth_type: (row.auth_type as AuthType) || 'password',
      has_ssh_password: Boolean(row.ssh_password_enc),
      has_ssh_private_key: Boolean(row.ssh_private_key_enc),
      has_ssh_passphrase: Boolean(row.ssh_passphrase_enc),
      use_sudo: Boolean(row.use_sudo),
      has_sudo_password: Boolean(row.sudo_password_enc),
      tags: parseJsonObject<string[]>(row.tags_json, []),
      deploy_dir: String(row.deploy_dir),
      deploy_mode: (row.deploy_mode as DeployMode) || 'image',
      artex_bind_addr: String(row.artex_bind_addr),
      artex_port: Number(row.artex_port),
      access_mode: (row.access_mode as AccessMode) || 'tunnel',
      status: (row.status as NodeStatus) || 'unknown',
      os_info: parseJsonObject<OsInfo>(row.os_info_json, {}),
      docker_info: parseJsonObject<DockerInfo>(row.docker_info_json, {}),
      artex_version: String(row.artex_version || ''),
      artex_initialized: Boolean(row.artex_initialized),
      has_artex_password: Boolean(row.artex_password_enc),
      has_artex_jwt: Boolean(row.artex_jwt_enc),
      last_seen_at: String(row.last_seen_at || ''),
      last_error: String(row.last_error || ''),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  listNodes(): NodePublic[] {
    const rows = this.db.prepare('SELECT * FROM nodes ORDER BY created_at DESC').all() as Row[];
    return rows.map((r) => this.toNodePublic(r));
  }

  getNode(id: string): NodePublic | null {
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toNodePublic(row) : null;
  }

  getNodeSecrets(id: string): NodeSecrets | null {
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as Row | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      ssh_password: this.dec(row.ssh_password_enc),
      ssh_private_key: this.dec(row.ssh_private_key_enc),
      ssh_passphrase: this.dec(row.ssh_passphrase_enc),
      sudo_password: this.dec(row.sudo_password_enc),
      artex_password: this.dec(row.artex_password_enc),
      artex_jwt: this.dec(row.artex_jwt_enc),
      postgres_password: this.dec(row.postgres_password_enc),
      runner_token: this.dec(row.runner_token_enc),
    };
  }

  createNode(input: NodeInput): NodePublic {
    const id = crypto.randomUUID();
    const ts = nowIso();
    const sshPort = input.ssh_port ?? 22;
    const sshUser = (input.ssh_user || 'root').trim();
    const authType: AuthType = input.auth_type || (input.ssh_private_key ? 'key' : 'password');

    this.db
      .prepare(
        `INSERT INTO nodes (
          id, name, host, ssh_port, ssh_user, auth_type,
          ssh_password_enc, ssh_private_key_enc, ssh_passphrase_enc,
          use_sudo, sudo_password_enc, tags_json,
          deploy_dir, deploy_mode, artex_bind_addr, artex_port, access_mode,
          artex_password_enc, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        input.host.trim(),
        sshPort,
        sshUser,
        authType,
        this.enc(input.ssh_password),
        this.enc(input.ssh_private_key),
        this.enc(input.ssh_passphrase),
        input.use_sudo ? 1 : 0,
        this.enc(input.sudo_password),
        JSON.stringify(input.tags ?? []),
        (input.deploy_dir || '/opt/artex').trim(),
        input.deploy_mode || 'image',
        (input.artex_bind_addr || '127.0.0.1').trim(),
        input.artex_port ?? 8787,
        input.access_mode || 'tunnel',
        this.enc(input.artex_password),
        ts,
        ts,
      );

    return this.getNode(id)!;
  }

  updateNode(id: string, patch: Partial<NodeInput>): NodePublic | null {
    const existing = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as Row | undefined;
    if (!existing) return null;

    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE nodes SET
          name = ?, host = ?, ssh_port = ?, ssh_user = ?, auth_type = ?,
          ssh_password_enc = ?, ssh_private_key_enc = ?, ssh_passphrase_enc = ?,
          use_sudo = ?, sudo_password_enc = ?, tags_json = ?,
          deploy_dir = ?, deploy_mode = ?, artex_bind_addr = ?, artex_port = ?, access_mode = ?,
          artex_password_enc = ?, updated_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : String(existing.name),
        patch.host !== undefined ? patch.host.trim() : String(existing.host),
        patch.ssh_port !== undefined ? patch.ssh_port : Number(existing.ssh_port),
        patch.ssh_user !== undefined ? patch.ssh_user.trim() : String(existing.ssh_user),
        patch.auth_type !== undefined ? patch.auth_type : String(existing.auth_type),
        patch.ssh_password !== undefined ? this.enc(patch.ssh_password) : String(existing.ssh_password_enc),
        patch.ssh_private_key !== undefined ? this.enc(patch.ssh_private_key) : String(existing.ssh_private_key_enc),
        patch.ssh_passphrase !== undefined ? this.enc(patch.ssh_passphrase) : String(existing.ssh_passphrase_enc),
        patch.use_sudo !== undefined ? (patch.use_sudo ? 1 : 0) : Number(existing.use_sudo),
        patch.sudo_password !== undefined ? this.enc(patch.sudo_password) : String(existing.sudo_password_enc),
        patch.tags !== undefined ? JSON.stringify(patch.tags) : String(existing.tags_json),
        patch.deploy_dir !== undefined ? patch.deploy_dir.trim() : String(existing.deploy_dir),
        patch.deploy_mode !== undefined ? patch.deploy_mode : String(existing.deploy_mode),
        patch.artex_bind_addr !== undefined ? patch.artex_bind_addr.trim() : String(existing.artex_bind_addr),
        patch.artex_port !== undefined ? patch.artex_port : Number(existing.artex_port),
        patch.access_mode !== undefined ? patch.access_mode : String(existing.access_mode),
        patch.artex_password !== undefined ? this.enc(patch.artex_password) : String(existing.artex_password_enc),
        ts,
        id,
      );

    return this.getNode(id);
  }

  updateNodeRuntime(
    id: string,
    patch: {
      status?: NodeStatus;
      os_info?: OsInfo;
      docker_info?: DockerInfo;
      artex_version?: string;
      artex_initialized?: boolean;
      artex_password?: string;
      artex_jwt?: string;
      postgres_password?: string;
      runner_token?: string;
      deploy_dir?: string;
      deploy_mode?: DeployMode;
      artex_bind_addr?: string;
      artex_port?: number;
      last_seen_at?: string;
      last_error?: string;
    },
  ): void {
    const existing = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as Row | undefined;
    if (!existing) return;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE nodes SET
          status = ?, os_info_json = ?, docker_info_json = ?,
          artex_version = ?, artex_initialized = ?,
          artex_password_enc = ?, artex_jwt_enc = ?,
          postgres_password_enc = ?, runner_token_enc = ?,
          deploy_dir = ?, deploy_mode = ?, artex_bind_addr = ?, artex_port = ?,
          last_seen_at = ?, last_error = ?, updated_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.status ?? String(existing.status),
        patch.os_info ? JSON.stringify(patch.os_info) : String(existing.os_info_json),
        patch.docker_info ? JSON.stringify(patch.docker_info) : String(existing.docker_info_json),
        patch.artex_version ?? String(existing.artex_version),
        patch.artex_initialized !== undefined ? (patch.artex_initialized ? 1 : 0) : Number(existing.artex_initialized),
        patch.artex_password !== undefined ? this.enc(patch.artex_password) : String(existing.artex_password_enc),
        patch.artex_jwt !== undefined ? this.enc(patch.artex_jwt) : String(existing.artex_jwt_enc),
        patch.postgres_password !== undefined ? this.enc(patch.postgres_password) : String(existing.postgres_password_enc),
        patch.runner_token !== undefined ? this.enc(patch.runner_token) : String(existing.runner_token_enc),
        patch.deploy_dir ?? String(existing.deploy_dir),
        patch.deploy_mode ?? String(existing.deploy_mode),
        patch.artex_bind_addr ?? String(existing.artex_bind_addr),
        patch.artex_port ?? Number(existing.artex_port),
        patch.last_seen_at ?? String(existing.last_seen_at),
        patch.last_error !== undefined ? patch.last_error : String(existing.last_error),
        ts,
        id,
      );
  }

  deleteNode(id: string): boolean {
    const info = this.db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  private toLLMTemplatePublic(row: Row): LLMTemplatePublic {
    const apiKey = this.dec(row.api_key_enc);
    return {
      id: String(row.id),
      name: String(row.name),
      format: row.format as LLMTemplatePublic['format'],
      base_url: String(row.base_url || ''),
      proxy: String(row.proxy || ''),
      model: String(row.model),
      api_key_hint: maskSecret(apiKey),
      has_api_key: apiKey !== '',
      is_default: Boolean(row.is_default),
      priority: Number(row.priority),
      streaming: Boolean(row.streaming),
      context_window_k: Number(row.context_window_k),
      max_tokens: Number(row.max_tokens),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  listLLMTemplates(): LLMTemplatePublic[] {
    const rows = this.db.prepare('SELECT * FROM llm_templates ORDER BY is_default DESC, priority DESC, created_at DESC').all() as Row[];
    return rows.map((r) => this.toLLMTemplatePublic(r));
  }

  getLLMTemplate(id: string): (LLMTemplatePublic & { api_key: string }) | null {
    const row = this.db.prepare('SELECT * FROM llm_templates WHERE id = ?').get(id) as Row | undefined;
    if (!row) return null;
    return {
      ...this.toLLMTemplatePublic(row),
      api_key: this.dec(row.api_key_enc),
    };
  }

  createLLMTemplate(input: LLMTemplateInput): LLMTemplatePublic {
    const id = crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO llm_templates (
          id, name, format, base_url, proxy, model, api_key_enc,
          is_default, priority, streaming, context_window_k, max_tokens,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        input.format,
        (input.base_url || '').trim(),
        (input.proxy || '').trim(),
        input.model.trim(),
        this.enc(input.api_key),
        input.is_default ? 1 : 0,
        input.priority ?? 0,
        input.streaming === false ? 0 : 1,
        input.context_window_k ?? 200,
        input.max_tokens ?? 0,
        ts,
        ts,
      );
    const created = this.db.prepare('SELECT * FROM llm_templates WHERE id = ?').get(id) as Row;
    return this.toLLMTemplatePublic(created);
  }

  updateLLMTemplate(id: string, patch: Partial<LLMTemplateInput>): LLMTemplatePublic | null {
    const existing = this.db.prepare('SELECT * FROM llm_templates WHERE id = ?').get(id) as Row | undefined;
    if (!existing) return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE llm_templates SET
          name = ?, format = ?, base_url = ?, proxy = ?, model = ?, api_key_enc = ?,
          is_default = ?, priority = ?, streaming = ?, context_window_k = ?, max_tokens = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : String(existing.name),
        patch.format !== undefined ? patch.format : String(existing.format),
        patch.base_url !== undefined ? patch.base_url.trim() : String(existing.base_url),
        patch.proxy !== undefined ? patch.proxy.trim() : String(existing.proxy),
        patch.model !== undefined ? patch.model.trim() : String(existing.model),
        patch.api_key !== undefined && patch.api_key !== '' ? this.enc(patch.api_key) : String(existing.api_key_enc),
        patch.is_default !== undefined ? (patch.is_default ? 1 : 0) : Number(existing.is_default),
        patch.priority !== undefined ? patch.priority : Number(existing.priority),
        patch.streaming !== undefined ? (patch.streaming ? 1 : 0) : Number(existing.streaming),
        patch.context_window_k !== undefined ? patch.context_window_k : Number(existing.context_window_k),
        patch.max_tokens !== undefined ? patch.max_tokens : Number(existing.max_tokens),
        ts,
        id,
      );
    const updated = this.db.prepare('SELECT * FROM llm_templates WHERE id = ?').get(id) as Row;
    return this.toLLMTemplatePublic(updated);
  }

  deleteLLMTemplate(id: string): boolean {
    const info = this.db.prepare('DELETE FROM llm_templates WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  createJob(
    kind: JobKind,
    params: Record<string, unknown>,
    nodes: Array<{ node_id: string; node_name: string; steps: JobStepState[] }>,
  ): JobRecord {
    const jobId = crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO jobs (id, kind, status, params_json, total_nodes, succeeded_nodes, failed_nodes, created_at)
         VALUES (?, ?, 'running', ?, ?, 0, 0, ?)`,
      )
      .run(jobId, kind, JSON.stringify(params), nodes.length, ts);

    const insertNode = this.db.prepare(
      `INSERT INTO job_nodes (id, job_id, node_id, node_name, status, current_step, steps_json)
       VALUES (?, ?, ?, ?, 'pending', '', ?)`,
    );

    for (const n of nodes) {
      insertNode.run(crypto.randomUUID(), jobId, n.node_id, n.node_name, JSON.stringify(n.steps));
    }

    return this.getJob(jobId)!;
  }

  private toJobNode(row: Row): JobNodeRecord {
    return {
      id: String(row.id),
      job_id: String(row.job_id),
      node_id: String(row.node_id),
      node_name: String(row.node_name),
      status: row.status as JobNodeStatus,
      current_step: String(row.current_step || ''),
      steps: parseJsonObject<JobStepState[]>(row.steps_json, []),
      log_text: String(row.log_text || ''),
      error: String(row.error || ''),
      started_at: String(row.started_at || ''),
      finished_at: String(row.finished_at || ''),
    };
  }

  private toJob(row: Row, includeNodes = false): JobRecord {
    const job: JobRecord = {
      id: String(row.id),
      kind: row.kind as JobKind,
      status: row.status as JobStatus,
      params: parseJsonObject<Record<string, unknown>>(row.params_json, {}),
      total_nodes: Number(row.total_nodes),
      succeeded_nodes: Number(row.succeeded_nodes),
      failed_nodes: Number(row.failed_nodes),
      created_at: String(row.created_at),
      finished_at: String(row.finished_at || ''),
    };
    if (includeNodes) {
      const nodeRows = this.db
        .prepare('SELECT * FROM job_nodes WHERE job_id = ? ORDER BY rowid ASC')
        .all(job.id) as Row[];
      job.nodes = nodeRows.map((r) => this.toJobNode(r));
    }
    return job;
  }

  listJobs(limit = 50): JobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Row[];
    return rows.map((r) => this.toJob(r, true));
  }

  getJob(jobId: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as Row | undefined;
    return row ? this.toJob(row, true) : null;
  }

  getJobNode(jobId: string, nodeId: string): JobNodeRecord | null {
    const row = this.db
      .prepare('SELECT * FROM job_nodes WHERE job_id = ? AND node_id = ?')
      .get(jobId, nodeId) as Row | undefined;
    return row ? this.toJobNode(row) : null;
  }

  updateJobNode(
    jobId: string,
    nodeId: string,
    patch: {
      status?: JobNodeStatus;
      current_step?: string;
      steps?: JobStepState[];
      error?: string;
      started_at?: string;
      finished_at?: string;
      reset_log?: boolean;
    },
  ): void {
    const cur = this.getJobNode(jobId, nodeId);
    if (!cur) return;
    this.db
      .prepare(
        `UPDATE job_nodes SET
          status = ?, current_step = ?, steps_json = ?, error = ?,
          started_at = ?, finished_at = ?, log_text = ?
        WHERE job_id = ? AND node_id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        patch.current_step ?? cur.current_step,
        patch.steps ? JSON.stringify(patch.steps) : JSON.stringify(cur.steps),
        patch.error !== undefined ? patch.error : cur.error,
        patch.started_at !== undefined ? patch.started_at : cur.started_at,
        patch.finished_at !== undefined ? patch.finished_at : cur.finished_at,
        patch.reset_log ? '' : cur.log_text,
        jobId,
        nodeId,
      );
  }

  appendJobNodeLog(jobId: string, nodeId: string, chunk: string): void {
    if (!chunk) return;
    this.db
      .prepare('UPDATE job_nodes SET log_text = substr(log_text || ?, -262144) WHERE job_id = ? AND node_id = ?')
      .run(chunk, jobId, nodeId);
  }

  recomputeJobStatus(jobId: string): JobRecord | null {
    const rows = this.db
      .prepare('SELECT status FROM job_nodes WHERE job_id = ?')
      .all(jobId) as Array<{ status: JobNodeStatus }>;
    const total = rows.length;
    const succeeded = rows.filter((r) => r.status === 'success').length;
    const failed = rows.filter((r) => r.status === 'failed').length;
    const pendingOrRunning = rows.filter((r) => r.status === 'pending' || r.status === 'running').length;

    let status: JobStatus = 'running';
    let finishedAt = '';
    if (pendingOrRunning === 0) {
      finishedAt = nowIso();
      if (failed === 0) status = 'completed';
      else if (succeeded === 0) status = 'failed';
      else status = 'partial';
    }

    this.db
      .prepare(
        `UPDATE jobs SET status = ?, total_nodes = ?, succeeded_nodes = ?, failed_nodes = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(status, total, succeeded, failed, finishedAt, jobId);

    return this.getJob(jobId);
  }

  addBackup(record: Omit<BackupRecord, 'id' | 'created_at'>): BackupRecord {
    const id = crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO backups (id, node_id, node_name, file_path, file_name, size_bytes, sha256, includes_keys, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        record.node_id,
        record.node_name,
        record.file_path,
        record.file_name,
        record.size_bytes,
        record.sha256,
        record.includes_keys ? 1 : 0,
        ts,
      );
    return this.getBackup(id)!;
  }

  private toBackup(row: Row): BackupRecord {
    return {
      id: String(row.id),
      node_id: String(row.node_id),
      node_name: String(row.node_name),
      file_path: String(row.file_path),
      file_name: String(row.file_name),
      size_bytes: Number(row.size_bytes),
      sha256: String(row.sha256),
      includes_keys: Boolean(row.includes_keys),
      created_at: String(row.created_at),
    };
  }

  listBackups(): BackupRecord[] {
    const rows = this.db.prepare('SELECT * FROM backups ORDER BY created_at DESC').all() as Row[];
    return rows.map((r) => this.toBackup(r));
  }

  getBackup(id: string): BackupRecord | null {
    const row = this.db.prepare('SELECT * FROM backups WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toBackup(row) : null;
  }

  deleteBackup(id: string): boolean {
    const info = this.db.prepare('DELETE FROM backups WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  upsertSnapshot(snapshot: NodeSnapshotRecord): void {
    this.db
      .prepare(
        `INSERT INTO node_snapshots (
           node_id, synced_at, stats_json, tasks_json, findings_json, finding_stats_json,
           pending_intercepts_json, token_usage_json, llm_pool_json, sync_error
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(node_id) DO UPDATE SET
           synced_at = excluded.synced_at,
           stats_json = excluded.stats_json,
           tasks_json = excluded.tasks_json,
           findings_json = excluded.findings_json,
           finding_stats_json = excluded.finding_stats_json,
           pending_intercepts_json = excluded.pending_intercepts_json,
           token_usage_json = excluded.token_usage_json,
           llm_pool_json = excluded.llm_pool_json,
           sync_error = excluded.sync_error`,
      )
      .run(
        snapshot.node_id,
        snapshot.synced_at,
        JSON.stringify(snapshot.stats),
        JSON.stringify(snapshot.tasks),
        JSON.stringify(snapshot.findings),
        JSON.stringify(snapshot.finding_stats),
        JSON.stringify(snapshot.pending_intercepts ?? []),
        JSON.stringify(snapshot.token_usage ?? {}),
        JSON.stringify(snapshot.llm_pool ?? {}),
        snapshot.sync_error,
      );
  }

  listSnapshots(): NodeSnapshotRecord[] {
    const rows = this.db.prepare('SELECT * FROM node_snapshots').all() as Row[];
    return rows.map((r) => ({
      node_id: String(r.node_id),
      synced_at: String(r.synced_at || ''),
      stats: parseJsonObject<Record<string, unknown>>(r.stats_json, {}),
      tasks: parseJsonObject<Array<Record<string, unknown>>>(r.tasks_json, []),
      findings: parseJsonObject<Array<Record<string, unknown>>>(r.findings_json, []),
      finding_stats: parseJsonObject<Record<string, unknown>>(r.finding_stats_json, {}),
      pending_intercepts: parseJsonObject<Array<Record<string, unknown>>>(r.pending_intercepts_json, []),
      token_usage: parseJsonObject<Record<string, unknown>>(r.token_usage_json, {}),
      llm_pool: parseJsonObject<Record<string, unknown>>(r.llm_pool_json, {}),
      sync_error: String(r.sync_error || ''),
    }));
  }

  getFleetSettings(): FleetSettings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    const interval = Number.parseInt(map.get('auto_sync_interval_sec') || '30', 10);
    return {
      auto_sync_enabled: map.get('auto_sync_enabled') !== 'false',
      auto_sync_interval_sec: Number.isFinite(interval) && interval >= 10 ? Math.min(3600, interval) : 30,
      notify_webhook_url: map.get('notify_webhook_url') || '',
    };
  }

  saveFleetSettings(patch: Partial<FleetSettings>): FleetSettings {
    const current = this.getFleetSettings();
    const next: FleetSettings = {
      auto_sync_enabled: patch.auto_sync_enabled ?? current.auto_sync_enabled,
      auto_sync_interval_sec:
        patch.auto_sync_interval_sec !== undefined
          ? Math.max(10, Math.min(3600, Math.round(patch.auto_sync_interval_sec)))
          : current.auto_sync_interval_sec,
      notify_webhook_url:
        patch.notify_webhook_url !== undefined
          ? patch.notify_webhook_url.trim()
          : current.notify_webhook_url,
    };

    const ts = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );
    stmt.run('auto_sync_enabled', next.auto_sync_enabled ? 'true' : 'false', ts);
    stmt.run('auto_sync_interval_sec', String(next.auto_sync_interval_sec), ts);
    stmt.run('notify_webhook_url', next.notify_webhook_url, ts);
    return next;
  }

  addDispatchRecord(record: Omit<DispatchRecord, 'id' | 'created_at'>): DispatchRecord {
    const id = crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO dispatch_records (id, job_id, node_id, node_name, target, remote_task_id, status, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        record.job_id,
        record.node_id,
        record.node_name,
        record.target,
        record.remote_task_id,
        record.status,
        record.error,
        ts,
      );
    return { id, ...record, created_at: ts };
  }

  listDispatchRecords(limit = 100): DispatchRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM dispatch_records ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      job_id: String(r.job_id),
      node_id: String(r.node_id),
      node_name: String(r.node_name),
      target: String(r.target),
      remote_task_id: String(r.remote_task_id || ''),
      status: r.status as 'success' | 'failed',
      error: String(r.error || ''),
      created_at: String(r.created_at),
    }));
  }
}
