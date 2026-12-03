import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { ArtexClient } from './artex-client.js';
import type { FleetConfig } from './config.js';
import type { FleetDB } from './db.js';
import type { FleetOrchestrator } from './deployer.js';
import {
  assignTargetsToNodes,
  deduplicateFindings,
  inferTaskScope,
  parseTargetsText,
  renderClusterHtmlReport,
  renderClusterMarkdownReport,
} from './phase3.js';
import { runPreflight } from './preflight.js';
import { SSHConnection, shellQuote } from './ssh.js';
import type { AutoSyncScheduler } from './scheduler.js';
import {
  composeArgs,
  parseBulkNodesText,
  renderArtexEnv,
  renderImageComposeYaml,
  renderSelinuxOverlayYaml,
} from './templates.js';
import type { TunnelManager } from './tunnel.js';
import type {
  BatchDispatchParams,
  DeployParams,
  FleetSettings,
  LLMTemplateInput,
  NodeInput,
} from './types.js';

function signPanelToken(secret: string): string {
  const payload = Buffer.from(
    JSON.stringify({ sub: 'fleet-admin', exp: Date.now() + 7 * 24 * 3600 * 1000 }),
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyPanelToken(token: string, secret: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (sig.length !== expected.length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: number };
    return typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

function csvEscape(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export interface RouterDeps {
  config: FleetConfig;
  db: FleetDB;
  masterKey: Buffer;
  tunnels: TunnelManager;
  artexClient: ArtexClient;
  orchestrator: FleetOrchestrator;
  scheduler?: AutoSyncScheduler;
}

export function createApiApp(deps: RouterDeps): express.Express {
  const { config, db, masterKey, tunnels, artexClient, orchestrator, scheduler } = deps;
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  const panelSecret = crypto
    .createHmac('sha256', masterKey)
    .update('artex-fleet-panel-session-v1')
    .digest('hex');

  const panelAuthEnabled = config.adminPassword !== '';

  // Panel auth middleware (only active when FLEET_ADMIN_PASSWORD is set)
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    if (!panelAuthEnabled) return next();
    if (req.path === '/health' || req.path.startsWith('/panel-auth/')) return next();

    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const queryTok = typeof req.query.token === 'string' ? req.query.token : '';
    const tok = bearer || queryTok;
    if (!tok || !verifyPanelToken(tok, panelSecret)) {
      res.status(401).json({ error: 'Panel authentication required' });
      return;
    }
    next();
  });

  app.get('/api/panel-auth/status', (_req, res) => {
    res.json({ auth_required: panelAuthEnabled });
  });

  app.post('/api/panel-auth/login', (req, res) => {
    if (!panelAuthEnabled) {
      res.json({ token: '', auth_required: false });
      return;
    }
    const pw = typeof req.body?.password === 'string' ? req.body.password : '';
    const a = Buffer.from(pw);
    const b = Buffer.from(config.adminPassword);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.status(401).json({ error: '管理密码错误' });
      return;
    }
    res.json({ token: signPanelToken(panelSecret), auth_required: true });
  });

  app.get('/api/health', (_req, res) => {
    const nodes = db.listNodes();
    const running = nodes.filter((n) => n.status === 'running').length;
    res.json({
      ok: true,
      auth_required: panelAuthEnabled,
      total_nodes: nodes.length,
      running_nodes: running,
      active_tunnels: tunnels.listTunnels().length,
      defaults: {
        skills_dir: config.defaultSkillsDir,
        image_prefix: config.defaultImagePrefix,
        git_repo: config.defaultGitRepo,
        git_branch: config.defaultGitBranch,
      },
    });
  });

  // ── Nodes CRUD & Bulk Import ──────────────────────────────────────────────
  app.get('/api/nodes', (_req, res) => {
    res.json({ nodes: db.listNodes() });
  });

  app.get('/api/nodes/:id', (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    res.json({ node });
  });

  app.post('/api/nodes', (req, res) => {
    const body = req.body as Partial<NodeInput>;
    if (!body.host?.trim()) {
      res.status(400).json({ error: '服务器地址不能为空' });
      return;
    }
    const created = db.createNode({
      name: body.name?.trim() || body.host.trim(),
      host: body.host.trim(),
      ssh_port: body.ssh_port ?? 22,
      ssh_user: body.ssh_user || 'root',
      auth_type: body.auth_type || (body.ssh_private_key ? 'key' : 'password'),
      ssh_password: body.ssh_password,
      ssh_private_key: body.ssh_private_key,
      ssh_passphrase: body.ssh_passphrase,
      use_sudo: body.use_sudo,
      sudo_password: body.sudo_password,
      tags: Array.isArray(body.tags) ? body.tags : [],
      deploy_dir: body.deploy_dir || '/opt/artex',
      deploy_mode: body.deploy_mode || 'image',
      artex_bind_addr: body.artex_bind_addr || '127.0.0.1',
      artex_port: body.artex_port ?? 8787,
      access_mode: body.access_mode || 'tunnel',
      artex_password: body.artex_password,
    });
    res.status(201).json({ node: created });
  });

  app.post('/api/nodes/bulk-import', (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    const dryRun = Boolean(req.body?.dry_run);
    const parsed = parseBulkNodesText(text);

    if (dryRun) {
      res.json({
        preview: parsed.items.map((item) => ({
          name: item.name,
          host: item.host,
          ssh_port: item.ssh_port,
          ssh_user: item.ssh_user,
          has_password: Boolean(item.ssh_password),
          tags: item.tags,
        })),
        errors: parsed.errors,
      });
      return;
    }

    const created = parsed.items.map((item) => db.createNode(item));
    res.status(201).json({ created, errors: parsed.errors });
  });

  app.put('/api/nodes/:id', (req, res) => {
    const updated = db.updateNode(req.params.id, req.body as Partial<NodeInput>);
    if (!updated) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    res.json({ node: updated });
  });

  app.delete('/api/nodes/:id', (req, res) => {
    tunnels.closeTunnel(req.params.id);
    const ok = db.deleteNode(req.params.id);
    if (!ok) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/nodes/:id/reveal-artex-password', (req, res) => {
    const secrets = db.getNodeSecrets(req.params.id);
    if (!secrets) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    res.json({ password: secrets.artex_password });
  });

  // ── Preflight, Logs & Containers ──────────────────────────────────────────
  app.post('/api/nodes/:id/preflight', async (req, res) => {
    const node = db.getNode(req.params.id);
    const secrets = db.getNodeSecrets(req.params.id);
    if (!node || !secrets) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    let conn: SSHConnection | null = null;
    try {
      conn = await SSHConnection.connect(node, secrets);
      const pre = await runPreflight(conn, node, secrets);
      let initialized = node.artex_initialized;
      if (pre.derived_status === 'running') {
        try {
          const st = await artexClient.authStatus(node);
          initialized = st.initialized;
        } catch {
          // ignore
        }
      }
      db.updateNodeRuntime(node.id, {
        os_info: pre.os_info,
        docker_info: pre.docker_info,
        status: pre.derived_status,
        artex_initialized: initialized,
        last_seen_at: new Date().toISOString(),
        last_error: '',
      });
      res.json({ node: db.getNode(node.id), preflight: pre });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      db.updateNodeRuntime(node.id, { status: 'error', last_error: msg });
      res.status(502).json({ error: msg, node: db.getNode(node.id) });
    } finally {
      conn?.close();
    }
  });

  app.get('/api/nodes/:id/logs', async (req, res) => {
    const node = db.getNode(req.params.id);
    const secrets = db.getNodeSecrets(req.params.id);
    if (!node || !secrets) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const tail = Math.max(10, Math.min(1000, Number(req.query.tail) || 150));
    const service = typeof req.query.service === 'string' ? req.query.service.trim() : '';
    const useSudo = Boolean(node.use_sudo && node.ssh_user !== 'root');

    let conn: SSHConnection | null = null;
    try {
      conn = await SSHConnection.connect(node, secrets);
      const cArgs = composeArgs((node.os_info.selinux || '').toLowerCase() === 'enforcing');
      const svcArg = service ? ` ${shellQuote(service)}` : '';
      const result = await conn.execChecked(
        `cd ${shellQuote(node.deploy_dir || '/opt/artex')} && docker compose ${cArgs} logs --no-color --tail=${tail}${svcArg}`,
        { sudo: useSudo, sudoPassword: secrets.sudo_password, timeoutMs: 25000 },
      );
      res.json({ logs: result.stdout + result.stderr });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      conn?.close();
    }
  });

  app.get('/api/nodes/:id/containers', async (req, res) => {
    const node = db.getNode(req.params.id);
    const secrets = db.getNodeSecrets(req.params.id);
    if (!node || !secrets) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const useSudo = Boolean(node.use_sudo && node.ssh_user !== 'root');
    let conn: SSHConnection | null = null;
    try {
      conn = await SSHConnection.connect(node, secrets);
      const cArgs = composeArgs((node.os_info.selinux || '').toLowerCase() === 'enforcing');
      const result = await conn.exec(
        `cd ${shellQuote(node.deploy_dir || '/opt/artex')} && docker compose ${cArgs} ps -a --format json`,
        { sudo: useSudo, sudoPassword: secrets.sudo_password, timeoutMs: 20000 },
      );
      const containers: unknown[] = [];
      for (const line of result.stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) containers.push(...parsed);
          else containers.push(parsed);
        } catch {
          // ignore non-json line
        }
      }
      res.json({ containers, raw: result.stdout + result.stderr });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      conn?.close();
    }
  });

  // ── SSH Tunnel Pool ───────────────────────────────────────────────────────
  app.get('/api/tunnels', (_req, res) => {
    res.json({ tunnels: tunnels.listTunnels() });
  });

  app.post('/api/nodes/:id/tunnel', async (req, res) => {
    try {
      const tunnel = await tunnels.ensureTunnel(req.params.id);
      res.json({ tunnel });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/nodes/:id/tunnel', (req, res) => {
    const closed = tunnels.closeTunnel(req.params.id);
    res.json({ ok: closed });
  });

  // ── Deploy Preview & Batch Jobs ───────────────────────────────────────────
  app.post('/api/deploy/preview', (req, res) => {
    const body = req.body as Partial<DeployParams>;
    const deployMode = body.deploy_mode || 'image';
    const imagePrefix = (body.image_prefix || config.defaultImagePrefix).trim();
    const imageTag = (body.image_tag || 'latest').trim();
    const tpl = body.llm_template_id ? db.getLLMTemplate(body.llm_template_id) : null;

    const envPreview = renderArtexEnv({
      postgresPassword: 'auto-generated-secret',
      runnerToken: 'auto-generated-runner-token',
      bindAddr: body.artex_bind_addr || '127.0.0.1',
      artexPort: body.artex_port ?? 8787,
      artexProxyPort: body.artex_proxy_port ?? 8788,
      imageTag,
      version: deployMode === 'image' ? imageTag : body.git_branch || 'main',
      anthropicApiKey: tpl?.format === 'anthropic' ? tpl.api_key : undefined,
      openaiApiKey: tpl && tpl.format !== 'anthropic' ? tpl.api_key : undefined,
      llmProvider: tpl?.format,
      llmModel: tpl?.model,
      llmBaseUrl: tpl?.base_url,
      redactSecrets: true,
    });

    const composePreview =
      deployMode === 'image'
        ? renderImageComposeYaml({ imagePrefix, imageTag })
        : `# 源码模式将克隆 ${body.git_repo || config.defaultGitRepo} (${body.git_branch || config.defaultGitBranch})\n# 并使用仓库内置的 docker-compose.yml 本地构建 4 个镜像`;

    res.json({
      env_preview: envPreview,
      compose_preview: composePreview,
      selinux_overlay: renderSelinuxOverlayYaml(),
    });
  });

  app.post('/api/jobs/deploy', (req, res) => {
    try {
      const params = req.body as DeployParams;
      if (params.password_mode === 'shared') {
        const pw = params.shared_artex_password || '';
        const bytes = Buffer.byteLength(pw, 'utf8');
        if (pw.length < 12 || bytes > 72) {
          res.status(400).json({ error: 'ARTEX 管理员密码长度必须在 12 到 72 字节之间' });
          return;
        }
      }
      const job = orchestrator.startDeployJob(params);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/jobs/preflight', (req, res) => {
    try {
      const nodeIds = Array.isArray(req.body?.node_ids) ? (req.body.node_ids as string[]) : [];
      const job = orchestrator.startPreflightJob(nodeIds);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/jobs/lifecycle', (req, res) => {
    try {
      const action = req.body?.action as 'start' | 'stop' | 'restart' | 'upgrade' | 'uninstall';
      const nodeIds = Array.isArray(req.body?.node_ids) ? (req.body.node_ids as string[]) : [];
      if (!['start', 'stop', 'restart', 'upgrade', 'uninstall'].includes(action)) {
        res.status(400).json({ error: '无效的生命周期动作' });
        return;
      }
      const job = orchestrator.startLifecycleJob(action, nodeIds, {
        image_tag: req.body?.image_tag,
        remove_volumes: Boolean(req.body?.remove_volumes),
        remove_files: Boolean(req.body?.remove_files),
      });
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/jobs/sync-llm', (req, res) => {
    try {
      const nodeIds = Array.isArray(req.body?.node_ids) ? (req.body.node_ids as string[]) : [];
      const templateId = String(req.body?.template_id || '');
      const job = orchestrator.startLLMSyncJob(nodeIds, templateId);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/jobs/sync-skills', (req, res) => {
    try {
      const nodeIds = Array.isArray(req.body?.node_ids) ? (req.body.node_ids as string[]) : [];
      const skillsDir = typeof req.body?.skills_dir === 'string' ? req.body.skills_dir : config.defaultSkillsDir;
      const job = orchestrator.startSkillsSyncJob(nodeIds, skillsDir);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/jobs/backup', (req, res) => {
    try {
      const nodeIds = Array.isArray(req.body?.node_ids) ? (req.body.node_ids as string[]) : [];
      const job = orchestrator.startBackupJob(nodeIds);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/jobs/sync-cluster', (req, res) => {
    try {
      const nodeIds = Array.isArray(req.body?.node_ids) ? (req.body.node_ids as string[]) : undefined;
      const job = orchestrator.startClusterSyncJob(nodeIds);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/jobs', (req, res) => {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 30));
    res.json({ jobs: db.listJobs(limit) });
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = db.getJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ job });
  });

  app.get('/api/jobs/:id/stream', (req, res) => {
    const job = db.getJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const send = (payload: unknown) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    send({ type: 'snapshot', job });

    const unsubscribe = orchestrator.subscribeJob(job.id, (ev) => {
      send(ev);
    });

    const keepalive = setInterval(() => {
      res.write(': ping\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(keepalive);
      unsubscribe();
    });
  });

  app.post('/api/jobs/:id/nodes/:nodeId/retry', (req, res) => {
    try {
      const job = orchestrator.retryDeployNode(req.params.id, req.params.nodeId);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── LLM Templates ─────────────────────────────────────────────────────────
  app.get('/api/llm-templates', (_req, res) => {
    res.json({ templates: db.listLLMTemplates() });
  });

  app.post('/api/llm-templates', (req, res) => {
    try {
      const body = req.body as Partial<LLMTemplateInput>;
      if (!body.name?.trim() || !body.model?.trim() || !body.format) {
        res.status(400).json({ error: '名称、Format 和 Model 不能为空' });
        return;
      }
      const created = db.createLLMTemplate({
        name: body.name.trim(),
        format: body.format,
        base_url: body.base_url || '',
        proxy: body.proxy || '',
        model: body.model.trim(),
        api_key: body.api_key || '',
        is_default: body.is_default,
        priority: body.priority,
        streaming: body.streaming,
        context_window_k: body.context_window_k,
        max_tokens: body.max_tokens,
      });
      res.status(201).json({ template: created });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/llm-templates/:id', (req, res) => {
    try {
      const updated = db.updateLLMTemplate(req.params.id, req.body as Partial<LLMTemplateInput>);
      if (!updated) {
        res.status(404).json({ error: '模板不存在' });
        return;
      }
      res.json({ template: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/llm-templates/:id', (req, res) => {
    const ok = db.deleteLLMTemplate(req.params.id);
    if (!ok) {
      res.status(404).json({ error: '模板不存在' });
      return;
    }
    res.json({ ok: true });
  });

  // ── Backups ───────────────────────────────────────────────────────────────
  app.get('/api/backups', (_req, res) => {
    res.json({ backups: db.listBackups() });
  });

  app.get('/api/backups/:id/download', (req, res) => {
    const b = db.getBackup(req.params.id);
    if (!b) {
      res.status(404).json({ error: '备份记录不存在' });
      return;
    }
    const resolved = path.resolve(b.file_path);
    const baseDir = path.resolve(config.backupsDir);
    if (!resolved.startsWith(baseDir + path.sep) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: '备份文件不存在或路径无效' });
      return;
    }
    res.download(resolved, b.file_name);
  });

  app.delete('/api/backups/:id', (req, res) => {
    const b = db.getBackup(req.params.id);
    if (!b) {
      res.status(404).json({ error: '备份记录不存在' });
      return;
    }
    const resolved = path.resolve(b.file_path);
    const baseDir = path.resolve(config.backupsDir);
    if (resolved.startsWith(baseDir + path.sep) && fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
    db.deleteBackup(b.id);
    res.json({ ok: true });
  });

  // ── Phase 3: Settings, Batch Dispatch, Intercept Inbox, Telemetry ─────────
  app.get('/api/settings/fleet', (_req, res) => {
    res.json({
      settings: db.getFleetSettings(),
      auto_sync: scheduler?.getStatus() ?? null,
    });
  });

  app.put('/api/settings/fleet', (req, res) => {
    const body = req.body as Partial<FleetSettings>;
    const settings = db.saveFleetSettings(body);
    scheduler?.reconfigure();
    res.json({
      settings,
      auto_sync: scheduler?.getStatus() ?? null,
    });
  });

  app.post('/api/dispatch/preview', (req, res) => {
    try {
      const body = req.body as Partial<BatchDispatchParams>;
      const targets = parseTargetsText(body.targets_text || '');
      const candidateNodes =
        Array.isArray(body.node_ids) && body.node_ids.length > 0
          ? body.node_ids.map((id) => db.getNode(id)).filter((n): n is NonNullable<typeof n> => Boolean(n))
          : db
              .listNodes()
              .filter((n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt);

      const activeCounts: Record<string, number> = {};
      for (const snap of db.listSnapshots()) {
        activeCounts[snap.node_id] = snap.tasks.filter((t) =>
          ['running', 'queued'].includes(String(t.status || '').toLowerCase()),
        ).length;
      }

      const assignments = assignTargetsToNodes(
        targets,
        candidateNodes,
        body.strategy || 'least_busy',
        activeCounts,
        body.tag_filter,
      );

      res.json({
        targets_count: targets.length,
        nodes_count: candidateNodes.length,
        assignments: assignments.map((a) => {
          const scope = inferTaskScope(a.target.target, body.scope_mode || 'auto');
          return {
            node_id: a.node.id,
            node_name: a.node.name,
            target: a.target.target,
            name: a.target.name || (body.name_template ? body.name_template.replace(/\{target\}/g, a.target.target) : a.target.target),
            scope_preview: scope ? `${scope.kind}:${scope.value}` : '无',
          };
        }),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/jobs/dispatch', (req, res) => {
    try {
      const job = orchestrator.startBatchDispatchJob(req.body as BatchDispatchParams);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/dispatch/history', (req, res) => {
    const limit = Math.max(1, Math.min(300, Number(req.query.limit) || 100));
    res.json({ records: db.listDispatchRecords(limit) });
  });

  app.post('/api/jobs/tasks/control', (req, res) => {
    try {
      const action = req.body?.action as 'pause' | 'resume';
      const items = Array.isArray(req.body?.items)
        ? (req.body.items as Array<{ node_id: string; task_ids: string[] }>)
        : [];
      if (action !== 'pause' && action !== 'resume') {
        res.status(400).json({ error: 'action 必须为 pause 或 resume' });
        return;
      }
      const job = orchestrator.startBatchTaskControlJob(items, action);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/intercepts/pending', async (req, res) => {
    if (req.query.refresh === '1') {
      await orchestrator.syncClusterQuiet();
    }
    const nodes = db.listNodes();
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const snapshots = db.listSnapshots();
    const pending: Array<Record<string, unknown>> = [];

    for (const snap of snapshots) {
      const node = nodeMap.get(snap.node_id);
      for (const item of snap.pending_intercepts || []) {
        pending.push({
          ...item,
          _node_id: snap.node_id,
          _node_name: node?.name || snap.node_id,
          _node_host: node?.host || '',
        });
      }
    }

    pending.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    res.json({ pending, auto_sync: scheduler?.getStatus() ?? null });
  });

  app.post('/api/intercepts/decide', async (req, res) => {
    try {
      const nodeId = String(req.body?.node_id || '');
      const pendingId = Number(req.body?.pending_id);
      const decision = req.body?.decision as 'allowed' | 'denied';
      if (!nodeId || !Number.isInteger(pendingId) || pendingId <= 0 || (decision !== 'allowed' && decision !== 'denied')) {
        res.status(400).json({ error: '无效的审批参数' });
        return;
      }
      const node = db.getNode(nodeId);
      if (!node) {
        res.status(404).json({ error: '节点不存在' });
        return;
      }
      const result = await artexClient.decideIntercept(node, pendingId, decision);
      void orchestrator.syncClusterQuiet([node.id]);
      res.json({ ok: true, result });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/intercepts/batch-decide', async (req, res) => {
    try {
      const decision = req.body?.decision as 'allowed' | 'denied';
      const items = Array.isArray(req.body?.items)
        ? (req.body.items as Array<{ node_id: string; pending_id: number }>)
        : [];
      if ((decision !== 'allowed' && decision !== 'denied') || items.length === 0) {
        res.status(400).json({ error: '请选择待审批条目并指定 allowed/denied' });
        return;
      }

      const byNode = new Map<string, number[]>();
      for (const it of items) {
        const pid = Number(it.pending_id);
        if (!it.node_id || !Number.isInteger(pid) || pid <= 0) continue;
        const arr = byNode.get(it.node_id) || [];
        arr.push(pid);
        byNode.set(it.node_id, arr);
      }

      const results: Array<{ node_id: string; ok: boolean; count: number; error?: string }> = [];
      await Promise.all(
        Array.from(byNode.entries()).map(async ([nodeId, ids]) => {
          const node = db.getNode(nodeId);
          if (!node) {
            results.push({ node_id: nodeId, ok: false, count: ids.length, error: '节点不存在' });
            return;
          }
          try {
            await artexClient.batchDecideIntercepts(node, ids, decision);
            results.push({ node_id: nodeId, ok: true, count: ids.length });
          } catch (err) {
            results.push({
              node_id: nodeId,
              ok: false,
              count: ids.length,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }),
      );

      void orchestrator.syncClusterQuiet(Array.from(byNode.keys()));
      res.json({ results });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/cluster/telemetry', (_req, res) => {
    const nodes = db.listNodes();
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const snapshots = db.listSnapshots();

    const byNode: Array<Record<string, unknown>> = [];
    const pools: Array<Record<string, unknown>> = [];
    const totals = {
      calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 0,
      cost_eur: 0,
      tripped_providers: 0,
      degraded_providers: 0,
    };

    for (const snap of snapshots) {
      const node = nodeMap.get(snap.node_id);
      const nodeName = node?.name || snap.node_id;
      const byProfile = Array.isArray((snap.token_usage as { by_profile?: unknown })?.by_profile)
        ? ((snap.token_usage as { by_profile: Array<Record<string, unknown>> }).by_profile)
        : [];

      let nodeCalls = 0;
      let nodeIn = 0;
      let nodeOut = 0;
      let nodeCost = 0;
      for (const p of byProfile) {
        const calls = Number(p.calls || 0);
        const inp = Number(p.input_tokens || 0);
        const out = Number(p.output_tokens || 0);
        const cr = Number(p.cache_read_tokens || 0);
        const cw = Number(p.cache_write_tokens || 0);
        const cost = Number(p.cost_eur || 0);
        nodeCalls += calls;
        nodeIn += inp;
        nodeOut += out;
        nodeCost += cost;
        totals.calls += calls;
        totals.input_tokens += inp;
        totals.output_tokens += out;
        totals.cache_read_tokens += cr;
        totals.cache_write_tokens += cw;
        totals.cost_eur += cost;
      }
      totals.total_tokens += nodeIn + nodeOut;

      byNode.push({
        node_id: snap.node_id,
        node_name: nodeName,
        synced_at: snap.synced_at,
        calls: nodeCalls,
        input_tokens: nodeIn,
        output_tokens: nodeOut,
        total_tokens: nodeIn + nodeOut,
        cost_eur: nodeCost,
        by_profile: byProfile,
      });

      const poolObj = snap.llm_pool as {
        enabled?: boolean;
        bind_fallback?: boolean;
        chain?: Array<Record<string, unknown>>;
      };
      const chain = Array.isArray(poolObj?.chain) ? poolObj.chain : [];
      for (const m of chain) {
        if (m.state === 'tripped') totals.tripped_providers++;
        if (m.state === 'degraded') totals.degraded_providers++;
      }
      pools.push({
        node_id: snap.node_id,
        node_name: nodeName,
        enabled: Boolean(poolObj?.enabled),
        bind_fallback: Boolean(poolObj?.bind_fallback),
        chain,
      });
    }

    res.json({ totals, by_node: byNode, pools });
  });

  app.post('/api/jobs/llm-pool/reset', (req, res) => {
    try {
      const nodeIds = Array.isArray(req.body?.node_ids) ? (req.body.node_ids as string[]) : [];
      const job = orchestrator.startLLMPoolResetJob(nodeIds);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/nodes/:id/findings/:findingId', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    try {
      const finding = await artexClient.getFindingDetail(node, req.params.findingId);
      res.json({ finding });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Cluster Aggregation & Export ──────────────────────────────────────────
  const buildClusterState = () => {
    const nodes = db.listNodes();
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const snapshots = db.listSnapshots();

    const tasks: Array<Record<string, unknown>> = [];
    const findings: Array<Record<string, unknown>> = [];
    const severityCounts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
    let pendingInterceptsCount = 0;
    let totalTokens = 0;
    let totalCostEur = 0;
    let trippedProvidersCount = 0;

    for (const snap of snapshots) {
      const node = nodeMap.get(snap.node_id);
      const nodeName = node?.name || snap.node_id;
      const nodeHost = node?.host || '';

      pendingInterceptsCount += (snap.pending_intercepts || []).length;

      const byProfile = Array.isArray((snap.token_usage as { by_profile?: unknown })?.by_profile)
        ? ((snap.token_usage as { by_profile: Array<Record<string, unknown>> }).by_profile)
        : [];
      for (const p of byProfile) {
        totalTokens += Number(p.input_tokens || 0) + Number(p.output_tokens || 0);
        totalCostEur += Number(p.cost_eur || 0);
      }

      const chain = Array.isArray((snap.llm_pool as { chain?: unknown })?.chain)
        ? ((snap.llm_pool as { chain: Array<Record<string, unknown>> }).chain)
        : [];
      for (const m of chain) {
        if (m.state === 'tripped') trippedProvidersCount++;
      }

      for (const t of snap.tasks) {
        tasks.push({ ...t, _node_id: snap.node_id, _node_name: nodeName, _node_host: nodeHost });
      }
      for (const f of snap.findings) {
        const sev = String(f.severity || f.Severity || 'info').toLowerCase();
        if (sev in severityCounts) {
          severityCounts[sev as keyof typeof severityCounts]++;
        } else {
          severityCounts.info++;
        }
        findings.push({ ...f, _node_id: snap.node_id, _node_name: nodeName, _node_host: nodeHost });
      }
    }

    const dedupedFindings = deduplicateFindings(findings);
    return {
      nodes,
      nodeMap,
      snapshots,
      tasks,
      findings,
      dedupedFindings,
      severityCounts,
      pendingInterceptsCount,
      totalTokens,
      totalCostEur,
      trippedProvidersCount,
    };
  };

  app.get('/api/cluster/summary', (_req, res) => {
    const state = buildClusterState();
    res.json({
      snapshots: state.snapshots.map((s) => ({
        node_id: s.node_id,
        node_name: state.nodeMap.get(s.node_id)?.name || s.node_id,
        synced_at: s.synced_at,
        stats: s.stats,
        finding_stats: s.finding_stats,
        task_count: s.tasks.length,
        finding_count: s.findings.length,
        pending_intercepts_count: (s.pending_intercepts || []).length,
        sync_error: s.sync_error,
      })),
      totals: {
        nodes_synced: state.snapshots.filter((s) => !s.sync_error).length,
        tasks: state.tasks.length,
        findings: state.findings.length,
        deduped_findings: state.dedupedFindings.length,
        pending_intercepts: state.pendingInterceptsCount,
        total_tokens: state.totalTokens,
        cost_eur: state.totalCostEur,
        tripped_providers: state.trippedProvidersCount,
        severity: state.severityCounts,
      },
      auto_sync: scheduler?.getStatus() ?? null,
      tasks: state.tasks,
      findings: state.findings,
      deduped_findings: state.dedupedFindings,
    });
  });

  app.get('/api/cluster/export', (req, res) => {
    const format = String(req.query.format || 'json').toLowerCase();
    const dedup = req.query.dedup === '1';
    const state = buildClusterState();
    const chosenFindings = dedup ? state.dedupedFindings : state.findings;
    const generatedAt = new Date().toISOString();

    if (format === 'md' || format === 'markdown') {
      const md = renderClusterMarkdownReport({
        generatedAt,
        nodesSynced: state.snapshots.filter((s) => !s.sync_error).length,
        tasks: state.tasks,
        findings: chosenFindings,
        severityCounts: state.severityCounts,
        deduplicated: dedup,
      });
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="artex-cluster-report.md"');
      res.send(md);
      return;
    }

    if (format === 'html') {
      const html = renderClusterHtmlReport({
        generatedAt,
        nodesSynced: state.snapshots.filter((s) => !s.sync_error).length,
        tasks: state.tasks,
        findings: chosenFindings,
        severityCounts: state.severityCounts,
        deduplicated: dedup,
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="artex-cluster-report.html"');
      res.send(html);
      return;
    }

    if (format === 'csv') {
      const header = ['node_name', 'node_host', 'finding_id', 'severity', 'title', 'vuln_class', 'status', 'url'];
      const rows = [header.join(',')];
      for (const f of chosenFindings) {
        const nodeLabel = Array.isArray(f._sources)
          ? (f._sources as Array<{ node_name: string }>).map((s) => s.node_name).join('; ')
          : f._node_name;
        rows.push(
          [
            nodeLabel,
            f._node_host ?? '',
            f.finding_id ?? f.id ?? '',
            f.severity ?? '',
            f.title ?? f.name ?? '',
            f.vuln_class ?? f.category ?? '',
            f.status ?? '',
            f.url ?? f.endpoint ?? '',
          ]
            .map(csvEscape)
            .join(','),
        );
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="artex-cluster-findings.csv"');
      res.send(rows.join('\n'));
      return;
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="artex-cluster-export.json"');
    res.send(JSON.stringify({ exported_at: generatedAt, deduplicated: dedup, tasks: state.tasks, findings: chosenFindings }, null, 2));
  });

  // ── Serve Built Frontend SPA ──────────────────────────────────────────────
  if (fs.existsSync(config.webDistDir)) {
    app.use(express.static(config.webDistDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      const indexHtml = path.join(config.webDistDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        next();
      }
    });
  }

  return app;
}
