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
  | 'llm_pool_reset'
  | 'sync_task_templates'
  | 'session_broadcast';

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
  artex_url: string;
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
  artex_url?: string;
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
export type TargetGateMode = 'auto' | 'on' | 'off';

export interface ClusterTaskCategoryItem {
  name: string;
  task_count: number;
  template_count: number;
  nodes: Array<{ id: string; name: string }>;
}

export interface ParsedTarget {
  raw: string;
  target: string;
  name?: string;
  goal?: string;
}

export type AssetInterceptKind =
  | 'exact_domain'
  | 'exact_ip'
  | 'exact_url'
  | 'domain_suffix'
  | 'fuzzy_domain'
  | 'fuzzy_ip'
  | 'fuzzy_url'
  | 'cidr';

export type AssetInterceptAction = 'block' | 'allow';

export interface AssetInterceptRuleInput {
  action: AssetInterceptAction;
  kind: AssetInterceptKind;
  pattern: string;
  note: string;
  enabled: boolean;
}

export interface TaskCredentialInput {
  domain: string;
  username: string;
  password: string;
  note?: string;
}

export interface TemplateAttachmentRecord {
  id: string;
  template_id: string;
  original_name: string;
  stored_path: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
}

export interface TaskTemplateRecord {
  id: string;
  name: string;
  category: string;
  name_template: string;
  description: string;
  goal: string;
  intercept_rules: AssetInterceptRuleInput[];
  credentials: TaskCredentialInput[];
  linked_task_hint: string;
  scope_mode: ScopeKindMode;
  timeout_seconds: number;
  plan_heartbeat_seconds: number;
  target_gate: boolean;
  target_gate_mode: TargetGateMode;
  seed_first_intent: boolean;
  llm_rotate: boolean;
  coverage_enabled: boolean;
  llm_template_ids: string[];
  attachments: TemplateAttachmentRecord[];
  created_at: string;
  updated_at: string;
}

export interface TaskTemplateInput {
  name: string;
  category?: string;
  name_template?: string;
  description: string;
  goal: string;
  intercept_rules?: AssetInterceptRuleInput[];
  credentials?: TaskCredentialInput[];
  linked_task_hint?: string;
  scope_mode?: ScopeKindMode;
  timeout_seconds?: number;
  plan_heartbeat_seconds?: number;
  target_gate?: boolean;
  target_gate_mode?: TargetGateMode;
  seed_first_intent?: boolean;
  llm_rotate?: boolean;
  coverage_enabled?: boolean;
  llm_template_ids?: string[];
  attachment_ids?: string[];
}

export interface DispatchGroupInput {
  id?: string;
  label?: string;
  template_id?: string;
  template_name?: string;
  targets_text: string;
  node_ids?: string[];
  tag_filter?: string;
  strategy: DispatchStrategy;
  name_template?: string;
  category?: string;
  description_template: string;
  goal_template: string;
  intercept_rules?: AssetInterceptRuleInput[];
  credentials?: TaskCredentialInput[];
  source_task_ids?: string[];
  attachment_ids?: string[];
  llm_template_ids?: string[];
  auto_sync_missing_llm?: boolean;
  scope_mode: ScopeKindMode;
  timeout_seconds?: number;
  plan_heartbeat_seconds?: number;
  target_gate?: boolean;
  target_gate_mode?: TargetGateMode;
  seed_first_intent?: boolean;
  llm_rotate?: boolean;
  coverage_enabled?: boolean;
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
  plan_heartbeat_seconds?: number;
  target_gate?: boolean;
  target_gate_mode?: TargetGateMode;
  seed_first_intent?: boolean;
  llm_rotate?: boolean;
  coverage_enabled?: boolean;
  template_id?: string;
  template_name?: string;
  category?: string;
  intercept_rules?: AssetInterceptRuleInput[];
  credentials?: TaskCredentialInput[];
  source_task_ids?: string[];
  attachment_ids?: string[];
  llm_template_ids?: string[];
  auto_sync_missing_llm?: boolean;
  groups?: DispatchGroupInput[];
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
  group_label?: string;
  template_name?: string;
  created_at: string;
}

export interface SessionIndexRecord {
  node_id: string;
  task_id: string;
  node_name: string;
  task_name: string;
  task_status: string;
  goal_preview: string;
  main_session_count: number;
  current_main_seg: number;
  worker_count: number;
  active_worker_count: number;
  failed_worker_count: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  last_activity_seq: number;
  last_activity_ts: string;
  last_activity_summary: string;
  last_worker: string;
  has_pending_intercept: boolean;
  archived_count: number;
  credentials?: Array<Record<string, unknown>>;
  milestones?: Array<Record<string, unknown>>;
  task_created_at?: string;
  task_started_at?: string;
  task_finished_at?: string;
  runtime_seconds?: number;
  needs_human_decision?: boolean;
  collected_at: string;
  error: string;
}

export interface SessionHighlightItem {
  id: string;
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
  seq: number;
  ts: string;
  worker: string;
  kind: string;
  title: string;
  tags: string[];
  has_table: boolean;
  content: string;
}

export type CredentialAiTier = 'paid' | 'free' | 'invalid' | 'mock' | 'unverified';

export interface CredentialAiTagSummary {
  tier: CredentialAiTier;
  sub_provider: string;
  base_url: string;
  summary: string;
  model_used?: string;
  updated_at?: string;
}

export interface CredentialAiTagRecord extends CredentialAiTagSummary {
  cred_key_hash: string;
  context_hash: string;
  model_used: string;
  updated_at: string;
}

export interface CredentialAiClassifyStatus {
  running: boolean;
  processed: number;
  total: number;
  classified: number;
  pending_unclassified: number;
  auto_enabled: boolean;
  last_run_at: string;
  last_error: string;
}

export interface AggregatedCredentialItem {
  id: string;
  source: 'task_credentials' | 'session_extract';
  kind: string;
  provider_group?: string;
  label: string;
  domain: string;
  username: string;
  secret: string;
  note: string;
  context_snippet?: string;
  is_harvested?: boolean;
  ai_tag?: CredentialAiTagSummary;
  sources: Array<{ node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number }>;
}

export interface ArchivedActivityRecord {
  node_id: string;
  task_id: string;
  seq: number;
  node_name: string;
  session_key: string;
  intent_id: string;
  worker: string;
  main_seg: number;
  ts: string;
  kind: string;
  tool: string;
  is_error: boolean;
  summary: string;
  detail: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  raw_json: string;
  archived_at: string;
}

export interface BroadcastTarget {
  node_id: string;
  task_id: string;
  seg?: number;
}

export interface BroadcastResultItem {
  node_id: string;
  node_name: string;
  task_id: string;
  ok: boolean;
  mode?: string;
  reply?: string;
  error?: string;
}

export interface BroadcastTemplateRecord {
  id: string;
  name: string;
  content: string;
  is_default: boolean;
  updated_at: string;
}

export type FleetLogLevel = 'info' | 'warn' | 'error';
export type FleetLogCategory =
  | 'dispatch'
  | 'file_watch'
  | 'template'
  | 'llm'
  | 'sub2api'
  | 'session'
  | 'sync'
  | 'node'
  | 'recon'
  | 'system';

export interface FleetLogRecord {
  id: number;
  ts: string;
  level: FleetLogLevel;
  category: FleetLogCategory;
  node_id: string;
  node_name: string;
  title: string;
  detail: string;
}

export type FleetUiMode = 'simple' | 'pro';

export interface FleetEnabledModules {
  command: boolean;
  deploy: boolean;
  ops: boolean;
  sessions: boolean;
  reports: boolean;
  cluster: boolean;
  logs: boolean;
}

export interface FleetSettings {
  auto_sync_enabled: boolean;
  auto_sync_interval_sec: number;
  notify_webhook_url: string;
  ui_mode?: FleetUiMode;
  enabled_modules: FleetEnabledModules;
  custom_deploy_mode?: DeployMode;
  custom_image_prefix?: string;
  custom_image_tag?: string;
  custom_registry_user?: string;
  has_custom_registry_password?: boolean;
  custom_git_repo?: string;
  custom_git_branch?: string;
  has_custom_git_token?: boolean;
}

export interface FleetSettingsPatch extends Omit<Partial<FleetSettings>, 'enabled_modules'> {
  enabled_modules?: Partial<FleetEnabledModules>;
  custom_registry_password?: string;
  custom_git_token?: string;
}

export interface TaskReportRecord {
  node_id: string;
  task_id: string;
  node_name: string;
  task_name: string;
  task_status: string;
  findings_count: number;
  markdown: string;
  fetched_at: string;
  error: string;
}

export interface ClusterReportSummaryItem {
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
  task_status: string;
  findings_count: number;
  has_report: boolean;
  report_length: number;
  fetched_at: string;
  error: string;
}

export interface DirectProbeResult {
  ok: boolean;
  normalized_url: string;
  host: string;
  port: number;
  version: string;
  initialized: boolean;
  auth_ok: boolean;
  tasks_count: number;
  error: string;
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
  git_token?: string;
  deploy_dir?: string;
  artex_bind_addr?: string;
  artex_port?: number;
  artex_proxy_port?: number;
  auto_install_docker?: boolean;
  concurrency?: number;
  password_mode?: 'auto' | 'shared';
  shared_artex_password?: string;
  expose_nginx_random_path?: boolean;
  nginx_port?: number;
  nginx_path_prefix?: string;
  llm_template_id?: string;
  llm_template_ids?: string[];
  sync_skills?: boolean;
  skills_dir?: string;
}

export type GatewayProtocol = 'auto' | 'sub2api' | 'new-api';
export type DetectedGatewayProtocol = 'sub2api' | 'new-api';

export interface Sub2ApiConfigPublic {
  gateway_type: GatewayProtocol;
  user_id: string;
  base_url: string;
  email: string;
  enabled: boolean;
  has_admin_api_key: boolean;
  admin_api_key_hint: string;
  has_password: boolean;
  has_client_api_key: boolean;
  client_api_key_hint: string;
}

export interface Sub2ApiConfigPatch {
  gateway_type?: GatewayProtocol;
  user_id?: string;
  base_url?: string;
  email?: string;
  enabled?: boolean;
  admin_api_key?: string;
  password?: string;
  client_api_key?: string;
}

export interface Sub2ApiSecrets {
  gateway_type: GatewayProtocol;
  user_id: string;
  base_url: string;
  email: string;
  enabled: boolean;
  admin_api_key: string;
  password: string;
  client_api_key: string;
}

export interface Sub2ApiProfile {
  id: number | string;
  email: string;
  username: string;
  role: string;
  balance: number;
  frozen_balance: number;
  concurrency: number;
  status: string;
  total_recharged: number;
}

export interface Sub2ApiGroup {
  id: number;
  name: string;
  description: string;
  platform: string;
  rate_multiplier: number;
  is_exclusive: boolean;
  status: string;
  subscription_type: string;
  daily_limit_usd: number | null;
  weekly_limit_usd: number | null;
  monthly_limit_usd: number | null;
}

export interface Sub2ApiApiKeyPublic {
  id: string;
  name: string;
  key_hint: string;
  has_key: boolean;
  group_id: number | null;
  group_name: string;
  platform: string;
  status: string;
  quota: number;
  quota_used: number;
  current_concurrency: number;
  rate_limit_5h: number;
  rate_limit_1d: number;
  rate_limit_7d: number;
  usage_5h: number;
  usage_1d: number;
  usage_7d: number;
  expires_at: string;
  source: 'user' | 'admin_group' | 'client_config';
}

export interface Sub2ApiAccount {
  id: number;
  name: string;
  platform: string;
  type: string;
  concurrency: number;
  priority: number;
  rate_multiplier: number;
  status: string;
  error_message: string;
  last_used_at: string;
  expires_at: string;
}

export interface Sub2ApiModelStat {
  model: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cost: number;
  actual_cost: number;
}

export interface Sub2ApiDashboardStats {
  total_requests: number;
  today_requests: number;
  total_tokens: number;
  today_tokens: number;
  total_cost: number;
  today_cost: number;
  active_accounts: number;
  total_accounts: number;
  error_accounts: number;
  total_users: number;
  total_api_keys: number;
  active_api_keys: number;
}

export interface Sub2ApiDiscoveredModel {
  id: string;
  owned_by: string;
  suggested_format: 'anthropic' | 'openai' | 'openai-responses';
  suggested_base_url: string;
  suggested_name: string;
}

export interface Sub2ApiOverview {
  connected: boolean;
  gateway_type?: DetectedGatewayProtocol;
  system_name?: string;
  base_url: string;
  mode: 'admin_key' | 'jwt_admin' | 'jwt_user' | 'client_key' | 'none';
  version: string;
  profile: Sub2ApiProfile | null;
  dashboard_stats: Sub2ApiDashboardStats | null;
  model_stats: Sub2ApiModelStat[];
  groups: Sub2ApiGroup[];
  accounts: Sub2ApiAccount[];
  api_keys: Sub2ApiApiKeyPublic[];
  subscriptions: Array<Record<string, unknown>>;
  models: Sub2ApiDiscoveredModel[];
  warnings: string[];
  error: string;
  fetched_at: string;
}

export interface AttachmentScopeItem {
  kind: 'cidr' | 'ip' | 'subdomain' | 'root_domain';
  value: string;
}

export interface AttachmentScopeParseResult {
  parsed: boolean;
  scopes: AttachmentScopeItem[];
  raw_targets_count: number;
  sample_targets: string[];
  fallback_to_agent: boolean;
  note: string;
  total_targets?: number;
  new_targets_count?: number;
  duplicate_targets_count?: number;
  duplicate_samples?: string[];
  extracted_credentials_count?: number;
  sample_credentials?: Array<{ domain: string; username: string; note?: string }>;
}

export interface DispatchedAssetTargetRecord {
  target_key: string;
  display_value: string;
  scope_kind: string;
  source_file: string;
  batch_id: string;
  item_id: string;
  first_seen_at: string;
}

export interface AssetPoolSummary {
  total_targets: number;
  pending_queue_files: number;
  active_batches: number;
  default_queue_cap: number;
  recent_targets: DispatchedAssetTargetRecord[];
}

export interface FileBatchDedupSummary {
  checked: boolean;
  original_targets: number;
  new_targets: number;
  skipped_targets: number;
  skipped_files: string[];
}

export interface NodeIdleStatus {
  node_id: string;
  node_name: string;
  reachable: boolean;
  is_idle: boolean;
  running_count: number;
  queued_count: number;
  paused_count: number;
  total_tasks: number;
  next_seq?: number;
  in_flight: boolean;
  reason: string;
  error: string;
}

export interface RemoteNodeTaskTemplate {
  remote_id: number;
  name: string;
  description: string;
  goal: string;
  category: string;
  intercept_rules: AssetInterceptRuleInput[];
}

export interface FileDispatchBatchConfig {
  name_template: string;
  category: string;
  description_template: string;
  goal_template: string;
  intercept_rules: AssetInterceptRuleInput[];
  credentials: TaskCredentialInput[];
  source_task_ids: string[];
  template_attachment_ids?: string[];
  llm_template_ids: string[];
  auto_sync_missing_llm: boolean;
  scope_mode: ScopeKindMode;
  parse_scope_from_file: boolean;
  extract_credentials_from_file?: boolean;
  timeout_seconds: number;
  plan_heartbeat_seconds: number;
  target_gate: boolean;
  target_gate_mode: TargetGateMode;
  seed_first_intent: boolean;
  llm_rotate: boolean;
  coverage_enabled: boolean;
  node_ids: string[];
  tag_filter: string;
}

export type FileDispatchItemStatus = 'pending' | 'dispatching' | 'dispatched' | 'failed' | 'cancelled';
export type FileDispatchBatchStatus = 'active' | 'paused' | 'completed' | 'cancelled';

export interface FileDispatchItemRecord {
  id: string;
  batch_id: string;
  seq: number;
  attachment_id: string;
  file_name: string;
  size_bytes: number;
  status: FileDispatchItemStatus;
  parsed_scopes_count: number;
  parsed_scope_note: string;
  assigned_node_id: string;
  assigned_node_name: string;
  remote_task_id: string;
  error: string;
  dispatched_at: string;
  created_at: string;
  updated_at: string;
}

export interface FileDispatchBatchRecord {
  id: string;
  label: string;
  template_id: string;
  template_name: string;
  config: FileDispatchBatchConfig;
  paused_as_idle: boolean;
  auto_watch: boolean;
  status: FileDispatchBatchStatus;
  last_tick_at: string;
  last_note: string;
  created_at: string;
  updated_at: string;
  items: FileDispatchItemRecord[];
  counts: {
    total: number;
    pending: number;
    dispatching: number;
    dispatched: number;
    failed: number;
    cancelled: number;
  };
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

export interface TaskLLMRecordItem {
  id: number;
  ts: string;
  model: string;
  profile_name: string;
  session_id: string;
  task_id: string;
  worker: string;
  latency_ms: number;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_write: number;
  status: string;
  error?: string;
  request_body?: string;
  response_body?: string;
  raw_request?: string;
  raw_response?: string;
}

export interface TaskModelTokenStat {
  model: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

export interface TaskLLMProfileOption {
  id: number;
  name: string;
  model: string;
  format: string;
  is_default?: boolean;
  priority?: number;
}

export interface TaskLLMStateResponse {
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
  task_status: string;
  llm_profile_ids: number[];
  active_llm_profile_id: number | null;
  llm_rotate: boolean;
  llm_failover_state: string;
  llm_failover_reason: string;
  available_profiles: TaskLLMProfileOption[];
  by_model: TaskModelTokenStat[];
  context_summary: {
    enabled: boolean;
    by_worker_model: Array<Record<string, unknown>>;
    top_tasks: Array<Record<string, unknown>>;
  };
}

export interface ClusterTaskLLMRow {
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
  task_status: string;
  llm_profile_ids: number[];
  active_llm_profile_id: number | null;
  active_profile_name: string;
  active_model: string;
  llm_rotate: boolean;
  llm_failover_state: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  available_profiles: TaskLLMProfileOption[];
}

export interface BatchTaskLLMUpdateResult {
  node_id: string;
  node_name: string;
  task_id: string;
  ok: boolean;
  llm_profile_ids?: number[];
  active_llm_profile_id?: number | null;
  llm_rotate?: boolean;
  error?: string;
}

export interface XlsxSheetSummary {
  index: number;
  name: string;
  path: string;
  row_count: number;
  target_count: number;
  excluded_by_default: boolean;
  exclude_reason: string;
  sample_headers: string[];
}

export type ReconPresetId = 'n8n' | 'dify' | 'openwebui' | 'grafana' | 'custom';

export interface ReconQueryItem {
  tag: string;
  query: string;
}

export interface ReconPresetDefinition {
  id: ReconPresetId;
  label: string;
  description: string;
  queries: ReconQueryItem[];
  subdomain_prefixes: string[];
  probe_ports: number[];
  probe_path: string;
  match_keywords: string[];
  default_exclude_tlds: string[];
}

export interface ReconConfigPublic {
  has_shodan_api_key: boolean;
  shodan_api_key_hint: string;
  shodan_base_url: string;
  proxy_url: string;
  default_exclude_cn: boolean;
  default_exclude_ddns: boolean;
  default_exclude_cn_entities: boolean;
  default_dedup_pool: boolean;
  auto_forge_enabled: boolean;
  stack_capacity: number;
  llm_model: string;
  default_prompt_id: string;
  default_asset_template_id: string;
  target_domains_per_bullet: number;
  top_n: number;
  max_candidates: number;
  shodan_pages: number;
  probe_concurrency: number;
  use_llm_scoring: boolean;
}

export interface ReconConfigSecrets {
  shodan_api_key: string;
  shodan_base_url: string;
  proxy_url: string;
  default_exclude_cn: boolean;
  default_exclude_ddns: boolean;
  default_exclude_cn_entities: boolean;
  default_dedup_pool: boolean;
  auto_forge_enabled: boolean;
  stack_capacity: number;
  llm_model: string;
  default_prompt_id: string;
  default_asset_template_id: string;
  target_domains_per_bullet: number;
  top_n: number;
  max_candidates: number;
  shodan_pages: number;
  probe_concurrency: number;
  use_llm_scoring: boolean;
}

export interface ReconConfigPatch {
  shodan_api_key?: string;
  shodan_base_url?: string;
  proxy_url?: string;
  default_exclude_cn?: boolean;
  default_exclude_ddns?: boolean;
  default_exclude_cn_entities?: boolean;
  default_dedup_pool?: boolean;
  auto_forge_enabled?: boolean;
  stack_capacity?: number;
  llm_model?: string;
  default_prompt_id?: string;
  default_asset_template_id?: string;
  target_domains_per_bullet?: number;
  top_n?: number;
  max_candidates?: number;
  shodan_pages?: number;
  probe_concurrency?: number;
  use_llm_scoring?: boolean;
}

export type AmmoStackStatus = 'ready' | 'dispatched' | 'discarded';

export interface AmmoStackItem {
  id: string;
  file_name: string;
  attachment_id: string;
  run_id: string;
  prompt_id: string;
  prompt_name: string;
  template_name: string;
  domain_count: number;
  instance_count: number;
  top_preview: string[];
  status: AmmoStackStatus;
  stack_order: number;
  dispatched_task_name: string;
  dispatched_node_name: string;
  created_at: string;
  dispatched_at: string;
}

export interface ReconPromptRecord {
  id: string;
  name: string;
  description: string;
  prompt_text: string;
  target_techs: string;
  queries: ReconQueryItem[];
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

export interface ReconPromptInput {
  name: string;
  description?: string;
  prompt_text: string;
  target_techs?: string;
  queries?: ReconQueryItem[];
  is_default?: boolean;
}

export interface ReconAssetTemplateSheetSpec {
  name: string;
  headers: string[];
  sample_row_count?: number;
}

export interface ReconAssetTemplateRecord {
  id: string;
  name: string;
  source_file_name: string;
  sheets: ReconAssetTemplateSheetSpec[];
  default_target_domains: number;
  default_top_n: number;
  default_max_candidates: number;
  is_default: boolean;
  created_at: string;
}

export interface AutoFeederConfig {
  enabled: boolean;
  template_id: string;
  interval_sec: number;
  quota_mode: 'quota' | 'unlimited';
  quota_total: number;
  dispatched_in_session: number;
  reserve_idle_nodes: number;
  max_concurrent_nodes: number;
  last_run_at: string;
  last_note: string;
}

export interface ReconRunRequest {
  title?: string;
  preset?: ReconPresetId;
  queries?: ReconQueryItem[];
  seed_domains_text?: string;
  subdomain_prefixes?: string[];
  probe_ports?: number[];
  probe_path?: string;
  match_keywords?: string[];
  exclude_cn_region?: boolean;
  exclude_ddns?: boolean;
  exclude_cn_entities?: boolean;
  exclude_tlds?: string[];
  include_tlds?: string[];
  dedup_with_pool?: boolean;
  max_candidates?: number;
  shodan_pages?: number;
  prompt_id?: string;
  prompt_text?: string;
  asset_template_id?: string;
  llm_model?: string;
  use_llm_scoring?: boolean;
  target_domains_per_bullet?: number;
  top_n?: number;
  probe_concurrency?: number;
  push_to_stack?: boolean;
}

export interface ReconFunnelStats {
  shodan_queries_run: number;
  raw_shodan_candidates: number;
  seed_candidates: number;
  dedup_skipped_count: number;
  excluded_cn_region_count: number;
  excluded_ddns_count: number;
  excluded_cn_entities_count: number;
  excluded_tld_count: number;
  candidate_domains_total: number;
  subdomain_queries: number;
  resolved_hosts: number;
  probed_endpoints: number;
  verified_instances: number;
  verified_domains: number;
}

export interface ReconInstanceItem {
  domain: string;
  host: string;
  url: string;
  ips: string[];
  port: number;
  page_version: string;
  settings_version: string;
  auth_method: string;
  sso: '是' | '否';
  title: string;
  status_code: number;
}

export interface ReconDomainSummaryItem {
  rank: number;
  domain: string;
  country: string;
  primary_host: string;
  instance_count: number;
  unique_ips: number;
  version: string;
  auth_summary: string;
  sso: '是' | '否';
  site_title: string;
  word_count: number;
  score: number;
  business_note: string;
}

export interface ReconExcludedItem {
  domain: string;
  reason: string;
  country: string;
  note: string;
}

export interface ReconCandidateItem {
  domain: string;
  shodan_hosts: number;
  query_sources: string;
  verified_live: '是' | '否';
  country: string;
}

export interface ReconRunSummary {
  warnings: string[];
  auth_breakdown: Record<string, number>;
  top_versions: Array<{ version: string; count: number }>;
  top_countries: Array<{ country: string; count: number }>;
  top20: ReconDomainSummaryItem[];
  excluded_sample: ReconExcludedItem[];
}

export type ReconRunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface ReconRunRecord {
  id: string;
  title: string;
  preset: ReconPresetId;
  status: ReconRunStatus;
  stage: string;
  progress_note: string;
  config: ReconRunRequest;
  funnel: ReconFunnelStats;
  summary: ReconRunSummary;
  attachment_id: string;
  file_name: string;
  error: string;
  created_at: string;
  updated_at: string;
  finished_at: string;
}

export interface SplitXlsxPartItem {
  attachment: TemplateAttachmentRecord;
  targets_count: number;
  credentials_count: number;
}

export interface SplitXlsxResponse {
  parts: SplitXlsxPartItem[];
  total_targets: number;
  fresh_targets: number;
  skipped_duplicates: number;
  truncated_targets: number;
  selected_sheets: string[];
}

export type CanonicalTaskStatus = 'running' | 'done' | 'paused' | 'stopped' | 'failed' | 'queued' | 'any';

export interface StatusHookRuleRecord {
  id: string;
  name: string;
  from_status: CanonicalTaskStatus;
  to_status: Exclude<CanonicalTaskStatus, 'any'>;
  enabled: boolean;
  prompt: string;
  auto_collect_after: boolean;
  skip_manual_action: boolean;
  is_builtin?: boolean;
  updated_at: string;
}

export interface StatusHookLogRecord {
  id: string;
  rule_id: string;
  rule_name: string;
  node_id: string;
  node_name: string;
  task_id: string;
  task_name: string;
  from_status: string;
  to_status: string;
  prompt_preview: string;
  status: 'pending' | 'sent' | 'retrying' | 'failed';
  error: string;
  triggered_at: string;
  completed_at: string;
}
