import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { probeDirectArtexUrl, type ArtexClient } from './artex-client.js';
import type { FleetConfig } from './config.js';
import { generateArtexPassword, generateRandomSecret, sha256File } from './crypto.js';
import {
  normalizeHeartbeatSeconds,
  normalizeTargetGatePair,
  normalizeTaskLifecycleStatus,
  type FleetDB,
} from './db.js';
import {
  buildMultiGroupDispatchPlan,
  formatAttachmentsDescriptionBlock,
  inferTaskScope,
  normalizeDispatchGroups,
} from './phase3.js';
import { runPreflight } from './preflight.js';
import { taskTiming } from './task-time.js';
import { SSHConnection, shellQuote } from './ssh.js';
import {
  composeArgs,
  extractSetupToken,
  generateNginxRandomSuffix,
  renderArtexEnv,
  renderBackupArchiveCommand,
  renderDockerInstallScript,
  renderImageComposeYaml,
  renderNginxSetupScript,
  renderSelinuxOverlayYaml,
  validateNginxOptions,
} from './templates.js';
import type { TunnelManager } from './tunnel.js';
import type {
  ArchivedActivityRecord,
  BatchDispatchParams,
  BroadcastResultItem,
  BroadcastTarget,
  DeployParams,
  FileDispatchBatchRecord,
  JobKind,
  JobNodeRecord,
  JobRecord,
  JobStepState,
  NodeIdleStatus,
  NodePublic,
  NodeSecrets,
  SessionIndexRecord,
  StatusHookRuleRecord,
  TargetGateMode,
  TaskCredentialInput,
} from './types.js';
import {
  ensureGoalPassesArtexGate,
  extractCredentialsFromBuffer,
  extractScopesFromAttachmentBuffer,
} from './xlsx-scope.js';

export type JobStreamEvent =
  | { type: 'snapshot'; job: JobRecord }
  | { type: 'log'; jobId: string; nodeId: string; chunk: string }
  | { type: 'node'; jobId: string; node: JobNodeRecord }
  | { type: 'job'; job: JobRecord };

function applyNativeTaskOptions(
  body: Record<string, unknown>,
  opts: {
    timeout_seconds?: number;
    plan_heartbeat_seconds?: number;
    target_gate_mode?: TargetGateMode;
    target_gate?: boolean;
    seed_first_intent?: boolean;
    llm_rotate?: boolean;
    coverage_enabled?: boolean;
  },
): void {
  if (opts.timeout_seconds && opts.timeout_seconds > 0) {
    body.timeout_seconds = opts.timeout_seconds;
  }
  body.plan_heartbeat_seconds = normalizeHeartbeatSeconds(opts.plan_heartbeat_seconds);
  const gate = normalizeTargetGatePair(opts.target_gate_mode, opts.target_gate);
  if (gate.target_gate_mode === 'on') {
    body.target_gate = true;
  } else if (gate.target_gate_mode === 'off') {
    body.target_gate = false;
  }
  if (opts.seed_first_intent !== undefined) body.seed_first_intent = opts.seed_first_intent;
  if (opts.llm_rotate !== undefined) body.llm_rotate = opts.llm_rotate;
  if (opts.coverage_enabled !== undefined) body.coverage_enabled = opts.coverage_enabled;
}

export async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
  onWorkerError?: (item: T, index: number, err: unknown) => void,
): Promise<void> {
  if (items.length === 0) return;
  const maxWorkers = Math.max(1, Math.min(limit, items.length));
  let nextIndex = 0;

  const loops = Array.from({ length: maxWorkers }, async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        await worker(items[idx], idx);
      } catch (err) {
        onWorkerError?.(items[idx], idx, err);
      }
    }
  });

  await Promise.all(loops);
}

export async function hydrateLazyActivityDetails(
  artexClient: Pick<ArtexClient, 'getActivityDetail'>,
  node: NodePublic,
  taskId: string,
  items: Array<Record<string, unknown>>,
  existingMap: Map<number, string>,
  opts: { maxText?: number; maxToolResult?: number } = {},
): Promise<Map<number, string>> {
  const maxText = opts.maxText ?? 24;
  const maxToolResult = opts.maxToolResult ?? 12;
  const resolved = new Map<number, string>();
  const textSeqs: number[] = [];
  const toolResultSeqs: number[] = [];

  for (let i = items.length - 1; i >= 0; i--) {
    const a = items[i];
    const seq = Number(a.seq || 0);
    if (!Number.isSafeInteger(seq) || seq <= 0) continue;

    const inline = typeof a.detail === 'string' ? a.detail : '';
    if (inline) {
      resolved.set(seq, inline);
      continue;
    }
    const cached = existingMap.get(seq) || '';
    if (cached) {
      resolved.set(seq, cached);
      continue;
    }

    const kind = String(a.kind || '');
    if (kind === 'text' || kind === 'result') {
      if (textSeqs.length < maxText) textSeqs.push(seq);
    } else if (kind === 'tool_result') {
      if (toolResultSeqs.length < maxToolResult) toolResultSeqs.push(seq);
    }
  }

  const toFetch = Array.from(new Set([...textSeqs, ...toolResultSeqs]));
  if (toFetch.length > 0) {
    await runWithConcurrency(toFetch, 4, async (seq) => {
      try {
        const detail = await artexClient.getActivityDetail(node, taskId, seq);
        if (detail) resolved.set(seq, detail);
      } catch {
        // ignore per-activity lazy detail errors safely
      }
    });
  }
  return resolved;
}

const INFRA_JOB_KINDS = new Set<JobKind>([
  'deploy',
  'preflight',
  'start',
  'stop',
  'restart',
  'upgrade',
  'uninstall',
]);

function nowIso(): string {
  return new Date().toISOString();
}

function parseDotEnvMap(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of content.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    out[k] = v;
  }
  return out;
}

function deployStepsTemplate(): JobStepState[] {
  return [
    { key: 'preflight', label: '环境预检', status: 'pending' },
    { key: 'docker', label: 'Docker 检查/安装', status: 'pending' },
    { key: 'distribute', label: '分发编排/代码', status: 'pending' },
    { key: 'configure', label: '配置密钥与 .env', status: 'pending' },
    { key: 'start', label: '拉取/构建并启动', status: 'pending' },
    { key: 'setup_init', label: '自动完成 Setup', status: 'pending' },
    { key: 'post_config', label: '下发 LLM/Skills', status: 'pending' },
  ];
}

function singleStepTemplate(key: string, label: string): JobStepState[] {
  return [{ key, label, status: 'pending' }];
}

export class FleetOrchestrator {
  private readonly db: FleetDB;
  private readonly config: FleetConfig;
  private readonly tunnels: TunnelManager;
  private readonly artexClient: ArtexClient;
  private readonly emitter = new EventEmitter();
  private readonly inFlightFileNodes = new Set<string>();
  private fileBatchQueue: Promise<unknown> = Promise.resolve();
  private autoWatchRunning = false;
  private readonly pendingSnapshots = new Map<string, symbol>();
  private readonly sessionReads = new Set<Set<string>>();
  private readonly modelWrites = new Map<string, Promise<unknown>>();

  constructor(
    db: FleetDB,
    config: FleetConfig,
    tunnels: TunnelManager,
    artexClient: ArtexClient,
  ) {
    this.db = db;
    this.config = config;
    this.tunnels = tunnels;
    this.artexClient = artexClient;
    this.emitter.setMaxListeners(100);
  }

  subscribeJob(jobId: string, listener: (ev: JobStreamEvent) => void): () => void {
    const channel = `job:${jobId}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }

  private emit(jobId: string, ev: JobStreamEvent): void {
    this.emitter.emit(`job:${jobId}`, ev);
  }

  private log(jobId: string, nodeId: string, text: string): void {
    const chunk = text.endsWith('\n') ? text : `${text}\n`;
    this.db.appendJobNodeLog(jobId, nodeId, chunk);
    this.emit(jobId, { type: 'log', jobId, nodeId, chunk });
  }

  private updateStep(
    jobId: string,
    nodeId: string,
    steps: JobStepState[],
    key: string,
    status: JobStepState['status'],
    detail?: string,
  ): void {
    for (const s of steps) {
      if (s.key === key) {
        s.status = status;
        if (detail !== undefined) s.detail = detail;
      }
    }
    this.db.updateJobNode(jobId, nodeId, {
      current_step: key,
      steps,
    });
    const nodeRec = this.db.getJobNode(jobId, nodeId);
    if (nodeRec) {
      this.emit(jobId, { type: 'node', jobId, node: nodeRec });
    }
  }

  private resolveNodes(nodeIds: string[]): NodePublic[] {
    const nodes: NodePublic[] = [];
    for (const id of nodeIds) {
      const n = this.db.getNode(id);
      if (n) nodes.push(n);
    }
    return nodes;
  }

  private async runBatchJob(
    kind: JobKind,
    params: Record<string, unknown>,
    nodes: NodePublic[],
    stepsFactory: () => JobStepState[],
    concurrency: number,
    perNodeRunner: (jobId: string, node: NodePublic, steps: JobStepState[]) => Promise<void>,
  ): Promise<JobRecord> {
    const job = this.db.createJob(
      kind,
      params,
      nodes.map((n) => ({
        node_id: n.id,
        node_name: n.name,
        steps: stepsFactory(),
      })),
    );

    void this.executeJobNodes(job.id, nodes, concurrency, perNodeRunner);
    return job;
  }

  private async executeJobNodes(
    jobId: string,
    nodes: NodePublic[],
    concurrency: number,
    perNodeRunner: (jobId: string, node: NodePublic, steps: JobStepState[]) => Promise<void>,
  ): Promise<void> {
    await runWithConcurrency(nodes, concurrency, async (node) => {
      const existing = this.db.getJobNode(jobId, node.id);
      const steps = existing ? existing.steps : [];
      this.db.updateJobNode(jobId, node.id, {
        status: 'running',
        started_at: nowIso(),
        finished_at: '',
        error: '',
      });
      const startedRec = this.db.getJobNode(jobId, node.id);
      if (startedRec) this.emit(jobId, { type: 'node', jobId, node: startedRec });

      try {
        await perNodeRunner(jobId, node, steps);
        this.db.updateJobNode(jobId, node.id, {
          status: 'success',
          finished_at: nowIso(),
          error: '',
        });
        this.db.updateNodeRuntime(node.id, {
          last_error: '',
          last_seen_at: nowIso(),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        for (const s of steps) {
          if (s.status === 'running') s.status = 'failed';
        }
        this.log(jobId, node.id, `[ERROR] ${msg}`);
        this.db.updateJobNode(jobId, node.id, {
          status: 'failed',
          steps,
          error: msg,
          finished_at: nowIso(),
        });
        const jobKind = this.db.getJob(jobId)?.kind;
        if (!jobKind || INFRA_JOB_KINDS.has(jobKind)) {
          this.db.updateNodeRuntime(node.id, {
            status: 'error',
            last_error: msg,
          });
        } else {
          this.db.updateNodeRuntime(node.id, {
            last_error: msg,
          });
        }
      }

      const finalNodeRec = this.db.getJobNode(jobId, node.id);
      if (finalNodeRec) this.emit(jobId, { type: 'node', jobId, node: finalNodeRec });
      const updatedJob = this.db.recomputeJobStatus(jobId);
      if (updatedJob) this.emit(jobId, { type: 'job', job: updatedJob });
    });
  }

  startDeployJob(params: DeployParams): JobRecord {
    const nodes = this.resolveNodes(params.node_ids);
    if (nodes.length === 0) throw new Error('请至少选择一个有效服务器节点');
    if (params.expose_nginx_random_path) {
      for (const node of nodes) {
        validateNginxOptions({
          suffix: params.nginx_path_prefix?.trim() || 'preview',
          nginxPort: params.nginx_port,
          artexPort: params.artex_port ?? node.artex_port ?? 8787,
        });
      }
    }

    let effectiveParams: DeployParams = { ...params };
    if (effectiveParams.password_mode === 'shared' && !(effectiveParams.shared_artex_password || '').trim()) {
      effectiveParams = {
        ...effectiveParams,
        shared_artex_password: generateArtexPassword(),
      };
    }

    const safeParamsForStorage = {
      ...effectiveParams,
      registry_password: effectiveParams.registry_password ? '***' : '',
      git_token: effectiveParams.git_token ? '***' : '',
      shared_artex_password: effectiveParams.shared_artex_password ? '***' : '',
    };
    const concurrency = Math.max(1, Math.min(10, effectiveParams.concurrency ?? 3));

    return this.db.getJob(
      this.createAndLaunch(
        'deploy',
        safeParamsForStorage,
        nodes,
        deployStepsTemplate,
        concurrency,
        (jobId, node, steps) => this.runDeployNode(jobId, node, steps, effectiveParams),
        {
          shared_artex_password: effectiveParams.shared_artex_password || '',
          registry_password: effectiveParams.registry_password || '',
          git_token: effectiveParams.git_token || '',
        },
      ).id,
    )!;
  }

  private createAndLaunch(
    kind: JobKind,
    params: Record<string, unknown>,
    nodes: NodePublic[],
    stepsFactory: () => JobStepState[],
    concurrency: number,
    perNodeRunner: (jobId: string, node: NodePublic, steps: JobStepState[]) => Promise<void>,
    retrySecrets?: Record<string, string>,
  ): JobRecord {
    const job = this.db.withWriteTransaction(() => {
      const created = this.db.createJob(
        kind,
        params,
        nodes.map((n) => ({ node_id: n.id, node_name: n.name, steps: stepsFactory() })),
      );
      if (retrySecrets) this.db.saveDeployRetrySecrets(created.id, retrySecrets);
      return created;
    });
    void this.executeJobNodes(job.id, nodes, concurrency, perNodeRunner);
    return job;
  }

  private async runDeployNode(
    jobId: string,
    initialNode: NodePublic,
    steps: JobStepState[],
    params: DeployParams,
  ): Promise<void> {
    const secrets = this.db.getNodeSecrets(initialNode.id);
    if (!secrets) throw new Error('节点凭据读取失败');

    const fleetSettings = this.db.getFleetSettings();
    const customSecrets = this.db.getFleetCustomSourceSecrets();
    const deployDir = (params.deploy_dir || initialNode.deploy_dir || '/opt/artex').trim();
    const bindAddr = (params.artex_bind_addr || initialNode.artex_bind_addr || '127.0.0.1').trim();
    const artexPort = params.artex_port ?? initialNode.artex_port ?? 8787;
    const proxyPort = params.artex_proxy_port ?? 8788;
    const deployMode = params.deploy_mode || initialNode.deploy_mode || fleetSettings.custom_deploy_mode || 'image';
    const imagePrefix = (params.image_prefix || fleetSettings.custom_image_prefix || this.config.defaultImagePrefix).trim();
    const imageTag = (params.image_tag || fleetSettings.custom_image_tag || 'latest').trim();
    const registryUser = (params.registry_user ?? fleetSettings.custom_registry_user ?? '').trim();
    const registryPassword = params.registry_password || customSecrets.registry_password || '';
    const gitRepo = (params.git_repo || fleetSettings.custom_git_repo || this.config.defaultGitRepo).trim();
    const gitBranch = (params.git_branch || fleetSettings.custom_git_branch || this.config.defaultGitBranch).trim();
    const gitToken = params.git_token || customSecrets.git_token || '';
    const useSudo = Boolean(initialNode.use_sudo && initialNode.ssh_user !== 'root');

    this.db.updateNodeRuntime(initialNode.id, {
      status: 'deploying',
      deploy_dir: deployDir,
      deploy_mode: deployMode,
      artex_bind_addr: bindAddr,
      artex_port: artexPort,
      last_error: '',
    });

    const node = this.db.getNode(initialNode.id)!;
    this.log(jobId, node.id, `==> 开始部署 ${node.name} (${node.host}:${node.ssh_port}) · 模式=${deployMode}`);

    const conn = await SSHConnection.connect(node, secrets);
    const execOpts = (timeoutMs = 300000) => ({
      sudo: useSudo,
      sudoPassword: secrets.sudo_password,
      timeoutMs,
      onStdout: (c: string) => this.log(jobId, node.id, c),
      onStderr: (c: string) => this.log(jobId, node.id, c),
    });

    try {
      // 1. Preflight
      this.updateStep(jobId, node.id, steps, 'preflight', 'running');
      let pre = await runPreflight(conn, node, secrets);
      this.db.updateNodeRuntime(node.id, {
        os_info: pre.os_info,
        docker_info: pre.docker_info,
        last_seen_at: nowIso(),
      });
      this.log(
        jobId,
        node.id,
        `[preflight] OS=${pre.os_info.prettyName} Arch=${pre.os_info.arch} CPU=${pre.os_info.cpus} RAM=${pre.os_info.memTotalMb}MB DiskFree=${pre.os_info.diskFreeGb}GB SELinux=${pre.os_info.selinux}`,
      );
      if ((pre.os_info.diskFreeGb ?? 0) > 0 && (pre.os_info.diskFreeGb ?? 0) < 3) {
        this.log(jobId, node.id, `[warn] 磁盘剩余空间仅 ${pre.os_info.diskFreeGb}GB，建议预留 >= 10GB`);
      }
      this.updateStep(jobId, node.id, steps, 'preflight', 'success', `${pre.os_info.id}/${pre.os_info.arch}`);

      // 2. Docker check / install
      this.updateStep(jobId, node.id, steps, 'docker', 'running');
      if (!pre.docker_info.installed || !pre.docker_info.composeV2 || !pre.docker_info.buildx) {
        if (params.auto_install_docker === false) {
          throw new Error('目标机缺少 Docker / Compose v2 / Buildx，且未启用自动安装');
        }
        this.log(jobId, node.id, '[docker] 检测到缺少 Docker 组件，开始非交互式安装...');
        const tmpInstaller = `/tmp/.fleet-install-docker-${crypto.randomUUID()}.sh`;
        await conn.writeFile(tmpInstaller, renderDockerInstallScript(), { mode: 0o755 });
        try {
          await conn.execChecked(`bash ${shellQuote(tmpInstaller)}`, execOpts(600000));
        } finally {
          await conn.exec(`rm -f ${shellQuote(tmpInstaller)}`).catch(() => undefined);
        }
        pre = await runPreflight(conn, node, secrets);
        this.db.updateNodeRuntime(node.id, { os_info: pre.os_info, docker_info: pre.docker_info });
      } else if (!pre.docker_info.running) {
        this.log(jobId, node.id, '[docker] Docker 守护进程未运行，尝试启动...');
        await conn.execChecked(
          'if command -v systemctl >/dev/null 2>&1; then systemctl enable --now docker; else service docker start; fi',
          execOpts(60000),
        );
        pre = await runPreflight(conn, node, secrets);
      }

      if (!pre.docker_info.running || !pre.docker_info.composeV2) {
        throw new Error('Docker 守护进程或 Compose v2 仍不可用');
      }
      this.updateStep(jobId, node.id, steps, 'docker', 'success', pre.docker_info.version || 'ready');

      const selinuxEnforcing = (pre.os_info.selinux || '').toLowerCase() === 'enforcing';
      const cArgs = composeArgs(selinuxEnforcing);

      // 3. Distribute
      this.updateStep(jobId, node.id, steps, 'distribute', 'running');
      let version = imageTag;
      let revision = '';

      if (deployMode === 'image') {
        await conn.execChecked(`mkdir -p ${shellQuote(deployDir)}`, execOpts(15000));
        await conn.writeFile(
          `${deployDir}/docker-compose.yml`,
          renderImageComposeYaml({ imagePrefix, imageTag }),
          { mode: 0o644, sudo: useSudo, sudoPassword: secrets.sudo_password },
        );
        if (selinuxEnforcing) {
          await conn.writeFile(`${deployDir}/docker-compose.selinux.yml`, renderSelinuxOverlayYaml(), {
            mode: 0o644,
            sudo: useSudo,
            sudoPassword: secrets.sudo_password,
          });
        }
        if (registryUser && registryPassword) {
          const registryHost = imagePrefix.includes('/') ? imagePrefix.split('/')[0] : 'ghcr.io';
          this.log(jobId, node.id, `[distribute] 登录镜像仓库 ${registryHost}...`);
          const tmpPw = `/tmp/.fleet-reg-${crypto.randomUUID()}`;
          await conn.writeFile(tmpPw, registryPassword + '\n', { mode: 0o600 });
          try {
            await conn.execChecked(
              `cat ${shellQuote(tmpPw)} | docker login ${shellQuote(registryHost)} -u ${shellQuote(registryUser)} --password-stdin`,
              execOpts(60000),
            );
          } finally {
            await conn.exec(`rm -f ${shellQuote(tmpPw)}`).catch(() => undefined);
          }
        }
        this.updateStep(jobId, node.id, steps, 'distribute', 'success', `${imagePrefix}:${imageTag}`);
      } else {
        this.log(jobId, node.id, `[distribute] 同步源码仓库 ${gitRepo} (${gitBranch})...`);
        await conn.execChecked(
          `if ! command -v git >/dev/null 2>&1; then
             if command -v apt-get >/dev/null 2>&1; then apt-get update -y && apt-get install -y git;
             elif command -v dnf >/dev/null 2>&1; then dnf install -y git;
             elif command -v apk >/dev/null 2>&1; then apk add --no-cache git;
             else echo "git missing" >&2; exit 1; fi
           fi`,
          execOpts(120000),
        );
        const gitSyncCmd = `if [ -d ${shellQuote(deployDir + '/.git')} ]; then
             git -C ${shellQuote(deployDir)} fetch --all --prune &&
             git -C ${shellQuote(deployDir)} checkout ${shellQuote(gitBranch)} &&
             git -C ${shellQuote(deployDir)} pull --ff-only
           else
             mkdir -p ${shellQuote(path.posix.dirname(deployDir))} &&
             git clone --branch ${shellQuote(gitBranch)} ${shellQuote(gitRepo)} ${shellQuote(deployDir)}
           fi`;
        if (gitToken && gitRepo.startsWith('https://')) {
          const askPassPath = `/tmp/.fleet-git-askpass-${crypto.randomUUID()}.sh`;
          const askPassScript = [
            '#!/bin/sh',
            'case "$1" in',
            '  *Username*|*username*) printf "%s\\n" "x-access-token" ;;',
            `  *) printf "%s\\n" ${shellQuote(gitToken)} ;;`,
            'esac',
            '',
          ].join('\n');
          await conn.writeFile(askPassPath, askPassScript, {
            mode: 0o700,
            sudo: useSudo,
            sudoPassword: secrets.sudo_password,
          });
          try {
            await conn.execChecked(
              `GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=${shellQuote(askPassPath)} bash -c ${shellQuote(gitSyncCmd)}`,
              execOpts(300000),
            );
          } finally {
            await conn.exec(`rm -f ${shellQuote(askPassPath)}`).catch(() => undefined);
          }
        } else {
          await conn.execChecked(gitSyncCmd, execOpts(300000));
        }
        const verRes = await conn.execChecked(
          `cd ${shellQuote(deployDir)} && echo "VER=$(git describe --tags --always --dirty 2>/dev/null || git rev-parse --short HEAD)" && echo "REV=$(git rev-parse HEAD 2>/dev/null || true)"`,
          execOpts(15000),
        );
        for (const line of verRes.stdout.split('\n')) {
          if (line.startsWith('VER=')) version = line.slice(4).trim() || version;
          if (line.startsWith('REV=')) revision = line.slice(4).trim();
        }
        this.updateStep(jobId, node.id, steps, 'distribute', 'success', version);
      }

      // 4. Configure .env & directories
      this.updateStep(jobId, node.id, steps, 'configure', 'running');
      let existingEnv: Record<string, string> = {};
      try {
        const rawEnv = await conn.readFile(`${deployDir}/.env`, {
          sudo: useSudo,
          sudoPassword: secrets.sudo_password,
        });
        existingEnv = parseDotEnvMap(rawEnv);
      } catch {
        // Fresh deploy
      }

      const postgresPassword =
        existingEnv.POSTGRES_PASSWORD ||
        secrets.postgres_password ||
        generateRandomSecret(24, 'alnum');
      const runnerToken =
        existingEnv.ARTEX_RUNNER_TOKEN ||
        secrets.runner_token ||
        generateRandomSecret(32, 'hex');

      const deployLlmIds = Array.from(
        new Set(
          [...(params.llm_template_ids ?? []), ...(params.llm_template_id ? [params.llm_template_id] : [])].filter(
            (x): x is string => typeof x === 'string' && x.trim() !== '',
          ),
        ),
      );
      const tpl = deployLlmIds[0] ? this.db.getLLMTemplate(deployLlmIds[0]) : null;
      const envContent = renderArtexEnv({
        postgresPassword,
        runnerToken,
        bindAddr,
        artexPort,
        artexProxyPort: proxyPort,
        imageTag,
        version,
        revision,
        dockerSock: pre.docker_info.dockerSock,
        anthropicApiKey: tpl?.format === 'anthropic' ? tpl.api_key : undefined,
        openaiApiKey: tpl && tpl.format !== 'anthropic' ? tpl.api_key : undefined,
        llmProvider: tpl?.format,
        llmModel: tpl?.model,
        llmBaseUrl: tpl?.base_url,
      });

      await conn.execChecked(
        `mkdir -p ${shellQuote(deployDir + '/data/tasks')} ${shellQuote(deployDir + '/data/egress-audit')} ${shellQuote(deployDir + '/keys')} ${shellQuote(deployDir + '/skills')}`,
        execOpts(15000),
      );
      await conn.writeFile(`${deployDir}/.env`, envContent, {
        mode: 0o600,
        sudo: useSudo,
        sudoPassword: secrets.sudo_password,
      });

      this.db.updateNodeRuntime(node.id, {
        postgres_password: postgresPassword,
        runner_token: runnerToken,
        artex_version: version,
      });
      this.updateStep(jobId, node.id, steps, 'configure', 'success', '.env ready');

      // 5. Pull / Build & Start
      this.updateStep(jobId, node.id, steps, 'start', 'running');
      if (deployMode === 'image') {
        this.log(jobId, node.id, '[start] 拉取 4 个 ARTEX 镜像 + PostgreSQL...');
        await conn.execChecked(
          `cd ${shellQuote(deployDir)} && docker compose ${cArgs} pull && docker compose ${cArgs} --profile build-only pull`,
          execOpts(900000),
        );
      } else {
        this.log(jobId, node.id, '[start] 从源码构建 4 个 ARTEX 镜像...');
        await conn.execChecked(
          `cd ${shellQuote(deployDir)} && docker compose ${cArgs} build artex artex-runner && docker compose ${cArgs} --profile build-only build artex-worker artex-egress-proxy`,
          execOpts(1800000),
        );
      }

      this.log(jobId, node.id, '[start] 启动服务并等待 /api/health 就绪...');
      await conn.execChecked(`cd ${shellQuote(deployDir)} && docker compose ${cArgs} up -d`, execOpts(180000));

      const refreshedNode = this.db.getNode(node.id)!;
      const deadline = Date.now() + 120000;
      let healthy = false;
      while (Date.now() < deadline) {
        healthy = await this.artexClient.health(refreshedNode);
        if (healthy) break;
        await new Promise((r) => setTimeout(r, 2500));
      }

      if (!healthy) {
        const tail = await conn
          .exec(`cd ${shellQuote(deployDir)} && docker compose ${cArgs} logs --no-color --tail=60 artex`, execOpts(15000))
          .catch(() => ({ stdout: '', stderr: '', code: 1 }));
        throw new Error(`ARTEX 健康检查超时 (120s)。最近日志:\n${tail.stdout.slice(-1500)}`);
      }
      this.updateStep(jobId, node.id, steps, 'start', 'success', 'healthy');

      // 6. Setup Init
      this.updateStep(jobId, node.id, steps, 'setup_init', 'running');
      const authStat = await this.artexClient.authStatus(refreshedNode);
      if (!authStat.initialized) {
        let token: string | null = null;
        for (let attempt = 1; attempt <= 6; attempt++) {
          const logsRes = await conn.execChecked(
            `cd ${shellQuote(deployDir)} && docker compose ${cArgs} logs --no-color --tail=250 artex`,
            execOpts(20000),
          );
          token = extractSetupToken(logsRes.stdout + '\n' + logsRes.stderr);
          if (token) break;
          await new Promise((r) => setTimeout(r, 2000));
        }
        if (!token) {
          throw new Error('未能从 artex 容器日志中提取 Setup token');
        }
        const chosenPassword =
          params.password_mode === 'shared' && params.shared_artex_password
            ? params.shared_artex_password
            : secrets.artex_password && secrets.artex_password.length >= 12
              ? secrets.artex_password
              : generateArtexPassword();

        await this.artexClient.authInit(refreshedNode, token, chosenPassword);
        this.log(jobId, node.id, '[setup] 已自动消费 Setup token 并初始化管理员密码与 JWT');
        this.updateStep(jobId, node.id, steps, 'setup_init', 'success', 'initialized');
      } else {
        const candidatePw = secrets.artex_password ||
          (params.password_mode === 'shared' ? params.shared_artex_password : '');
        if (candidatePw) {
          try {
            await this.artexClient.authLogin(refreshedNode, candidatePw);
            this.log(jobId, node.id, '[setup] 实例已初始化，已使用保存的密码验证登录');
          } catch (loginErr) {
            this.log(
              jobId,
              node.id,
              `[warn] 实例已初始化但自动登录失败: ${loginErr instanceof Error ? loginErr.message : String(loginErr)}`,
            );
          }
        } else {
          this.db.updateNodeRuntime(node.id, { artex_initialized: true });
          this.log(jobId, node.id, '[setup] 实例已初始化（保留原有密码）');
        }
        this.updateStep(jobId, node.id, steps, 'setup_init', 'success', 'already initialized');
      }

      // 7. Post config (LLM + Skills)
      this.updateStep(jobId, node.id, steps, 'post_config', 'running');
      const postDetails: string[] = [];
      if (deployLlmIds.length > 0) {
        try {
          const latest = this.db.getNode(node.id)!;
          const existingProfiles = await this.artexClient.listLLMProfiles(latest);
          for (const tid of deployLlmIds) {
            const curTpl = this.db.getLLMTemplate(tid);
            if (!curTpl) continue;
            const matched = existingProfiles.find((p) => p.name === curTpl.name);
            await this.artexClient.saveLLMProfile(latest, curTpl, matched?.id);
            postDetails.push(`LLM:${curTpl.name}`);
            this.log(jobId, node.id, `[post] 已通过 API 下发 LLM 模板 "${curTpl.name}"`);
          }
        } catch (err) {
          this.log(
            jobId,
            node.id,
            `[warn] LLM API 下发跳过或失败（可在 LLM 模型中心重试）: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (params.sync_skills) {
        const localSkills = (params.skills_dir || this.config.defaultSkillsDir || '').trim();
        if (localSkills && fs.existsSync(localSkills)) {
          const count = await conn.uploadDirectory(localSkills, `${deployDir}/skills`, {
            sudo: useSudo,
            sudoPassword: secrets.sudo_password,
          });
          postDetails.push(`Skills:${count} files`);
          this.log(jobId, node.id, `[post] 已同步 ${count} 个 Skills 文件到 ${deployDir}/skills`);
        }
      }

      if (params.expose_nginx_random_path) {
        const { nginxPort, safeSuffix: suffix } = validateNginxOptions({
          suffix: params.nginx_path_prefix?.trim() || generateNginxRandomSuffix(14),
          nginxPort: params.nginx_port,
          artexPort,
        });
        const listenIPv6 = node.host.includes(':');
        const tmpNginx = `/tmp/.fleet-nginx-${crypto.randomUUID()}.sh`;
        await conn.writeFile(
          tmpNginx,
          renderNginxSetupScript({ suffix, artexPort, nginxPort, listenIPv6 }),
          { mode: 0o700 },
        );
        try {
          await conn.execChecked(`sh ${shellQuote(tmpNginx)}`, execOpts(180000));
        } finally {
          await conn.exec(`rm -f ${shellQuote(tmpNginx)}`).catch(() => undefined);
        }
        const hostForUrl = listenIPv6 && !node.host.startsWith('[') ? `[${node.host}]` : node.host;
        const publicUrl =
          nginxPort === 80
            ? `http://${hostForUrl}/${suffix}/`
            : `http://${hostForUrl}:${nginxPort}/${suffix}/`;
        this.db.updateNodeRuntime(node.id, { artex_url: publicUrl });
        postDetails.push(`Nginx:/${suffix}/`);
        this.log(jobId, node.id, `[post] Nginx 随机后缀公网映射已就绪: ${publicUrl}`);
        this.log(jobId, node.id, `[post] 登录用户名: ARTEX (管理员密码已加密存入 ArtexFleet Vault)`);
      }

      this.updateStep(
        jobId,
        node.id,
        steps,
        'post_config',
        'success',
        postDetails.length > 0 ? postDetails.join(', ') : 'none',
      );

      this.db.updateNodeRuntime(node.id, {
        status: 'running',
        artex_version: version,
        last_seen_at: nowIso(),
        last_error: '',
      });
      this.log(jobId, node.id, `==> 部署完成: ${node.name}`);
    } finally {
      conn.close();
    }
  }

  startPreflightJob(nodeIds: string[]): JobRecord {
    const nodes = this.resolveNodes(nodeIds);
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    return this.createAndLaunch(
      'preflight',
      { node_ids: nodeIds },
      nodes,
      () => singleStepTemplate('preflight', '环境探测'),
      6,
      async (jobId, node, steps) => {
        const secrets = this.db.getNodeSecrets(node.id)!;
        this.updateStep(jobId, node.id, steps, 'preflight', 'running');
        if (node.access_mode === 'direct' && !node.has_ssh_password && !node.has_ssh_private_key) {
          const targetUrl = await this.artexClient.resolveBaseUrl(node);
          const probe = await probeDirectArtexUrl(targetUrl, secrets.artex_password);
          this.db.updateNodeRuntime(node.id, {
            status: probe.ok ? 'running' : 'error',
            ...(probe.version ? { artex_version: probe.version } : {}),
            artex_initialized: probe.initialized,
            last_seen_at: nowIso(),
            last_error: probe.ok ? '' : probe.error,
          });
          this.log(
            jobId,
            node.id,
            `[direct-probe] url=${probe.normalized_url || targetUrl} ok=${probe.ok} auth_ok=${probe.auth_ok} version=${probe.version || '-'} tasks=${probe.tasks_count}${probe.error ? ` err=${probe.error}` : ''}`,
          );
          if (!probe.ok) {
            throw new Error(probe.error || '直连 ARTEX 节点探测失败');
          }
          this.updateStep(jobId, node.id, steps, 'preflight', 'success', `direct · ${probe.version || 'ok'}`);
          return;
        }
        const conn = await SSHConnection.connect(node, secrets);
        try {
          const res = await runPreflight(conn, node, secrets);
          let initialized = node.artex_initialized;
          if (res.derived_status === 'running') {
            try {
              const st = await this.artexClient.authStatus(node);
              initialized = st.initialized;
            } catch {
              // ignore if health not ready
            }
          }
          this.db.updateNodeRuntime(node.id, {
            os_info: res.os_info,
            docker_info: res.docker_info,
            status: res.derived_status,
            ...(res.artex_version ? { artex_version: res.artex_version } : {}),
            artex_initialized: initialized,
            last_seen_at: nowIso(),
            last_error: '',
          });
          this.log(jobId, node.id, res.raw_output);
          this.updateStep(
            jobId,
            node.id,
            steps,
            'preflight',
            'success',
            `${res.os_info.id} · ${res.derived_status}`,
          );
        } finally {
          conn.close();
        }
      },
    );
  }

  startLifecycleJob(
    kind: 'start' | 'stop' | 'restart' | 'upgrade' | 'uninstall',
    nodeIds: string[],
    opts: { image_tag?: string; remove_volumes?: boolean; remove_files?: boolean } = {},
  ): JobRecord {
    const nodes = this.resolveNodes(nodeIds);
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    const labels: Record<typeof kind, string> = {
      start: '启动 ARTEX 服务',
      stop: '停止 ARTEX 服务',
      restart: '重启 ARTEX 服务',
      upgrade: '滚动升级 ARTEX',
      uninstall: '卸载 ARTEX 实例',
    };

    return this.createAndLaunch(
      kind,
      { node_ids: nodeIds, ...opts },
      nodes,
      () => singleStepTemplate(kind, labels[kind]),
      4,
      async (jobId, node, steps) => {
        const secrets = this.db.getNodeSecrets(node.id)!;
        const useSudo = Boolean(node.use_sudo && node.ssh_user !== 'root');
        const deployDir = node.deploy_dir || '/opt/artex';

        this.updateStep(jobId, node.id, steps, kind, 'running');
        const conn = await SSHConnection.connect(node, secrets);
        const execOpts = (timeoutMs = 300000) => ({
          sudo: useSudo,
          sudoPassword: secrets.sudo_password,
          timeoutMs,
          onStdout: (c: string) => this.log(jobId, node.id, c),
          onStderr: (c: string) => this.log(jobId, node.id, c),
        });

        try {
          const pre = await runPreflight(conn, node, secrets);
          const cArgs = composeArgs((pre.os_info.selinux || '').toLowerCase() === 'enforcing');

          if (kind === 'start' || kind === 'restart') {
            const sub = kind === 'start' ? 'up -d' : 'restart';
            await conn.execChecked(`cd ${shellQuote(deployDir)} && docker compose ${cArgs} ${sub}`, execOpts());
            const deadline = Date.now() + 90000;
            let ok = false;
            while (Date.now() < deadline) {
              ok = await this.artexClient.health(node);
              if (ok) break;
              await new Promise((r) => setTimeout(r, 2000));
            }
            if (!ok) throw new Error('服务启动后健康检查超时');
            this.db.updateNodeRuntime(node.id, { status: 'running', last_seen_at: nowIso(), last_error: '' });
          } else if (kind === 'stop') {
            this.tunnels.closeTunnel(node.id);
            await conn.execChecked(`cd ${shellQuote(deployDir)} && docker compose ${cArgs} stop`, execOpts());
            this.db.updateNodeRuntime(node.id, { status: 'stopped', last_seen_at: nowIso(), last_error: '' });
          } else if (kind === 'upgrade') {
            let newVer = node.artex_version;
            if (node.deploy_mode === 'source') {
              await conn.execChecked(`cd ${shellQuote(deployDir)} && git pull --ff-only`, execOpts());
              const verRes = await conn.execChecked(
                `cd ${shellQuote(deployDir)} && echo "VER=$(git describe --tags --always --dirty 2>/dev/null || git rev-parse --short HEAD)" && echo "REV=$(git rev-parse HEAD 2>/dev/null || true)"`,
                execOpts(15000),
              );
              let rev = '';
              for (const line of verRes.stdout.split('\n')) {
                if (line.startsWith('VER=')) newVer = line.slice(4).trim() || newVer;
                if (line.startsWith('REV=')) rev = line.slice(4).trim();
              }
              await conn.execChecked(
                `cd ${shellQuote(deployDir)} && sed -i "s|^ARTEX_VERSION=.*|ARTEX_VERSION=${newVer}|" .env && sed -i "s|^ARTEX_REVISION=.*|ARTEX_REVISION=${rev}|" .env`,
                execOpts(15000),
              );
              await conn.execChecked(
                `cd ${shellQuote(deployDir)} && docker compose ${cArgs} build artex artex-runner && docker compose ${cArgs} --profile build-only build artex-worker artex-egress-proxy && docker compose ${cArgs} up -d`,
                execOpts(1800000),
              );
            } else {
              if (opts.image_tag) {
                const safeTag = opts.image_tag.trim();
                newVer = safeTag;
                await conn.execChecked(
                  `cd ${shellQuote(deployDir)} && sed -i "s|^ARTEX_IMAGE_TAG=.*|ARTEX_IMAGE_TAG=${safeTag}|" .env && sed -i "s|^ARTEX_VERSION=.*|ARTEX_VERSION=${safeTag}|" .env`,
                  execOpts(15000),
                );
              }
              await conn.execChecked(
                `cd ${shellQuote(deployDir)} && docker compose ${cArgs} pull && docker compose ${cArgs} --profile build-only pull && docker compose ${cArgs} up -d`,
                execOpts(900000),
              );
            }
            const deadline = Date.now() + 90000;
            let ok = false;
            while (Date.now() < deadline) {
              ok = await this.artexClient.health(node);
              if (ok) break;
              await new Promise((r) => setTimeout(r, 2000));
            }
            if (!ok) throw new Error('升级后健康检查超时');
            this.db.updateNodeRuntime(node.id, {
              status: 'running',
              artex_version: newVer,
              last_seen_at: nowIso(),
              last_error: '',
            });
          } else if (kind === 'uninstall') {
            this.tunnels.closeTunnel(node.id);
            const vFlag = opts.remove_volumes ? '-v' : '';
            await conn.execChecked(
              `if [ -f ${shellQuote(deployDir + '/docker-compose.yml')} ]; then cd ${shellQuote(deployDir)} && docker compose ${cArgs} down ${vFlag}; fi`,
              execOpts(180000),
            );
            if (opts.remove_files) {
              await conn.execChecked(`rm -rf ${shellQuote(deployDir)}`, execOpts(60000));
            }
            this.db.updateNodeRuntime(node.id, {
              status: 'online',
              artex_initialized: false,
              last_seen_at: nowIso(),
              last_error: '',
            });
          }

          this.updateStep(jobId, node.id, steps, kind, 'success', 'done');
        } finally {
          conn.close();
        }
      },
    );
  }

  startLLMSyncJob(nodeIds: string[], templateIds: string | string[]): JobRecord {
    const nodes = this.resolveNodes(nodeIds);
    const ids = Array.from(
      new Set((Array.isArray(templateIds) ? templateIds : [templateIds]).map((s) => s.trim()).filter(Boolean)),
    );
    const tpls = ids
      .map((id) => this.db.getLLMTemplate(id))
      .filter((t): t is NonNullable<typeof t> => Boolean(t));
    if (tpls.length === 0) throw new Error('请至少选择一个有效的 LLM 模板');
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    const namesSummary = tpls.map((t) => t.name).join(', ');
    this.db.addLog({
      level: 'info',
      category: 'llm',
      title: `发起 LLM 配置同步 (${nodes.length} 台节点)`,
      detail: namesSummary,
    });
    return this.createAndLaunch(
      'sync_llm',
      { node_ids: nodeIds, template_ids: tpls.map((t) => t.id), template_names: namesSummary },
      nodes,
      () => singleStepTemplate('sync_llm', `下发 LLM (${tpls.length} 套)`),
      5,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'sync_llm', 'running');
        const profiles = await this.artexClient.listLLMProfiles(node);
        let ok = 0;
        for (const tpl of tpls) {
          const existing = profiles.find((p) => p.name === tpl.name);
          await this.artexClient.saveLLMProfile(node, tpl, existing?.id);
          ok++;
          this.log(
            jobId,
            node.id,
            `[sync_llm] 已${existing ? '更新' : '创建'} LLM Profile "${tpl.name}" (model=${tpl.model})`,
          );
        }
        this.updateStep(jobId, node.id, steps, 'sync_llm', 'success', `${ok} synced`);
      },
    );
  }

  startSkillsSyncJob(nodeIds: string[], localSkillsDir: string): JobRecord {
    const dir = (localSkillsDir || this.config.defaultSkillsDir || '').trim();
    if (!dir || !fs.existsSync(dir)) {
      throw new Error(`本地 Skills 目录不存在: ${dir || '(未指定)'}`);
    }
    const nodes = this.resolveNodes(nodeIds);
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    return this.createAndLaunch(
      'sync_skills',
      { node_ids: nodeIds, skills_dir: dir },
      nodes,
      () => singleStepTemplate('sync_skills', 'SFTP 同步 Skills'),
      4,
      async (jobId, node, steps) => {
        const secrets = this.db.getNodeSecrets(node.id)!;
        const useSudo = Boolean(node.use_sudo && node.ssh_user !== 'root');
        const targetDir = `${node.deploy_dir || '/opt/artex'}/skills`;
        this.updateStep(jobId, node.id, steps, 'sync_skills', 'running');
        const conn = await SSHConnection.connect(node, secrets);
        try {
          const count = await conn.uploadDirectory(dir, targetDir, {
            sudo: useSudo,
            sudoPassword: secrets.sudo_password,
            onFile: (rel) => this.log(jobId, node.id, `  -> ${rel}`),
          });
          this.log(jobId, node.id, `[sync_skills] 共同步 ${count} 个文件到 ${targetDir}`);
          this.updateStep(jobId, node.id, steps, 'sync_skills', 'success', `${count} files`);
        } finally {
          conn.close();
        }
      },
    );
  }

  startBackupJob(nodeIds: string[]): JobRecord {
    const nodes = this.resolveNodes(nodeIds);
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    return this.createAndLaunch(
      'backup',
      { node_ids: nodeIds },
      nodes,
      () => singleStepTemplate('backup', '备份 DB + data + keys'),
      3,
      async (jobId, node, steps) => {
        const secrets = this.db.getNodeSecrets(node.id)!;
        const useSudo = Boolean(node.use_sudo && node.ssh_user !== 'root');
        const deployDir = node.deploy_dir || '/opt/artex';

        this.updateStep(jobId, node.id, steps, 'backup', 'running');
        const conn = await SSHConnection.connect(node, secrets);
        const execOpts = (timeoutMs = 300000) => ({
          sudo: useSudo,
          sudoPassword: secrets.sudo_password,
          timeoutMs,
          onStdout: (c: string) => this.log(jobId, node.id, c),
          onStderr: (c: string) => this.log(jobId, node.id, c),
        });

        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const safeName = node.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        const fileName = `artex-backup-${safeName}-${stamp}.tar.gz`;
        const remoteStage = `/tmp/.fleet-bkp-${crypto.randomUUID()}`;
        const remoteArchive = `/tmp/${fileName}`;
        const localDir = path.join(this.config.backupsDir, node.id);
        const localArchive = path.join(localDir, fileName);

        try {
          const pre = await runPreflight(conn, node, secrets);
          const cArgs = composeArgs((pre.os_info.selinux || '').toLowerCase() === 'enforcing');

          this.log(jobId, node.id, '[backup] 导出 PostgreSQL 数据库...');
          await conn.execChecked(
            `mkdir -p ${shellQuote(remoteStage)} && cd ${shellQuote(deployDir)} && \
             set -a && [ -f .env ] && . ./.env; set +a && \
             docker compose ${cArgs} exec -T postgres pg_dump -U "\${POSTGRES_USER:-artex}" "\${POSTGRES_DB:-artex}" > ${shellQuote(remoteStage + '/postgres.sql')}`,
            execOpts(300000),
          );

          this.log(jobId, node.id, '[backup] 打包 postgres.sql + keys/ + data/ + skills/ + .env...');
          await conn.execChecked(
            renderBackupArchiveCommand(deployDir, remoteStage, remoteArchive),
            execOpts(300000),
          );

          const listRes = await conn.execChecked(`tar -tzf ${shellQuote(remoteArchive)}`, execOpts(30000));
          const includesKeys = listRes.stdout.includes('keys/secret.key');
          this.log(jobId, node.id, `[backup] 拉取备份包到本地 (keys/secret.key=${includesKeys})...`);

          await conn.downloadFile(remoteArchive, localArchive);
          const stat = fs.statSync(localArchive);
          const sha256 = await sha256File(localArchive);

          this.db.addBackup({
            node_id: node.id,
            node_name: node.name,
            file_path: localArchive,
            file_name: fileName,
            size_bytes: stat.size,
            sha256,
            includes_keys: includesKeys,
          });

          this.log(jobId, node.id, `[backup] 完成: ${fileName} (${stat.size} bytes, sha256=${sha256.slice(0, 12)})`);
          this.updateStep(jobId, node.id, steps, 'backup', 'success', `${Math.round(stat.size / 1024)} KB`);
        } finally {
          await conn.exec(`rm -rf ${shellQuote(remoteStage)} ${shellQuote(remoteArchive)}`, {
            sudo: useSudo,
            sudoPassword: secrets.sudo_password,
          }).catch(() => undefined);
          conn.close();
        }
      },
    );
  }

  private async syncSnapshot(node: NodePublic) {
    const request = Symbol();
    this.pendingSnapshots.set(node.id, request);
    try {
      const snap = await this.artexClient.fetchClusterSnapshot(node);
      if (this.pendingSnapshots.get(node.id) === request) {
        this.db.upsertSnapshot({ ...snap, node_id: node.id, synced_at: nowIso(), sync_error: '' });
        this.evaluateTaskStatusTransitions(node, snap.tasks);
      }
      return snap;
    } catch (err) {
      if (this.pendingSnapshots.get(node.id) === request) {
        const prev = this.db.listSnapshots().find((s) => s.node_id === node.id);
        this.db.upsertSnapshot({
          node_id: node.id,
          synced_at: nowIso(),
          stats: prev?.stats ?? {},
          tasks: prev?.tasks ?? [],
          findings: prev?.findings ?? [],
          finding_stats: prev?.finding_stats ?? {},
          pending_intercepts: [],
          token_usage: prev?.token_usage ?? {},
          llm_pool: prev?.llm_pool ?? {},
          sync_error: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    } finally {
      if (this.pendingSnapshots.get(node.id) === request) this.pendingSnapshots.delete(node.id);
    }
  }

  startClusterSyncJob(nodeIds?: string[]): JobRecord {
    const allNodes = nodeIds && nodeIds.length > 0 ? this.resolveNodes(nodeIds) : this.db.listNodes();
    const nodes = allNodes.filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);
    if (nodes.length === 0) throw new Error('没有已部署或已初始化的可同步节点');

    return this.createAndLaunch(
      'sync_cluster',
      { node_ids: nodes.map((n) => n.id) },
      nodes,
      () => singleStepTemplate('sync_cluster', '采集节点任务、漏洞、审批与 Token 数据'),
      5,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'sync_cluster', 'running');
        const snap = await this.syncSnapshot(node);
        this.log(
          jobId,
          node.id,
          `[sync_cluster] 同步成功: ${snap.tasks.length} 个任务, ${snap.findings.length} 条 Findings, ${snap.pending_intercepts.length} 条待审批`,
        );
        this.updateStep(
          jobId,
          node.id,
          steps,
          'sync_cluster',
          'success',
          `${snap.tasks.length} tasks / ${snap.findings.length} findings`,
        );
      },
    );
  }

  async syncClusterQuiet(nodeIds?: string[]): Promise<void> {
    const allNodes = nodeIds && nodeIds.length > 0 ? this.resolveNodes(nodeIds) : this.db.listNodes();
    const nodes = allNodes.filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);
    if (nodes.length === 0) return;

    await runWithConcurrency(nodes, 4, async (node) => {
      await this.syncSnapshot(node).catch(() => undefined);
    });
  }

  private readStoredAttachmentFiles(attachmentIds: string[]): Array<{ name: string; buffer: Buffer; mimeType: string }> {
    const records = this.db.listAttachmentsByIds(attachmentIds);
    const baseDir = path.resolve(this.config.attachmentsDir);
    const out: Array<{ name: string; buffer: Buffer; mimeType: string }> = [];
    for (const rec of records) {
      const resolved = path.resolve(rec.stored_path);
      if (!resolved.startsWith(baseDir + path.sep) || !fs.existsSync(resolved)) continue;
      out.push({
        name: rec.original_name,
        buffer: fs.readFileSync(resolved),
        mimeType: rec.mime_type || 'application/octet-stream',
      });
    }
    return out;
  }

  startBatchDispatchJob(params: BatchDispatchParams): JobRecord {
    const rawGroups = normalizeDispatchGroups(params);
    const hydratedGroups = rawGroups.map((g) => {
      const tpl = g.template_id ? this.db.getTaskTemplate(g.template_id) : null;
      const tplAttIds = tpl?.attachments.map((a) => a.id) ?? [];
      const mergedAttIds = Array.from(new Set([...tplAttIds, ...(g.attachment_ids ?? [])]));
      const hintIds = (tpl?.linked_task_hint || '')
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const sourceTaskIds =
        g.source_task_ids && g.source_task_ids.length > 0 ? g.source_task_ids : hintIds;

      return {
        ...g,
        template_name: g.template_name || tpl?.name,
        label: g.label || tpl?.name || g.label,
        name_template: g.name_template || tpl?.name_template || '{target}',
        category: g.category !== undefined ? g.category : tpl?.category || '',
        description_template: g.description_template || tpl?.description || 'Assess target {target}',
        goal_template: g.goal_template || tpl?.goal || '',
        intercept_rules: g.intercept_rules ?? tpl?.intercept_rules ?? [],
        credentials: g.credentials ?? tpl?.credentials ?? [],
        source_task_ids: sourceTaskIds,
        attachment_ids: mergedAttIds,
        llm_template_ids:
          g.llm_template_ids && g.llm_template_ids.length > 0
            ? g.llm_template_ids
            : tpl?.llm_template_ids ?? [],
        scope_mode: g.scope_mode || tpl?.scope_mode || 'auto',
        timeout_seconds: g.timeout_seconds ?? tpl?.timeout_seconds ?? 0,
        plan_heartbeat_seconds: normalizeHeartbeatSeconds(
          g.plan_heartbeat_seconds ?? tpl?.plan_heartbeat_seconds,
        ),
        target_gate: normalizeTargetGatePair(
          g.target_gate_mode ?? tpl?.target_gate_mode,
          g.target_gate ?? tpl?.target_gate,
        ).target_gate,
        target_gate_mode: normalizeTargetGatePair(
          g.target_gate_mode ?? tpl?.target_gate_mode,
          g.target_gate ?? tpl?.target_gate,
        ).target_gate_mode,
        seed_first_intent: g.seed_first_intent ?? tpl?.seed_first_intent ?? false,
        llm_rotate: g.llm_rotate ?? tpl?.llm_rotate ?? false,
        coverage_enabled: g.coverage_enabled ?? tpl?.coverage_enabled ?? true,
      };
    });

    const activeCounts: Record<string, number> = {};
    for (const snap of this.db.listSnapshots()) {
      activeCounts[snap.node_id] = snap.tasks.filter((t) =>
        ['running', 'queued'].includes(String(t.status || '').toLowerCase()),
      ).length;
    }

    const plan = buildMultiGroupDispatchPlan(hydratedGroups, this.db.listNodes(), activeCounts);
    if (plan.totalTargets === 0) throw new Error('请至少在一个分发组中输入有效渗透目标');
    if (plan.assignments.length === 0) {
      throw new Error('没有符合条件的目标节点可执行分发');
    }

    const byNode = new Map<string, typeof plan.assignments>();
    for (const a of plan.assignments) {
      const arr = byNode.get(a.node.id) || [];
      arr.push(a);
      byNode.set(a.node.id, arr);
    }
    const targetNodes = this.resolveNodes(plan.involvedNodeIds);
    this.db.addLog({
      level: 'info',
      category: 'dispatch',
      title: `发起批量任务分发 (${hydratedGroups.length} 组 / ${plan.assignments.length} 个目标)`,
      detail: `涉及节点: ${targetNodes.map((n) => n.name).join(', ')}`,
    });

    return this.createAndLaunch(
      'dispatch',
      {
        groups_count: hydratedGroups.length,
        total_targets: plan.assignments.length,
        overlap_nodes: plan.overlapNodes.length,
      },
      targetNodes,
      () => singleStepTemplate('dispatch', '下发渗透任务与 Scope'),
      5,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'dispatch', 'running');
        const list = byNode.get(node.id) || [];
        let okCount = 0;
        let failCount = 0;

        const categoryCache = new Map<string, number | null>();
        const groupAttachmentCache = new Map<number, string>();
        const groupProfiles = new Map<number, Promise<number[]>>();

        for (const item of list) {
          const grp = item.group;
          const t = item.target;

          if (!groupAttachmentCache.has(item.groupIndex)) {
            let block = '';
            const attIds = grp.attachment_ids ?? [];
            if (attIds.length > 0) {
              const files = this.readStoredAttachmentFiles(attIds);
              if (files.length > 0) {
                try {
                  const uploaded = await this.artexClient.uploadChatFiles(
                    node,
                    'staging',
                    `fleet-${jobId.slice(0, 8)}-g${item.groupIndex}`,
                    files,
                  );
                  block = formatAttachmentsDescriptionBlock(uploaded);
                  this.log(
                    jobId,
                    node.id,
                    `[attach] 分组「${item.groupLabel}」已同步 ${uploaded.length} 个附件至节点 staging`,
                  );
                } catch (attErr) {
                  this.log(
                    jobId,
                    node.id,
                    `[warn] 分组「${item.groupLabel}」附件上传失败: ${attErr instanceof Error ? attErr.message : String(attErr)}`,
                  );
                }
              }
            }
            groupAttachmentCache.set(item.groupIndex, block);
          }

          let categoryId: number | null = null;
          const catName = (grp.category || '').trim();
          if (catName) {
            if (categoryCache.has(catName)) {
              categoryId = categoryCache.get(catName) ?? null;
            } else {
              try {
                categoryId = await this.artexClient.ensureTaskCategoryId(node, catName);
              } catch (catErr) {
                this.log(
                  jobId,
                  node.id,
                  `[warn] 同步分类 "${catName}" 失败: ${catErr instanceof Error ? catErr.message : String(catErr)}`,
                );
                categoryId = null;
              }
              categoryCache.set(catName, categoryId);
            }
          }

          const fill = (tpl: string) => tpl.replace(/\{target\}/g, t.target);
          const taskName = t.name || (grp.name_template ? fill(grp.name_template) : t.target);
          const attachmentBlock = groupAttachmentCache.get(item.groupIndex) || '';
          const description = fill(grp.description_template || 'Assess target {target}') + attachmentBlock;
          const goal =
            t.goal ||
            fill(
              grp.goal_template ||
                'Perform thorough authorized security assessment on {target} and collect verified evidence.',
            );

          const body: Record<string, unknown> = {
            name: taskName,
            description,
            goal,
          };
          if (categoryId !== null) body.category_id = categoryId;
          applyNativeTaskOptions(body, grp);
          if (grp.intercept_rules && grp.intercept_rules.length > 0) {
            body.intercept_rules = grp.intercept_rules.filter((r) => r.pattern && r.pattern.trim() !== '');
          }
          if (grp.credentials && grp.credentials.length > 0) {
            body.credentials = grp.credentials.filter((c) => c.domain.trim() && c.username.trim());
          }
          if (grp.source_task_ids && grp.source_task_ids.length > 0) {
            body.source_task_ids = grp.source_task_ids;
          }
          try {
            let profiles = groupProfiles.get(item.groupIndex);
            if (!profiles) {
              profiles = this.resolveRemoteLlmProfileIds(
                node,
                grp.llm_template_ids ?? [],
                grp.auto_sync_missing_llm !== false,
                (msg) => this.log(jobId, node.id, `[llm] ${msg}`),
              );
              groupProfiles.set(item.groupIndex, profiles);
            }
            const ids = await profiles;
            if (ids.length) body.llm_profile_ids = ids;
            const created = await this.artexClient.createTask(node, body);
            const remoteId = String(created.id ?? '');
            const scope = inferTaskScope(t.target, grp.scope_mode || 'auto');
            if (remoteId && scope) {
              await this.artexClient
                .addTaskScope(node, remoteId, scope.kind, scope.value, 'ArtexFleet batch dispatch')
                .catch((scopeErr) => {
                  this.log(
                    jobId,
                    node.id,
                    `[warn] 任务 #${remoteId} (${t.target}) 添加 Scope (${scope.kind}:${scope.value}) 失败: ${scopeErr instanceof Error ? scopeErr.message : String(scopeErr)}`,
                  );
                });
            }
            this.db.addDispatchRecord({
              job_id: jobId,
              node_id: node.id,
              node_name: node.name,
              target: t.target,
              remote_task_id: remoteId,
              status: 'success',
              error: '',
              group_label: item.groupLabel,
              template_name: grp.template_name || '',
            });
            okCount++;
            this.log(
              jobId,
              node.id,
              `[dispatch] [${item.groupLabel}] 已创建任务 #${remoteId || '?'} -> ${t.target}${scope ? ` (scope=${scope.kind}:${scope.value})` : ''}`,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.db.addDispatchRecord({
              job_id: jobId,
              node_id: node.id,
              node_name: node.name,
              target: t.target,
              remote_task_id: '',
              status: 'failed',
              error: msg,
              group_label: item.groupLabel,
              template_name: grp.template_name || '',
            });
            failCount++;
            this.log(jobId, node.id, `[dispatch] [${item.groupLabel}] 目标 ${t.target} 下发失败: ${msg}`);
          }
        }

        if (failCount > 0 && okCount === 0) {
          throw new Error(`${failCount} 个目标全部下发失败`);
        }
        this.updateStep(jobId, node.id, steps, 'dispatch', 'success', `${okCount} ok / ${failCount} fail`);
        void this.syncClusterQuiet([node.id]);
      },
    );
  }

  startTaskTemplateSyncJob(nodeIds: string[], templateIds: string[]): JobRecord {
    const allNodes = nodeIds.length > 0 ? this.resolveNodes(nodeIds) : this.db.listNodes();
    const nodes = allNodes.filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);
    if (nodes.length === 0) throw new Error('没有已就绪的目标节点可同步模板');

    const templates =
      templateIds.length > 0
        ? templateIds.map((id) => this.db.getTaskTemplate(id)).filter((t): t is NonNullable<typeof t> => Boolean(t))
        : this.db.listTaskTemplates();
    if (templates.length === 0) throw new Error('没有可同步的任务模板');
    this.db.addLog({
      level: 'info',
      category: 'template',
      title: `同步 ${templates.length} 个任务模板至 ${nodes.length} 台节点`,
      detail: templates.map((t) => t.name).join(', '),
    });

    return this.createAndLaunch(
      'sync_task_templates',
      { node_ids: nodes.map((n) => n.id), template_ids: templates.map((t) => t.id) },
      nodes,
      () => singleStepTemplate('sync_task_templates', '同步任务模板到远端 ARTEX'),
      4,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'sync_task_templates', 'running');
        const remoteList = await this.artexClient.listRemoteTaskTemplates(node);
        const byName = new Map(remoteList.map((r) => [r.name.trim().toLowerCase(), r]));
        let synced = 0;

        for (const tpl of templates) {
          let categoryId: number | null = null;
          if (tpl.category.trim()) {
            try {
              categoryId = await this.artexClient.ensureTaskCategoryId(node, tpl.category);
            } catch {
              categoryId = null;
            }
          }
          const existing = byName.get(tpl.name.trim().toLowerCase());
          await this.artexClient.saveRemoteTaskTemplate(
            node,
            {
              name: tpl.name,
              description: tpl.description || `Assess target {target}`,
              goal: tpl.goal,
              category_id: categoryId,
              intercept_rules: tpl.intercept_rules.filter((r) => r.pattern && r.pattern.trim() !== ''),
            },
            existing?.id,
          );
          synced++;
          this.log(
            jobId,
            node.id,
            `[sync_task_templates] ${existing ? '更新' : '创建'}远端模板「${tpl.name}」成功`,
          );
        }

        this.updateStep(jobId, node.id, steps, 'sync_task_templates', 'success', `${synced} templates`);
      },
    );
  }

  async collectSessionIndex(nodeIds?: string[]): Promise<{
    collected: number;
    errors: Array<{ node_id: string; node_name: string; error: string }>;
    sessions: SessionIndexRecord[];
  }> {
    const allNodes = nodeIds && nodeIds.length > 0 ? this.resolveNodes(nodeIds) : this.db.listNodes();
    const nodes = allNodes.filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);
    const errors: Array<{ node_id: string; node_name: string; error: string }> = [];
    let collected = 0;

    const suspended = new Set<string>();
    this.sessionReads.add(suspended);
    await runWithConcurrency(nodes, 4, async (node) => {
      try {
        const [tasks, pendingList] = await Promise.all([
          this.artexClient.listTasks(node),
          this.artexClient.listPendingIntercepts(node).catch(() => []),
        ]);
        const pendingByTask = new Set<string>();
        for (const p of pendingList) {
          if (p.task_id !== undefined && p.task_id !== null) {
            pendingByTask.add(String(p.task_id));
          }
        }

        const sortedTasks = [...tasks].sort((a, b) => {
          const ar = String(a.status || '').toLowerCase() === 'running' ? 1 : 0;
          const br = String(b.status || '').toLowerCase() === 'running' ? 1 : 0;
          if (ar !== br) return br - ar;
          return String(b.created_at || b.id || '').localeCompare(String(a.created_at || a.id || ''));
        });

        const subset = sortedTasks.slice(0, 25);
        await runWithConcurrency(subset, 3, async (task) => {
          const taskId = String(task.id ?? '');
          if (!taskId) return;
          const [mainRes, intentsRes, tokRes, latestHistRes, nodesRes] = await Promise.allSettled([
            this.artexClient.listMainSessions(node, taskId),
            this.artexClient.listTaskIntents(node, taskId, 0, 100),
            this.artexClient.getTaskTokenStats(node, taskId),
            this.artexClient.getActivityHistory(node, taskId, 'main', 0, 120),
            this.artexClient.listExplorationNodes(node, taskId, 1, 15),
          ]);

          const mainSessions = mainRes.status === 'fulfilled' ? mainRes.value : { sessions: [], current: 0 };
          const intents = intentsRes.status === 'fulfilled' ? intentsRes.value.items : [];
          const activeWorkers = intents.filter((it) =>
            ['running', 'active', 'claimed', 'open'].includes(String(it.state || it.status || '').toLowerCase()),
          ).length;
          const failedWorkers = intents.filter((it) =>
            ['failed', 'error', 'blocked', 'exhausted'].includes(String(it.state || it.status || '').toLowerCase()),
          ).length;

          const tokTotal =
            tokRes.status === 'fulfilled'
              ? ((tokRes.value.total as Record<string, unknown> | undefined) ?? tokRes.value)
              : {};

          const histItems = latestHistRes.status === 'fulfilled' ? latestHistRes.value.items : [];
          const latestItem = histItems.length > 0 ? histItems[histItems.length - 1] : null;

          // Incrementally archive recent main-agent items & hydrate lazy text/result details for outcomes & Key pool
          const histSeqs = histItems.map((a) => Number(a.seq || 0));
          const existingMap = this.db.getArchivedDetailsMap(node.id, taskId, histSeqs);
          const hydrated = await hydrateLazyActivityDetails(
            this.artexClient,
            node,
            taskId,
            histItems,
            existingMap,
            { maxText: 24, maxToolResult: 12 },
          );
          const toUpsert = histItems.filter((a) => {
            const seq = Number(a.seq || 0);
            if (!Number.isSafeInteger(seq) || seq <= 0) return false;
            if (!existingMap.has(seq)) return true;
            return (existingMap.get(seq) || '') === '' && (hydrated.get(seq) || '') !== '';
          });
          if (toUpsert.length > 0) {
            const collectedTs = nowIso();
            this.db.upsertArchivedActivities(
              toUpsert.map((a) => {
                const seq = Number(a.seq || 0);
                const segNum = Number(a.main_seg ?? 0);
                const segKey = `main:${segNum}`;
                return {
                  node_id: node.id,
                  task_id: taskId,
                  seq,
                  node_name: node.name,
                  session_key: segKey,
                  intent_id: a.intent_id !== undefined && a.intent_id !== null ? String(a.intent_id) : '',
                  worker: String(a.worker || 'mainagent'),
                  main_seg: segNum,
                  ts: String(a.ts || ''),
                  kind: String(a.kind || ''),
                  tool: String(a.tool || ''),
                  is_error: Boolean(a.is_error),
                  summary: String(a.summary || ''),
                  detail: hydrated.get(seq) || String(a.detail || ''),
                  input_tokens: Number(a.input_tokens || 0),
                  output_tokens: Number(a.output_tokens || 0),
                  cache_read_tokens: Number(a.cache_read_tokens || 0),
                  cache_write_tokens: Number(a.cache_write_tokens || 0),
                  raw_json: JSON.stringify(a),
                  archived_at: collectedTs,
                };
              }),
            );
          }

          const milestones = nodesRes.status === 'fulfilled' ? nodesRes.value : [];
          const archivedCount = this.db.countArchivedActivities(node.id, taskId);
          if (suspended.has(`${node.id}:${taskId}`)) return;
          const lastMessage = [...histItems].reverse().find((item) =>
            ['text', 'result', 'user'].includes(String(item.kind)) &&
            (!item.worker || item.worker === 'mainagent') &&
            Number(item.main_seg ?? 0) === Number(mainSessions.current),
          );
          const text = lastMessage && lastMessage.kind !== 'user' && lastMessage.role !== 'user'
            ? String(hydrated.get(Number(lastMessage.seq)) || lastMessage.detail || lastMessage.summary || '').trim()
            : '';
          const busy = typeof task.in_flight === 'number'
            ? task.in_flight > 0
            : intentsRes.status !== 'fulfilled' || intents.some((item) =>
              ['running', 'active', 'claimed'].includes(String(item.state || item.status || '').toLowerCase()),
            );
          this.db.upsertSessionIndex({
            ...taskTiming(task),
            needs_human_decision: !busy && ['running', 'paused'].includes(String(task.status).toLowerCase()) &&
              /[？?]$|封版|收口|是否继续/u.test(text),
            node_id: node.id,
            task_id: taskId,
            node_name: node.name,
            task_name: String(task.name || task.description || `Task #${taskId}`),
            task_status: String(task.status || ''),
            goal_preview: String(task.goal || '').slice(0, 200),
            main_session_count: mainSessions.sessions.length || 1,
            current_main_seg: Number(mainSessions.current || 0),
            worker_count: intents.length,
            active_worker_count: activeWorkers,
            failed_worker_count: failedWorkers,
            input_tokens: Number(tokTotal.input_tokens || 0),
            output_tokens: Number(tokTotal.output_tokens || 0),
            cache_read_tokens: Number(tokTotal.cache_read_tokens || 0),
            cache_write_tokens: Number(tokTotal.cache_write_tokens || 0),
            last_activity_seq: Number(latestItem?.seq || 0),
            last_activity_ts: String(latestItem?.ts || task.updated_at || task.created_at || ''),
            last_activity_summary: String(latestItem?.summary || '').slice(0, 220),
            last_worker: String(latestItem?.worker || ''),
            has_pending_intercept: pendingByTask.has(taskId),
            archived_count: archivedCount,
            milestones,
            collected_at: nowIso(),
            error: '',
          });
          this.evaluateTaskStatusTransitions(node, [task]);
          collected++;
        });
      } catch (err) {
        errors.push({
          node_id: node.id,
          node_name: node.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }).finally(() => this.sessionReads.delete(suspended));

    return { collected, errors, sessions: this.db.listSessionIndex() };
  }

  async archiveTaskSessions(
    targets: Array<{ node_id: string; task_id: string; include_workers?: boolean }>,
  ): Promise<Array<{ node_id: string; task_id: string; archived_new: number; total_archived: number; error?: string }>> {
    const results: Array<{
      node_id: string;
      task_id: string;
      archived_new: number;
      total_archived: number;
      error?: string;
    }> = [];

    const pullSession = async (node: NodePublic, taskId: string, sessionKey: string): Promise<number> => {
      let before = 0;
      let inserted = 0;
      let detailBudget = 40;
      const now = nowIso();

      while (true) {
        const page = await this.artexClient.getActivityHistory(node, taskId, sessionKey, before, 200);
        if (page.items.length === 0) break;

        // The directory collector may already have cached the newest page, leaving
        // older gaps. A high-water mark alone cannot establish archive completeness.
        const existingMap = this.db.getArchivedDetailsMap(node.id, taskId, page.items.map((a) => Number(a.seq)));
        const fresh = page.items.filter((a) => !existingMap.has(Number(a.seq)));
        if (fresh.length > 0) {
          const pageBudget = Math.min(20, detailBudget);
          const hydrated =
            pageBudget > 0
              ? await hydrateLazyActivityDetails(this.artexClient, node, taskId, fresh, existingMap, {
                  maxText: pageBudget,
                  maxToolResult: 0,
                })
              : new Map<number, string>();
          detailBudget = Math.max(0, detailBudget - hydrated.size);

          const rows: ArchivedActivityRecord[] = fresh.map((a) => {
            const seq = Number(a.seq || 0);
            return {
              node_id: node.id,
              task_id: taskId,
              seq,
              node_name: node.name,
              session_key: sessionKey === 'main' ? `main:${Number(a.main_seg ?? 0)}` : sessionKey,
              intent_id: a.intent_id !== undefined && a.intent_id !== null ? String(a.intent_id) : '',
              worker: String(a.worker || ''),
              main_seg: Number(a.main_seg ?? (sessionKey.startsWith('main:') ? sessionKey.slice(5) : 0)),
              ts: String(a.ts || ''),
              kind: String(a.kind || ''),
              tool: String(a.tool || ''),
              is_error: Boolean(a.is_error),
              summary: String(a.summary || ''),
              detail: hydrated.get(seq) || String(a.detail || ''),
              input_tokens: Number(a.input_tokens || 0),
              output_tokens: Number(a.output_tokens || 0),
              cache_read_tokens: Number(a.cache_read_tokens || 0),
              cache_write_tokens: Number(a.cache_write_tokens || 0),
              raw_json: JSON.stringify(a),
              archived_at: now,
            };
          });
          inserted += this.db.upsertArchivedActivities(rows);
        }

        if (!page.has_more || page.earliest_cursor <= 0 || (before > 0 && page.earliest_cursor >= before)) {
          break;
        }
        before = page.earliest_cursor;
      }
      return inserted;
    };

    await runWithConcurrency(targets, 3, async (t) => {
      const node = this.db.getNode(t.node_id);
      if (!node) {
        results.push({ node_id: t.node_id, task_id: t.task_id, archived_new: 0, total_archived: 0, error: '节点不存在' });
        return;
      }
      try {
        let added = 0;
        const mainMeta = await this.artexClient.listMainSessions(node, t.task_id).catch(() => ({
          sessions: [],
          current: 0,
        }));
        const segSeqs = [...new Set(mainMeta.sessions.map((s) => Number(s.seq)))]
          .filter((n) => Number.isSafeInteger(n) && n >= 0)
          .sort((a, b) => b - a)
          .slice(0, 20);
        if (segSeqs.length > 0) {
          for (const segNum of segSeqs) {
            added += await pullSession(node, t.task_id, `main:${segNum}`);
          }
        } else {
          added += await pullSession(node, t.task_id, 'main');
        }
        added += await pullSession(node, t.task_id, 'plan');
        if (t.include_workers) {
          const intentsRes = await this.artexClient.listTaskIntents(node, t.task_id, 0, 40).catch(() => ({ items: [] }));
          for (const intent of intentsRes.items.slice(0, 40)) {
            const iid = String(intent.id ?? '');
            if (!iid) continue;
            added += await pullSession(node, t.task_id, `intent:${iid}`).catch(() => 0);
          }
        }
        const total = this.db.countArchivedActivities(node.id, t.task_id);
        this.db.updateSessionArchivedCount(node.id, t.task_id, total);
        results.push({
          node_id: node.id,
          task_id: t.task_id,
          archived_new: added,
          total_archived: total,
        });
      } catch (err) {
        results.push({
          node_id: t.node_id,
          task_id: t.task_id,
          archived_new: 0,
          total_archived: this.db.countArchivedActivities(t.node_id, t.task_id),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    return results;
  }

  async broadcastChatMessage(
    targets: BroadcastTarget[],
    message: string,
    attachmentIds: string[] = [],
  ): Promise<BroadcastResultItem[]> {
    const files = attachmentIds.length > 0 ? this.readStoredAttachmentFiles(attachmentIds) : [];
    const results: BroadcastResultItem[] = [];

    await runWithConcurrency(targets, 4, async (target) => {
      const node = this.db.getNode(target.node_id);
      if (!node) {
        results.push({
          node_id: target.node_id,
          node_name: target.node_id,
          task_id: target.task_id,
          ok: false,
          error: '节点不存在',
        });
        return;
      }
      try {
        const uploaded =
          files.length > 0
            ? await this.artexClient.uploadChatFiles(node, 'task', target.task_id, files)
            : [];
        const res = await this.artexClient.sendChatMessage(
          node,
          target.task_id,
          message,
          uploaded.map((u) => ({ name: u.name, path: u.path, size: u.size })),
          target.seg,
        );
        results.push({
          node_id: node.id,
          node_name: node.name,
          task_id: target.task_id,
          ok: true,
          mode: res.mode,
          reply: res.reply,
        });
      } catch (err) {
        results.push({
          node_id: node.id,
          node_name: node.name,
          task_id: target.task_id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    const okCnt = results.filter((r) => r.ok).length;
    const failCnt = results.length - okCnt;
    this.db.addLog({
      level: failCnt > 0 ? 'warn' : 'info',
      category: 'session',
      title: `会话消息群发完成 (成功 ${okCnt} / 失败 ${failCnt})`,
      detail: message ? message.slice(0, 200) : `[${files.length} 个附件]`,
    });

    return results;
  }

  async suspendTask(node: NodePublic, taskId: string, action: 'pause' | 'resume' | 'stop') {
    const manualStatus = action === 'pause' ? 'paused' : action === 'stop' ? 'stopped' : 'running';
    this.db.markTaskManualTargetStatus(node.id, taskId, manualStatus);
    const status = await this.artexClient.suspendTask(node, taskId, action);
    for (const suspended of this.sessionReads) suspended.add(`${node.id}:${taskId}`);
    this.pendingSnapshots.delete(node.id);
    if (action === 'resume') {
      this.db.recordTaskResumed(node.id, taskId);
    } else {
      this.db.recordTaskSuspension(node.id, taskId, status);
    }
    return { ok: true, status };
  }

  evaluateTaskStatusTransitions(node: NodePublic, tasks: Array<Record<string, unknown>>): void {
    if (!Array.isArray(tasks) || tasks.length === 0) return;
    let rules: StatusHookRuleRecord[] = [];
    try {
      rules = this.db.listStatusHookRules();
    } catch {
      return;
    }
    const enabledRules = rules.filter((r) => r.enabled && r.prompt.trim() !== '');

    for (const t of tasks) {
      const taskId = String(t.id ?? t.task_id ?? '').trim();
      if (!taskId) continue;
      const curStatus = normalizeTaskLifecycleStatus(t.status ?? t.task_status);
      if (!curStatus) continue;
      const taskName = String(t.name ?? t.task_name ?? t.description ?? `Task #${taskId}`).trim();

      let baseline: { last_status: string; manual_target_status: string } | null = null;
      try {
        baseline = this.db.getTaskStatusBaseline(node.id, taskId);
      } catch {
        return;
      }

      if (!baseline) {
        try {
          this.db.setTaskStatusBaseline(node.id, taskId, curStatus, '');
        } catch {
          // ignore closed db during test teardown
        }
        continue;
      }

      if (baseline.last_status === curStatus) {
        continue;
      }

      const prevStatus = baseline.last_status;
      const wasManual = baseline.manual_target_status === curStatus;
      try {
        this.db.setTaskStatusBaseline(node.id, taskId, curStatus, '');
      } catch {
        return;
      }

      if (enabledRules.length === 0) continue;

      for (const rule of enabledRules) {
        const fromMatches = rule.from_status === 'any' || rule.from_status === prevStatus;
        if (!fromMatches || rule.to_status !== curStatus) continue;
        if (rule.skip_manual_action && wasManual) continue;
        void this.dispatchStatusHookPrompt(node, taskId, taskName, prevStatus, curStatus, rule);
      }
    }
  }

  private async dispatchStatusHookPrompt(
    node: NodePublic,
    taskId: string,
    taskName: string,
    fromStatus: string,
    toStatus: string,
    rule: StatusHookRuleRecord,
  ): Promise<void> {
    const renderedPrompt = rule.prompt
      .replace(/\{task_name\}/g, taskName)
      .replace(/\{task_id\}/g, taskId)
      .replace(/\{node_name\}/g, node.name)
      .replace(/\{from_status\}/g, fromStatus)
      .replace(/\{to_status\}/g, toStatus)
      .trim();
    if (!renderedPrompt) return;

    let logRec;
    try {
      logRec = this.db.addStatusHookLog({
        rule_id: rule.id,
        rule_name: rule.name,
        node_id: node.id,
        node_name: node.name,
        task_id: taskId,
        task_name: taskName,
        from_status: fromStatus,
        to_status: toStatus,
        prompt_preview: renderedPrompt,
      });
    } catch {
      return;
    }

    const sleepUnref = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        t.unref();
      });

    const maxAttempts = 4;
    let sent = false;
    let lastErr = '';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.artexClient.sendChatMessage(node, taskId, renderedPrompt);
        sent = true;
        break;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
        const isBusy = /409|processing|busy/i.test(lastErr);
        if (!isBusy || attempt === maxAttempts) break;
        try {
          this.db.updateStatusHookLog(logRec.id, { status: 'retrying', error: lastErr });
        } catch {
          return;
        }
        await sleepUnref(12_000 * attempt);
      }
    }

    try {
      if (!sent) {
        this.db.updateStatusHookLog(logRec.id, { status: 'failed', error: lastErr, completed: true });
        this.db.addLog({
          level: 'warn',
          category: 'session',
          node_id: node.id,
          node_name: node.name,
          title: `状态自动指令发送失败：${taskName} (${fromStatus} → ${toStatus})`,
          detail: lastErr,
        });
        return;
      }

      this.db.updateStatusHookLog(logRec.id, { status: 'sent', completed: true });
      this.db.addLog({
        level: 'info',
        category: 'session',
        node_id: node.id,
        node_name: node.name,
        title: `状态自动指令已下发：${taskName} (${fromStatus} → ${toStatus})`,
        detail: `[${rule.name}] ${renderedPrompt.slice(0, 160)}`,
      });
    } catch {
      return;
    }

    if (rule.auto_collect_after) {
      void (async () => {
        for (let poll = 0; poll < 18; poll++) {
          await sleepUnref(10_000);
          try {
            const st = await this.artexClient.getChatStatus(node, taskId);
            if (!st.running) break;
          } catch {
            break;
          }
        }
        try {
          await this.collectSessionIndex([node.id]);
        } catch {
          // ignore background collect failure
        }
      })();
    }
  }

  startBatchTaskControlJob(
    items: Array<{ node_id: string; task_ids: string[] }>,
    action: 'pause' | 'resume',
  ): JobRecord {
    const validItems = items.filter((i) => i.task_ids.length > 0 && this.db.getNode(i.node_id));
    if (validItems.length === 0) throw new Error('请至少选择一个有效任务');
    const itemMap = new Map(validItems.map((i) => [i.node_id, i.task_ids]));
    const nodes = this.resolveNodes(validItems.map((i) => i.node_id));

    return this.createAndLaunch(
      'task_control',
      { action, items: validItems },
      nodes,
      () => singleStepTemplate('task_control', action === 'pause' ? '批量暂停任务' : '批量恢复任务'),
      5,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'task_control', 'running');
        const taskIds = itemMap.get(node.id) || [];
        const results = await this.artexClient.controlTasksBatch(node, taskIds, action);
        for (const r of results) {
          this.log(
            jobId,
            node.id,
            `[task_control] task=${String(r.id)} ok=${String(r.ok)} status=${String(r.status || '')} ${r.error ? `err=${String(r.error)}` : ''}`,
          );
        }
        this.updateStep(jobId, node.id, steps, 'task_control', 'success', `${results.length} tasks`);
        void this.syncClusterQuiet([node.id]);
      },
    );
  }

  startLLMPoolResetJob(nodeIds: string[]): JobRecord {
    const nodes = this.resolveNodes(nodeIds);
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    return this.createAndLaunch(
      'llm_pool_reset',
      { node_ids: nodeIds },
      nodes,
      () => singleStepTemplate('llm_pool_reset', '重置 LLM 熔断器'),
      5,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'llm_pool_reset', 'running');
        await this.artexClient.resetLLMPool(node, 0);
        this.log(jobId, node.id, '[llm_pool_reset] 已清空所有 LLM Profile 熔断状态');
        this.updateStep(jobId, node.id, steps, 'llm_pool_reset', 'success', 'reset');
        void this.syncClusterQuiet([node.id]);
      },
    );
  }

  private async serializeModelWrite<T>(key: string, write: () => Promise<T>): Promise<T> {
    const previous = this.modelWrites.get(key) ?? Promise.resolve();
    const pending = previous.then(write, write);
    this.modelWrites.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.modelWrites.get(key) === pending) this.modelWrites.delete(key);
    }
  }

  updateTaskModel(
    node: NodePublic,
    taskId: string,
    payload: Parameters<ArtexClient['updateTaskLLMProfiles']>[2],
  ) {
    return this.serializeModelWrite(`task:${node.id}:${taskId}`, async () => {
      const result = await this.artexClient.updateTaskLLMProfiles(node, taskId, payload);
      const ids = Array.isArray(result.llm_profile_ids) ? result.llm_profile_ids : payload.llm_profile_ids;
      const active = Number(result.active_llm_profile_id === undefined
        ? payload.active_llm_profile_id : result.active_llm_profile_id);
      const patch = {
        llm_profile_ids: ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0),
        active_llm_profile_id: Number.isSafeInteger(active) && active > 0 ? active : null,
        llm_rotate: typeof result.llm_rotate === 'boolean' ? result.llm_rotate : payload.llm_rotate,
      };
      // Ignore any full snapshot that started before this successful switch.
      this.pendingSnapshots.delete(node.id);
      this.db.patchSnapshotTask(node.id, taskId, patch);
      return patch;
    });
  }

  async resolveRemoteLlmProfileIds(
    node: NodePublic,
    desiredIds: string[],
    autoSyncMissing: boolean,
    onInfo?: (msg: string) => void,
  ): Promise<number[]> {
    if (desiredIds.length === 0) return [];
    const templates = [...new Set(desiredIds)].map((id) => {
      const template = this.db.getLLMTemplate(id);
      if (!template) throw new Error(`LLM 模板不存在：${id}`);
      return template;
    });
    // Serialize lookup + creation on each node across concurrent batches, including
    // partially overlapping chains. Always resolve in the requested order.
    return this.serializeModelWrite(`profiles:${node.id}`, async () => {
      let profiles = await this.artexClient.listLLMProfiles(node);
      const find = (name: string) => profiles.find((p) => p.name.trim() === name.trim());
      const missing = templates.filter((tpl) => !find(tpl.name));
      if (autoSyncMissing && missing.length) {
        for (const tpl of missing) {
          await this.artexClient.saveLLMProfile(node, tpl);
          onInfo?.(`自动向节点补全缺少的 LLM 模型 "${tpl.name}"`);
        }
        profiles = await this.artexClient.listLLMProfiles(node);
      }
      return templates.map((tpl) => {
        const id = Number(find(tpl.name)?.id);
        if (!Number.isSafeInteger(id) || id <= 0) {
          throw new Error(`节点缺少可用的 LLM 模型：${tpl.name}`);
        }
        return id;
      });
    });
  }

  retryDeployNode(jobId: string, nodeId: string): JobRecord {
    const job = this.db.getJob(jobId);
    if (!job) throw new Error('任务不存在');
    if (job.kind !== 'deploy') throw new Error('仅支持对批量部署任务进行单节点断点重试');
    const node = this.db.getNode(nodeId);
    if (!node) throw new Error('节点不存在');
    const jobNode = this.db.getJobNode(jobId, nodeId);
    if (!jobNode) throw new Error('该节点不属于此部署任务');
    if (jobNode.status === 'running' || jobNode.status === 'pending') throw new Error('该节点正在部署中');
    const params = { ...job.params } as unknown as DeployParams;
    const secrets = this.db.getDeployRetrySecrets(jobId);
    params.registry_password = secrets.registry_password || '';
    params.git_token = secrets.git_token || '';
    params.shared_artex_password = secrets.shared_artex_password || '';
    if (params.password_mode === 'shared' && !params.shared_artex_password) {
      throw new Error('旧部署任务未保存统一密码，请重新发起部署并指定密码');
    }

    const freshSteps = deployStepsTemplate();
    this.db.updateJobNode(jobId, nodeId, {
      status: 'pending',
      current_step: '',
      steps: freshSteps,
      error: '',
      finished_at: '',
      reset_log: true,
    });
    this.db.db.prepare("UPDATE jobs SET status = 'running', finished_at = '' WHERE id = ?").run(jobId);

    void this.executeJobNodes(jobId, [node], 1, (jid, n, steps) =>
      this.runDeployNode(jid, n, steps, params),
    );
    return this.db.getJob(jobId)!;
  }

  async probeNodesIdleStatus(opts?: {
    node_ids?: string[];
    tag_filter?: string;
    paused_as_idle?: boolean;
  }): Promise<NodeIdleStatus[]> {
    let candidates = this.db
      .listNodes()
      .filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);

    if (opts?.node_ids && opts.node_ids.length > 0) {
      const wanted = new Set(opts.node_ids);
      candidates = candidates.filter((n) => wanted.has(n.id));
    }
    if (opts?.tag_filter && opts.tag_filter.trim() !== '') {
      const tag = opts.tag_filter.trim().toLowerCase();
      candidates = candidates.filter((n) => n.tags.some((t) => t.toLowerCase() === tag));
    }

    const pausedAsIdle = Boolean(opts?.paused_as_idle);
    const out: NodeIdleStatus[] = new Array(candidates.length);

    await runWithConcurrency(candidates, 6, async (node, idx) => {
      const inFlight = this.inFlightFileNodes.has(node.id);
      try {
        const tasks = await this.artexClient.listTasks(node);
        let runningCount = 0;
        let queuedCount = 0;
        let pausedCount = 0;
        const remoteTaskNames: string[] = [];
        for (const t of tasks) {
          const st = String(t.status || '').toLowerCase();
          if (st === 'running' || st === 'in_progress' || st === 'active') runningCount++;
          else if (st === 'queued' || st === 'pending') queuedCount++;
          else if (st === 'paused') pausedCount++;
          const nm = String(t.name ?? t.task_name ?? '').trim();
          if (nm) remoteTaskNames.push(nm);
        }
        const nextNodeSeq = this.db.computeNextSeqForNode(node.id, remoteTaskNames);
        const isIdle =
          !inFlight &&
          runningCount === 0 &&
          queuedCount === 0 &&
          (pausedAsIdle || pausedCount === 0);

        let reason = '空闲';
        if (inFlight) reason = '正在下发中';
        else if (runningCount > 0 || queuedCount > 0) reason = `忙碌 (运行 ${runningCount} / 排队 ${queuedCount})`;
        else if (!pausedAsIdle && pausedCount > 0) reason = `存在暂停任务 (${pausedCount})`;
        else if (pausedAsIdle && pausedCount > 0) reason = `空闲 (忽略 ${pausedCount} 个暂停任务)`;

        out[idx] = {
          node_id: node.id,
          node_name: node.name,
          reachable: true,
          is_idle: isIdle,
          running_count: runningCount,
          queued_count: queuedCount,
          paused_count: pausedCount,
          total_tasks: tasks.length,
          next_seq: nextNodeSeq,
          in_flight: inFlight,
          reason,
          error: '',
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        out[idx] = {
          node_id: node.id,
          node_name: node.name,
          reachable: false,
          is_idle: false,
          running_count: 0,
          queued_count: 0,
          paused_count: 0,
          total_tasks: 0,
          in_flight: inFlight,
          reason: '节点不可达',
          error: msg,
        };
      }
    });

    return out;
  }

  async processFileDispatchBatch(batchId: string): Promise<{
    batch: FileDispatchBatchRecord;
    dispatched_now: number;
    skipped_pending: number;
    node_statuses: NodeIdleStatus[];
  }> {
    const run = this.fileBatchQueue.then(() => this.runFileDispatchBatchInternal(batchId));
    this.fileBatchQueue = run.catch(() => {});
    return run;
  }

  private async runFileDispatchBatchInternal(batchId: string): Promise<{
    batch: FileDispatchBatchRecord;
    dispatched_now: number;
    skipped_pending: number;
    node_statuses: NodeIdleStatus[];
  }> {
    const batch = this.db.getFileDispatchBatch(batchId);
    if (!batch) throw new Error('文件分发批次不存在');

    const probedAt = nowIso();
    const nodeStatuses = await this.probeNodesIdleStatus({
      node_ids: batch.config.node_ids,
      tag_filter: batch.config.tag_filter,
      paused_as_idle: batch.paused_as_idle,
    });

    const current = this.db.getFileDispatchBatch(batchId);
    if (!current) throw new Error('文件分发批次已删除');
    if (current.status !== 'active') {
      return { batch: current, dispatched_now: 0, skipped_pending: current.counts.pending, node_statuses: nodeStatuses };
    }
    const pendingItems = current.items.filter((i) => i.status === 'pending');
    const idleStatuses = nodeStatuses.filter((s) => s.is_idle);
    const pairCount = Math.min(pendingItems.length, idleStatuses.length);
    const nowStr = new Date().toISOString();

    if (pairCount === 0) {
      const nextStatus = pendingItems.length === 0 && !current.counts.dispatching ? 'completed' : current.status;
      const note = current.counts.dispatching
        ? `正在分发 ${current.counts.dispatching} 个文件，另有 ${pendingItems.length} 个待发`
        : pendingItems.length
          ? `当前无空闲 ARTEX 节点，剩余 ${pendingItems.length} 个文件等待分发`
          : `全部文件已处理（成功 ${current.counts.dispatched} / 失败 ${current.counts.failed}）`;
      const updated = this.db.updateFileDispatchBatch(batchId, {
        status: nextStatus,
        last_tick_at: nowStr,
        last_note: note,
      })!;
      return {
        batch: updated,
        dispatched_now: 0,
        skipped_pending: updated.counts.pending,
        node_statuses: nodeStatuses,
      };
    }

    const pairs = Array.from({ length: pairCount }, (_, idx) => ({
      item: pendingItems[idx],
      node: this.db.getNode(idleStatuses[idx].node_id)!,
    })).filter((p) => Boolean(p.node));

    let dispatchedNow = 0;
    const touchedNodeIds: string[] = [];

    await Promise.all(
      pairs.map(async ({ item, node }) => {
        if (!this.db.claimFileDispatchItem(item.id, node, probedAt)) return;
        this.inFlightFileNodes.add(node.id);
        let remoteId = '';

        try {
          const files = this.readStoredAttachmentFiles([item.attachment_id]);
          if (files.length === 0) {
            this.db.updateFileDispatchItem(item.id, {
              status: 'failed',
              error: '附件文件已丢失或被删除',
            });
            return;
          }
          const file = files[0];
          const parsed = batch.config.parse_scope_from_file !== false
            ? extractScopesFromAttachmentBuffer(item.file_name, file.buffer, batch.config.scope_mode || 'auto')
            : {
                parsed: false,
                scopes: [],
                raw_targets_count: 0,
                sample_targets: [],
                fallback_to_agent: true,
                note: '已关闭 Scope 解析，直接由 Agent 读取附件',
              };
          const fileCredentials =
            batch.config.extract_credentials_from_file !== false
              ? extractCredentialsFromBuffer(item.file_name, file.buffer)
              : [];

          const extraIds = (batch.config.template_attachment_ids || []).filter(
            (id) => Boolean(id) && id !== item.attachment_id,
          );
          const extraFiles = extraIds.length > 0 ? this.readStoredAttachmentFiles(extraIds) : [];
          const uploaded = await this.artexClient.uploadChatFiles(
            node,
            'staging',
            `fleet-f-${batch.id.slice(0, 8)}-${item.seq}`,
            [file, ...extraFiles],
          );
          const primaryUpload = uploaded[0];
          const uploadedPath = primaryUpload?.abs || primaryUpload?.path || item.file_name;
          const baseFileName = item.file_name.replace(/\.[^.]+$/, '') || item.file_name;
          const targetAnchor = parsed.sample_targets[0] || baseFileName;

          const fillVars = (tpl: string): string =>
            tpl
              .replace(/\{file_path\}/g, uploadedPath)
              .replace(/\{filename\}/g, baseFileName)
              .replace(/\{file\}/g, item.file_name)
              .replace(/\{target\}/g, targetAnchor);

          const taskName = fillVars(batch.config.name_template || '{filename}').trim() || baseFileName;
          let description = fillVars(
            batch.config.description_template || 'Assess targets from attachment {file}',
          ).trim();
          if (!description.includes(uploadedPath) && primaryUpload) {
            description += formatAttachmentsDescriptionBlock([primaryUpload]);
          }
          if (uploaded.length > 1) {
            description += formatAttachmentsDescriptionBlock(uploaded.slice(1));
          }
          const goal = ensureGoalPassesArtexGate(
            fillVars(batch.config.goal_template || ''),
            uploadedPath,
            item.file_name,
          );

          let categoryId: number | null = null;
          if ((batch.config.category || '').trim()) {
            categoryId = await this.artexClient.ensureTaskCategoryId(node, batch.config.category).catch(() => null);
          }

          const llmProfileIds = await this.resolveRemoteLlmProfileIds(
            node,
            batch.config.llm_template_ids || [],
            batch.config.auto_sync_missing_llm !== false,
          );

          const body: Record<string, unknown> = {
            name: taskName,
            description,
            goal,
          };
          if (categoryId !== null) body.category_id = categoryId;
          applyNativeTaskOptions(body, batch.config);
          if (batch.config.intercept_rules.length > 0) {
            body.intercept_rules = batch.config.intercept_rules.filter((r) => r.pattern && r.pattern.trim() !== '');
          }
          const mergedCredentials: TaskCredentialInput[] = [];
          const seenCredKeys = new Set<string>();
          for (const c of [...(batch.config.credentials || []), ...fileCredentials]) {
            const domain = (c.domain || '').trim() || targetAnchor;
            const username = (c.username || '').trim();
            const password = c.password || '';
            if (!domain || !username) continue;
            const credKey = `${domain.toLowerCase()}::${username}::${password}`;
            if (seenCredKeys.has(credKey)) continue;
            seenCredKeys.add(credKey);
            mergedCredentials.push({
              domain,
              username,
              password,
              note: (c.note || '').trim(),
            });
          }
          if (mergedCredentials.length > 0) {
            body.credentials = mergedCredentials;
          }
          if (batch.config.source_task_ids.length > 0) {
            body.source_task_ids = batch.config.source_task_ids;
          }
          if (llmProfileIds.length > 0) {
            body.llm_profile_ids = llmProfileIds;
          }

          const created = await this.artexClient.createTask(node, body);
          remoteId = String(created.id ?? '');
          if (!remoteId) throw new Error('节点未返回任务 ID，请核对远端任务');
          this.db.updateFileDispatchItem(item.id, { remote_task_id: remoteId });

          let writtenScopes = 0;
          if (parsed.scopes.length > 0) {
            await runWithConcurrency(parsed.scopes, 5, async (sc) => {
              try {
                await this.artexClient.addTaskScope(node, remoteId, sc.kind, sc.value, `Parsed from ${item.file_name}`);
                writtenScopes++;
              } catch {
                // individual scope validation errors remain non-fatal; raw file is already attached
              }
            });
          }

          const scopeNote =
            parsed.scopes.length > 0
              ? `已写入 ${writtenScopes}/${parsed.scopes.length} 条 Scope`
              : parsed.note;

          this.db.updateFileDispatchItem(item.id, {
            status: 'dispatched',
            parsed_scopes_count: writtenScopes,
            parsed_scope_note: scopeNote,
            assigned_node_id: node.id,
            assigned_node_name: node.name,
            remote_task_id: remoteId,
            error: '',
            dispatched_at: new Date().toISOString(),
          });
          this.db.addDispatchRecord({
            job_id: `file-batch:${batch.id}`,
            node_id: node.id,
            node_name: node.name,
            target: item.file_name,
            remote_task_id: remoteId,
            status: 'success',
            error: '',
            group_label: batch.label || '附件 1:1 分发',
            template_name: batch.template_name || '',
          });
          this.db.addLog({
            level: 'info',
            category: 'file_watch',
            node_id: node.id,
            node_name: node.name,
            title: `附件分发成功：${item.file_name} → ${taskName}`,
            detail: `task_id=${remoteId || '-'} · ${scopeNote}`,
          });
          dispatchedNow++;
          touchedNodeIds.push(node.id);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (remoteId) {
            this.db.updateFileDispatchItem(item.id, { status: 'dispatched', remote_task_id: remoteId, error: msg });
            dispatchedNow++;
            touchedNodeIds.push(node.id);
            return;
          }
          this.db.updateFileDispatchItem(item.id, {
            status: 'failed',
            assigned_node_id: node.id,
            assigned_node_name: node.name,
            error: msg,
          });
          this.db.addDispatchRecord({
            job_id: `file-batch:${batch.id}`,
            node_id: node.id,
            node_name: node.name,
            target: item.file_name,
            remote_task_id: '',
            status: 'failed',
            error: msg,
            group_label: batch.label || '附件 1:1 分发',
            template_name: batch.template_name || '',
          });
          this.db.addLog({
            level: 'error',
            category: 'file_watch',
            node_id: node.id,
            node_name: node.name,
            title: `附件分发失败：${item.file_name}`,
            detail: msg,
          });
        } finally {
          this.inFlightFileNodes.delete(node.id);
        }
      }),
    );

    if (touchedNodeIds.length > 0) {
      void this.syncClusterQuiet(touchedNodeIds);
    }

    const refreshed = this.db.getFileDispatchBatch(batchId)!;
    const nextStatus = refreshed.status === 'active' && !refreshed.counts.pending && !refreshed.counts.dispatching
      ? 'completed' : refreshed.status;
    const summaryNote =
      nextStatus === 'completed'
        ? `全部文件已处理（成功 ${refreshed.counts.dispatched} / 失败 ${refreshed.counts.failed}）`
        : `本轮下发 ${dispatchedNow} 个，正在分发 ${refreshed.counts.dispatching} 个，剩余 ${refreshed.counts.pending} 个待发`;

    const finalBatch = this.db.updateFileDispatchBatch(batchId, {
      status: nextStatus,
      last_tick_at: new Date().toISOString(),
      last_note: summaryNote,
    })!;
    if (dispatchedNow > 0 || nextStatus === 'completed') {
      this.db.addLog({
        level: 'info',
        category: 'file_watch',
        title: `队列「${finalBatch.label || finalBatch.id.slice(0, 8)}」${nextStatus === 'completed' ? '已完成' : '本轮调度'}`,
        detail: summaryNote,
      });
    }

    return {
      batch: finalBatch,
      dispatched_now: dispatchedNow,
      skipped_pending: finalBatch.counts.pending,
      node_statuses: nodeStatuses,
    };
  }

  async tickAutoWatchFileBatches(): Promise<number> {
    if (this.autoWatchRunning) return 0;
    this.autoWatchRunning = true;
    try {
      const activeBatches = this.db
        .listFileDispatchBatches({ status: 'active' })
        .filter((b) => b.auto_watch && b.counts.pending > 0);
      if (activeBatches.length === 0) return 0;

      let totalDispatched = 0;
      for (const batch of [...activeBatches].reverse()) {
        try {
          const res = await this.processFileDispatchBatch(batch.id);
          totalDispatched += res.dispatched_now;
        } catch {
          // non-fatal per batch
        }
      }
      return totalDispatched;
    } finally {
      this.autoWatchRunning = false;
    }
  }

  async fireStackToIdleNodes(opts: {
    stack_item_id?: string;
    attachment_id?: string;
    template_id?: string;
    name?: string;
    description?: string;
    goal?: string;
    category?: string;
    node_ids?: string[];
    max_count?: number;
    use_seq_rule?: boolean;
  }): Promise<{
    dispatched: Array<{
      node_id: string;
      node_name: string;
      remote_task_id: string;
      task_name: string;
      file_name: string;
      stack_item_id?: string;
      scopes_count: number;
    }>;
    next_seq: number;
    idle_nodes_count: number;
  }> {
    const tpl = opts.template_id ? this.db.getTaskTemplate(opts.template_id) : null;
    const defaultLlmTpl = this.db.listLLMTemplates().find((t) => t.is_default);
    const llmTemplateIds =
      tpl && tpl.llm_template_ids.length > 0
        ? tpl.llm_template_ids
        : defaultLlmTpl
          ? [defaultLlmTpl.id]
          : [];

    const nodeStatuses = await this.probeNodesIdleStatus({
      node_ids: opts.node_ids,
      paused_as_idle: true,
    });
    const idleStatuses = nodeStatuses.filter((s) => s.is_idle && s.running_count === 0 && !this.inFlightFileNodes.has(s.node_id));
    if (idleStatuses.length === 0) {
      throw new Error('当前无空闲（无运行中任务）的在线 ARTEX 节点');
    }

    type ResolvedSource = { stackId?: string; attachmentId: string; fileName: string };
    const sources: ResolvedSource[] = [];
    const maxCount = Math.max(1, Math.min(idleStatuses.length, Number(opts.max_count) || 1));

    if (opts.attachment_id && opts.attachment_id.trim()) {
      const att = this.db.getAttachment(opts.attachment_id.trim());
      if (!att) throw new Error('指定的上传附件不存在');
      sources.push({ attachmentId: att.id, fileName: att.original_name });
    } else if (opts.stack_item_id && opts.stack_item_id.trim()) {
      const st = this.db.getAmmoStackItem(opts.stack_item_id.trim());
      if (!st || st.status !== 'ready') throw new Error('指定的工作表堆栈项不存在或已派发');
      sources.push({ stackId: st.id, attachmentId: st.attachment_id, fileName: st.file_name });
    } else {
      const readyStack = this.db.listAmmoStack({ status: 'ready', limit: maxCount });
      if (readyStack.length === 0) {
        throw new Error('工作表堆栈为空，请先生成或上传 .xlsx 工作表');
      }
      for (const st of readyStack.slice(0, maxCount)) {
        sources.push({ stackId: st.id, attachmentId: st.attachment_id, fileName: st.file_name });
      }
    }

    const pairCount = Math.min(sources.length, idleStatuses.length);
    const dispatched: Array<{
      node_id: string;
      node_name: string;
      remote_task_id: string;
      task_name: string;
      file_name: string;
      stack_item_id?: string;
      scopes_count: number;
    }> = [];
    const touchedNodeIds: string[] = [];

    for (let idx = 0; idx < pairCount; idx++) {
      const src = sources[idx];
      const node = this.db.getNode(idleStatuses[idx].node_id);
      if (!node) continue;

      this.inFlightFileNodes.add(node.id);
      try {
        const files = this.readStoredAttachmentFiles([src.attachmentId]);
        if (files.length === 0) {
          throw new Error(`工作表附件文件不存在 (${src.fileName})`);
        }
        const file = files[0];
        const scopeMode = tpl?.scope_mode || 'auto';
        const parsed = extractScopesFromAttachmentBuffer(src.fileName, file.buffer, scopeMode);
        const fileCredentials = extractCredentialsFromBuffer(src.fileName, file.buffer);

        const seq = idleStatuses[idx].next_seq || this.db.computeNextSeqForNode(node.id);
        this.db.allocateNextDispatchSeq();
        const baseFileName = src.fileName.replace(/\.[^.]+$/, '') || src.fileName;
        const customName = pairCount === 1 && opts.name && opts.name.trim() ? opts.name.trim() : '';
        const rawTitle = customName || baseFileName;
        const useSeqRule = opts.use_seq_rule !== false;
        const taskName = useSeqRule
          ? /^[sS]\d+(?:[-_\s:：.·]|$)/.test(rawTitle)
            ? rawTitle
            : `S${seq}-${rawTitle}`
          : rawTitle;

        const uploaded = await this.artexClient.uploadChatFiles(
          node,
          'staging',
          `fleet-s${seq}-${Date.now()}`,
          [file],
        );
        const primaryUpload = uploaded[0];
        const uploadedPath = primaryUpload?.abs || primaryUpload?.path || src.fileName;
        const targetAnchor = parsed.sample_targets[0] || baseFileName;

        const fillVars = (raw: string): string =>
          raw
            .replace(/\{file_path\}/g, uploadedPath)
            .replace(/\{filename\}/g, baseFileName)
            .replace(/\{file\}/g, src.fileName)
            .replace(/\{target\}/g, targetAnchor);

        const rawDesc =
          opts.description !== undefined
            ? opts.description
            : tpl?.description || '基于挂载的工作表附件开展安全评估与资产核查。';
        let description = fillVars(rawDesc).trim();
        if (!description.includes(uploadedPath) && primaryUpload) {
          description += formatAttachmentsDescriptionBlock([primaryUpload]);
        }

        const rawGoal =
          opts.goal !== undefined
            ? opts.goal
            : tpl?.goal || '对附件清单 {file_path} 中的目标执行全面安全检查，输出可验证结论与总结报告。';
        const goal = ensureGoalPassesArtexGate(fillVars(rawGoal), uploadedPath, src.fileName);

        const categoryName = (opts.category !== undefined ? opts.category : tpl?.category || '').trim();
        let categoryId: number | null = null;
        if (categoryName) {
          categoryId = await this.artexClient.ensureTaskCategoryId(node, categoryName).catch(() => null);
        }

        const llmProfileIds = await this.resolveRemoteLlmProfileIds(node, llmTemplateIds, true);
        const body: Record<string, unknown> = {
          name: taskName,
          description,
          goal,
        };
        if (categoryId !== null) body.category_id = categoryId;
        if (tpl) {
          applyNativeTaskOptions(body, tpl);
          if (tpl.intercept_rules.length > 0) {
            body.intercept_rules = tpl.intercept_rules.filter((r) => r.pattern && r.pattern.trim() !== '');
          }
        }
        const mergedCredentials: TaskCredentialInput[] = [];
        const seenCreds = new Set<string>();
        for (const c of [...(tpl?.credentials || []), ...fileCredentials]) {
          const dom = (c.domain || '').trim() || targetAnchor;
          const usr = (c.username || '').trim();
          const pwd = c.password || '';
          if (!dom || !usr) continue;
          const k = `${dom.toLowerCase()}::${usr}::${pwd}`;
          if (seenCreds.has(k)) continue;
          seenCreds.add(k);
          mergedCredentials.push({ domain: dom, username: usr, password: pwd, note: (c.note || '').trim() });
        }
        if (mergedCredentials.length > 0) body.credentials = mergedCredentials;
        if (llmProfileIds.length > 0) body.llm_profile_ids = llmProfileIds;

        const created = await this.artexClient.createTask(node, body);
        const remoteId = String(created.id ?? '');
        if (!remoteId) throw new Error('节点未返回有效任务 ID');
        this.db.setTaskStatusBaseline(node.id, remoteId, 'running', '');

        let writtenScopes = 0;
        if (parsed.scopes.length > 0) {
          await runWithConcurrency(parsed.scopes, 5, async (sc) => {
            try {
              await this.artexClient.addTaskScope(node, remoteId, sc.kind, sc.value, `Parsed from ${src.fileName}`);
              writtenScopes++;
            } catch {
              // ignore non-fatal scope duplicates
            }
          });
        }

        if (src.stackId) {
          this.db.markAmmoStackDispatched(src.stackId, taskName, node.name);
        }

        this.db.addDispatchRecord({
          job_id: src.stackId ? `stack:${src.stackId}` : `att:${src.attachmentId}`,
          node_id: node.id,
          node_name: node.name,
          target: src.fileName,
          remote_task_id: remoteId,
          status: 'success',
          error: '',
          group_label: taskName,
          template_name: tpl?.name || '',
        });
        this.db.addLog({
          level: 'info',
          category: 'dispatch',
          node_id: node.id,
          node_name: node.name,
          title: `栈顶派发成功：${taskName} → ${node.name}`,
          detail: `task_id=${remoteId} file=${src.fileName} scopes=${writtenScopes}`,
        });

        dispatched.push({
          node_id: node.id,
          node_name: node.name,
          remote_task_id: remoteId,
          task_name: taskName,
          file_name: src.fileName,
          stack_item_id: src.stackId,
          scopes_count: writtenScopes,
        });
        touchedNodeIds.push(node.id);
      } finally {
        this.inFlightFileNodes.delete(node.id);
      }
    }

    if (touchedNodeIds.length > 0) {
      void this.syncClusterQuiet(touchedNodeIds);
    }

    return {
      dispatched,
      next_seq: this.db.getDispatchSeq() + 1,
      idle_nodes_count: Math.max(0, idleStatuses.length - dispatched.length),
    };
  }

  async tickAutoFeeder(): Promise<number> {
    const cfg = this.db.getAutoFeederConfig();
    if (!cfg.enabled) return 0;
    const ts = new Date().toISOString();

    if (cfg.quota_mode === 'quota') {
      const remainingQuota = Math.max(0, cfg.quota_total - cfg.dispatched_in_session);
      if (remainingQuota <= 0) {
        this.db.saveAutoFeederConfig({
          enabled: false,
          last_run_at: ts,
          last_note: `本轮自动派发已满配额 (${cfg.dispatched_in_session}/${cfg.quota_total} 单)，已自动关闭停火`,
        });
        this.db.addLog({
          level: 'info',
          category: 'dispatch',
          title: '全自动补弹已达配额自动停火',
          detail: `dispatched=${cfg.dispatched_in_session}/${cfg.quota_total}`,
        });
        return 0;
      }
    }

    const readyCount = this.db.countReadyAmmoStack();
    if (readyCount === 0) {
      this.db.saveAutoFeederConfig({ last_run_at: ts, last_note: '堆栈暂无待发工作表，等待补充' });
      return 0;
    }
    try {
      const nodeStatuses = await this.probeNodesIdleStatus({ paused_as_idle: true });
      const idleNodes = nodeStatuses.filter((s) => s.is_idle && s.running_count === 0);
      if (idleNodes.length === 0) {
        this.db.saveAutoFeederConfig({ last_run_at: ts, last_note: '当前所有在线节点均有运行中任务' });
        return 0;
      }
      const reserveIdle = Math.max(0, cfg.reserve_idle_nodes || 0);
      const availAfterReserve = Math.max(0, idleNodes.length - reserveIdle);
      if (availAfterReserve <= 0) {
        this.db.saveAutoFeederConfig({
          last_run_at: ts,
          last_note: `当前空闲机器 ${idleNodes.length} 台（保底预留 ${reserveIdle} 台），暂不自动下发`,
        });
        return 0;
      }
      const runningNodesCount = nodeStatuses.filter((s) => s.running_count > 0).length;
      const availByConcurrent =
        cfg.max_concurrent_nodes > 0
          ? Math.max(0, cfg.max_concurrent_nodes - runningNodesCount)
          : availAfterReserve;
      if (availByConcurrent <= 0) {
        this.db.saveAutoFeederConfig({
          last_run_at: ts,
          last_note: `当前已有 ${runningNodesCount} 台机器运行中（自动占机上限 ${cfg.max_concurrent_nodes} 台），等待空出工位`,
        });
        return 0;
      }

      const remainingQuota =
        cfg.quota_mode === 'quota' ? Math.max(0, cfg.quota_total - cfg.dispatched_in_session) : Number.MAX_SAFE_INTEGER;
      const fireBudget = Math.min(availAfterReserve, availByConcurrent, remainingQuota);
      if (fireBudget <= 0) return 0;

      const fallbackTplId = cfg.template_id || this.db.listTaskTemplates()[0]?.id || undefined;
      const out = await this.fireStackToIdleNodes({
        template_id: fallbackTplId,
        max_count: fireBudget,
      });
      if (out.dispatched.length > 0) {
        const nextCount = (cfg.dispatched_in_session || 0) + out.dispatched.length;
        const hitQuota = cfg.quota_mode === 'quota' && nextCount >= cfg.quota_total;
        this.db.saveAutoFeederConfig({
          enabled: hitQuota ? false : cfg.enabled,
          dispatched_in_session: nextCount,
          last_run_at: ts,
          last_note: hitQuota
            ? `自动派发 ${out.dispatched.length} 项（累计 ${nextCount}/${cfg.quota_total} 单已满额，已自动停火）：${out.dispatched.map((d) => `${d.task_name}→${d.node_name}`).join('，')}`
            : `自动派发 ${out.dispatched.length} 项${cfg.quota_mode === 'quota' ? `（本轮 ${nextCount}/${cfg.quota_total} 单）` : ''}：${out.dispatched.map((d) => `${d.task_name}→${d.node_name}`).join('，')}`,
        });
        if (hitQuota) {
          this.db.addLog({
            level: 'info',
            category: 'dispatch',
            title: '全自动补弹已达配额自动停火',
            detail: `dispatched=${nextCount}/${cfg.quota_total}`,
          });
        }
      }
      return out.dispatched.length;
    } catch (err) {
      this.db.saveAutoFeederConfig({
        last_run_at: ts,
        last_note: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  }
}
