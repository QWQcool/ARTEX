export type AuthType = 'password' | 'key';
export type DeployMode = 'image' | 'source';
export type AccessMode = 'tunnel' | 'direct';
export type NodeStatus = 'unknown' | 'online' | 'deploying' | 'running' | 'stopped' | 'error';

export type JobKind =
  | 'deploy'
  | 'preflight'
  | 'start'
  | 'stop'
  | 'restart'
  | 'upgrade'
  | 'uninstall'
  | 'sync_llm'
  | 'sync_skills'
  | 'backup'
  | 'sync_cluster'
  | 'dispatch'
  | 'task_control'
  | 'llm_pool_reset';

export type JobStatus = 'running' | 'completed' | 'partial' | 'failed';
export type JobNodeStatus = 'pending' | 'running' | 'success' | 'failed';
export type StepStatus = 'pending' | 'running' | 'success' | 'failed' | 'skipped';

export interface OsInfo {
  id?: string;
  prettyName?: string;
  arch?: string;
  cpus?: number;
  memTotalMb?: number;
  memFreeMb?: number;
  diskFreeGb?: number;
  selinux?: 'Enforcing' | 'Permissive' | 'Disabled' | string;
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
  error?: string;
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

export interface NodeSecrets {
  id: string;
  ssh_password: string;
  ssh_private_key: string;
  ssh_passphrase: string;
  sudo_password: string;
  artex_password: string;
  artex_jwt: string;
  postgres_password: string;
  runner_token: string;
}

export interface NodeInput {
  name: string;
  host: string;
  ssh_port?: number;
  ssh_user?: string;
  auth_type?: AuthType;
  ssh_password?: string;
  ssh_private_key?: string;
  ssh_passphrase?: string;
  use_sudo?: boolean;
  sudo_password?: string;
  tags?: string[];
  deploy_dir?: string;
  deploy_mode?: DeployMode;
  artex_bind_addr?: string;
  artex_port?: number;
  access_mode?: AccessMode;
  artex_password?: string;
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

export interface LLMTemplateInput {
  name: string;
  format: 'anthropic' | 'openai' | 'openai-responses' | 'bedrock-gateway';
  base_url?: string;
  proxy?: string;
  model: string;
  api_key?: string;
  is_default?: boolean;
  priority?: number;
  streaming?: boolean;
  context_window_k?: number;
  max_tokens?: number;
}

export interface JobStepState {
  key: string;
  label: string;
  status: StepStatus;
  detail?: string;
}

export interface JobNodeRecord {
  id: string;
  job_id: string;
  node_id: string;
  node_name: string;
  status: JobNodeStatus;
  current_step: string;
  steps: JobStepState[];
  log_text: string;
  error: string;
  started_at: string;
  finished_at: string;
}

export interface JobRecord {
  id: string;
  kind: JobKind;
  status: JobStatus;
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

export interface NodeSnapshotRecord {
  node_id: string;
  synced_at: string;
  stats: Record<string, unknown>;
  tasks: Array<Record<string, unknown>>;
  findings: Array<Record<string, unknown>>;
  finding_stats: Record<string, unknown>;
  pending_intercepts: Array<Record<string, unknown>>;
  token_usage: Record<string, unknown>;
  llm_pool: Record<string, unknown>;
  sync_error: string;
}

export type DispatchStrategy = 'least_busy' | 'round_robin' | 'by_tag' | 'broadcast';
export type ScopeKindMode = 'auto' | 'subdomain' | 'root_domain' | 'ip' | 'cidr' | 'none';

export interface ParsedTarget {
  raw: string;
  target: string;
  name?: string;
  goal?: string;
}

export interface BatchDispatchParams {
  targets_text: string;
  node_ids?: string[];
  tag_filter?: string;
  strategy: DispatchStrategy;
  name_template?: string;
  description_template: string;
  goal_template: string;
  scope_mode: ScopeKindMode;
  timeout_seconds?: number;
  target_gate?: boolean;
  seed_first_intent?: boolean;
  llm_rotate?: boolean;
  coverage_enabled?: boolean;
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

export interface FleetSettings {
  auto_sync_enabled: boolean;
  auto_sync_interval_sec: number;
  notify_webhook_url: string;
}

export interface DeployParams {
  node_ids: string[];
  deploy_mode: DeployMode;
  image_prefix?: string;
  image_tag?: string;
  registry_user?: string;
  registry_password?: string;
  git_repo?: string;
  git_branch?: string;
  deploy_dir?: string;
  artex_bind_addr?: string;
  artex_port?: number;
  artex_proxy_port?: number;
  auto_install_docker?: boolean;
  concurrency?: number;
  password_mode?: 'auto' | 'shared';
  shared_artex_password?: string;
  llm_template_id?: string;
  sync_skills?: boolean;
  skills_dir?: string;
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
