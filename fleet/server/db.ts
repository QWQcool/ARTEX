import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { taskTiming } from './task-time.js';
import { decryptSecret, encryptSecret, maskSecret } from './crypto.js';
import { normalizeRegistryRootOrIp } from './phase3.js';
import { normalizeSub2ApiOrigin } from './sub2api.js';
import type {
  AccessMode,
  AmmoStackItem,
  AmmoStackStatus,
  ArchivedActivityRecord,
  AutoFeederConfig,
  AssetInterceptRuleInput,
  AssetPoolSummary,
  AuthType,
  BackupRecord,
  BroadcastTemplateRecord,
  CanonicalTaskStatus,
  CredentialAiTagRecord,
  CredentialAiTier,
  DeployMode,
  DispatchRecord,
  DispatchedAssetTargetRecord,
  DockerInfo,
  FileDispatchBatchConfig,
  FileDispatchBatchRecord,
  FileDispatchBatchStatus,
  FileDispatchItemRecord,
  FileDispatchItemStatus,
  FleetEnabledModules,
  FleetLogCategory,
  FleetLogLevel,
  FleetLogRecord,
  FleetSettings,
  FleetSettingsPatch,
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
  ReconAssetTemplateRecord,
  ReconAssetTemplateSheetSpec,
  ReconConfigPatch,
  ReconConfigPublic,
  ReconConfigSecrets,
  ReconFunnelStats,
  ReconPresetId,
  ReconPromptInput,
  ReconPromptRecord,
  ReconQueryItem,
  ReconRunRecord,
  ReconRunRequest,
  ReconRunStatus,
  ReconRunSummary,
  ScopeKindMode,
  SessionIndexRecord,
  StatusHookLogRecord,
  StatusHookRuleRecord,
  Sub2ApiConfigPatch,
  Sub2ApiConfigPublic,
  Sub2ApiSecrets,
  TargetGateMode,
  TaskCredentialInput,
  TaskReportRecord,
  TaskTemplateInput,
  TaskTemplateRecord,
  TemplateAttachmentRecord,
} from './types.js';

type Row = Record<string, unknown>;

export const DEFAULT_ENABLED_MODULES: FleetEnabledModules = {
  command: true,
  deploy: true,
  ops: true,
  sessions: true,
  reports: true,
  cluster: true,
  logs: true,
};

export function normalizeTaskLifecycleStatus(rawStatus: unknown): Exclude<CanonicalTaskStatus, 'any'> | '' {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'running' || s === 'in_progress' || s === 'active') return 'running';
  if (s === 'done' || s === 'completed' || s === 'success') return 'done';
  if (s === 'paused') return 'paused';
  if (s === 'stopped' || s === 'cancelled' || s === 'canceled') return 'stopped';
  if (s === 'failed' || s === 'error' || s === 'timeout') return 'failed';
  if (s === 'queued' || s === 'pending') return 'queued';
  return '';
}

export function computeNextNodeTaskSeq(names: string[]): number {
  let maxSeq = 0;
  for (const raw of names) {
    const trimmed = (raw || '').trim();
    if (!trimmed) continue;
    const m = /^[sS](\d+)(?:[-_\s:：.·]|$)/.exec(trimmed);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isSafeInteger(n) && n > maxSeq) maxSeq = n;
    }
  }
  return maxSeq + 1;
}

export function normalizeEnabledModules(raw: unknown): FleetEnabledModules {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    command: src.command !== false,
    deploy: src.deploy !== false,
    ops: src.ops !== false,
    sessions: src.sessions !== false,
    reports: src.reports !== false,
    cluster: src.cluster !== false,
    logs: src.logs !== false,
  };
}

export function normalizeHeartbeatSeconds(val: unknown): number {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 600;
  return Math.max(600, Math.floor(n));
}

export function normalizeTargetGatePair(
  modeRaw: unknown,
  boolRaw: unknown,
): { target_gate_mode: TargetGateMode; target_gate: boolean } {
  if (modeRaw === 'auto' || modeRaw === 'on' || modeRaw === 'off') {
    return { target_gate_mode: modeRaw, target_gate: modeRaw !== 'off' };
  }
  if (boolRaw === false || boolRaw === 0 || boolRaw === '0') {
    return { target_gate_mode: 'off', target_gate: false };
  }
  return { target_gate_mode: 'auto', target_gate: true };
}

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

const FILE_QUEUE_LIMIT = 10;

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

  // All callbacks are synchronous. Acquire the writer lock before checking capacity or fingerprints.
  withWriteTransaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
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
        artex_url TEXT NOT NULL DEFAULT '',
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

      CREATE TABLE IF NOT EXISTS deploy_retry_secrets (
        job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
        encrypted TEXT NOT NULL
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
        group_label TEXT NOT NULL DEFAULT '',
        template_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_dispatch_records_created_at ON dispatch_records(created_at DESC);

      CREATE TABLE IF NOT EXISTS task_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL DEFAULT '',
        name_template TEXT NOT NULL DEFAULT '{target}',
        description TEXT NOT NULL DEFAULT '',
        goal TEXT NOT NULL DEFAULT '',
        intercept_rules_json TEXT NOT NULL DEFAULT '[]',
        credentials_json TEXT NOT NULL DEFAULT '[]',
        linked_task_hint TEXT NOT NULL DEFAULT '',
        scope_mode TEXT NOT NULL DEFAULT 'auto',
        timeout_seconds INTEGER NOT NULL DEFAULT 0,
        plan_heartbeat_seconds INTEGER NOT NULL DEFAULT 600,
        target_gate INTEGER NOT NULL DEFAULT 1,
        target_gate_mode TEXT NOT NULL DEFAULT 'auto',
        seed_first_intent INTEGER NOT NULL DEFAULT 0,
        llm_rotate INTEGER NOT NULL DEFAULT 0,
        coverage_enabled INTEGER NOT NULL DEFAULT 1,
        llm_template_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS template_attachments (
        id TEXT PRIMARY KEY,
        template_id TEXT NOT NULL DEFAULT '',
        original_name TEXT NOT NULL,
        stored_path TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_template_attachments_tpl ON template_attachments(template_id);

      CREATE TABLE IF NOT EXISTS session_index (
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        node_name TEXT NOT NULL DEFAULT '',
        task_name TEXT NOT NULL DEFAULT '',
        task_status TEXT NOT NULL DEFAULT '',
        goal_preview TEXT NOT NULL DEFAULT '',
        main_session_count INTEGER NOT NULL DEFAULT 0,
        current_main_seg INTEGER NOT NULL DEFAULT 0,
        worker_count INTEGER NOT NULL DEFAULT 0,
        active_worker_count INTEGER NOT NULL DEFAULT 0,
        failed_worker_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        last_activity_seq INTEGER NOT NULL DEFAULT 0,
        last_activity_ts TEXT NOT NULL DEFAULT '',
        last_activity_summary TEXT NOT NULL DEFAULT '',
        last_worker TEXT NOT NULL DEFAULT '',
        has_pending_intercept INTEGER NOT NULL DEFAULT 0,
        archived_count INTEGER NOT NULL DEFAULT 0,
        credentials_json TEXT NOT NULL DEFAULT '[]',
        milestones_json TEXT NOT NULL DEFAULT '[]',
        collected_at TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (node_id, task_id)
      );

      CREATE TABLE IF NOT EXISTS archived_activities (
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        node_name TEXT NOT NULL DEFAULT '',
        session_key TEXT NOT NULL DEFAULT 'main',
        intent_id TEXT NOT NULL DEFAULT '',
        worker TEXT NOT NULL DEFAULT '',
        main_seg INTEGER NOT NULL DEFAULT 0,
        ts TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT '',
        tool TEXT NOT NULL DEFAULT '',
        is_error INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        raw_json TEXT NOT NULL DEFAULT '{}',
        archived_at TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (node_id, task_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_archived_act_lookup ON archived_activities(node_id, task_id, session_key, seq DESC);
      CREATE INDEX IF NOT EXISTS idx_archived_act_ts ON archived_activities(ts DESC);

      CREATE TABLE IF NOT EXISTS task_reports (
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL,
        node_name TEXT NOT NULL DEFAULT '',
        task_name TEXT NOT NULL DEFAULT '',
        task_status TEXT NOT NULL DEFAULT '',
        findings_count INTEGER NOT NULL DEFAULT 0,
        markdown TEXT NOT NULL DEFAULT '',
        fetched_at TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (node_id, task_id)
      );

      CREATE TABLE IF NOT EXISTS file_dispatch_batches (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL DEFAULT '',
        template_id TEXT NOT NULL DEFAULT '',
        template_name TEXT NOT NULL DEFAULT '',
        config_json TEXT NOT NULL DEFAULT '{}',
        paused_as_idle INTEGER NOT NULL DEFAULT 0,
        auto_watch INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        last_tick_at TEXT NOT NULL DEFAULT '',
        last_note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS file_dispatch_items (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL REFERENCES file_dispatch_batches(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        attachment_id TEXT NOT NULL,
        file_name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        parsed_scopes_count INTEGER NOT NULL DEFAULT 0,
        parsed_scope_note TEXT NOT NULL DEFAULT '',
        assigned_node_id TEXT NOT NULL DEFAULT '',
        assigned_node_name TEXT NOT NULL DEFAULT '',
        remote_task_id TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        dispatched_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_file_dispatch_items_batch ON file_dispatch_items(batch_id, seq);

      CREATE TABLE IF NOT EXISTS fleet_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        level TEXT NOT NULL DEFAULT 'info',
        category TEXT NOT NULL DEFAULT 'system',
        node_id TEXT NOT NULL DEFAULT '',
        node_name TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_fleet_logs_cat_lvl ON fleet_logs(category, level);
      CREATE INDEX IF NOT EXISTS idx_fleet_logs_node ON fleet_logs(node_id);

      CREATE TABLE IF NOT EXISTS dispatched_asset_targets (
        target_key TEXT PRIMARY KEY,
        display_value TEXT NOT NULL DEFAULT '',
        scope_kind TEXT NOT NULL DEFAULT '',
        source_file TEXT NOT NULL DEFAULT '',
        batch_id TEXT NOT NULL DEFAULT '',
        item_id TEXT NOT NULL DEFAULT '',
        first_seen_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_dispatched_asset_targets_batch ON dispatched_asset_targets(batch_id);
      CREATE INDEX IF NOT EXISTS idx_dispatched_asset_targets_seen ON dispatched_asset_targets(first_seen_at DESC);
    `);

    const itemCols = this.db.prepare('PRAGMA table_info(file_dispatch_items)').all() as Array<{ name: string }>;
    if (!itemCols.some((c) => c.name === 'owner_pid')) {
      this.db.exec('ALTER TABLE file_dispatch_items ADD COLUMN owner_pid INTEGER NOT NULL DEFAULT 0');
    }
    // Opening another connection must not release a live dispatch. After a crash the
    // remote create may already have succeeded, so require reconciliation before retry.
    const owners = this.db.prepare(
      "SELECT DISTINCT owner_pid FROM file_dispatch_items WHERE status = 'dispatching'",
    ).all() as Array<{ owner_pid: number }>;
    for (const { owner_pid } of owners) {
      if (owner_pid > 0) {
        try {
          process.kill(owner_pid, 0);
          continue;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue;
        }
      }
      this.db.prepare(`UPDATE file_dispatch_items SET
        status = CASE WHEN remote_task_id <> '' THEN 'dispatched' ELSE 'failed' END,
        error = '分发中断，请核对远端任务后再重试', updated_at = ?
        WHERE status = 'dispatching' AND owner_pid = ?`).run(nowIso(), owner_pid);
    }

    const nodeCols = this.db.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>;
    const existingNodeCols = new Set(nodeCols.map((c) => c.name));
    if (!existingNodeCols.has('artex_url')) {
      this.db.exec("ALTER TABLE nodes ADD COLUMN artex_url TEXT NOT NULL DEFAULT ''");
    }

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

    const dispCols = this.db.prepare('PRAGMA table_info(dispatch_records)').all() as Array<{ name: string }>;
    const existingDispCols = new Set(dispCols.map((c) => c.name));
    if (!existingDispCols.has('group_label')) {
      this.db.exec("ALTER TABLE dispatch_records ADD COLUMN group_label TEXT NOT NULL DEFAULT ''");
    }
    if (!existingDispCols.has('template_name')) {
      this.db.exec("ALTER TABLE dispatch_records ADD COLUMN template_name TEXT NOT NULL DEFAULT ''");
    }

    const tplCols = this.db.prepare('PRAGMA table_info(task_templates)').all() as Array<{ name: string }>;
    const existingTplCols = new Set(tplCols.map((c) => c.name));
    if (!existingTplCols.has('llm_template_ids_json')) {
      this.db.exec("ALTER TABLE task_templates ADD COLUMN llm_template_ids_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!existingTplCols.has('plan_heartbeat_seconds')) {
      this.db.exec('ALTER TABLE task_templates ADD COLUMN plan_heartbeat_seconds INTEGER NOT NULL DEFAULT 600');
    }
    if (!existingTplCols.has('target_gate_mode')) {
      this.db.exec("ALTER TABLE task_templates ADD COLUMN target_gate_mode TEXT NOT NULL DEFAULT ''");
    }

    const sessCols = this.db.prepare('PRAGMA table_info(session_index)').all() as Array<{ name: string }>;
    const existingSessCols = new Set(sessCols.map((c) => c.name));
    if (!existingSessCols.has('credentials_json')) {
      this.db.exec("ALTER TABLE session_index ADD COLUMN credentials_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!existingSessCols.has('milestones_json')) {
      this.db.exec("ALTER TABLE session_index ADD COLUMN milestones_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!existingSessCols.has('task_created_at')) {
      this.db.exec("ALTER TABLE session_index ADD COLUMN task_created_at TEXT NOT NULL DEFAULT ''");
    }
    if (!existingSessCols.has('task_started_at')) {
      this.db.exec("ALTER TABLE session_index ADD COLUMN task_started_at TEXT NOT NULL DEFAULT ''");
    }
    if (!existingSessCols.has('task_finished_at')) {
      this.db.exec("ALTER TABLE session_index ADD COLUMN task_finished_at TEXT NOT NULL DEFAULT ''");
    }
    if (!existingSessCols.has('runtime_seconds')) {
      this.db.exec('ALTER TABLE session_index ADD COLUMN runtime_seconds INTEGER NOT NULL DEFAULT 0');
    }
    if (!existingSessCols.has('needs_human_decision')) {
      this.db.exec('ALTER TABLE session_index ADD COLUMN needs_human_decision INTEGER NOT NULL DEFAULT 0');
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ammo_stack (
        id TEXT PRIMARY KEY,
        file_name TEXT NOT NULL,
        attachment_id TEXT NOT NULL,
        run_id TEXT NOT NULL DEFAULT '',
        prompt_id TEXT NOT NULL DEFAULT '',
        prompt_name TEXT NOT NULL DEFAULT '',
        template_name TEXT NOT NULL DEFAULT '',
        domain_count INTEGER NOT NULL DEFAULT 0,
        instance_count INTEGER NOT NULL DEFAULT 0,
        top_preview_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'ready',
        stack_order INTEGER NOT NULL DEFAULT 0,
        dispatched_task_name TEXT NOT NULL DEFAULT '',
        dispatched_node_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        dispatched_at TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_ammo_stack_status_order ON ammo_stack(status, stack_order DESC, created_at DESC);

      CREATE TABLE IF NOT EXISTS recon_prompts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        prompt_text TEXT NOT NULL,
        target_techs TEXT NOT NULL DEFAULT 'n8n,litellm,langflow',
        queries_json TEXT NOT NULL DEFAULT '[]',
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS recon_asset_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source_file_name TEXT NOT NULL,
        sheets_json TEXT NOT NULL DEFAULT '[]',
        default_target_domains INTEGER NOT NULL DEFAULT 573,
        default_top_n INTEGER NOT NULL DEFAULT 20,
        default_max_candidates INTEGER NOT NULL DEFAULT 2231,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS harvested_credentials (
        secret_hash TEXT PRIMARY KEY,
        harvested_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS credential_ai_tags (
        cred_key_hash TEXT PRIMARY KEY,
        tier TEXT NOT NULL DEFAULT 'unverified',
        sub_provider TEXT NOT NULL DEFAULT '',
        base_url TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        context_hash TEXT NOT NULL DEFAULT '',
        model_used TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_status_baseline (
        node_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        last_status TEXT NOT NULL,
        manual_target_status TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (node_id, task_id)
      );

      CREATE TABLE IF NOT EXISTS status_hook_logs (
        id TEXT PRIMARY KEY,
        rule_id TEXT NOT NULL,
        rule_name TEXT NOT NULL,
        node_id TEXT NOT NULL,
        node_name TEXT NOT NULL,
        task_id TEXT NOT NULL,
        task_name TEXT NOT NULL,
        from_status TEXT NOT NULL,
        to_status TEXT NOT NULL,
        prompt_preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT NOT NULL DEFAULT '',
        triggered_at TEXT NOT NULL,
        completed_at TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_status_hook_logs_ts ON status_hook_logs(triggered_at DESC);
    `);

    this.seedDefaultAssetTemplate();

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS recon_runs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preset TEXT NOT NULL DEFAULT 'custom',
        status TEXT NOT NULL DEFAULT 'running',
        stage TEXT NOT NULL DEFAULT 'queued',
        progress_note TEXT NOT NULL DEFAULT '',
        config_json TEXT NOT NULL DEFAULT '{}',
        funnel_json TEXT NOT NULL DEFAULT '{}',
        summary_json TEXT NOT NULL DEFAULT '{}',
        attachment_id TEXT NOT NULL DEFAULT '',
        file_name TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_recon_runs_created ON recon_runs(created_at DESC);
    `);

    const restartTs = nowIso();
    this.db
      .prepare(
        "UPDATE recon_runs SET status = 'failed', error = '服务重启导致测绘任务中断', finished_at = ?, updated_at = ? WHERE status = 'running'",
      )
      .run(restartTs, restartTs);

    this.normalizeSingleDefaultLlmTemplate();
    this.normalizeAssetRegistryInPlace();
  }

  private normalizeSingleDefaultLlmTemplate(): void {
    const defaults = this.db
      .prepare('SELECT id FROM llm_templates WHERE is_default = 1 ORDER BY priority DESC, updated_at DESC, created_at DESC')
      .all() as Array<{ id: string }>;
    if (defaults.length <= 1) return;
    const keepId = String(defaults[0].id);
    this.db.prepare('UPDATE llm_templates SET is_default = 0 WHERE is_default = 1 AND id <> ?').run(keepId);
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
      artex_url: String(row.artex_url || ''),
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
          deploy_dir, deploy_mode, artex_bind_addr, artex_port, artex_url, access_mode,
          artex_password_enc, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        (input.artex_url || '').trim().replace(/\/+$/, ''),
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
    const host = patch.host?.trim() ?? String(existing.host);
    const sshPort = patch.ssh_port ?? Number(existing.ssh_port);
    const artexPort = patch.artex_port ?? Number(existing.artex_port);
    const artexUrl = patch.artex_url?.trim().replace(/\/+$/, '') ?? String(existing.artex_url || '');
    const accessMode = patch.access_mode ?? String(existing.access_mode);
    const resetToken = patch.artex_password !== undefined || accessMode !== existing.access_mode ||
      host !== existing.host || sshPort !== existing.ssh_port || artexPort !== existing.artex_port ||
      artexUrl !== existing.artex_url;
    this.db
      .prepare(
        `UPDATE nodes SET
          name = ?, host = ?, ssh_port = ?, ssh_user = ?, auth_type = ?,
          ssh_password_enc = ?, ssh_private_key_enc = ?, ssh_passphrase_enc = ?,
          use_sudo = ?, sudo_password_enc = ?, tags_json = ?,
          deploy_dir = ?, deploy_mode = ?, artex_bind_addr = ?, artex_port = ?, artex_url = ?, access_mode = ?,
          artex_password_enc = ?, artex_jwt_enc = ?, updated_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : String(existing.name),
        host,
        sshPort,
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
        artexPort,
        artexUrl,
        accessMode,
        patch.artex_password !== undefined ? this.enc(patch.artex_password) : String(existing.artex_password_enc),
        resetToken ? '' : String(existing.artex_jwt_enc),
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
      artex_url?: string;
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
          deploy_dir = ?, deploy_mode = ?, artex_bind_addr = ?, artex_port = ?, artex_url = ?,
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
        patch.artex_url !== undefined
          ? patch.artex_url.trim().replace(/\/+$/, '')
          : String(existing.artex_url || ''),
        patch.last_seen_at ?? String(existing.last_seen_at),
        patch.last_error !== undefined ? patch.last_error : String(existing.last_error),
        ts,
        id,
      );
  }

  deleteNode(id: string): boolean {
    this.db.prepare('DELETE FROM task_status_baseline WHERE node_id = ?').run(id);
    const info = this.db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  private static isLoopbackHost(host: string): boolean {
    const h = (host || '').trim().toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  }

  findExistingNodeForUpsert(opts: {
    host: string;
    artex_url?: string;
    artex_port?: number;
    access_mode?: AccessMode;
  }): NodePublic | null {
    const cleanHost = (opts.host || '').trim().toLowerCase();
    const cleanUrl = (opts.artex_url || '').trim().replace(/\/+$/, '').toLowerCase();
    const nodes = this.listNodes();

    if (cleanUrl) {
      const exactUrlHit = nodes.find(
        (n) => (n.artex_url || '').trim().replace(/\/+$/, '').toLowerCase() === cleanUrl,
      );
      if (exactUrlHit) return exactUrlHit;
    }

    if (!cleanHost || FleetDB.isLoopbackHost(cleanHost)) {
      return null;
    }

    if (cleanUrl || opts.access_mode === 'direct') {
      const sameHost = nodes.find((n) => n.host.trim().toLowerCase() === cleanHost);
      if (sameHost) return sameHost;
    } else {
      const port = opts.artex_port ?? 8787;
      const sameHostPort = nodes.find(
        (n) => n.host.trim().toLowerCase() === cleanHost && n.artex_port === port,
      );
      if (sameHostPort) return sameHostPort;
    }

    return null;
  }

  deduplicateNodes(): {
    removed_ids: string[];
    removed_names: string[];
    kept_nodes: NodePublic[];
  } {
    const rows = this.db
      .prepare('SELECT * FROM nodes ORDER BY created_at ASC')
      .all() as Row[];

    const groups = new Map<string, Row[]>();
    for (const r of rows) {
      const host = String(r.host || '').trim().toLowerCase();
      const url = String(r.artex_url || '').trim().replace(/\/+$/, '').toLowerCase();
      let key = '';
      if (FleetDB.isLoopbackHost(host)) {
        key = url ? `url:${url}` : `id:${String(r.id)}`;
      } else {
        key = `host:${host}`;
      }
      const list = groups.get(key) || [];
      list.push(r);
      groups.set(key, list);
    }

    const removedIds: string[] = [];
    const removedNames: string[] = [];

    this.withWriteTransaction(() => {
      for (const list of groups.values()) {
        if (list.length <= 1) continue;
        const keeper = list[0];
        const keeperId = String(keeper.id);
        let mergedUrl = String(keeper.artex_url || '').trim().replace(/\/+$/, '');
        let mergedAccessMode = String(keeper.access_mode || 'tunnel');
        let mergedPort = Number(keeper.artex_port || 8787);
        let mergedArtexPassEnc = String(keeper.artex_password_enc || '');
        let mergedSshPassEnc = String(keeper.ssh_password_enc || '');
        let mergedSshKeyEnc = String(keeper.ssh_private_key_enc || '');
        let mergedVersion = String(keeper.artex_version || '');
        let mergedInit = Number(keeper.artex_initialized || 0);
        let mergedStatus = String(keeper.status || 'unknown');
        const tagSet = new Set<string>(parseJsonObject<string[]>(String(keeper.tags_json || '[]'), []));

        for (let i = 1; i < list.length; i++) {
          const dup = list[i];
          const dupId = String(dup.id);
          const dupUrl = String(dup.artex_url || '').trim().replace(/\/+$/, '');
          if (dupUrl) {
            mergedUrl = dupUrl;
            mergedAccessMode = 'direct';
            mergedPort = Number(dup.artex_port || mergedPort);
          }
          if (String(dup.artex_password_enc || '')) {
            mergedArtexPassEnc = String(dup.artex_password_enc);
          }
          if (!mergedSshPassEnc && String(dup.ssh_password_enc || '')) {
            mergedSshPassEnc = String(dup.ssh_password_enc);
          }
          if (!mergedSshKeyEnc && String(dup.ssh_private_key_enc || '')) {
            mergedSshKeyEnc = String(dup.ssh_private_key_enc);
          }
          if (!mergedVersion && String(dup.artex_version || '')) {
            mergedVersion = String(dup.artex_version);
          }
          if (Number(dup.artex_initialized || 0)) {
            mergedInit = 1;
          }
          if (String(dup.status) === 'running' || String(dup.status) === 'online') {
            mergedStatus = String(dup.status);
          }
          for (const t of parseJsonObject<string[]>(String(dup.tags_json || '[]'), [])) {
            if (t) tagSet.add(t);
          }

          this.db.prepare('DELETE FROM task_status_baseline WHERE node_id = ?').run(dupId);
          this.db.prepare('DELETE FROM nodes WHERE id = ?').run(dupId);
          removedIds.push(dupId);
          removedNames.push(String(dup.name || dupId));
        }

        this.db
          .prepare(
            `UPDATE nodes SET
              artex_url = ?, access_mode = ?, artex_port = ?,
              artex_password_enc = ?, ssh_password_enc = ?, ssh_private_key_enc = ?,
              artex_version = ?, artex_initialized = ?, status = ?,
              tags_json = ?, artex_jwt_enc = '', updated_at = ?
             WHERE id = ?`,
          )
          .run(
            mergedUrl,
            mergedAccessMode,
            mergedPort,
            mergedArtexPassEnc,
            mergedSshPassEnc,
            mergedSshKeyEnc,
            mergedVersion,
            mergedInit,
            mergedStatus,
            JSON.stringify(Array.from(tagSet)),
            nowIso(),
            keeperId,
          );
      }
    });

    return {
      removed_ids: removedIds,
      removed_names: removedNames,
      kept_nodes: this.listNodes(),
    };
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

  configuredTemplateGateway(): string {
    const config = this.getSub2ApiConfig();
    return config.enabled && config.base_url && config.gateway_type !== 'sub2api'
      ? normalizeSub2ApiOrigin(config.base_url)
      : '';
  }

  gatewayTemplateCatalog() {
    const gateway = this.configuredTemplateGateway();
    const all = this.listLLMTemplates();
    const templates: LLMTemplatePublic[] = [];
    const legacy: Array<{ id: string; name: string }> = [];
    for (const template of all) {
      let origin = '';
      try {
        origin = normalizeSub2ApiOrigin(template.base_url);
      } catch {
        // Old direct-provider templates may have an empty or invalid base URL.
      }
      if (!gateway || origin === gateway) templates.push(template);
      else legacy.push({ id: template.id, name: template.name });
    }
    return { gateway, templates, legacy };
  }

  cleanupNonGatewayTemplates(gateway: string, confirmedIds: string[]): number {
    return this.withWriteTransaction(() => {
      const current = this.gatewayTemplateCatalog();
      if (!current.gateway || current.templates.length === 0) {
        throw new Error('请先配置 New API 并导入至少一个要保留的模型');
      }
      const ids = new Set(confirmedIds);
      if (gateway !== current.gateway || ids.size !== current.legacy.length || current.legacy.some(t => !ids.has(t.id))) {
        throw new Error('网关或待删除模板已变更，请重新预览');
      }
      if (!ids.size) return 0;
      const remove = this.db.prepare('DELETE FROM llm_templates WHERE id = ?');
      for (const id of ids) remove.run(id);
      const preferred = current.templates[0];
      if (!preferred.is_default) {
        this.db.prepare('UPDATE llm_templates SET is_default = 1, updated_at = ? WHERE id = ?').run(nowIso(), preferred.id);
      }
      const rows = this.db.prepare('SELECT id, llm_template_ids_json FROM task_templates').all() as Row[];
      const update = this.db.prepare('UPDATE task_templates SET llm_template_ids_json = ?, updated_at = ? WHERE id = ?');
      for (const row of rows) {
        const previous = parseJsonObject<string[]>(row.llm_template_ids_json, []);
        if (!Array.isArray(previous)) continue;
        const retained = previous.filter(id => !ids.has(id));
        if (retained.length !== previous.length) update.run(JSON.stringify(retained), nowIso(), String(row.id));
      }
      return ids.size;
    });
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
    return this.writeTemplate(() => {
      if (input.is_default) {
        this.db.prepare('UPDATE llm_templates SET is_default = 0 WHERE is_default = 1').run();
      }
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
    });
  }

  updateLLMTemplate(id: string, patch: Partial<LLMTemplateInput>): LLMTemplatePublic | null {
    return this.writeTemplate(() => {
      const existing = this.db.prepare('SELECT * FROM llm_templates WHERE id = ?').get(id) as Row | undefined;
      if (!existing) return null;
      const ts = nowIso();
      if (patch.is_default === true) {
        this.db.prepare('UPDATE llm_templates SET is_default = 0 WHERE is_default = 1 AND id <> ?').run(id);
      }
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
    });
  }

  deleteLLMTemplate(id: string): boolean {
    const info = this.db.prepare('DELETE FROM llm_templates WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  // A batch import already holds the writer lock and rolls back the whole batch on failure.
  private writeTemplate<T>(write: () => T): T {
    return this.db.isTransaction ? write() : this.withWriteTransaction(write);
  }

  upsertLLMTemplateByName(input: LLMTemplateInput): { template: LLMTemplatePublic; action: 'created' | 'updated' } {
    const name = input.name.trim();
    const existing = this.db.prepare('SELECT id FROM llm_templates WHERE name = ? LIMIT 1').get(name) as Row | undefined;
    if (existing) {
      const updated = this.updateLLMTemplate(String(existing.id), {
        name,
        format: input.format,
        base_url: input.base_url,
        proxy: input.proxy,
        model: input.model,
        api_key: input.api_key ? input.api_key : undefined,
        is_default: input.is_default,
        priority: input.priority,
        streaming: input.streaming,
        context_window_k: input.context_window_k,
        max_tokens: input.max_tokens,
      });
      if (updated) return { template: updated, action: 'updated' };
    }
    return { template: this.createLLMTemplate(input), action: 'created' };
  }

  saveDeployRetrySecrets(jobId: string, secrets: Record<string, string>): void {
    this.db.prepare('INSERT INTO deploy_retry_secrets (job_id, encrypted) VALUES (?, ?)')
      .run(jobId, this.enc(JSON.stringify(secrets)));
  }

  getDeployRetrySecrets(jobId: string): Record<string, string> {
    const row = this.db.prepare('SELECT encrypted FROM deploy_retry_secrets WHERE job_id = ?').get(jobId) as Row | undefined;
    return row ? JSON.parse(this.dec(row.encrypted)) : {};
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

  patchSnapshotTask(nodeId: string, taskId: string, patch: Record<string, unknown>): void {
    this.withWriteTransaction(() => this.writeSnapshotTaskPatch(nodeId, taskId, patch));
  }

  private writeSnapshotTaskPatch(nodeId: string, taskId: string, patch: Record<string, unknown>): void {
    const row = this.db.prepare('SELECT tasks_json FROM node_snapshots WHERE node_id = ?').get(nodeId) as Row | undefined;
    if (!row) return;
    const tasks = parseJsonObject<Array<Record<string, unknown>>>(row.tasks_json, []);
    if (!Array.isArray(tasks)) return;
    const task = tasks.find((t) => String(t?.id ?? '') === taskId);
    if (!task) return;
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) task[key] = value;
    }
    Object.assign(task, taskTiming(task));
    this.db.prepare('UPDATE node_snapshots SET tasks_json = ? WHERE node_id = ?').run(JSON.stringify(tasks), nodeId);
  }

  recordTaskSuspension(nodeId: string, taskId: string, status: string): void {
    const finished = nowIso();
    this.withWriteTransaction(() => {
      const session = this.listSessionIndex({ nodeId, taskId })[0];
      if (session) {
        const timing = taskTiming({ ...session, task_status: status, task_finished_at: finished });
        this.db.prepare(
          `UPDATE session_index SET task_status = ?, task_finished_at = ?, runtime_seconds = ?,
            active_worker_count = 0, needs_human_decision = 0 WHERE node_id = ? AND task_id = ?`,
        ).run(status, finished, timing.runtime_seconds, nodeId, taskId);
      }
      this.writeSnapshotTaskPatch(nodeId, taskId, {
        status, paused: status === 'paused', queued: false, in_flight: 0,
        updated_at: finished, finished_at: finished, task_finished_at: finished,
      });
    });
  }

  recordTaskResumed(nodeId: string, taskId: string): void {
    const resumedAt = nowIso();
    this.withWriteTransaction(() => {
      const session = this.listSessionIndex({ nodeId, taskId })[0];
      if (session) {
        const startedAt = session.task_started_at || session.task_created_at || resumedAt;
        const timing = taskTiming({
          ...session,
          task_status: 'running',
          task_started_at: startedAt,
          task_finished_at: '',
        });
        this.db.prepare(
          `UPDATE session_index SET task_status = 'running', task_started_at = ?, task_finished_at = '',
            runtime_seconds = ?, needs_human_decision = 0 WHERE node_id = ? AND task_id = ?`,
        ).run(startedAt, timing.runtime_seconds, nodeId, taskId);
      }
      this.writeSnapshotTaskPatch(nodeId, taskId, {
        status: 'running',
        paused: false,
        queued: false,
        updated_at: resumedAt,
        finished_at: '',
        completed_at: '',
        task_finished_at: '',
      });
    });
  }

  upsertSnapshot(snapshot: NodeSnapshotRecord): void {
    const tasks = snapshot.tasks.map((task): Record<string, unknown> & ReturnType<typeof taskTiming> =>
      ({ ...task, ...taskTiming(task) }));
    this.withWriteTransaction(() => {
      this.writeSnapshot({ ...snapshot, tasks });
      if (snapshot.sync_error) return;
      // Scheduled snapshots can observe completion long before the next full session collection.
      const update = this.db.prepare(
        `UPDATE session_index SET task_status = ?, task_created_at = ?, task_started_at = ?,
          task_finished_at = ?, runtime_seconds = ?,
          needs_human_decision = CASE WHEN ? THEN 0 ELSE needs_human_decision END
         WHERE node_id = ? AND task_id = ? AND collected_at <= ?`,
      );
      for (const task of tasks) {
        const status = String(task.status || '').toLowerCase();
        if (!status || task.id == null) continue;
        const clearReminder = !['running', 'paused'].includes(status) || Number(task.in_flight) > 0;
        update.run(status, task.task_created_at, task.task_started_at, task.task_finished_at,
          task.runtime_seconds, Number(clearReminder), snapshot.node_id, String(task.id), snapshot.synced_at);
      }
    });
  }

  private writeSnapshot(snapshot: NodeSnapshotRecord): void {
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
      tasks: parseJsonObject<Array<Record<string, unknown>>>(r.tasks_json, [])
        .map((task) => ({ ...task, ...taskTiming(task) })),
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
    const customMode = map.get('custom_deploy_mode');
    const rawModules = parseJsonObject<Partial<FleetEnabledModules>>(map.get('enabled_modules_json'), {});
    return {
      auto_sync_enabled: map.get('auto_sync_enabled') !== 'false',
      auto_sync_interval_sec: Number.isFinite(interval) && interval >= 10 ? Math.min(3600, interval) : 30,
      notify_webhook_url: map.get('notify_webhook_url') || '',
      ui_mode: map.get('ui_mode') === 'pro' ? 'pro' : 'simple',
      enabled_modules: normalizeEnabledModules(rawModules),
      custom_deploy_mode: customMode === 'source' ? 'source' : 'image',
      custom_image_prefix: map.get('custom_image_prefix') || '',
      custom_image_tag: map.get('custom_image_tag') || '',
      custom_registry_user: map.get('custom_registry_user') || '',
      has_custom_registry_password: Boolean(map.get('custom_registry_password_enc')),
      custom_git_repo: map.get('custom_git_repo') || '',
      custom_git_branch: map.get('custom_git_branch') || '',
      has_custom_git_token: Boolean(map.get('custom_git_token_enc')),
    };
  }

  getFleetCustomSourceSecrets(): { registry_password: string; git_token: string } {
    const rows = this.db
      .prepare(
        "SELECT key, value FROM settings WHERE key IN ('custom_registry_password_enc', 'custom_git_token_enc')",
      )
      .all() as Array<{ key: string; value: string }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    return {
      registry_password: this.dec(map.get('custom_registry_password_enc') || ''),
      git_token: this.dec(map.get('custom_git_token_enc') || ''),
    };
  }

  saveFleetSettings(patch: FleetSettingsPatch): FleetSettings {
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
      ui_mode:
        patch.ui_mode === 'pro' || patch.ui_mode === 'simple'
          ? patch.ui_mode
          : (current.ui_mode ?? 'simple'),
      enabled_modules: normalizeEnabledModules({
        ...current.enabled_modules,
        ...(patch.enabled_modules || {}),
      }),
      custom_deploy_mode: patch.custom_deploy_mode ?? current.custom_deploy_mode ?? 'image',
      custom_image_prefix:
        patch.custom_image_prefix !== undefined
          ? patch.custom_image_prefix.trim()
          : (current.custom_image_prefix || ''),
      custom_image_tag:
        patch.custom_image_tag !== undefined
          ? patch.custom_image_tag.trim()
          : (current.custom_image_tag || ''),
      custom_registry_user:
        patch.custom_registry_user !== undefined
          ? patch.custom_registry_user.trim()
          : (current.custom_registry_user || ''),
      custom_git_repo:
        patch.custom_git_repo !== undefined
          ? patch.custom_git_repo.trim()
          : (current.custom_git_repo || ''),
      custom_git_branch:
        patch.custom_git_branch !== undefined
          ? patch.custom_git_branch.trim()
          : (current.custom_git_branch || ''),
    };

    const ts = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );
    stmt.run('auto_sync_enabled', next.auto_sync_enabled ? 'true' : 'false', ts);
    stmt.run('auto_sync_interval_sec', String(next.auto_sync_interval_sec), ts);
    stmt.run('notify_webhook_url', next.notify_webhook_url, ts);
    stmt.run('ui_mode', next.ui_mode || 'simple', ts);
    stmt.run('enabled_modules_json', JSON.stringify(next.enabled_modules), ts);
    stmt.run('custom_deploy_mode', next.custom_deploy_mode || 'image', ts);
    stmt.run('custom_image_prefix', next.custom_image_prefix || '', ts);
    stmt.run('custom_image_tag', next.custom_image_tag || '', ts);
    stmt.run('custom_registry_user', next.custom_registry_user || '', ts);
    stmt.run('custom_git_repo', next.custom_git_repo || '', ts);
    stmt.run('custom_git_branch', next.custom_git_branch || '', ts);

    if (patch.custom_registry_password !== undefined) {
      const val = patch.custom_registry_password.trim();
      stmt.run('custom_registry_password_enc', val ? this.enc(val) : '', ts);
    }
    if (patch.custom_git_token !== undefined) {
      const val = patch.custom_git_token.trim();
      stmt.run('custom_git_token_enc', val ? this.enc(val) : '', ts);
    }

    return this.getFleetSettings();
  }

  getSub2ApiSecrets(): Sub2ApiSecrets {
    const rows = this.db
      .prepare(
        `SELECT key, value FROM settings WHERE key IN (
          'sub2api_gateway_type',
          'sub2api_user_id',
          'sub2api_base_url',
          'sub2api_email',
          'sub2api_enabled',
          'sub2api_admin_key_enc',
          'sub2api_password_enc',
          'sub2api_client_key_enc'
        )`,
      )
      .all() as Array<{ key: string; value: string }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    const rawGw = map.get('sub2api_gateway_type') || 'auto';
    const gatewayType = rawGw === 'sub2api' || rawGw === 'new-api' ? rawGw : 'auto';
    return {
      gateway_type: gatewayType,
      user_id: map.get('sub2api_user_id') || '',
      base_url: map.get('sub2api_base_url') || '',
      email: map.get('sub2api_email') || '',
      enabled: map.get('sub2api_enabled') !== 'false',
      admin_api_key: this.dec(map.get('sub2api_admin_key_enc') || ''),
      password: this.dec(map.get('sub2api_password_enc') || ''),
      client_api_key: this.dec(map.get('sub2api_client_key_enc') || ''),
    };
  }

  getSub2ApiConfig(): Sub2ApiConfigPublic {
    const secrets = this.getSub2ApiSecrets();
    return {
      gateway_type: secrets.gateway_type,
      user_id: secrets.user_id,
      base_url: secrets.base_url,
      email: secrets.email,
      enabled: secrets.enabled,
      has_admin_api_key: secrets.admin_api_key !== '',
      admin_api_key_hint: maskSecret(secrets.admin_api_key),
      has_password: secrets.password !== '',
      has_client_api_key: secrets.client_api_key !== '',
      client_api_key_hint: maskSecret(secrets.client_api_key),
    };
  }

  saveSub2ApiConfig(patch: Sub2ApiConfigPatch): Sub2ApiConfigPublic {
    const current = this.getSub2ApiSecrets();
    const ts = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );

    const nextGw =
      patch.gateway_type === 'sub2api' || patch.gateway_type === 'new-api' || patch.gateway_type === 'auto'
        ? patch.gateway_type
        : current.gateway_type;
    const nextUserId = patch.user_id !== undefined ? patch.user_id.trim() : current.user_id;
    const nextBaseUrl = patch.base_url !== undefined ? patch.base_url.trim().replace(/\/+$/, '') : current.base_url;
    const nextEmail = patch.email !== undefined ? patch.email.trim() : current.email;
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;

    stmt.run('sub2api_gateway_type', nextGw, ts);
    stmt.run('sub2api_user_id', nextUserId, ts);
    stmt.run('sub2api_base_url', nextBaseUrl, ts);
    stmt.run('sub2api_email', nextEmail, ts);
    stmt.run('sub2api_enabled', nextEnabled ? 'true' : 'false', ts);

    if (patch.admin_api_key !== undefined) {
      const v = patch.admin_api_key.trim();
      stmt.run('sub2api_admin_key_enc', v ? this.enc(v) : '', ts);
    }
    if (patch.password !== undefined) {
      const v = patch.password;
      stmt.run('sub2api_password_enc', v ? this.enc(v) : '', ts);
    }
    if (patch.client_api_key !== undefined) {
      const v = patch.client_api_key.trim();
      stmt.run('sub2api_client_key_enc', v ? this.enc(v) : '', ts);
    }

    return this.getSub2ApiConfig();
  }

  getReconSecrets(): ReconConfigSecrets {
    const rows = this.db
      .prepare(
        `SELECT key, value FROM settings WHERE key IN (
          'recon_shodan_api_key_enc',
          'recon_shodan_base_url',
          'recon_proxy_url',
          'recon_default_exclude_cn',
          'recon_default_exclude_ddns',
          'recon_default_exclude_cn_entities',
          'recon_default_dedup_pool',
          'recon_auto_forge_enabled',
          'recon_stack_capacity',
          'recon_llm_model',
          'recon_default_prompt_id',
          'recon_default_asset_template_id',
          'recon_target_domains_per_bullet',
          'recon_top_n',
          'recon_max_candidates',
          'recon_shodan_pages',
          'recon_probe_concurrency',
          'recon_use_llm_scoring'
        )`,
      )
      .all() as Array<{ key: string; value: string }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    return {
      shodan_api_key: this.dec(map.get('recon_shodan_api_key_enc') || ''),
      shodan_base_url: map.get('recon_shodan_base_url') || 'https://api.shodan.io',
      proxy_url: map.get('recon_proxy_url') || '',
      default_exclude_cn: map.get('recon_default_exclude_cn') !== 'false',
      default_exclude_ddns: map.get('recon_default_exclude_ddns') !== 'false',
      default_exclude_cn_entities: map.get('recon_default_exclude_cn_entities') !== 'false',
      default_dedup_pool: map.get('recon_default_dedup_pool') !== 'false',
      auto_forge_enabled: map.get('recon_auto_forge_enabled') === 'true',
      stack_capacity: Math.max(1, Math.min(100, Number(map.get('recon_stack_capacity')) || 10)),
      llm_model: map.get('recon_llm_model') || '',
      default_prompt_id: map.get('recon_default_prompt_id') || 'builtin-ai-inventory',
      default_asset_template_id: map.get('recon_default_asset_template_id') || 'builtin-n8n-6sheet',
      target_domains_per_bullet: Math.max(10, Math.min(2000, Number(map.get('recon_target_domains_per_bullet')) || 573)),
      top_n: Math.max(5, Math.min(100, Number(map.get('recon_top_n')) || 20)),
      max_candidates: Math.max(50, Math.min(5000, Number(map.get('recon_max_candidates')) || 2231)),
      shodan_pages: Math.max(1, Math.min(10, Number(map.get('recon_shodan_pages')) || 2)),
      probe_concurrency: Math.max(4, Math.min(64, Number(map.get('recon_probe_concurrency')) || 16)),
      use_llm_scoring: map.get('recon_use_llm_scoring') !== 'false',
    };
  }

  getReconConfig(): ReconConfigPublic {
    const s = this.getReconSecrets();
    return {
      has_shodan_api_key: s.shodan_api_key !== '',
      shodan_api_key_hint: maskSecret(s.shodan_api_key),
      shodan_base_url: s.shodan_base_url,
      proxy_url: s.proxy_url,
      default_exclude_cn: s.default_exclude_cn,
      default_exclude_ddns: s.default_exclude_ddns,
      default_exclude_cn_entities: s.default_exclude_cn_entities,
      default_dedup_pool: s.default_dedup_pool,
      auto_forge_enabled: s.auto_forge_enabled,
      stack_capacity: s.stack_capacity,
      llm_model: s.llm_model,
      default_prompt_id: s.default_prompt_id,
      default_asset_template_id: s.default_asset_template_id,
      target_domains_per_bullet: s.target_domains_per_bullet,
      top_n: s.top_n,
      max_candidates: s.max_candidates,
      shodan_pages: s.shodan_pages,
      probe_concurrency: s.probe_concurrency,
      use_llm_scoring: s.use_llm_scoring,
    };
  }

  saveReconConfig(patch: ReconConfigPatch): ReconConfigPublic {
    const current = this.getReconSecrets();
    const ts = nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );
    const nextBaseUrl =
      patch.shodan_base_url !== undefined
        ? (patch.shodan_base_url.trim().replace(/\/+$/, '') || 'https://api.shodan.io')
        : current.shodan_base_url;
    const nextProxy = patch.proxy_url !== undefined ? patch.proxy_url.trim() : current.proxy_url;
    const exCn = patch.default_exclude_cn !== undefined ? Boolean(patch.default_exclude_cn) : current.default_exclude_cn;
    const exDdns = patch.default_exclude_ddns !== undefined ? Boolean(patch.default_exclude_ddns) : current.default_exclude_ddns;
    const exEnt = patch.default_exclude_cn_entities !== undefined ? Boolean(patch.default_exclude_cn_entities) : current.default_exclude_cn_entities;
    const dedup = patch.default_dedup_pool !== undefined ? Boolean(patch.default_dedup_pool) : current.default_dedup_pool;
    const autoForge = patch.auto_forge_enabled !== undefined ? Boolean(patch.auto_forge_enabled) : current.auto_forge_enabled;
    const stackCap = patch.stack_capacity !== undefined ? Math.max(1, Math.min(100, Math.floor(Number(patch.stack_capacity) || 10))) : current.stack_capacity;
    const llmModel = patch.llm_model !== undefined ? patch.llm_model.trim() : current.llm_model;
    const promptId = patch.default_prompt_id !== undefined ? patch.default_prompt_id.trim() : current.default_prompt_id;
    const assetTplId = patch.default_asset_template_id !== undefined ? patch.default_asset_template_id.trim() : current.default_asset_template_id;
    const targetDomains = patch.target_domains_per_bullet !== undefined ? Math.max(10, Math.min(2000, Math.floor(Number(patch.target_domains_per_bullet) || 573))) : current.target_domains_per_bullet;
    const topN = patch.top_n !== undefined ? Math.max(5, Math.min(100, Math.floor(Number(patch.top_n) || 20))) : current.top_n;
    const maxCand = patch.max_candidates !== undefined ? Math.max(50, Math.min(5000, Math.floor(Number(patch.max_candidates) || 2231))) : current.max_candidates;
    const shodanPages = patch.shodan_pages !== undefined ? Math.max(1, Math.min(10, Math.floor(Number(patch.shodan_pages) || 2))) : current.shodan_pages;
    const probeConc = patch.probe_concurrency !== undefined ? Math.max(4, Math.min(64, Math.floor(Number(patch.probe_concurrency) || 16))) : current.probe_concurrency;
    const useLlm = patch.use_llm_scoring !== undefined ? Boolean(patch.use_llm_scoring) : current.use_llm_scoring;

    stmt.run('recon_shodan_base_url', nextBaseUrl, ts);
    stmt.run('recon_proxy_url', nextProxy, ts);
    stmt.run('recon_default_exclude_cn', exCn ? 'true' : 'false', ts);
    stmt.run('recon_default_exclude_ddns', exDdns ? 'true' : 'false', ts);
    stmt.run('recon_default_exclude_cn_entities', exEnt ? 'true' : 'false', ts);
    stmt.run('recon_default_dedup_pool', dedup ? 'true' : 'false', ts);
    stmt.run('recon_auto_forge_enabled', autoForge ? 'true' : 'false', ts);
    stmt.run('recon_stack_capacity', String(stackCap), ts);
    stmt.run('recon_llm_model', llmModel, ts);
    stmt.run('recon_default_prompt_id', promptId, ts);
    stmt.run('recon_default_asset_template_id', assetTplId, ts);
    stmt.run('recon_target_domains_per_bullet', String(targetDomains), ts);
    stmt.run('recon_top_n', String(topN), ts);
    stmt.run('recon_max_candidates', String(maxCand), ts);
    stmt.run('recon_shodan_pages', String(shodanPages), ts);
    stmt.run('recon_probe_concurrency', String(probeConc), ts);
    stmt.run('recon_use_llm_scoring', useLlm ? 'true' : 'false', ts);

    if (patch.shodan_api_key !== undefined) {
      const k = patch.shodan_api_key.trim();
      stmt.run('recon_shodan_api_key_enc', k ? this.enc(k) : '', ts);
    }

    return this.getReconConfig();
  }

  addDispatchRecord(record: Omit<DispatchRecord, 'id' | 'created_at'>): DispatchRecord {
    const id = crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO dispatch_records (id, job_id, node_id, node_name, target, remote_task_id, status, error, group_label, template_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        record.group_label || '',
        record.template_name || '',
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
      group_label: String(r.group_label || ''),
      template_name: String(r.template_name || ''),
      created_at: String(r.created_at),
    }));
  }

  // ── Task Templates & Attachments ──────────────────────────────────────────
  private toAttachment(row: Row): TemplateAttachmentRecord {
    return {
      id: String(row.id),
      template_id: String(row.template_id || ''),
      original_name: String(row.original_name),
      stored_path: String(row.stored_path),
      mime_type: String(row.mime_type || 'application/octet-stream'),
      size_bytes: Number(row.size_bytes || 0),
      sha256: String(row.sha256 || ''),
      created_at: String(row.created_at),
    };
  }

  addAttachment(rec: Omit<TemplateAttachmentRecord, 'created_at'>): TemplateAttachmentRecord {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO template_attachments (id, template_id, original_name, stored_path, mime_type, size_bytes, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.template_id || '',
        rec.original_name,
        rec.stored_path,
        rec.mime_type || 'application/octet-stream',
        rec.size_bytes,
        rec.sha256,
        ts,
      );
    return this.getAttachment(rec.id)!;
  }

  getAttachment(id: string): TemplateAttachmentRecord | null {
    const row = this.db.prepare('SELECT * FROM template_attachments WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toAttachment(row) : null;
  }

  listAttachmentsByTemplate(templateId: string): TemplateAttachmentRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM template_attachments WHERE template_id = ? ORDER BY created_at ASC')
      .all(templateId) as Row[];
    return rows.map((r) => this.toAttachment(r));
  }

  listAttachmentsByIds(ids: string[]): TemplateAttachmentRecord[] {
    const unique = Array.from(new Set(ids.filter((x) => typeof x === 'string' && x.trim() !== '')));
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM template_attachments WHERE id IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...unique) as Row[];
    return rows.map((r) => this.toAttachment(r));
  }

  linkAttachmentsToTemplate(attachmentIds: string[], templateId: string): void {
    const unique = Array.from(new Set(attachmentIds.filter((x) => typeof x === 'string' && x.trim() !== '')));
    if (unique.length === 0) return;
    const stmt = this.db.prepare('UPDATE template_attachments SET template_id = ? WHERE id = ?');
    for (const aid of unique) {
      stmt.run(templateId, aid);
    }
  }

  deleteAttachment(id: string): { deleted: boolean; storedPath: string } {
    const cur = this.getAttachment(id);
    if (!cur) return { deleted: false, storedPath: '' };
    this.db.prepare('DELETE FROM template_attachments WHERE id = ?').run(id);
    return { deleted: true, storedPath: cur.stored_path };
  }

  private toTaskTemplate(row: Row): TaskTemplateRecord {
    const id = String(row.id);
    const gate = normalizeTargetGatePair(row.target_gate_mode, row.target_gate);
    return {
      id,
      name: String(row.name),
      category: String(row.category || ''),
      name_template: String(row.name_template || '{target}'),
      description: String(row.description || ''),
      goal: String(row.goal || ''),
      intercept_rules: parseJsonObject<AssetInterceptRuleInput[]>(row.intercept_rules_json, []),
      credentials: parseJsonObject<TaskCredentialInput[]>(row.credentials_json, []),
      linked_task_hint: String(row.linked_task_hint || ''),
      scope_mode: (String(row.scope_mode || 'auto') as ScopeKindMode) || 'auto',
      timeout_seconds: row.timeout_seconds === undefined || row.timeout_seconds === null ? 0 : Math.max(0, Number(row.timeout_seconds)),
      plan_heartbeat_seconds: normalizeHeartbeatSeconds(row.plan_heartbeat_seconds),
      target_gate: gate.target_gate,
      target_gate_mode: gate.target_gate_mode,
      seed_first_intent: Boolean(row.seed_first_intent),
      llm_rotate: Boolean(row.llm_rotate),
      coverage_enabled: row.coverage_enabled === undefined ? true : Boolean(row.coverage_enabled),
      llm_template_ids: parseJsonObject<string[]>(row.llm_template_ids_json, []),
      attachments: this.listAttachmentsByTemplate(id),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  listTaskTemplates(): TaskTemplateRecord[] {
    const rows = this.db.prepare('SELECT * FROM task_templates ORDER BY updated_at DESC, created_at DESC').all() as Row[];
    return rows.map((r) => this.toTaskTemplate(r));
  }

  getTaskTemplate(id: string): TaskTemplateRecord | null {
    const row = this.db.prepare('SELECT * FROM task_templates WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toTaskTemplate(row) : null;
  }

  createTaskTemplate(input: TaskTemplateInput): TaskTemplateRecord {
    const id = crypto.randomUUID();
    const ts = nowIso();
    const gate = normalizeTargetGatePair(input.target_gate_mode, input.target_gate);
    this.db
      .prepare(
        `INSERT INTO task_templates (
          id, name, category, name_template, description, goal,
          intercept_rules_json, credentials_json, linked_task_hint,
          scope_mode, timeout_seconds, plan_heartbeat_seconds, target_gate, target_gate_mode,
          seed_first_intent, llm_rotate, coverage_enabled,
          llm_template_ids_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        (input.category || '').trim(),
        (input.name_template || '{target}').trim() || '{target}',
        input.description,
        input.goal,
        JSON.stringify(input.intercept_rules ?? []),
        JSON.stringify(input.credentials ?? []),
        (input.linked_task_hint || '').trim(),
        input.scope_mode || 'auto',
        Math.max(0, Number(input.timeout_seconds ?? 0) || 0),
        normalizeHeartbeatSeconds(input.plan_heartbeat_seconds),
        gate.target_gate ? 1 : 0,
        gate.target_gate_mode,
        input.seed_first_intent ? 1 : 0,
        input.llm_rotate ? 1 : 0,
        input.coverage_enabled === false ? 0 : 1,
        JSON.stringify(input.llm_template_ids ?? []),
        ts,
        ts,
      );
    if (Array.isArray(input.attachment_ids) && input.attachment_ids.length > 0) {
      this.linkAttachmentsToTemplate(input.attachment_ids, id);
    }
    return this.getTaskTemplate(id)!;
  }

  updateTaskTemplate(id: string, patch: Partial<TaskTemplateInput>): TaskTemplateRecord | null {
    const existing = this.db.prepare('SELECT * FROM task_templates WHERE id = ?').get(id) as Row | undefined;
    if (!existing) return null;
    const ts = nowIso();
    const existingGate = normalizeTargetGatePair(existing.target_gate_mode, existing.target_gate);
    const nextGate =
      patch.target_gate_mode !== undefined
        ? normalizeTargetGatePair(patch.target_gate_mode, patch.target_gate)
        : patch.target_gate !== undefined
          ? normalizeTargetGatePair(undefined, patch.target_gate)
          : existingGate;
    this.db
      .prepare(
        `UPDATE task_templates SET
          name = ?, category = ?, name_template = ?, description = ?, goal = ?,
          intercept_rules_json = ?, credentials_json = ?, linked_task_hint = ?,
          scope_mode = ?, timeout_seconds = ?, plan_heartbeat_seconds = ?, target_gate = ?, target_gate_mode = ?,
          seed_first_intent = ?, llm_rotate = ?, coverage_enabled = ?,
          llm_template_ids_json = ?, updated_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : String(existing.name),
        patch.category !== undefined ? patch.category.trim() : String(existing.category),
        patch.name_template !== undefined ? patch.name_template.trim() || '{target}' : String(existing.name_template),
        patch.description !== undefined ? patch.description : String(existing.description),
        patch.goal !== undefined ? patch.goal : String(existing.goal),
        patch.intercept_rules !== undefined ? JSON.stringify(patch.intercept_rules) : String(existing.intercept_rules_json),
        patch.credentials !== undefined ? JSON.stringify(patch.credentials) : String(existing.credentials_json),
        patch.linked_task_hint !== undefined ? patch.linked_task_hint.trim() : String(existing.linked_task_hint),
        patch.scope_mode !== undefined ? patch.scope_mode : String(existing.scope_mode),
        patch.timeout_seconds !== undefined ? Math.max(0, Number(patch.timeout_seconds) || 0) : Number(existing.timeout_seconds),
        patch.plan_heartbeat_seconds !== undefined
          ? normalizeHeartbeatSeconds(patch.plan_heartbeat_seconds)
          : normalizeHeartbeatSeconds(existing.plan_heartbeat_seconds),
        nextGate.target_gate ? 1 : 0,
        nextGate.target_gate_mode,
        patch.seed_first_intent !== undefined ? (patch.seed_first_intent ? 1 : 0) : Number(existing.seed_first_intent),
        patch.llm_rotate !== undefined ? (patch.llm_rotate ? 1 : 0) : Number(existing.llm_rotate),
        patch.coverage_enabled !== undefined ? (patch.coverage_enabled ? 1 : 0) : Number(existing.coverage_enabled),
        patch.llm_template_ids !== undefined
          ? JSON.stringify(patch.llm_template_ids)
          : String(existing.llm_template_ids_json || '[]'),
        ts,
        id,
      );
    if (Array.isArray(patch.attachment_ids) && patch.attachment_ids.length > 0) {
      this.linkAttachmentsToTemplate(patch.attachment_ids, id);
    }
    return this.getTaskTemplate(id);
  }

  deleteTaskTemplate(id: string): { deleted: boolean; attachmentPaths: string[] } {
    const attachments = this.listAttachmentsByTemplate(id);
    const info = this.db.prepare('DELETE FROM task_templates WHERE id = ?').run(id);
    if (Number(info.changes) === 0) {
      return { deleted: false, attachmentPaths: [] };
    }
    this.db.prepare('DELETE FROM template_attachments WHERE template_id = ?').run(id);
    return {
      deleted: true,
      attachmentPaths: attachments.map((a) => a.stored_path).filter(Boolean),
    };
  }

  // ── Agent Session Index & Archives ────────────────────────────────────────
  private toSessionIndex(row: Row): SessionIndexRecord {
    return {
      node_id: String(row.node_id),
      task_id: String(row.task_id),
      node_name: String(row.node_name || ''),
      task_name: String(row.task_name || ''),
      task_status: String(row.task_status || ''),
      goal_preview: String(row.goal_preview || ''),
      main_session_count: Number(row.main_session_count || 0),
      current_main_seg: Number(row.current_main_seg || 0),
      worker_count: Number(row.worker_count || 0),
      active_worker_count: Number(row.active_worker_count || 0),
      failed_worker_count: Number(row.failed_worker_count || 0),
      input_tokens: Number(row.input_tokens || 0),
      output_tokens: Number(row.output_tokens || 0),
      cache_read_tokens: Number(row.cache_read_tokens || 0),
      cache_write_tokens: Number(row.cache_write_tokens || 0),
      last_activity_seq: Number(row.last_activity_seq || 0),
      last_activity_ts: String(row.last_activity_ts || ''),
      last_activity_summary: String(row.last_activity_summary || ''),
      last_worker: String(row.last_worker || ''),
      has_pending_intercept: Boolean(row.has_pending_intercept),
      archived_count: Number(row.archived_count || 0),
      credentials: parseJsonObject<Array<Record<string, unknown>>>(row.credentials_json, []),
      milestones: parseJsonObject<Array<Record<string, unknown>>>(row.milestones_json, []),
      ...taskTiming(row),
      needs_human_decision: Boolean(row.needs_human_decision),
      collected_at: String(row.collected_at || ''),
      error: String(row.error || ''),
    };
  }

  upsertSessionIndex(rec: SessionIndexRecord): void {
    this.db
      .prepare(
        `INSERT INTO session_index (
          node_id, task_id, node_name, task_name, task_status, goal_preview,
          main_session_count, current_main_seg, worker_count, active_worker_count, failed_worker_count,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          last_activity_seq, last_activity_ts, last_activity_summary, last_worker,
          has_pending_intercept, archived_count, credentials_json, milestones_json,
          task_created_at, task_started_at, task_finished_at, runtime_seconds, needs_human_decision,
          collected_at, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, task_id) DO UPDATE SET
          node_name = excluded.node_name,
          task_name = excluded.task_name,
          task_status = excluded.task_status,
          goal_preview = excluded.goal_preview,
          main_session_count = excluded.main_session_count,
          current_main_seg = excluded.current_main_seg,
          worker_count = excluded.worker_count,
          active_worker_count = excluded.active_worker_count,
          failed_worker_count = excluded.failed_worker_count,
          input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens,
          cache_read_tokens = excluded.cache_read_tokens,
          cache_write_tokens = excluded.cache_write_tokens,
          last_activity_seq = excluded.last_activity_seq,
          last_activity_ts = excluded.last_activity_ts,
          last_activity_summary = excluded.last_activity_summary,
          last_worker = excluded.last_worker,
          has_pending_intercept = excluded.has_pending_intercept,
          archived_count = excluded.archived_count,
          credentials_json = CASE WHEN ? THEN excluded.credentials_json ELSE session_index.credentials_json END,
          milestones_json = excluded.milestones_json,
          task_created_at = excluded.task_created_at,
          task_started_at = excluded.task_started_at,
          task_finished_at = excluded.task_finished_at,
          runtime_seconds = excluded.runtime_seconds,
          needs_human_decision = excluded.needs_human_decision,
          collected_at = excluded.collected_at,
          error = excluded.error`,
      )
      .run(
        rec.node_id,
        rec.task_id,
        rec.node_name,
        rec.task_name,
        rec.task_status,
        rec.goal_preview,
        rec.main_session_count,
        rec.current_main_seg,
        rec.worker_count,
        rec.active_worker_count,
        rec.failed_worker_count,
        rec.input_tokens,
        rec.output_tokens,
        rec.cache_read_tokens,
        rec.cache_write_tokens,
        rec.last_activity_seq,
        rec.last_activity_ts,
        rec.last_activity_summary,
        rec.last_worker,
        rec.has_pending_intercept ? 1 : 0,
        rec.archived_count,
        JSON.stringify(rec.credentials ?? []),
        JSON.stringify(rec.milestones ?? []),
        rec.task_created_at || '',
        rec.task_started_at || '',
        rec.task_finished_at || '',
        Math.max(0, Math.floor(Number(rec.runtime_seconds) || 0)),
        rec.needs_human_decision ? 1 : 0,
        rec.collected_at,
        rec.error,
        Number(rec.credentials !== undefined),
      );
  }

  listSessionIndex(opts: { nodeId?: string; taskId?: string } = {}): SessionIndexRecord[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (opts.nodeId) {
      clauses.push('node_id = ?');
      args.push(opts.nodeId);
    }
    if (opts.taskId) {
      clauses.push('task_id = ?');
      args.push(opts.taskId);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const orderSql = opts.nodeId
      ? 'ORDER BY last_activity_ts DESC, collected_at DESC'
      : 'ORDER BY has_pending_intercept DESC, active_worker_count DESC, last_activity_ts DESC, collected_at DESC';
    const rows = this.db
      .prepare(`SELECT * FROM session_index ${whereSql} ${orderSql}`)
      .all(...args) as Row[];
    return rows.map((r) => this.toSessionIndex(r));
  }

  updateSessionArchivedCount(nodeId: string, taskId: string, count: number): void {
    this.db
      .prepare('UPDATE session_index SET archived_count = ? WHERE node_id = ? AND task_id = ?')
      .run(count, nodeId, taskId);
  }

  private toArchivedActivity(row: Row): ArchivedActivityRecord {
    return {
      node_id: String(row.node_id),
      task_id: String(row.task_id),
      seq: Number(row.seq),
      node_name: String(row.node_name || ''),
      session_key: String(row.session_key || 'main'),
      intent_id: String(row.intent_id || ''),
      worker: String(row.worker || ''),
      main_seg: Number(row.main_seg || 0),
      ts: String(row.ts || ''),
      kind: String(row.kind || ''),
      tool: String(row.tool || ''),
      is_error: Boolean(row.is_error),
      summary: String(row.summary || ''),
      detail: String(row.detail || ''),
      input_tokens: Number(row.input_tokens || 0),
      output_tokens: Number(row.output_tokens || 0),
      cache_read_tokens: Number(row.cache_read_tokens || 0),
      cache_write_tokens: Number(row.cache_write_tokens || 0),
      raw_json: String(row.raw_json || '{}'),
      archived_at: String(row.archived_at || ''),
    };
  }

  upsertArchivedActivities(records: ArchivedActivityRecord[]): number {
    if (records.length === 0) return 0;
    const stmt = this.db.prepare(
      `INSERT INTO archived_activities (
        node_id, task_id, seq, node_name, session_key, intent_id, worker, main_seg,
        ts, kind, tool, is_error, summary, detail,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, raw_json, archived_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(node_id, task_id, seq) DO UPDATE SET
        node_name = excluded.node_name,
        session_key = excluded.session_key,
        main_seg = excluded.main_seg,
        summary = excluded.summary,
        detail = CASE WHEN length(excluded.detail) > 0 THEN excluded.detail ELSE archived_activities.detail END,
        raw_json = excluded.raw_json,
        archived_at = excluded.archived_at`,
    );
    let changes = 0;
    this.db.exec('BEGIN');
    try {
      for (const r of records) {
        const res = stmt.run(
          r.node_id,
          r.task_id,
          r.seq,
          r.node_name,
          r.session_key,
          r.intent_id,
          r.worker,
          r.main_seg,
          r.ts,
          r.kind,
          r.tool,
          r.is_error ? 1 : 0,
          r.summary,
          r.detail,
          r.input_tokens,
          r.output_tokens,
          r.cache_read_tokens,
          r.cache_write_tokens,
          r.raw_json,
          r.archived_at,
        );
        changes += Number(res.changes || 0);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return changes;
  }

  getArchivedMaxSeq(nodeId: string, taskId: string, sessionKey?: string): number {
    const row = sessionKey
      ? (this.db
          .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM archived_activities WHERE node_id = ? AND task_id = ? AND session_key = ?')
          .get(nodeId, taskId, sessionKey) as { m: number })
      : (this.db
          .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM archived_activities WHERE node_id = ? AND task_id = ?')
          .get(nodeId, taskId) as { m: number });
    return Number(row?.m || 0);
  }

  archivedMainSegments(nodeId: string, taskId: string): number[] {
    const rows = this.db.prepare(`SELECT DISTINCT
        CASE WHEN session_key = 'main' THEN main_seg ELSE CAST(substr(session_key, 6) AS INTEGER) END AS seg
      FROM archived_activities WHERE node_id = ? AND task_id = ?
        AND (session_key = 'main' OR session_key LIKE 'main:%') ORDER BY seg DESC`)
      .all(nodeId, taskId) as Array<{ seg: number }>;
    return rows.map((row) => row.seg);
  }

  countArchivedActivities(nodeId: string, taskId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM archived_activities WHERE node_id = ? AND task_id = ?')
      .get(nodeId, taskId) as { c: number };
    return Number(row?.c || 0);
  }

  getArchivedDetailsMap(nodeId: string, taskId: string, seqs: number[]): Map<number, string> {
    const map = new Map<number, string>();
    const clean = Array.from(new Set(seqs.filter((n) => Number.isSafeInteger(n) && n > 0)));
    if (clean.length === 0) return map;

    const chunkSize = 400;
    for (let i = 0; i < clean.length; i += chunkSize) {
      const chunk = clean.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT seq, detail FROM archived_activities WHERE node_id = ? AND task_id = ? AND seq IN (${placeholders})`,
        )
        .all(nodeId, taskId, ...chunk) as Array<{ seq: number; detail: unknown }>;
      for (const r of rows) {
        map.set(Number(r.seq), String(r.detail || ''));
      }
    }
    return map;
  }

  listArchivedActivities(
    nodeId: string,
    taskId: string,
    opts: { sessionKey?: string; beforeSeq?: number; limit?: number } = {},
  ): ArchivedActivityRecord[] {
    const limit = Math.max(1, Math.min(1000, opts.limit ?? 200));
    const where: string[] = ['node_id = ?', 'task_id = ?'];
    const args: Array<string | number> = [nodeId, taskId];
    const sk = opts.sessionKey?.trim() || '';
    if (sk === 'audit') {
      where.push("kind IN ('llm_switch', 'llm_failover', 'intercept_request')");
    } else if (/^main:(\d+)$/.test(sk)) {
      const segNum = Number(/^main:(\d+)$/.exec(sk)![1]);
      where.push("(session_key = ? OR (session_key = 'main' AND main_seg = ?))");
      args.push(sk, segNum);
    } else if (sk === 'main') {
      where.push("(session_key = 'main' OR session_key LIKE 'main:%')");
    } else if (sk) {
      where.push('session_key = ?');
      args.push(sk);
    }
    if (opts.beforeSeq && opts.beforeSeq > 0) {
      where.push('seq < ?');
      args.push(opts.beforeSeq);
    }
    args.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM archived_activities WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
      .all(...args) as Row[];
    return rows.reverse().map((r) => this.toArchivedActivity(r));
  }

  searchArchivedActivities(opts: {
    q: string;
    nodeId?: string;
    taskId?: string;
    limit?: number;
  }): ArchivedActivityRecord[] {
    const limit = Math.max(1, Math.min(300, opts.limit ?? 100));
    const where: string[] = [];
    const args: Array<string | number> = [];
    const q = opts.q.trim();
    if (q) {
      where.push('(INSTR(LOWER(summary), LOWER(?)) > 0 OR INSTR(LOWER(detail), LOWER(?)) > 0 OR INSTR(LOWER(tool), LOWER(?)) > 0)');
      args.push(q, q, q);
    }
    if (opts.nodeId) {
      where.push('node_id = ?');
      args.push(opts.nodeId);
    }
    if (opts.taskId) {
      where.push('task_id = ?');
      args.push(opts.taskId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    args.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM archived_activities ${whereSql} ORDER BY ts DESC, seq DESC LIMIT ?`)
      .all(...args) as Row[];
    return rows.map((r) => this.toArchivedActivity(r));
  }

  listRecentActivitiesForIntel(opts: { nodeId?: string; taskId?: string; limit?: number } = {}): ArchivedActivityRecord[] {
    const limit = Math.max(1, Math.min(5000, opts.limit ?? 800));
    const where: string[] = ["kind IN ('text', 'result', 'tool_result')"];
    const args: Array<string | number> = [];
    if (opts.nodeId) {
      where.push('node_id = ?');
      args.push(opts.nodeId);
    }
    if (opts.taskId) {
      where.push('task_id = ?');
      args.push(opts.taskId);
    }
    args.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM archived_activities WHERE ${where.join(' AND ')} ORDER BY ts DESC, seq DESC LIMIT ?`)
      .all(...args) as Row[];
    return rows.map((r) => this.toArchivedActivity(r));
  }

  private toTaskReport(row: Row): TaskReportRecord {
    return {
      node_id: String(row.node_id),
      task_id: String(row.task_id),
      node_name: String(row.node_name || ''),
      task_name: String(row.task_name || ''),
      task_status: String(row.task_status || ''),
      findings_count: Number(row.findings_count || 0),
      markdown: String(row.markdown || ''),
      fetched_at: String(row.fetched_at || ''),
      error: String(row.error || ''),
    };
  }

  upsertTaskReport(rec: TaskReportRecord): void {
    this.db
      .prepare(
        `INSERT INTO task_reports (
          node_id, task_id, node_name, task_name, task_status,
          findings_count, markdown, fetched_at, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, task_id) DO UPDATE SET
          node_name = CASE WHEN excluded.node_name != '' THEN excluded.node_name ELSE task_reports.node_name END,
          task_name = CASE WHEN excluded.task_name != '' THEN excluded.task_name ELSE task_reports.task_name END,
          task_status = CASE WHEN excluded.task_status != '' THEN excluded.task_status ELSE task_reports.task_status END,
          findings_count = CASE WHEN excluded.findings_count >= 0 THEN excluded.findings_count ELSE task_reports.findings_count END,
          markdown = CASE WHEN excluded.markdown != '' THEN excluded.markdown ELSE task_reports.markdown END,
          fetched_at = excluded.fetched_at,
          error = excluded.error`,
      )
      .run(
        rec.node_id,
        rec.task_id,
        rec.node_name,
        rec.task_name,
        rec.task_status,
        rec.findings_count,
        rec.markdown,
        rec.fetched_at,
        rec.error,
      );
  }

  getTaskReport(nodeId: string, taskId: string): TaskReportRecord | null {
    const row = this.db
      .prepare('SELECT * FROM task_reports WHERE node_id = ? AND task_id = ?')
      .get(nodeId, taskId) as Row | undefined;
    return row ? this.toTaskReport(row) : null;
  }

  listTaskReports(filter?: { nodeId?: string }): TaskReportRecord[] {
    if (filter?.nodeId) {
      const rows = this.db
        .prepare('SELECT * FROM task_reports WHERE node_id = ? ORDER BY node_name ASC, CAST(task_id AS INTEGER) DESC')
        .all(filter.nodeId) as Row[];
      return rows.map((r) => this.toTaskReport(r));
    }
    const rows = this.db
      .prepare('SELECT * FROM task_reports ORDER BY node_name ASC, CAST(task_id AS INTEGER) DESC')
      .all() as Row[];
    return rows.map((r) => this.toTaskReport(r));
  }

  private toFileDispatchItem(row: Row): FileDispatchItemRecord {
    return {
      id: String(row.id),
      batch_id: String(row.batch_id),
      seq: Number(row.seq || 0),
      attachment_id: String(row.attachment_id),
      file_name: String(row.file_name),
      size_bytes: Number(row.size_bytes || 0),
      status: (row.status as FileDispatchItemStatus) || 'pending',
      parsed_scopes_count: Number(row.parsed_scopes_count || 0),
      parsed_scope_note: String(row.parsed_scope_note || ''),
      assigned_node_id: String(row.assigned_node_id || ''),
      assigned_node_name: String(row.assigned_node_name || ''),
      remote_task_id: String(row.remote_task_id || ''),
      error: String(row.error || ''),
      dispatched_at: String(row.dispatched_at || ''),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  private toFileDispatchBatch(row: Row): FileDispatchBatchRecord {
    const id = String(row.id);
    const itemRows = this.db
      .prepare('SELECT * FROM file_dispatch_items WHERE batch_id = ? ORDER BY seq ASC')
      .all(id) as Row[];
    const items = itemRows.map((r) => this.toFileDispatchItem(r));
    const counts = {
      total: items.length,
      pending: items.filter((i) => i.status === 'pending').length,
      dispatching: items.filter((i) => i.status === 'dispatching').length,
      dispatched: items.filter((i) => i.status === 'dispatched').length,
      failed: items.filter((i) => i.status === 'failed').length,
      cancelled: items.filter((i) => i.status === 'cancelled').length,
    };
    const rawCfg = parseJsonObject<Partial<FileDispatchBatchConfig>>(row.config_json, {});
    const config: FileDispatchBatchConfig = {
      name_template: rawCfg.name_template || '{filename}',
      category: rawCfg.category || '',
      description_template: rawCfg.description_template || 'Assess target from {file}',
      goal_template: rawCfg.goal_template || '',
      intercept_rules: Array.isArray(rawCfg.intercept_rules) ? rawCfg.intercept_rules : [],
      credentials: Array.isArray(rawCfg.credentials) ? rawCfg.credentials : [],
      source_task_ids: Array.isArray(rawCfg.source_task_ids) ? rawCfg.source_task_ids : [],
      template_attachment_ids: Array.isArray(rawCfg.template_attachment_ids) ? rawCfg.template_attachment_ids : [],
      llm_template_ids: Array.isArray(rawCfg.llm_template_ids) ? rawCfg.llm_template_ids : [],
      auto_sync_missing_llm: rawCfg.auto_sync_missing_llm !== false,
      scope_mode: rawCfg.scope_mode || 'auto',
      parse_scope_from_file: rawCfg.parse_scope_from_file !== false,
      extract_credentials_from_file: rawCfg.extract_credentials_from_file !== false,
      timeout_seconds: rawCfg.timeout_seconds ?? 0,
      plan_heartbeat_seconds: normalizeHeartbeatSeconds(rawCfg.plan_heartbeat_seconds),
      target_gate: normalizeTargetGatePair(rawCfg.target_gate_mode, rawCfg.target_gate).target_gate,
      target_gate_mode: normalizeTargetGatePair(rawCfg.target_gate_mode, rawCfg.target_gate).target_gate_mode,
      seed_first_intent: Boolean(rawCfg.seed_first_intent),
      llm_rotate: Boolean(rawCfg.llm_rotate),
      coverage_enabled: rawCfg.coverage_enabled !== false,
      node_ids: Array.isArray(rawCfg.node_ids) ? rawCfg.node_ids : [],
      tag_filter: rawCfg.tag_filter || '',
    };
    return {
      id,
      label: String(row.label || ''),
      template_id: String(row.template_id || ''),
      template_name: String(row.template_name || ''),
      config,
      paused_as_idle: Boolean(row.paused_as_idle),
      auto_watch: Boolean(row.auto_watch),
      status: (row.status as FileDispatchBatchStatus) || 'active',
      last_tick_at: String(row.last_tick_at || ''),
      last_note: String(row.last_note || ''),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      items,
      counts,
    };
  }

  createFileDispatchBatch(input: {
    label: string;
    template_id?: string;
    template_name?: string;
    config: FileDispatchBatchConfig;
    paused_as_idle: boolean;
    auto_watch: boolean;
    items: Array<{
      attachment_id: string;
      file_name: string;
      size_bytes: number;
      parsed_scopes_count?: number;
      parsed_scope_note?: string;
    }>;
  }): FileDispatchBatchRecord {
    const batchId = crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO file_dispatch_batches (
          id, label, template_id, template_name, config_json,
          paused_as_idle, auto_watch, status, last_tick_at, last_note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', '', '', ?, ?)`,
      )
      .run(
        batchId,
        input.label.trim(),
        (input.template_id || '').trim(),
        (input.template_name || '').trim(),
        JSON.stringify(input.config),
        input.paused_as_idle ? 1 : 0,
        input.auto_watch ? 1 : 0,
        ts,
        ts,
      );

    const itemStmt = this.db.prepare(
      `INSERT INTO file_dispatch_items (
        id, batch_id, seq, attachment_id, file_name, size_bytes,
        status, parsed_scopes_count, parsed_scope_note,
        assigned_node_id, assigned_node_name, remote_task_id, error, dispatched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, '', '', '', '', '', ?, ?)`,
    );
    input.items.forEach((it, idx) => {
      itemStmt.run(
        crypto.randomUUID(),
        batchId,
        idx + 1,
        it.attachment_id,
        it.file_name,
        it.size_bytes,
        it.parsed_scopes_count ?? 0,
        it.parsed_scope_note || '',
        ts,
        ts,
      );
    });

    return this.getFileDispatchBatch(batchId)!;
  }

  getFileDispatchBatch(id: string): FileDispatchBatchRecord | null {
    const row = this.db.prepare('SELECT * FROM file_dispatch_batches WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toFileDispatchBatch(row) : null;
  }

  listFileDispatchBatches(opts?: { status?: FileDispatchBatchStatus; limit?: number }): FileDispatchBatchRecord[] {
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 30));
    if (opts?.status) {
      const rows = this.db
        .prepare('SELECT * FROM file_dispatch_batches WHERE status = ? ORDER BY created_at DESC LIMIT ?')
        .all(opts.status, limit) as Row[];
      return rows.map((r) => this.toFileDispatchBatch(r));
    }
    const rows = this.db
      .prepare('SELECT * FROM file_dispatch_batches ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Row[];
    return rows.map((r) => this.toFileDispatchBatch(r));
  }

  updateFileDispatchBatch(
    id: string,
    patch: {
      status?: FileDispatchBatchStatus;
      paused_as_idle?: boolean;
      auto_watch?: boolean;
      last_tick_at?: string;
      last_note?: string;
    },
  ): FileDispatchBatchRecord | null {
    const row = this.db.prepare('SELECT * FROM file_dispatch_batches WHERE id = ?').get(id) as Row | undefined;
    if (!row) return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE file_dispatch_batches SET
          status = ?, paused_as_idle = ?, auto_watch = ?,
          last_tick_at = ?, last_note = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? String(row.status),
        patch.paused_as_idle !== undefined ? (patch.paused_as_idle ? 1 : 0) : Number(row.paused_as_idle),
        patch.auto_watch !== undefined ? (patch.auto_watch ? 1 : 0) : Number(row.auto_watch),
        patch.last_tick_at !== undefined ? patch.last_tick_at : String(row.last_tick_at),
        patch.last_note !== undefined ? patch.last_note : String(row.last_note),
        ts,
        id,
      );
    return this.getFileDispatchBatch(id);
  }

  deleteFileDispatchBatch(id: string): boolean {
    const info = this.db.prepare(`DELETE FROM file_dispatch_batches WHERE id = ?
      AND NOT EXISTS (SELECT 1 FROM file_dispatch_items WHERE batch_id = ? AND status = 'dispatching')`).run(id, id);
    return Number(info.changes) > 0;
  }

  claimFileDispatchItem(itemId: string, node: NodePublic, probedAt = nowIso()): boolean {
    const result = this.db.prepare(`UPDATE file_dispatch_items SET
      status = 'dispatching', assigned_node_id = ?, assigned_node_name = ?, owner_pid = ?, error = '', updated_at = ?
      WHERE id = ? AND status = 'pending'
        AND EXISTS (SELECT 1 FROM file_dispatch_batches b WHERE b.id = batch_id AND b.status = 'active')
        AND NOT EXISTS (SELECT 1 FROM file_dispatch_items WHERE assigned_node_id = ?
          AND (status = 'dispatching' OR (status = 'dispatched' AND updated_at >= ?)))`)
      .run(node.id, node.name, process.pid, nowIso(), itemId, node.id, probedAt);
    return result.changes === 1;
  }

  updateFileDispatchItem(
    itemId: string,
    patch: Partial<
      Pick<
        FileDispatchItemRecord,
        | 'status'
        | 'parsed_scopes_count'
        | 'parsed_scope_note'
        | 'assigned_node_id'
        | 'assigned_node_name'
        | 'remote_task_id'
        | 'error'
        | 'dispatched_at'
      >
    >,
  ): void {
    const row = this.db.prepare('SELECT * FROM file_dispatch_items WHERE id = ?').get(itemId) as Row | undefined;
    if (!row) return;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE file_dispatch_items SET
          status = ?, parsed_scopes_count = ?, parsed_scope_note = ?,
          assigned_node_id = ?, assigned_node_name = ?, remote_task_id = ?,
          error = ?, dispatched_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? String(row.status),
        patch.parsed_scopes_count ?? Number(row.parsed_scopes_count || 0),
        patch.parsed_scope_note ?? String(row.parsed_scope_note || ''),
        patch.assigned_node_id ?? String(row.assigned_node_id || ''),
        patch.assigned_node_name ?? String(row.assigned_node_name || ''),
        patch.remote_task_id ?? String(row.remote_task_id || ''),
        patch.error ?? String(row.error || ''),
        patch.dispatched_at ?? String(row.dispatched_at || ''),
        ts,
        itemId,
      );
  }

  resetFailedItemsToPending(batchId: string): number {
    return this.withWriteTransaction(() => {
      const ts = nowIso();
      const info = this.db.prepare(`UPDATE file_dispatch_items SET status = 'pending', error = '', updated_at = ?
        WHERE batch_id = ? AND status = 'failed' AND remote_task_id = ''`).run(ts, batchId);
      const changed = Number(info.changes);
      if (changed > 0) {
        this.checkFileQueueCapacity(0);
        this.db.prepare("UPDATE file_dispatch_batches SET status = 'active', updated_at = ? WHERE id = ?")
          .run(ts, batchId);
      }
      return changed;
    });
  }

  cancelPendingItems(batchId: string): number {
    const ts = nowIso();
    const info = this.db
      .prepare(
        "UPDATE file_dispatch_items SET status = 'cancelled', updated_at = ? WHERE batch_id = ? AND status = 'pending'",
      )
      .run(ts, batchId);
    this.db
      .prepare("UPDATE file_dispatch_batches SET status = 'cancelled', auto_watch = 0, updated_at = ? WHERE id = ?")
      .run(ts, batchId);
    return Number(info.changes);
  }

  addLog(input: {
    level?: FleetLogLevel;
    category?: FleetLogCategory;
    node_id?: string;
    node_name?: string;
    title: string;
    detail?: string;
  }): FleetLogRecord {
    const ts = nowIso();
    const level: FleetLogLevel = input.level === 'warn' || input.level === 'error' ? input.level : 'info';
    const category: FleetLogCategory = input.category || 'system';
    const nodeId = (input.node_id || '').trim();
    const nodeName = (input.node_name || '').trim();
    const title = String(input.title || '').trim() || '(no title)';
    const detail = String(input.detail || '').slice(0, 8000);
    const info = this.db
      .prepare(
        `INSERT INTO fleet_logs (ts, level, category, node_id, node_name, title, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ts, level, category, nodeId, nodeName, title, detail);
    const id = Number(info.lastInsertRowid);
    if (id % 50 === 0) {
      this.db
        .prepare('DELETE FROM fleet_logs WHERE id <= (SELECT MAX(id) - 2000 FROM fleet_logs)')
        .run();
    }
    return { id, ts, level, category, node_id: nodeId, node_name: nodeName, title, detail };
  }

  listLogs(opts?: {
    level?: string;
    category?: string;
    node_id?: string;
    q?: string;
    limit?: number;
  }): { events: FleetLogRecord[]; total: number } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.level?.trim()) {
      clauses.push('level = ?');
      params.push(opts.level.trim());
    }
    if (opts?.category?.trim()) {
      clauses.push('category = ?');
      params.push(opts.category.trim());
    }
    if (opts?.node_id?.trim()) {
      clauses.push('node_id = ?');
      params.push(opts.node_id.trim());
    }
    if (opts?.q?.trim()) {
      const pattern = `%${opts.q.trim()}%`;
      clauses.push('(title LIKE ? OR detail LIKE ? OR node_name LIKE ?)');
      params.push(pattern, pattern, pattern);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Number(opts?.limit) || 100));
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM fleet_logs ${whereSql}`)
      .get(...params) as { cnt: number };
    const rows = this.db
      .prepare(`SELECT * FROM fleet_logs ${whereSql} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit) as Row[];
    return {
      total: Number(countRow?.cnt || 0),
      events: rows.map((r) => ({
        id: Number(r.id),
        ts: String(r.ts),
        level: (String(r.level) as FleetLogLevel) || 'info',
        category: (String(r.category) as FleetLogCategory) || 'system',
        node_id: String(r.node_id || ''),
        node_name: String(r.node_name || ''),
        title: String(r.title || ''),
        detail: String(r.detail || ''),
      })),
    };
  }

  clearLogs(): number {
    const info = this.db.prepare('DELETE FROM fleet_logs').run();
    return Number(info.changes);
  }

  // ── Authorized Asset Rolling Queue & Cross-Batch Deduplication ──────────

  appendFileDispatchItems(
    batchId: string,
    items: Array<{
      attachment_id: string;
      file_name: string;
      size_bytes: number;
      parsed_scopes_count?: number;
      parsed_scope_note?: string;
    }>,
  ): FileDispatchBatchRecord | null {
    const existing = this.db.prepare('SELECT id FROM file_dispatch_batches WHERE id = ?').get(batchId) as
      | Row
      | undefined;
    if (!existing) return null;
    if (items.length === 0) return this.getFileDispatchBatch(batchId);

    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM file_dispatch_items WHERE batch_id = ?')
      .get(batchId) as { max_seq?: number };
    let nextSeq = Number(maxRow?.max_seq || 0);
    const ts = nowIso();

    const itemStmt = this.db.prepare(
      `INSERT INTO file_dispatch_items (
        id, batch_id, seq, attachment_id, file_name, size_bytes,
        status, parsed_scopes_count, parsed_scope_note,
        assigned_node_id, assigned_node_name, remote_task_id, error, dispatched_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, '', '', '', '', '', ?, ?)`,
    );
    for (const it of items) {
      nextSeq++;
      itemStmt.run(
        crypto.randomUUID(),
        batchId,
        nextSeq,
        it.attachment_id,
        it.file_name,
        it.size_bytes,
        it.parsed_scopes_count ?? 0,
        it.parsed_scope_note || '',
        ts,
        ts,
      );
    }

    this.db
      .prepare("UPDATE file_dispatch_batches SET status = 'active', updated_at = ? WHERE id = ?")
      .run(ts, batchId);

    return this.getFileDispatchBatch(batchId);
  }

  checkFileQueueCapacity(added: number, requestedLimit?: number): void {
    const cap = requestedLimit && requestedLimit >= 1
      ? Math.min(FILE_QUEUE_LIMIT, Math.floor(requestedLimit))
      : FILE_QUEUE_LIMIT;
    const pending = this.countPendingFileDispatchItems();
    if (pending + added > cap) {
      throw new Error(`待发缓冲队列上限为 ${cap} 份（当前排队 ${pending} 份，还可入队 ${Math.max(0, cap - pending)} 份）`);
    }
  }

  countPendingFileDispatchItems(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM file_dispatch_items WHERE status IN ('pending', 'dispatching')",
      )
      .get() as { cnt?: number } | undefined;
    return Number(row?.cnt || 0);
  }

  findExistingAssetTargets(keys: string[]): Set<string> {
    const found = new Set<string>();
    const unique = Array.from(new Set(keys.filter((k) => typeof k === 'string' && k !== '')));
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT target_key FROM dispatched_asset_targets WHERE target_key IN (${placeholders})`)
        .all(...chunk) as Array<{ target_key: string }>;
      for (const r of rows) {
        found.add(String(r.target_key));
      }
    }
    return found;
  }

  recordAssetTargets(
    entries: Array<{
      target_key: string;
      display_value: string;
      scope_kind: string;
      source_file: string;
      batch_id: string;
      item_id: string;
    }>,
  ): number {
    if (entries.length === 0) return 0;
    const ts = nowIso();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO dispatched_asset_targets (
        target_key, display_value, scope_kind, source_file, batch_id, item_id, first_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    let inserted = 0;
    for (const e of entries) {
      if (!e.target_key) continue;
      const info = stmt.run(
        e.target_key,
        e.display_value,
        e.scope_kind,
        e.source_file,
        e.batch_id,
        e.item_id,
        ts,
      );
      inserted += Number(info.changes || 0);
    }
    return inserted;
  }

  getAssetPoolSummary(limit = 50): AssetPoolSummary {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const totalRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM dispatched_asset_targets').get() as {
      cnt?: number;
    };
    const activeBatchesRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM file_dispatch_batches WHERE status = 'active'")
      .get() as { cnt?: number };
    const recentRows = this.db
      .prepare('SELECT * FROM dispatched_asset_targets ORDER BY first_seen_at DESC LIMIT ?')
      .all(safeLimit) as Row[];

    return {
      total_targets: Number(totalRow?.cnt || 0),
      pending_queue_files: this.countPendingFileDispatchItems(),
      active_batches: Number(activeBatchesRow?.cnt || 0),
      default_queue_cap: FILE_QUEUE_LIMIT,
      recent_targets: recentRows.map((r) => ({
        target_key: String(r.target_key),
        display_value: String(r.display_value || ''),
        scope_kind: String(r.scope_kind || ''),
        source_file: String(r.source_file || ''),
        batch_id: String(r.batch_id || ''),
        item_id: String(r.item_id || ''),
        first_seen_at: String(r.first_seen_at || ''),
      })),
    };
  }

  listAllAssetTargets(limit = -1): DispatchedAssetTargetRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM dispatched_asset_targets ORDER BY first_seen_at DESC LIMIT ?')
      .all(limit) as Row[];
    return rows.map((r) => ({
      target_key: String(r.target_key),
      display_value: String(r.display_value || ''),
      scope_kind: String(r.scope_kind || ''),
      source_file: String(r.source_file || ''),
      batch_id: String(r.batch_id || ''),
      item_id: String(r.item_id || ''),
      first_seen_at: String(r.first_seen_at || ''),
    }));
  }

  normalizeAssetRegistryInPlace(opts?: { includeFileBatches?: boolean }): {
    before: number;
    after: number;
    removed: number;
  } {
    const whereClause = opts?.includeFileBatches
      ? ''
      : 'WHERE batch_id NOT IN (SELECT id FROM file_dispatch_batches)';
    const rows = this.db
      .prepare(`SELECT * FROM dispatched_asset_targets ${whereClause} ORDER BY first_seen_at ASC`)
      .all() as Row[];

    if (rows.length > 0) {
      let needsRewrite = false;
      const merged = new Map<
        string,
        {
          target_key: string;
          display_value: string;
          scope_kind: string;
          source_file: string;
          batch_id: string;
          item_id: string;
          first_seen_at: string;
        }
      >();

      for (const r of rows) {
        const rawKey = String(r.target_key || '');
        const rawDisplay = String(r.display_value || '');
        const norm = normalizeRegistryRootOrIp(rawDisplay || rawKey) || normalizeRegistryRootOrIp(rawKey);
        if (!norm) {
          needsRewrite = true;
          continue;
        }
        if (
          rawKey !== norm.target_key ||
          rawDisplay !== norm.display_value ||
          String(r.scope_kind || '') !== norm.scope_kind
        ) {
          needsRewrite = true;
        }
        if (merged.has(norm.target_key)) {
          needsRewrite = true;
          continue;
        }
        merged.set(norm.target_key, {
          target_key: norm.target_key,
          display_value: norm.display_value,
          scope_kind: norm.scope_kind,
          source_file: String(r.source_file || ''),
          batch_id: String(r.batch_id || ''),
          item_id: String(r.item_id || ''),
          first_seen_at: String(r.first_seen_at || nowIso()),
        });
      }

      if (needsRewrite) {
        this.withWriteTransaction(() => {
          if (opts?.includeFileBatches) {
            this.db.prepare('DELETE FROM dispatched_asset_targets').run();
          } else {
            this.db
              .prepare('DELETE FROM dispatched_asset_targets WHERE batch_id NOT IN (SELECT id FROM file_dispatch_batches)')
              .run();
          }
          const ins = this.db.prepare(
            `INSERT OR IGNORE INTO dispatched_asset_targets (
              target_key, display_value, scope_kind, source_file, batch_id, item_id, first_seen_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const item of merged.values()) {
            ins.run(
              item.target_key,
              item.display_value,
              item.scope_kind,
              item.source_file,
              item.batch_id,
              item.item_id,
              item.first_seen_at,
            );
          }
        });
      }
    }

    // Also normalize ammo_stack top_preview entries so subdomains do not clutter stack cards
    const stackRows = this.db.prepare('SELECT id, top_preview_json FROM ammo_stack').all() as Array<{
      id: string;
      top_preview_json: string;
    }>;
    const updStack = this.db.prepare('UPDATE ammo_stack SET top_preview_json = ? WHERE id = ?');
    for (const sr of stackRows) {
      let arr: string[] = [];
      try {
        const parsed = JSON.parse(sr.top_preview_json || '[]');
        if (Array.isArray(parsed)) arr = parsed.map((x) => String(x || ''));
      } catch {
        continue;
      }
      if (arr.length === 0) continue;
      const cleanPreview: string[] = [];
      const seen = new Set<string>();
      let changed = false;
      for (const entry of arr) {
        const norm = normalizeRegistryRootOrIp(entry);
        const val = norm ? norm.display_value : entry.trim();
        if (val !== entry) changed = true;
        if (val && !seen.has(val)) {
          seen.add(val);
          cleanPreview.push(val);
        } else if (val) {
          changed = true;
        }
      }
      if (changed) {
        updStack.run(JSON.stringify(cleanPreview.slice(0, 5)), sr.id);
      }
    }

    const afterCount = Number(
      (
        this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM dispatched_asset_targets ${whereClause}`)
          .get() as { cnt?: number } | undefined
      )?.cnt || 0,
    );
    return {
      before: rows.length,
      after: afterCount,
      removed: Math.max(0, rows.length - afterCount),
    };
  }

  queryAssetRegistryRootItems(
    limit = 100,
    query = '',
  ): { total_unique_targets: number; items: DispatchedAssetTargetRecord[] } {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const q = query.trim().toLowerCase();
    const allRows = this.db
      .prepare('SELECT * FROM dispatched_asset_targets ORDER BY first_seen_at ASC')
      .all() as Row[];

    const dedupMap = new Map<string, DispatchedAssetTargetRecord>();
    for (const r of allRows) {
      const rawKey = String(r.target_key || '');
      const rawDisplay = String(r.display_value || '');
      const norm = normalizeRegistryRootOrIp(rawDisplay || rawKey) || normalizeRegistryRootOrIp(rawKey);
      if (!norm) continue;
      if (!dedupMap.has(norm.target_key)) {
        dedupMap.set(norm.target_key, {
          target_key: norm.target_key,
          display_value: norm.display_value,
          scope_kind: norm.scope_kind,
          source_file: String(r.source_file || ''),
          batch_id: String(r.batch_id || ''),
          item_id: String(r.item_id || ''),
          first_seen_at: String(r.first_seen_at || ''),
        });
      }
    }

    const sortedDesc = Array.from(dedupMap.values()).sort((a, b) =>
      b.first_seen_at.localeCompare(a.first_seen_at),
    );
    const filtered = q
      ? sortedDesc.filter(
          (r) =>
            r.display_value.toLowerCase().includes(q) ||
            r.source_file.toLowerCase().includes(q) ||
            r.target_key.toLowerCase().includes(q),
        )
      : sortedDesc;

    return {
      total_unique_targets: dedupMap.size,
      items: filtered.slice(0, safeLimit),
    };
  }

  clearAssetTargets(batchId?: string): number {
    if (batchId && batchId.trim()) {
      const info = this.db
        .prepare('DELETE FROM dispatched_asset_targets WHERE batch_id = ?')
        .run(batchId.trim());
      return Number(info.changes);
    }
    const info = this.db.prepare('DELETE FROM dispatched_asset_targets').run();
    return Number(info.changes);
  }

  private toReconRunRecord(row: Row): ReconRunRecord {
    const emptyFunnel: ReconFunnelStats = {
      shodan_queries_run: 0,
      raw_shodan_candidates: 0,
      seed_candidates: 0,
      dedup_skipped_count: 0,
      excluded_cn_region_count: 0,
      excluded_ddns_count: 0,
      excluded_cn_entities_count: 0,
      excluded_tld_count: 0,
      candidate_domains_total: 0,
      subdomain_queries: 0,
      resolved_hosts: 0,
      probed_endpoints: 0,
      verified_instances: 0,
      verified_domains: 0,
    };
    const emptySummary: ReconRunSummary = {
      warnings: [],
      auth_breakdown: {},
      top_versions: [],
      top_countries: [],
      top20: [],
      excluded_sample: [],
    };
    const rawPreset = String(row.preset || 'custom');
    const preset: ReconPresetId =
      rawPreset === 'n8n' ||
      rawPreset === 'dify' ||
      rawPreset === 'openwebui' ||
      rawPreset === 'grafana' ||
      rawPreset === 'custom'
        ? rawPreset
        : 'custom';
    const rawStatus = String(row.status || 'running');
    const status: ReconRunStatus =
      rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'cancelled'
        ? rawStatus
        : 'running';

    return {
      id: String(row.id),
      title: String(row.title || ''),
      preset,
      status,
      stage: String(row.stage || ''),
      progress_note: String(row.progress_note || ''),
      config: parseJsonObject<ReconRunRequest>(row.config_json, {}),
      funnel: { ...emptyFunnel, ...parseJsonObject<Partial<ReconFunnelStats>>(row.funnel_json, {}) },
      summary: { ...emptySummary, ...parseJsonObject<Partial<ReconRunSummary>>(row.summary_json, {}) },
      attachment_id: String(row.attachment_id || ''),
      file_name: String(row.file_name || ''),
      error: String(row.error || ''),
      created_at: String(row.created_at || ''),
      updated_at: String(row.updated_at || ''),
      finished_at: String(row.finished_at || ''),
    };
  }

  createReconRun(input: {
    id?: string;
    title: string;
    preset: ReconPresetId;
    config: ReconRunRequest;
    progress_note?: string;
  }): ReconRunRecord {
    const id = input.id || crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO recon_runs (
          id, title, preset, status, stage, progress_note,
          config_json, funnel_json, summary_json,
          attachment_id, file_name, error, created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, 'running', 'queued', ?, ?, '{}', '{}', '', '', '', ?, ?, '')`,
      )
      .run(id, input.title, input.preset, input.progress_note || '排队中', JSON.stringify(input.config || {}), ts, ts);
    return this.getReconRun(id)!;
  }

  updateReconRun(
    id: string,
    patch: Partial<{
      status: ReconRunStatus;
      stage: string;
      progress_note: string;
      funnel: ReconFunnelStats;
      summary: ReconRunSummary;
      attachment_id: string;
      file_name: string;
      error: string;
      finished_at: string;
    }>,
  ): ReconRunRecord | null {
    const row = this.db.prepare('SELECT * FROM recon_runs WHERE id = ?').get(id) as Row | undefined;
    if (!row) return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE recon_runs SET
          status = ?, stage = ?, progress_note = ?,
          funnel_json = ?, summary_json = ?,
          attachment_id = ?, file_name = ?, error = ?,
          updated_at = ?, finished_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.status ?? String(row.status),
        patch.stage ?? String(row.stage),
        patch.progress_note ?? String(row.progress_note),
        patch.funnel ? JSON.stringify(patch.funnel) : String(row.funnel_json),
        patch.summary ? JSON.stringify(patch.summary) : String(row.summary_json),
        patch.attachment_id ?? String(row.attachment_id),
        patch.file_name ?? String(row.file_name),
        patch.error ?? String(row.error),
        ts,
        patch.finished_at ?? String(row.finished_at),
        id,
      );
    return this.getReconRun(id);
  }

  getReconRun(id: string): ReconRunRecord | null {
    const row = this.db.prepare('SELECT * FROM recon_runs WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toReconRunRecord(row) : null;
  }

  listReconRuns(limit = 20): ReconRunRecord[] {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    const rows = this.db
      .prepare('SELECT * FROM recon_runs ORDER BY created_at DESC LIMIT ?')
      .all(safeLimit) as Row[];
    return rows.map((r) => this.toReconRunRecord(r));
  }

  deleteReconRun(id: string): boolean {
    const info = this.db.prepare('DELETE FROM recon_runs WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  // ── Built-in Recon Prompts, Standard Asset Templates, 10-Slot Ammo Stack & Global Dispatch Seq ──

  private seedDefaultAssetTemplate(): void {
    const ts = nowIso();
    const promptCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM recon_prompts').get() as { cnt: number };
    if (Number(promptCount?.cnt || 0) === 0) {
      const insertPrompt = this.db.prepare(
        `INSERT OR IGNORE INTO recon_prompts (
          id, name, description, prompt_text, target_techs, queries_json, is_default, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertPrompt.run(
        'builtin-ai-inventory',
        'AI 工作流与网关资产盘点（n8n / LiteLLM / Langflow）',
        '结合 Shodan 检索式与 New API 模型筛选独立业务团队部署的 n8n、LiteLLM、Langflow 实例，生成标准 6-Sheet 资产工作表',
        '检索 n8n、LiteLLM、Langflow 等 AI 相关服务指纹，优先保留中小型独立业务站点资产，过滤大型云基础设施默认页、免费 DDNS 与泛解析节点，输出标准 6-Sheet 资产表。',
        'n8n,litellm,langflow',
        JSON.stringify([
          { tag: 'n8n_favicon', query: 'http.favicon.hash:-831756631' },
          { tag: 'n8n_editor', query: 'http.html:"n8n-editor-ui"' },
          { tag: 'litellm', query: 'http.title:"LiteLLM" OR http.html:"litellm"' },
          { tag: 'langflow', query: 'http.title:"Langflow" OR http.html:"langflow"' },
        ]),
        1,
        ts,
        ts,
      );
      insertPrompt.run(
        'builtin-n8n-foreign',
        'n8n 工作流资产盘点（标准 6-Sheet）',
        '检索非大中华区 n8n 实例，统计认证类型与版本分布并按综合指标排序',
        '检索海外非大中华区 n8n 实例（favicon -831756631 / n8n-editor-ui / product:n8n / 5678 端口），过滤免费 DDNS 与重复历史域名，生成标准 6-Sheet 工作表。',
        'n8n',
        JSON.stringify([
          { tag: 'favicon', query: 'http.favicon.hash:-831756631' },
          { tag: 'editor_marker', query: 'http.html:"n8n-editor-ui"' },
          { tag: 'product', query: 'product:"n8n"' },
          { tag: 'html_5678', query: 'port:5678 http.title:"n8n"' },
        ]),
        0,
        ts,
        ts,
      );
    }

    const tplCount = this.db.prepare('SELECT COUNT(*) AS cnt FROM recon_asset_templates').get() as { cnt: number };
    if (Number(tplCount?.cnt || 0) === 0) {
      const defaultSheets: ReconAssetTemplateSheetSpec[] = [
        { name: '概览', headers: ['项目', '说明'], sample_row_count: 10 },
        { name: 'Top20新资产', headers: ['#', '域名', '托管', '业务定位（站点标题）', 'n8n 实例', '版本', '认证', '独立IP', '站点词数', '量化分'], sample_row_count: 20 },
        { name: '域名汇总_新批', headers: ['#', '域名', '托管', 'n8n主机', '实例数', '独立IP', '版本', '认证', 'SSO', '站点标题', '词数', '量化分'], sample_row_count: 573 },
        { name: '实例明细_新批', headers: ['域名', 'n8n 主机', 'IP', '页面版本', 'settings版本', '认证', 'SSO', '标题'], sample_row_count: 735 },
        { name: '排除清单', headers: ['域名', '排除原因', '托管', '备注'], sample_row_count: 9 },
        { name: '全量候选域名', headers: ['域名', 'Shodan佐证主机数', '查询来源', '是否在线n8n'], sample_row_count: 2231 },
      ];
      this.db
        .prepare(
          `INSERT OR IGNORE INTO recon_asset_templates (
            id, name, source_file_name, sheets_json, default_target_domains, default_top_n, default_max_candidates, is_default, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'builtin-n8n-6sheet',
          '标准 AI/n8n 6-Sheet 资产模板',
          'n8n_assets_batch2_foreign_2026-12-01.xlsx',
          JSON.stringify(defaultSheets),
          573,
          20,
          2231,
          1,
          ts,
        );
    }
  }

  getDispatchSeq(): number {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'dispatch_seq'").get() as { value?: string } | undefined;
    const n = Number(row?.value || 0);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  }

  setDispatchSeq(nextBase: number): number {
    const safe = Math.max(0, Math.floor(Number(nextBase) || 0));
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES ('dispatch_seq', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(String(safe), nowIso());
    return safe;
  }

  allocateNextDispatchSeq(): number {
    return this.withWriteTransaction(() => {
      const current = this.getDispatchSeq();
      const next = current + 1;
      this.setDispatchSeq(next);
      return next;
    });
  }

  getAutoFeederConfig(): AutoFeederConfig {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'auto_feeder_config'").get() as { value?: string } | undefined;
    const parsed = parseJsonObject<Partial<AutoFeederConfig>>(row?.value || '{}', {});
    return {
      enabled: Boolean(parsed.enabled),
      template_id: String(parsed.template_id || ''),
      interval_sec: Math.max(10, Math.min(300, Number(parsed.interval_sec) || 30)),
      quota_mode: parsed.quota_mode === 'unlimited' ? 'unlimited' : 'quota',
      quota_total: Math.max(1, Math.min(500, Math.floor(Number(parsed.quota_total) || 10))),
      dispatched_in_session: Math.max(0, Math.floor(Number(parsed.dispatched_in_session) || 0)),
      reserve_idle_nodes: Math.max(0, Math.min(50, Math.floor(Number(parsed.reserve_idle_nodes) || 0))),
      max_concurrent_nodes: Math.max(0, Math.min(50, Math.floor(Number(parsed.max_concurrent_nodes) || 0))),
      last_run_at: String(parsed.last_run_at || ''),
      last_note: String(parsed.last_note || ''),
    };
  }

  saveAutoFeederConfig(patch: Partial<AutoFeederConfig>): AutoFeederConfig {
    const cur = this.getAutoFeederConfig();
    const nextQuotaMode: 'quota' | 'unlimited' =
      patch.quota_mode !== undefined ? (patch.quota_mode === 'unlimited' ? 'unlimited' : 'quota') : cur.quota_mode;
    const nextQuotaTotal =
      patch.quota_total !== undefined
        ? Math.max(1, Math.min(500, Math.floor(Number(patch.quota_total) || 10)))
        : cur.quota_total;
    let nextDispatched =
      patch.dispatched_in_session !== undefined
        ? Math.max(0, Math.floor(Number(patch.dispatched_in_session) || 0))
        : cur.dispatched_in_session;
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled;
    // When re-enabling after a completed quota cycle, start a fresh round automatically
    if (
      !cur.enabled &&
      nextEnabled &&
      patch.dispatched_in_session === undefined &&
      nextQuotaMode === 'quota' &&
      nextDispatched >= nextQuotaTotal
    ) {
      nextDispatched = 0;
    }
    const next: AutoFeederConfig = {
      enabled: nextEnabled,
      template_id: patch.template_id !== undefined ? String(patch.template_id).trim() : cur.template_id,
      interval_sec: patch.interval_sec !== undefined ? Math.max(10, Math.min(300, Math.floor(Number(patch.interval_sec) || 30))) : cur.interval_sec,
      quota_mode: nextQuotaMode,
      quota_total: nextQuotaTotal,
      dispatched_in_session: nextDispatched,
      reserve_idle_nodes:
        patch.reserve_idle_nodes !== undefined
          ? Math.max(0, Math.min(50, Math.floor(Number(patch.reserve_idle_nodes) || 0)))
          : cur.reserve_idle_nodes,
      max_concurrent_nodes:
        patch.max_concurrent_nodes !== undefined
          ? Math.max(0, Math.min(50, Math.floor(Number(patch.max_concurrent_nodes) || 0)))
          : cur.max_concurrent_nodes,
      last_run_at: patch.last_run_at !== undefined ? String(patch.last_run_at) : cur.last_run_at,
      last_note: patch.last_note !== undefined ? String(patch.last_note) : cur.last_note,
    };
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES ('auto_feeder_config', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(next), nowIso());
    return next;
  }

  private toReconPrompt(row: Row): ReconPromptRecord {
    return {
      id: String(row.id),
      name: String(row.name || ''),
      description: String(row.description || ''),
      prompt_text: String(row.prompt_text || ''),
      target_techs: String(row.target_techs || ''),
      queries: parseJsonObject<ReconQueryItem[]>(row.queries_json, []),
      is_default: Boolean(row.is_default),
      created_at: String(row.created_at || ''),
      updated_at: String(row.updated_at || ''),
    };
  }

  listReconPrompts(): ReconPromptRecord[] {
    const rows = this.db.prepare('SELECT * FROM recon_prompts ORDER BY is_default DESC, updated_at DESC').all() as Row[];
    return rows.map((r) => this.toReconPrompt(r));
  }

  getReconPrompt(id: string): ReconPromptRecord | null {
    const row = this.db.prepare('SELECT * FROM recon_prompts WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toReconPrompt(row) : null;
  }

  upsertReconPrompt(input: ReconPromptInput & { id?: string }): ReconPromptRecord {
    const id = input.id?.trim() || crypto.randomUUID();
    const ts = nowIso();
    const existing = this.getReconPrompt(id);
    if (input.is_default) {
      this.db.prepare('UPDATE recon_prompts SET is_default = 0').run();
    }
    this.db
      .prepare(
        `INSERT INTO recon_prompts (
          id, name, description, prompt_text, target_techs, queries_json, is_default, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          prompt_text = excluded.prompt_text,
          target_techs = excluded.target_techs,
          queries_json = excluded.queries_json,
          is_default = excluded.is_default,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.name.trim(),
        (input.description || '').trim(),
        input.prompt_text.trim(),
        (input.target_techs || 'n8n,litellm,langflow').trim(),
        JSON.stringify(input.queries || []),
        input.is_default ? 1 : existing?.is_default ? 1 : 0,
        existing?.created_at || ts,
        ts,
      );
    return this.getReconPrompt(id)!;
  }

  deleteReconPrompt(id: string): boolean {
    const info = this.db.prepare('DELETE FROM recon_prompts WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  private toReconAssetTemplate(row: Row): ReconAssetTemplateRecord {
    return {
      id: String(row.id),
      name: String(row.name || ''),
      source_file_name: String(row.source_file_name || ''),
      sheets: parseJsonObject<ReconAssetTemplateSheetSpec[]>(row.sheets_json, []),
      default_target_domains: Number(row.default_target_domains || 573),
      default_top_n: Number(row.default_top_n || 20),
      default_max_candidates: Number(row.default_max_candidates || 2231),
      is_default: Boolean(row.is_default),
      created_at: String(row.created_at || ''),
    };
  }

  listReconAssetTemplates(): ReconAssetTemplateRecord[] {
    const rows = this.db.prepare('SELECT * FROM recon_asset_templates ORDER BY is_default DESC, created_at DESC').all() as Row[];
    return rows.map((r) => this.toReconAssetTemplate(r));
  }

  getReconAssetTemplate(id: string): ReconAssetTemplateRecord | null {
    const row = this.db.prepare('SELECT * FROM recon_asset_templates WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toReconAssetTemplate(row) : null;
  }

  createReconAssetTemplate(input: {
    name: string;
    source_file_name: string;
    sheets: ReconAssetTemplateSheetSpec[];
    default_target_domains?: number;
    default_top_n?: number;
    default_max_candidates?: number;
    is_default?: boolean;
  }): ReconAssetTemplateRecord {
    const id = crypto.randomUUID();
    const ts = nowIso();
    if (input.is_default) {
      this.db.prepare('UPDATE recon_asset_templates SET is_default = 0').run();
    }
    this.db
      .prepare(
        `INSERT INTO recon_asset_templates (
          id, name, source_file_name, sheets_json, default_target_domains, default_top_n, default_max_candidates, is_default, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        input.source_file_name.trim(),
        JSON.stringify(input.sheets || []),
        Math.max(10, Math.min(2000, Number(input.default_target_domains) || 573)),
        Math.max(5, Math.min(100, Number(input.default_top_n) || 20)),
        Math.max(50, Math.min(5000, Number(input.default_max_candidates) || 2231)),
        input.is_default ? 1 : 0,
        ts,
      );
    return this.getReconAssetTemplate(id)!;
  }

  deleteReconAssetTemplate(id: string): boolean {
    const info = this.db.prepare('DELETE FROM recon_asset_templates WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  private toAmmoStackItem(row: Row): AmmoStackItem {
    const rawStatus = String(row.status || 'ready');
    const status: AmmoStackStatus =
      rawStatus === 'dispatched' || rawStatus === 'discarded' ? rawStatus : 'ready';
    return {
      id: String(row.id),
      file_name: String(row.file_name || ''),
      attachment_id: String(row.attachment_id || ''),
      run_id: String(row.run_id || ''),
      prompt_id: String(row.prompt_id || ''),
      prompt_name: String(row.prompt_name || ''),
      template_name: String(row.template_name || ''),
      domain_count: Number(row.domain_count || 0),
      instance_count: Number(row.instance_count || 0),
      top_preview: parseJsonObject<string[]>(row.top_preview_json, []),
      status,
      stack_order: Number(row.stack_order || 0),
      dispatched_task_name: String(row.dispatched_task_name || ''),
      dispatched_node_name: String(row.dispatched_node_name || ''),
      created_at: String(row.created_at || ''),
      dispatched_at: String(row.dispatched_at || ''),
    };
  }

  pushAmmoStackItem(input: {
    file_name: string;
    attachment_id: string;
    run_id?: string;
    prompt_id?: string;
    prompt_name?: string;
    template_name?: string;
    domain_count?: number;
    instance_count?: number;
    top_preview?: string[];
  }): AmmoStackItem {
    const id = crypto.randomUUID();
    const ts = nowIso();
    const maxRow = this.db.prepare('SELECT COALESCE(MAX(stack_order), 0) AS m FROM ammo_stack').get() as { m?: number };
    const nextOrder = Number(maxRow?.m || 0) + 1;
    this.db
      .prepare(
        `INSERT INTO ammo_stack (
          id, file_name, attachment_id, run_id, prompt_id, prompt_name, template_name,
          domain_count, instance_count, top_preview_json, status, stack_order,
          dispatched_task_name, dispatched_node_name, created_at, dispatched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, '', '', ?, '')`,
      )
      .run(
        id,
        input.file_name,
        input.attachment_id,
        input.run_id || '',
        input.prompt_id || '',
        input.prompt_name || '',
        input.template_name || '',
        Number(input.domain_count || 0),
        Number(input.instance_count || 0),
        JSON.stringify((input.top_preview || []).slice(0, 8)),
        nextOrder,
        ts,
      );
    return this.getAmmoStackItem(id)!;
  }

  getAmmoStackItem(id: string): AmmoStackItem | null {
    const row = this.db.prepare('SELECT * FROM ammo_stack WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toAmmoStackItem(row) : null;
  }

  listAmmoStack(opts: { status?: AmmoStackStatus | 'all'; limit?: number } = {}): AmmoStackItem[] {
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
    if (!opts.status || opts.status === 'all') {
      const rows = this.db
        .prepare('SELECT * FROM ammo_stack ORDER BY CASE WHEN status = \'ready\' THEN 0 ELSE 1 END, stack_order DESC, created_at DESC LIMIT ?')
        .all(limit) as Row[];
      return rows.map((r) => this.toAmmoStackItem(r));
    }
    const rows = this.db
      .prepare('SELECT * FROM ammo_stack WHERE status = ? ORDER BY stack_order DESC, created_at DESC LIMIT ?')
      .all(opts.status, limit) as Row[];
    return rows.map((r) => this.toAmmoStackItem(r));
  }

  countReadyAmmoStack(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM ammo_stack WHERE status = 'ready'").get() as { cnt?: number };
    return Number(row?.cnt || 0);
  }

  peekTopAmmoStackItem(): AmmoStackItem | null {
    const row = this.db
      .prepare("SELECT * FROM ammo_stack WHERE status = 'ready' ORDER BY stack_order DESC, created_at DESC LIMIT 1")
      .get() as Row | undefined;
    return row ? this.toAmmoStackItem(row) : null;
  }

  moveAmmoStackItemToTop(id: string): AmmoStackItem | null {
    const existing = this.getAmmoStackItem(id);
    if (!existing || existing.status !== 'ready') return null;
    const maxRow = this.db.prepare('SELECT COALESCE(MAX(stack_order), 0) AS m FROM ammo_stack').get() as { m?: number };
    const nextOrder = Number(maxRow?.m || 0) + 1;
    this.db.prepare('UPDATE ammo_stack SET stack_order = ? WHERE id = ?').run(nextOrder, id);
    return this.getAmmoStackItem(id);
  }

  markAmmoStackDispatched(id: string, taskName: string, nodeName: string): AmmoStackItem | null {
    this.db
      .prepare(
        "UPDATE ammo_stack SET status = 'dispatched', dispatched_task_name = ?, dispatched_node_name = ?, dispatched_at = ? WHERE id = ?",
      )
      .run(taskName, nodeName, nowIso(), id);
    return this.getAmmoStackItem(id);
  }

  discardAmmoStackItem(id: string): boolean {
    const info = this.db.prepare("UPDATE ammo_stack SET status = 'discarded' WHERE id = ?").run(id);
    return Number(info.changes) > 0;
  }

  deleteAmmoStackItem(id: string): boolean {
    const info = this.db.prepare('DELETE FROM ammo_stack WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  getHarvestedCredentialHashes(): Set<string> {
    const rows = this.db
      .prepare('SELECT secret_hash FROM harvested_credentials')
      .all() as Array<{ secret_hash: string }>;
    return new Set(rows.map((r) => String(r.secret_hash)));
  }

  markCredentialsHarvested(secrets: string[]): number {
    const ts = nowIso();
    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO harvested_credentials (secret_hash, harvested_at) VALUES (?, ?)',
    );
    return this.withWriteTransaction(() => {
      let count = 0;
      for (const s of secrets) {
        const clean = (s || '').trim();
        if (!clean) continue;
        const hash = crypto.createHash('sha256').update(clean).digest('hex');
        const info = stmt.run(hash, ts);
        if (Number(info.changes) > 0) count++;
      }
      return count;
    });
  }

  unmarkCredentialsHarvested(secrets: string[]): number {
    const stmt = this.db.prepare('DELETE FROM harvested_credentials WHERE secret_hash = ?');
    return this.withWriteTransaction(() => {
      let count = 0;
      for (const s of secrets) {
        const clean = (s || '').trim();
        if (!clean) continue;
        const hash = crypto.createHash('sha256').update(clean).digest('hex');
        const info = stmt.run(hash);
        if (Number(info.changes) > 0) count++;
      }
      return count;
    });
  }

  clearHarvestedCredentials(): number {
    const info = this.db.prepare('DELETE FROM harvested_credentials').run();
    return Number(info.changes);
  }

  getCredentialAiAutoEnabled(): boolean {
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key = 'credential_ai_auto_enabled'")
      .get() as { value?: string } | undefined;
    if (!row?.value) return true;
    return row.value !== 'false' && row.value !== '0';
  }

  setCredentialAiAutoEnabled(enabled: boolean): boolean {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES ('credential_ai_auto_enabled', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(enabled ? 'true' : 'false', nowIso());
    return enabled;
  }

  getCredentialAiTagsMap(): Map<string, CredentialAiTagRecord> {
    const rows = this.db
      .prepare(
        'SELECT cred_key_hash, tier, sub_provider, base_url, summary, context_hash, model_used, updated_at FROM credential_ai_tags',
      )
      .all() as Array<Record<string, unknown>>;
    const map = new Map<string, CredentialAiTagRecord>();
    const validTiers = new Set<CredentialAiTier>(['paid', 'free', 'invalid', 'mock', 'unverified']);
    for (const r of rows) {
      const hash = String(r.cred_key_hash || '');
      if (!hash) continue;
      const rawTier = String(r.tier || 'unverified') as CredentialAiTier;
      map.set(hash, {
        cred_key_hash: hash,
        tier: validTiers.has(rawTier) ? rawTier : 'unverified',
        sub_provider: String(r.sub_provider || ''),
        base_url: String(r.base_url || ''),
        summary: String(r.summary || ''),
        context_hash: String(r.context_hash || ''),
        model_used: String(r.model_used || ''),
        updated_at: String(r.updated_at || ''),
      });
    }
    return map;
  }

  upsertCredentialAiTags(records: CredentialAiTagRecord[]): number {
    if (records.length === 0) return 0;
    const stmt = this.db.prepare(
      `INSERT INTO credential_ai_tags (cred_key_hash, tier, sub_provider, base_url, summary, context_hash, model_used, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cred_key_hash) DO UPDATE SET
         tier = excluded.tier,
         sub_provider = excluded.sub_provider,
         base_url = excluded.base_url,
         summary = excluded.summary,
         context_hash = excluded.context_hash,
         model_used = excluded.model_used,
         updated_at = excluded.updated_at`,
    );
    return this.withWriteTransaction(() => {
      let count = 0;
      for (const rec of records) {
        if (!rec.cred_key_hash) continue;
        stmt.run(
          rec.cred_key_hash,
          rec.tier,
          rec.sub_provider,
          rec.base_url,
          rec.summary,
          rec.context_hash,
          rec.model_used,
          rec.updated_at || nowIso(),
        );
        count++;
      }
      return count;
    });
  }

  clearCredentialAiTags(): number {
    const info = this.db.prepare('DELETE FROM credential_ai_tags').run();
    return Number(info.changes);
  }

  listBroadcastTemplates(): BroadcastTemplateRecord[] {
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key = 'broadcast_templates'")
      .get() as { value?: string } | undefined;
    const ts = nowIso();
    const defaults: BroadcastTemplateRecord[] = [
      {
        id: 'builtin-progress',
        name: '阶段进度汇总',
        content: '请简要汇报当前任务的最新进展、已验证结论、当前阻塞原因以及需要人工确认的问题。',
        is_default: true,
        updated_at: ts,
      },
      {
        id: 'builtin-wrapup',
        name: '收敛收口总结',
        content: '请停止低收益长尾支线探索，在 15 分钟内完成收尾并输出结构化阶段总结报告。',
        is_default: false,
        updated_at: ts,
      },
      {
        id: 'builtin-findings',
        name: '有效成果清点',
        content: '请按类别清晰汇总本任务目前已确认有效的全部关键成果与对应验证状态。',
        is_default: false,
        updated_at: ts,
      },
    ];
    if (!row?.value) {
      this.saveBroadcastTemplatesList(defaults);
      return defaults;
    }
    const parsed = parseJsonObject<BroadcastTemplateRecord[]>(row.value, []);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : defaults;
  }

  private saveBroadcastTemplatesList(list: BroadcastTemplateRecord[]): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES ('broadcast_templates', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(list), nowIso());
  }

  upsertBroadcastTemplate(input: {
    id?: string;
    name: string;
    content: string;
    is_default?: boolean;
  }): BroadcastTemplateRecord {
    const list = this.listBroadcastTemplates();
    const ts = nowIso();
    const id = input.id?.trim() || crypto.randomUUID();
    const existingIdx = list.findIndex((t) => t.id === id);
    const makeDefault = Boolean(input.is_default) || (existingIdx >= 0 && list[existingIdx].is_default && input.is_default !== false);
    if (makeDefault) {
      for (const item of list) item.is_default = false;
    }
    const record: BroadcastTemplateRecord = {
      id,
      name: input.name.trim(),
      content: input.content.trim(),
      is_default: makeDefault,
      updated_at: ts,
    };
    if (existingIdx >= 0) {
      list[existingIdx] = record;
    } else {
      list.push(record);
    }
    if (!list.some((t) => t.is_default) && list.length > 0) {
      list[0].is_default = true;
    }
    this.saveBroadcastTemplatesList(list);
    return record;
  }

  deleteBroadcastTemplate(id: string): boolean {
    const list = this.listBroadcastTemplates();
    const next = list.filter((t) => t.id !== id);
    if (next.length === list.length) return false;
    if (next.length > 0 && !next.some((t) => t.is_default)) {
      next[0].is_default = true;
    }
    this.saveBroadcastTemplatesList(next);
    return true;
  }

  computeNextSeqForNode(nodeId: string, remoteTaskNames: string[] = []): number {
    const sessRows = this.db
      .prepare('SELECT task_name FROM session_index WHERE node_id = ?')
      .all(nodeId) as Array<{ task_name: string }>;
    const dispRows = this.db
      .prepare('SELECT group_label FROM dispatch_records WHERE node_id = ?')
      .all(nodeId) as Array<{ group_label: string }>;
    const names = [
      ...remoteTaskNames,
      ...sessRows.map((r) => String(r.task_name || '')),
      ...dispRows.map((r) => String(r.group_label || '')),
    ];
    return computeNextNodeTaskSeq(names);
  }

  private defaultStatusHookRules(ts = nowIso()): StatusHookRuleRecord[] {
    return [
      {
        id: 'hook-running-to-done',
        name: '运行完成自动复核收口',
        from_status: 'running',
        to_status: 'done',
        enabled: false,
        prompt:
          '任务已进入完成状态。请对本任务全过程做最终复核盘点：1) 汇总所有已获取的凭据/API Key 及其存活状态、可用模型与结论；2) 按结构化 Markdown 表格输出最终有效成果清单；3) 若有高复用价值的完整链路，请总结保存为可复用 skill。',
        auto_collect_after: true,
        skip_manual_action: true,
        is_builtin: true,
        updated_at: ts,
      },
      {
        id: 'hook-running-to-paused',
        name: '进入暂停自动汇报卡点',
        from_status: 'running',
        to_status: 'paused',
        enabled: false,
        prompt:
          '检测到任务已进入暂停状态。请简要说明当前暂停或等待决策的具体原因、已验证的关键进展，以及你建议的最小授权方案。',
        auto_collect_after: true,
        skip_manual_action: true,
        is_builtin: true,
        updated_at: ts,
      },
      {
        id: 'hook-running-to-failed',
        name: '失败或超时抢救盘点',
        from_status: 'running',
        to_status: 'failed',
        enabled: false,
        prompt:
          '检测到任务异常或超时结束。请立即抢救性盘点目前已确认有效的全部阶段成果、凭据/Key 清单，以及尚未测完的高价值目标。',
        auto_collect_after: true,
        skip_manual_action: true,
        is_builtin: true,
        updated_at: ts,
      },
      {
        id: 'hook-paused-to-running',
        name: '恢复运行补充约束',
        from_status: 'paused',
        to_status: 'running',
        enabled: false,
        prompt: '任务已恢复运行。请优先围绕高确定性目标推进，及时收敛低收益长尾支线。',
        auto_collect_after: false,
        skip_manual_action: false,
        is_builtin: true,
        updated_at: ts,
      },
    ];
  }

  private saveStatusHookRulesList(list: StatusHookRuleRecord[]): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES ('status_hook_rules', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(JSON.stringify(list), nowIso());
  }

  listStatusHookRules(): StatusHookRuleRecord[] {
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key = 'status_hook_rules'")
      .get() as { value?: string } | undefined;
    const builtins = this.defaultStatusHookRules();
    if (!row?.value) {
      this.saveStatusHookRulesList(builtins);
      return builtins;
    }
    const parsed = parseJsonObject<StatusHookRuleRecord[]>(row.value, []);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      this.saveStatusHookRulesList(builtins);
      return builtins;
    }
    return parsed;
  }

  seedStatusBaselineFromKnownTasks(): void {
    const ts = nowIso();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO task_status_baseline (node_id, task_id, last_status, manual_target_status, updated_at)
       VALUES (?, ?, ?, '', ?)`,
    );
    this.withWriteTransaction(() => {
      for (const s of this.listSessionIndex()) {
        const st = normalizeTaskLifecycleStatus(s.task_status);
        if (s.node_id && s.task_id && st) {
          stmt.run(s.node_id, s.task_id, st, ts);
        }
      }
      for (const snap of this.listSnapshots()) {
        for (const t of snap.tasks || []) {
          const tid = String(t.id ?? t.task_id ?? '').trim();
          const st = normalizeTaskLifecycleStatus(t.status ?? t.task_status);
          if (snap.node_id && tid && st) {
            stmt.run(snap.node_id, tid, st, ts);
          }
        }
      }
    });
  }

  upsertStatusHookRule(input: {
    id?: string;
    name: string;
    from_status: CanonicalTaskStatus;
    to_status: Exclude<CanonicalTaskStatus, 'any'>;
    enabled: boolean;
    prompt: string;
    auto_collect_after?: boolean;
    skip_manual_action?: boolean;
  }): StatusHookRuleRecord {
    const list = this.listStatusHookRules();
    const ts = nowIso();
    const id = input.id?.trim() || crypto.randomUUID();
    const idx = list.findIndex((r) => r.id === id);
    const prev = idx >= 0 ? list[idx] : undefined;
    const record: StatusHookRuleRecord = {
      id,
      name: input.name.trim() || `${input.from_status} → ${input.to_status}`,
      from_status: input.from_status,
      to_status: input.to_status,
      enabled: Boolean(input.enabled),
      prompt: input.prompt.trim(),
      auto_collect_after: input.auto_collect_after !== undefined ? Boolean(input.auto_collect_after) : (prev?.auto_collect_after ?? true),
      skip_manual_action: input.skip_manual_action !== undefined ? Boolean(input.skip_manual_action) : (prev?.skip_manual_action ?? true),
      is_builtin: prev?.is_builtin ?? false,
      updated_at: ts,
    };
    if (idx >= 0) {
      list[idx] = record;
    } else {
      list.push(record);
    }
    this.saveStatusHookRulesList(list);
    if (record.enabled && !prev?.enabled) {
      this.seedStatusBaselineFromKnownTasks();
    }
    return record;
  }

  deleteStatusHookRule(id: string): boolean {
    const list = this.listStatusHookRules();
    const target = list.find((r) => r.id === id);
    if (!target || target.is_builtin) return false;
    const next = list.filter((r) => r.id !== id);
    this.saveStatusHookRulesList(next);
    return true;
  }

  getTaskStatusBaseline(
    nodeId: string,
    taskId: string,
  ): { last_status: string; manual_target_status: string } | null {
    const row = this.db
      .prepare('SELECT last_status, manual_target_status FROM task_status_baseline WHERE node_id = ? AND task_id = ?')
      .get(nodeId, taskId) as { last_status: string; manual_target_status: string } | undefined;
    return row || null;
  }

  setTaskStatusBaseline(nodeId: string, taskId: string, status: string, manualTargetStatus = ''): void {
    this.db
      .prepare(
        `INSERT INTO task_status_baseline (node_id, task_id, last_status, manual_target_status, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(node_id, task_id) DO UPDATE SET
           last_status = excluded.last_status,
           manual_target_status = excluded.manual_target_status,
           updated_at = excluded.updated_at`,
      )
      .run(nodeId, taskId, status, manualTargetStatus, nowIso());
  }

  markTaskManualTargetStatus(nodeId: string, taskId: string, targetStatus: string): void {
    const existing = this.getTaskStatusBaseline(nodeId, taskId);
    const ts = nowIso();
    if (existing) {
      this.db
        .prepare('UPDATE task_status_baseline SET manual_target_status = ?, updated_at = ? WHERE node_id = ? AND task_id = ?')
        .run(targetStatus, ts, nodeId, taskId);
    } else {
      this.db
        .prepare(
          'INSERT INTO task_status_baseline (node_id, task_id, last_status, manual_target_status, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(nodeId, taskId, targetStatus, targetStatus, ts);
    }
  }

  addStatusHookLog(input: {
    rule_id: string;
    rule_name: string;
    node_id: string;
    node_name: string;
    task_id: string;
    task_name: string;
    from_status: string;
    to_status: string;
    prompt_preview: string;
  }): StatusHookLogRecord {
    const id = crypto.randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO status_hook_logs (
          id, rule_id, rule_name, node_id, node_name, task_id, task_name,
          from_status, to_status, prompt_preview, status, error, triggered_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', ?, '')`,
      )
      .run(
        id,
        input.rule_id,
        input.rule_name,
        input.node_id,
        input.node_name,
        input.task_id,
        input.task_name,
        input.from_status,
        input.to_status,
        input.prompt_preview.slice(0, 240),
        ts,
      );
    return {
      id,
      ...input,
      prompt_preview: input.prompt_preview.slice(0, 240),
      status: 'pending',
      error: '',
      triggered_at: ts,
      completed_at: '',
    };
  }

  updateStatusHookLog(
    id: string,
    patch: { status: 'pending' | 'sent' | 'retrying' | 'failed'; error?: string; completed?: boolean },
  ): void {
    const completedAt = patch.completed ? nowIso() : '';
    this.db
      .prepare(
        `UPDATE status_hook_logs SET
          status = ?,
          error = ?,
          completed_at = CASE WHEN ? <> '' THEN ? ELSE completed_at END
         WHERE id = ?`,
      )
      .run(patch.status, patch.error || '', completedAt, completedAt, id);
  }

  listStatusHookLogs(limit = 50): StatusHookLogRecord[] {
    const clamp = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const rows = this.db
      .prepare('SELECT * FROM status_hook_logs ORDER BY triggered_at DESC LIMIT ?')
      .all(clamp) as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      rule_id: String(r.rule_id),
      rule_name: String(r.rule_name),
      node_id: String(r.node_id),
      node_name: String(r.node_name),
      task_id: String(r.task_id),
      task_name: String(r.task_name),
      from_status: String(r.from_status),
      to_status: String(r.to_status),
      prompt_preview: String(r.prompt_preview || ''),
      status: (r.status as StatusHookLogRecord['status']) || 'pending',
      error: String(r.error || ''),
      triggered_at: String(r.triggered_at),
      completed_at: String(r.completed_at || ''),
    }));
  }

  clearStatusHookLogs(): number {
    const info = this.db.prepare('DELETE FROM status_hook_logs').run();
    return Number(info.changes);
  }
}
