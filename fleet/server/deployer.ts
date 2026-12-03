import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { ArtexClient } from './artex-client.js';
import type { FleetConfig } from './config.js';
import { generateArtexPassword, generateRandomSecret, sha256File } from './crypto.js';
import type { FleetDB } from './db.js';
import { assignTargetsToNodes, inferTaskScope, parseTargetsText } from './phase3.js';
import { runPreflight } from './preflight.js';
import { SSHConnection, shellQuote } from './ssh.js';
import {
  composeArgs,
  extractSetupToken,
  renderArtexEnv,
  renderDockerInstallScript,
  renderImageComposeYaml,
  renderSelinuxOverlayYaml,
} from './templates.js';
import type { TunnelManager } from './tunnel.js';
import type {
  BatchDispatchParams,
  DeployParams,
  JobKind,
  JobNodeRecord,
  JobRecord,
  JobStepState,
  NodePublic,
  NodeSecrets,
  ParsedTarget,
} from './types.js';

export type JobStreamEvent =
  | { type: 'snapshot'; job: JobRecord }
  | { type: 'log'; jobId: string; nodeId: string; chunk: string }
  | { type: 'node'; jobId: string; node: JobNodeRecord }
  | { type: 'job'; job: JobRecord };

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
        this.db.updateNodeRuntime(node.id, {
          status: 'error',
          last_error: msg,
        });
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

    const safeParamsForStorage = { ...params, registry_password: params.registry_password ? '***' : '' };
    const concurrency = Math.max(1, Math.min(10, params.concurrency ?? 3));

    return this.db.getJob(
      this.createAndLaunch(
        'deploy',
        safeParamsForStorage,
        nodes,
        deployStepsTemplate,
        concurrency,
        (jobId, node, steps) => this.runDeployNode(jobId, node, steps, params),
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
  ): JobRecord {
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

  private async runDeployNode(
    jobId: string,
    initialNode: NodePublic,
    steps: JobStepState[],
    params: DeployParams,
  ): Promise<void> {
    const secrets = this.db.getNodeSecrets(initialNode.id);
    if (!secrets) throw new Error('节点凭据读取失败');

    const deployDir = (params.deploy_dir || initialNode.deploy_dir || '/opt/artex').trim();
    const bindAddr = (params.artex_bind_addr || initialNode.artex_bind_addr || '127.0.0.1').trim();
    const artexPort = params.artex_port ?? initialNode.artex_port ?? 8787;
    const proxyPort = params.artex_proxy_port ?? 8788;
    const deployMode = params.deploy_mode || initialNode.deploy_mode || 'image';
    const imagePrefix = (params.image_prefix || this.config.defaultImagePrefix).trim();
    const imageTag = (params.image_tag || 'latest').trim();
    const gitRepo = (params.git_repo || this.config.defaultGitRepo).trim();
    const gitBranch = (params.git_branch || this.config.defaultGitBranch).trim();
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
        if (params.registry_user && params.registry_password) {
          const registryHost = imagePrefix.includes('/') ? imagePrefix.split('/')[0] : 'ghcr.io';
          this.log(jobId, node.id, `[distribute] 登录镜像仓库 ${registryHost}...`);
          const tmpPw = `/tmp/.fleet-reg-${crypto.randomUUID()}`;
          await conn.writeFile(tmpPw, params.registry_password + '\n', { mode: 0o600 });
          try {
            await conn.execChecked(
              `cat ${shellQuote(tmpPw)} | docker login ${shellQuote(registryHost)} -u ${shellQuote(params.registry_user)} --password-stdin`,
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
        await conn.execChecked(
          `if [ -d ${shellQuote(deployDir + '/.git')} ]; then
             git -C ${shellQuote(deployDir)} fetch --all --prune &&
             git -C ${shellQuote(deployDir)} checkout ${shellQuote(gitBranch)} &&
             git -C ${shellQuote(deployDir)} pull --ff-only
           else
             mkdir -p ${shellQuote(path.posix.dirname(deployDir))} &&
             git clone --branch ${shellQuote(gitBranch)} ${shellQuote(gitRepo)} ${shellQuote(deployDir)}
           fi`,
          execOpts(300000),
        );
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

      const tpl = params.llm_template_id ? this.db.getLLMTemplate(params.llm_template_id) : null;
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
        const candidatePw =
          params.password_mode === 'shared' && params.shared_artex_password
            ? params.shared_artex_password
            : secrets.artex_password;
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
      if (tpl) {
        try {
          const latest = this.db.getNode(node.id)!;
          const existingProfiles = await this.artexClient.listLLMProfiles(latest);
          const matched = existingProfiles.find((p) => p.name === tpl.name);
          await this.artexClient.saveLLMProfile(latest, tpl, matched?.id);
          postDetails.push(`LLM:${tpl.name}`);
          this.log(jobId, node.id, `[post] 已通过 API 下发 LLM 模板 "${tpl.name}"`);
        } catch (err) {
          this.log(
            jobId,
            node.id,
            `[warn] LLM API 下发跳过或失败（可在 运维与同步 页重试）: ${err instanceof Error ? err.message : String(err)}`,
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

  startLLMSyncJob(nodeIds: string[], templateId: string): JobRecord {
    const nodes = this.resolveNodes(nodeIds);
    const tpl = this.db.getLLMTemplate(templateId);
    if (!tpl) throw new Error('LLM 模板不存在');
    if (nodes.length === 0) throw new Error('请至少选择一个节点');

    return this.createAndLaunch(
      'sync_llm',
      { node_ids: nodeIds, template_id: templateId, template_name: tpl.name },
      nodes,
      () => singleStepTemplate('sync_llm', `下发 LLM: ${tpl.name}`),
      5,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'sync_llm', 'running');
        const profiles = await this.artexClient.listLLMProfiles(node);
        const existing = profiles.find((p) => p.name === tpl.name);
        await this.artexClient.saveLLMProfile(node, tpl, existing?.id);
        this.log(
          jobId,
          node.id,
          `[sync_llm] 已${existing ? '更新' : '创建'} LLM Profile "${tpl.name}" (model=${tpl.model})`,
        );
        this.updateStep(jobId, node.id, steps, 'sync_llm', 'success', existing ? 'updated' : 'created');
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
            `cd ${shellQuote(deployDir)} && \
             ITEMS="" && \
             for d in data keys skills .env docker-compose.yml docker-compose.selinux.yml; do \
               [ -e "$d" ] && ITEMS="$ITEMS $d"; \
             done && \
             tar -czf ${shellQuote(remoteArchive)} -C ${shellQuote(remoteStage)} postgres.sql -C ${shellQuote(deployDir)} $ITEMS && \
             chmod 644 ${shellQuote(remoteArchive)}`,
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
        try {
          const snap = await this.artexClient.fetchClusterSnapshot(node);
          this.db.upsertSnapshot({
            node_id: node.id,
            synced_at: nowIso(),
            stats: snap.stats,
            tasks: snap.tasks,
            findings: snap.findings,
            finding_stats: snap.finding_stats,
            pending_intercepts: snap.pending_intercepts,
            token_usage: snap.token_usage,
            llm_pool: snap.llm_pool,
            sync_error: '',
          });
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
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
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
            sync_error: msg,
          });
          throw err;
        }
      },
    );
  }

  async syncClusterQuiet(nodeIds?: string[]): Promise<void> {
    const allNodes = nodeIds && nodeIds.length > 0 ? this.resolveNodes(nodeIds) : this.db.listNodes();
    const nodes = allNodes.filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);
    if (nodes.length === 0) return;

    await runWithConcurrency(nodes, 4, async (node) => {
      try {
        const snap = await this.artexClient.fetchClusterSnapshot(node);
        this.db.upsertSnapshot({
          node_id: node.id,
          synced_at: nowIso(),
          stats: snap.stats,
          tasks: snap.tasks,
          findings: snap.findings,
          finding_stats: snap.finding_stats,
          pending_intercepts: snap.pending_intercepts,
          token_usage: snap.token_usage,
          llm_pool: snap.llm_pool,
          sync_error: '',
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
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
          sync_error: msg,
        });
      }
    });
  }

  startBatchDispatchJob(params: BatchDispatchParams): JobRecord {
    const targets = parseTargetsText(params.targets_text || '');
    if (targets.length === 0) throw new Error('请至少输入一个有效目标');

    const allNodes =
      params.node_ids && params.node_ids.length > 0
        ? this.resolveNodes(params.node_ids)
        : this.db.listNodes().filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);

    const activeCounts: Record<string, number> = {};
    for (const snap of this.db.listSnapshots()) {
      activeCounts[snap.node_id] = snap.tasks.filter((t) =>
        ['running', 'queued'].includes(String(t.status || '').toLowerCase()),
      ).length;
    }

    const assignments = assignTargetsToNodes(
      targets,
      allNodes,
      params.strategy || 'least_busy',
      activeCounts,
      params.tag_filter,
    );
    if (assignments.length === 0) {
      throw new Error('没有符合条件的目标节点可执行分发');
    }

    const grouped = new Map<string, { node: NodePublic; targets: ParsedTarget[] }>();
    for (const a of assignments) {
      let bucket = grouped.get(a.node.id);
      if (!bucket) {
        bucket = { node: a.node, targets: [] };
        grouped.set(a.node.id, bucket);
      }
      bucket.targets.push(a.target);
    }
    const targetNodes = Array.from(grouped.values()).map((b) => b.node);

    return this.createAndLaunch(
      'dispatch',
      {
        strategy: params.strategy,
        total_targets: assignments.length,
        scope_mode: params.scope_mode,
      },
      targetNodes,
      () => singleStepTemplate('dispatch', '下发渗透任务与 Scope'),
      5,
      async (jobId, node, steps) => {
        this.updateStep(jobId, node.id, steps, 'dispatch', 'running');
        const list = grouped.get(node.id)?.targets || [];
        let okCount = 0;
        let failCount = 0;

        for (const t of list) {
          const fill = (tpl: string) => tpl.replace(/\{target\}/g, t.target);
          const taskName = t.name || (params.name_template ? fill(params.name_template) : t.target);
          const description = fill(params.description_template || 'Assess target {target}');
          const goal = t.goal || fill(params.goal_template || 'Perform thorough authorized security assessment on {target} and collect verified evidence.');

          const body: Record<string, unknown> = {
            name: taskName,
            description,
            goal,
          };
          if (params.timeout_seconds && params.timeout_seconds > 0) {
            body.timeout_seconds = params.timeout_seconds;
          }
          if (params.target_gate !== undefined) {
            body.target_gate = params.target_gate;
          }
          if (params.seed_first_intent !== undefined) {
            body.seed_first_intent = params.seed_first_intent;
          }
          if (params.llm_rotate !== undefined) {
            body.llm_rotate = params.llm_rotate;
          }
          if (params.coverage_enabled !== undefined) {
            body.coverage_enabled = params.coverage_enabled;
          }

          try {
            const created = await this.artexClient.createTask(node, body);
            const remoteId = String(created.id ?? '');
            const scope = inferTaskScope(t.target, params.scope_mode || 'auto');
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
            });
            okCount++;
            this.log(
              jobId,
              node.id,
              `[dispatch] 已创建任务 #${remoteId || '?'} -> ${t.target}${scope ? ` (scope=${scope.kind}:${scope.value})` : ''}`,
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
            });
            failCount++;
            this.log(jobId, node.id, `[dispatch] 目标 ${t.target} 下发失败: ${msg}`);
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

  retryDeployNode(jobId: string, nodeId: string): JobRecord {
    const job = this.db.getJob(jobId);
    if (!job) throw new Error('任务不存在');
    if (job.kind !== 'deploy') throw new Error('仅支持对批量部署任务进行单节点断点重试');
    const node = this.db.getNode(nodeId);
    if (!node) throw new Error('节点不存在');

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

    const params = job.params as unknown as DeployParams;
    void this.executeJobNodes(jobId, [node], 1, (jid, n, steps) =>
      this.runDeployNode(jid, n, steps, params),
    );
    return this.db.getJob(jobId)!;
  }
}
