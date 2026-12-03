export type AuthType = 'password' | 'key';
export type DeployMode = 'image' | 'source';
export type AccessMode = 'tunnel' | 'direct';
export type NodeStatus = 'unknown' | 'online' | 'deploying' | 'running' | 'stopped' | 'error';

export interface OsInfo {
  id?: string;
  prettyName?: string;
  arch?: string;
  cpus?: number;
  memTotalMb?: number;
  memFreeMb?: number;
  diskFreeGb?: number;
  selinux?: string;
}

export interface DockerInfo {
  installed?: boolean;
  running?: boolean;
  version?: string;
  composeV2?: boolean;
  buildx?: boolean;
  dockerSock?: string;
  isPodman?: boolean;
  portBusy?: boolean;
  existingDeploy?: boolean;
  runningContainers?: number;
}

export interface NodePublic {
  id: string;
  name: string;
  host: string;
  ssh_port: number;
  ssh_user: string;
  auth_type: AuthType;
  has_ssh_password: boolean;
  has_ssh_private_key: boolean;
  has_ssh_passphrase: boolean;
  use_sudo: boolean;
  has_sudo_password: boolean;
  tags: string[];
  deploy_dir: string;
  deploy_mode: DeployMode;
  artex_bind_addr: string;
  artex_port: number;
  access_mode: AccessMode;
  status: NodeStatus;
  os_info: OsInfo;
  docker_info: DockerInfo;
  artex_version: string;
  artex_initialized: boolean;
  has_artex_password: boolean;
  has_artex_jwt: boolean;
  last_seen_at: string;
  last_error: string;
  created_at: string;
  updated_at: string;
}

export interface LLMTemplatePublic {
  id: string;
  name: string;
  format: 'anthropic' | 'openai' | 'openai-responses' | 'bedrock-gateway';
  base_url: string;
  proxy: string;
  model: string;
  api_key_hint: string;
  has_api_key: boolean;
  is_default: boolean;
  priority: number;
  streaming: boolean;
  context_window_k: number;
  max_tokens: number;
  created_at: string;
  updated_at: string;
}

export interface JobStepState {
  key: string;
  label: string;
  status: 'pending' | 'running' | 'success' | 'failed' | 'skipped';
  detail?: string;
}

export interface JobNodeRecord {
  id: string;
  job_id: string;
  node_id: string;
  node_name: string;
  status: 'pending' | 'running' | 'success' | 'failed';
  current_step: string;
  steps: JobStepState[];
  log_text: string;
  error: string;
  started_at: string;
  finished_at: string;
}

export interface JobRecord {
  id: string;
  kind: string;
  status: 'running' | 'completed' | 'partial' | 'failed';
  params: Record<string, unknown>;
  total_nodes: number;
  succeeded_nodes: number;
  failed_nodes: number;
  created_at: string;
  finished_at: string;
  nodes?: JobNodeRecord[];
}

export interface BackupRecord {
  id: string;
  node_id: string;
  node_name: string;
  file_path: string;
  file_name: string;
  size_bytes: number;
  sha256: string;
  includes_keys: boolean;
  created_at: string;
}

export interface TunnelInfo {
  nodeId: string;
  nodeName: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  url: string;
  createdAt: string;
}

export interface HealthInfo {
  ok: boolean;
  auth_required: boolean;
  total_nodes: number;
  running_nodes: number;
  active_tunnels: number;
  defaults: {
    skills_dir: string;
    image_prefix: string;
    git_repo: string;
    git_branch: string;
  };
}

export type DispatchStrategy = 'least_busy' | 'round_robin' | 'by_tag' | 'broadcast';
export type ScopeKindMode = 'auto' | 'subdomain' | 'root_domain' | 'ip' | 'cidr' | 'none';

export interface AutoSyncStatus {
  enabled: boolean;
  interval_sec: number;
  webhook_configured: boolean;
  running: boolean;
  last_run_at: string;
  last_error: string;
}

export interface FleetSettings {
  auto_sync_enabled: boolean;
  auto_sync_interval_sec: number;
  notify_webhook_url: string;
}

export interface DispatchPreview {
  targets_count: number;
  nodes_count: number;
  assignments: Array<{
    node_id: string;
    node_name: string;
    target: string;
    name: string;
    scope_preview: string;
  }>;
}

export interface DispatchRecord {
  id: string;
  job_id: string;
  node_id: string;
  node_name: string;
  target: string;
  remote_task_id: string;
  status: 'success' | 'failed';
  error: string;
  created_at: string;
}

export interface PendingInterceptItem {
  id: number;
  task_id?: string | null;
  agent_name: string;
  tool_name: string;
  tool_input: unknown;
  status: string;
  decision_source: string;
  reason: string;
  created_at: string;
  risk?: {
    level?: string;
    score?: number;
    reasons?: string[];
  };
  _node_id: string;
  _node_name: string;
  _node_host: string;
}

export interface ClusterTelemetry {
  totals: {
    calls: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    total_tokens: number;
    cost_eur: number;
    tripped_providers: number;
    degraded_providers: number;
  };
  by_node: Array<{
    node_id: string;
    node_name: string;
    synced_at: string;
    calls: number;
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    cost_eur: number;
    by_profile: Array<Record<string, unknown>>;
  }>;
  pools: Array<{
    node_id: string;
    node_name: string;
    enabled: boolean;
    bind_fallback: boolean;
    chain: Array<{
      profile_id: string;
      name: string;
      model: string;
      format: string;
      priority: number;
      active: boolean;
      excluded: boolean;
      state: 'ok' | 'degraded' | 'tripped' | string;
      fails: number;
      trips: number;
      cooldown_secs?: number;
      last_error?: string;
    }>;
  }>;
}

export interface ClusterSummary {
  snapshots: Array<{
    node_id: string;
    node_name: string;
    synced_at: string;
    stats: Record<string, unknown>;
    finding_stats: Record<string, unknown>;
    task_count: number;
    finding_count: number;
    pending_intercepts_count?: number;
    sync_error: string;
  }>;
  totals: {
    nodes_synced: number;
    tasks: number;
    findings: number;
    deduped_findings?: number;
    pending_intercepts?: number;
    total_tokens?: number;
    cost_eur?: number;
    tripped_providers?: number;
    severity: {
      critical: number;
      high: number;
      medium: number;
      low: number;
      info: number;
    };
  };
  auto_sync?: AutoSyncStatus | null;
  tasks: Array<Record<string, unknown>>;
  findings: Array<Record<string, unknown>>;
  deduped_findings?: Array<Record<string, unknown>>;
}

export type JobStreamEvent =
  | { type: 'snapshot'; job: JobRecord }
  | { type: 'log'; jobId: string; nodeId: string; chunk: string }
  | { type: 'node'; jobId: string; node: JobNodeRecord }
  | { type: 'job'; job: JobRecord };
