import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { normalizeArtexBaseUrl, probeDirectArtexUrl, type ArtexClient } from './artex-client.js';
import type { FleetConfig } from './config.js';
import { CredentialClassifierManager } from './credential-classifier.js';
import { normalizeHeartbeatSeconds, normalizeTargetGatePair, type FleetDB } from './db.js';
import { hydrateLazyActivityDetails, runWithConcurrency, type FleetOrchestrator } from './deployer.js';
import {
  buildMultiGroupDispatchPlan,
  csvEscape,
  deduplicateFindings,
  extractCredentialsAndKeys,
  extractImportantHighlights,
  inferTaskScope,
  normalizeDispatchGroups,
  renderClusterHtmlReport,
  renderClusterMarkdownReport,
  renderCredentialsExport,
  renderSessionArchiveMarkdown,
} from './phase3.js';
import {
  buildMarkdownTarArchive,
  renderCombinedReportsHtml,
  renderCombinedReportsMarkdown,
  sanitizeReportFilePart,
} from './reports.js';
import {
  createSub2ApiUserKey,
  deriveArtexTemplateFromSub2Api,
  fetchSub2ApiModelsForKey,
  fetchSub2ApiOverviewInternal,
  normalizeSub2ApiOrigin,
} from './sub2api.js';
import {
  isArtexSubpanelPath,
  isFleetExclusiveApiPath,
  normalizeSubpanelEntryPath,
  type NodeProxyManager,
} from './node-proxy.js';
import { runPreflight } from './preflight.js';
import { ReconForgeManager, testShodanConnection } from './recon-forge.js';
import { SSHConnection, shellQuote } from './ssh.js';
import type { AutoSyncScheduler } from './scheduler.js';
import {
  composeArgs,
  parseBulkNodesText,
  renderArtexEnv,
  renderArtexNginxConfig,
  renderImageComposeYaml,
  renderSelinuxOverlayYaml,
} from './templates.js';
import type { TunnelManager } from './tunnel.js';
import type {
  AccessMode,
  BatchDispatchParams,
  BatchTaskLLMUpdateResult,
  BroadcastTarget,
  ClusterReportSummaryItem,
  ClusterTaskCategoryItem,
  ClusterTaskLLMRow,
  DeployParams,
  FileBatchDedupSummary,
  FileDispatchBatchConfig,
  FileDispatchBatchRecord,
  FileDispatchBatchStatus,
  FleetSettingsPatch,
  GatewayProtocol,
  LLMTemplateInput,
  NodeInput,
  NodePublic,
  ReconConfigPatch,
  ReconPresetId,
  ReconPromptInput,
  ReconRunRequest,
  RemoteNodeTaskTemplate,
  ScopeKindMode,
  SplitXlsxPartItem,
  Sub2ApiDiscoveredModel,
  Sub2ApiOverview,
  TargetGateMode,
  TaskLLMProfileOption,
  TaskLLMStateResponse,
  TaskReportRecord,
  TaskTemplateInput,
} from './types.js';
import {
  buildDeduplicatedAssetFile,
  buildSimpleXlsxBuffer,
  extractCanonicalTargetsFromBuffer,
  extractCredentialsFromBuffer,
  extractScopesFromAttachmentBuffer,
  inspectXlsxSheets,
  type CanonicalAssetTarget,
} from './xlsx-scope.js';

export function buildNodeLogsCommand(deployDir: string, cArgs: string, tail: number, service = ''): string {
  const safeTail = Math.max(10, Math.min(1000, Math.floor(Number(tail) || 150)));
  const dirQ = shellQuote(deployDir || '/opt/artex');
  const svc = service.trim();
  const dockerSvc = svc ? ` ${shellQuote(svc)}` : '';
  const systemdCmd =
    !svc || svc === 'artex'
      ? `journalctl -u artex -n ${safeTail} --no-pager`
      : svc === 'postgres'
        ? `(journalctl -u postgresql -n ${safeTail} --no-pager || journalctl -u postgres -n ${safeTail} --no-pager)`
        : svc === 'redis'
          ? `(journalctl -u redis-server -n ${safeTail} --no-pager || journalctl -u redis -n ${safeTail} --no-pager)`
          : `journalctl -u ${shellQuote(svc)} -n ${safeTail} --no-pager`;

  return [
    `cd ${dirQ} 2>/dev/null || true`,
    'if command -v docker >/dev/null 2>&1 && ( [ -f docker-compose.yml ] || [ -f compose.yaml ] ); then',
    `  docker compose ${cArgs} logs --no-color --tail=${safeTail}${dockerSvc}`,
    'elif command -v journalctl >/dev/null 2>&1; then',
    `  ${systemdCmd}`,
    'elif [ -f artex.log ]; then',
    `  tail -n ${safeTail} artex.log`,
    'else',
    '  echo "节点未安装 Docker Compose，且未找到 journalctl 或 artex.log" >&2; exit 127',
    'fi',
  ].join('\n');
}

export function buildNodeContainersCommand(deployDir: string, cArgs: string): string {
  const dirQ = shellQuote(deployDir || '/opt/artex');
  return [
    `cd ${dirQ} 2>/dev/null || true`,
    'if command -v docker >/dev/null 2>&1 && ( [ -f docker-compose.yml ] || [ -f compose.yaml ] ); then',
    `  docker compose ${cArgs} ps -a --format json`,
    'elif command -v systemctl >/dev/null 2>&1; then',
    '  echo "[native-systemd] artex=$(systemctl is-active artex 2>/dev/null || echo unknown) postgresql=$(systemctl is-active postgresql 2>/dev/null || echo unknown)"',
    'fi',
  ].join('\n');
}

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

function matchesTask(value: unknown, taskId: string): boolean {
  return taskId.trim() !== '' && (typeof value === 'string' || Number.isSafeInteger(value)) && String(value) === taskId;
}

function parseTaskModelSelection(body: {
  llm_template_ids?: string[];
  llm_profile_ids?: Array<number | string>;
  active_llm_profile_id?: number | string | null;
  llm_rotate?: boolean;
}) {
  const templates = body.llm_template_ids ?? [];
  const profiles = body.llm_profile_ids ?? [];
  const validId = (id: unknown) => (typeof id === 'number' || typeof id === 'string') &&
    /^[1-9]\d*$/.test(String(id)) && Number.isSafeInteger(Number(id));
  // An explicit empty chain restores the default pool. Malformed requests must not reset a task.
  if ((!Array.isArray(body.llm_template_ids) && !Array.isArray(body.llm_profile_ids)) ||
      !Array.isArray(templates) || !Array.isArray(profiles) || (templates.length && profiles.length) ||
      templates.some((id) => typeof id !== 'string' || !id.trim()) ||
      !profiles.every(validId) ||
      (body.active_llm_profile_id != null && !validId(body.active_llm_profile_id)) ||
      (body.llm_rotate !== undefined && typeof body.llm_rotate !== 'boolean')) {
    return null;
  }
  return {
    templateIds: [...new Set(templates.map((id) => id.trim()))],
    profileIds: [...new Set(profiles.map(Number))],
    activeId: body.active_llm_profile_id == null ? undefined : Number(body.active_llm_profile_id),
  };
}

export interface RouterDeps {
  config: FleetConfig;
  db: FleetDB;
  masterKey: Buffer;
  tunnels: TunnelManager;
  nodeProxies?: NodeProxyManager;
  artexClient: ArtexClient;
  orchestrator: FleetOrchestrator;
  scheduler?: AutoSyncScheduler;
  reconForge?: ReconForgeManager;
  credentialClassifier?: CredentialClassifierManager;
}

export function createApiApp(deps: RouterDeps): express.Express {
  const { config, db, masterKey, tunnels, nodeProxies, artexClient, orchestrator, scheduler } = deps;
  const reconForge = deps.reconForge ?? new ReconForgeManager(db, config);
  const credentialClassifier = deps.credentialClassifier ?? new CredentialClassifierManager(db);
  const app = express();

  const panelSecret = crypto
    .createHmac('sha256', masterKey)
    .update('artex-fleet-panel-session-v1')
    .digest('hex');

  const sub2apiKeyCache = new Map<string, string>();
  const cacheSub2ApiKeys = (rawMap: Map<string, string>) => {
    sub2apiKeyCache.clear();
    for (const [k, v] of rawMap.entries()) {
      sub2apiKeyCache.set(k, v);
    }
  };
  const resolveSub2ApiKey = async (apiKeyId?: string, explicitKey?: string): Promise<string> => {
    if (explicitKey && explicitKey.trim()) return explicitKey.trim();
    const secrets = db.getSub2ApiSecrets();
    if (apiKeyId === '__client__') return secrets.client_api_key;
    if (apiKeyId && sub2apiKeyCache.has(apiKeyId)) {
      return sub2apiKeyCache.get(apiKeyId) || '';
    }
    if (apiKeyId && secrets.base_url) {
      try {
        const res = await fetchSub2ApiOverviewInternal(secrets);
        cacheSub2ApiKeys(res.rawKeysById);
        if (sub2apiKeyCache.has(apiKeyId)) {
          return sub2apiKeyCache.get(apiKeyId) || '';
        }
      } catch {
        // fall through to client key
      }
    }
    return secrets.client_api_key;
  };

  const panelAuthEnabled = config.adminPassword !== '';

  // Mount same-port ARTEX subpanel reverse proxy BEFORE express.json() so streamed
  // POST/PUT/PATCH bodies and SSE streams pass straight through unmodified.
  if (nodeProxies) {
    nodeProxies.setFallbackResolver(async (nodeId) => {
      const node = db.getNode(nodeId);
      if (!node) return null;
      return artexClient.resolveBaseUrl(node);
    });

    app.use((req: Request, res: Response, next: NextFunction) => {
      const ssoMatch = /^\/__fleet_node_sso\/([^/]+)$/.exec(req.path);
      if (ssoMatch) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.status(405).send('Method Not Allowed');
          return;
        }
        nodeProxies.handleSsoBootstrap(req, res, decodeURIComponent(ssoMatch[1]), true);
        return;
      }

      const proxiedNodeId = nodeProxies.verifyProxyCookie(req.headers.cookie);
      if (!proxiedNodeId) {
        next();
        return;
      }

      const reqPath = req.path;
      const secFetchDest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
      let targetBasePath = nodeProxies.getTargetBasePath(proxiedNodeId);
      if (targetBasePath === undefined) {
        // Signed proxy cookies survive a Fleet restart, while the target cache does not.
        const node = db.getNode(proxiedNodeId);
        const direct = node?.access_mode === 'direct' && node.artex_url;
        const normalized = direct && normalizeArtexBaseUrl(direct);
        targetBasePath = normalized && normalized.ok ? normalized.basePath : '';
      }
      const matchesTargetPrefix =
        Boolean(targetBasePath) &&
        (reqPath === targetBasePath || reqPath.startsWith(`${targetBasePath}/`));
      const effectiveReqPath = matchesTargetPrefix
        ? reqPath.slice(targetBasePath.length) || '/'
        : reqPath;

      if (effectiveReqPath === '/' && secFetchDest === 'iframe') {
        res.redirect(302, '/function/tasks/' + req.url.slice(reqPath.length));
        return;
      }

      if (matchesTargetPrefix && effectiveReqPath === '/') {
        void nodeProxies.proxyHttpRequest(req, res, proxiedNodeId);
        return;
      }

      if (isArtexSubpanelPath(effectiveReqPath, secFetchDest)) {
        void nodeProxies.proxyHttpRequest(req, res, proxiedNodeId);
        return;
      }

      if (effectiveReqPath.startsWith('/api/')) {
        const isExplicitFleet = req.headers['x-fleet-api'] === '1';
        const isExclusive = isFleetExclusiveApiPath(effectiveReqPath);
        const authHeader = req.headers.authorization || '';
        const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const hasFleetPanelToken = bearer !== '' && verifyPanelToken(bearer, panelSecret);
        if (!isExplicitFleet && !isExclusive && !hasFleetPanelToken) {
          void nodeProxies.proxyHttpRequest(req, res, proxiedNodeId);
          return;
        }
      }

      next();
    });
  }

  app.use(express.json({ limit: '10mb' }));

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
      db.addLog({ level: 'warn', category: 'system', title: '面板登录失败：管理密码错误' });
      res.status(401).json({ error: '管理密码错误' });
      return;
    }
    res.json({ token: signPanelToken(panelSecret), auth_required: true });
  });

  app.get('/api/health', (_req, res) => {
    const nodes = db.listNodes();
    const running = nodes.filter((n) => n.status === 'running').length;
    const fsSettings = db.getFleetSettings();
    res.json({
      ok: true,
      auth_required: panelAuthEnabled,
      total_nodes: nodes.length,
      running_nodes: running,
      active_tunnels: tunnels.listTunnels().length,
      defaults: {
        skills_dir: config.defaultSkillsDir,
        image_prefix: fsSettings.custom_image_prefix || config.defaultImagePrefix,
        git_repo: fsSettings.custom_git_repo || config.defaultGitRepo,
        git_branch: fsSettings.custom_git_branch || config.defaultGitBranch,
      },
    });
  });

  // ── Nodes CRUD, Probe & Bulk Import ───────────────────────────────────────
  app.get('/api/nodes', (_req, res) => {
    res.json({ nodes: db.listNodes() });
  });

  app.post('/api/nodes/probe-url', async (req, res) => {
    const rawUrl = typeof req.body?.artex_url === 'string' ? req.body.artex_url : '';
    const password = typeof req.body?.artex_password === 'string' ? req.body.artex_password : '';
    const probe = await probeDirectArtexUrl(rawUrl, password);
    res.json({ probe });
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
    const body = (req.body || {}) as Partial<NodeInput> & { allow_duplicate?: boolean };
    const rawArtexUrl = typeof body.artex_url === 'string' ? body.artex_url.trim() : '';
    let derivedHost = body.host?.trim() || '';
    let derivedPort = body.artex_port;
    let derivedUrl = '';

    if (rawArtexUrl) {
      const norm = normalizeArtexBaseUrl(rawArtexUrl);
      if (!norm.ok) {
        res.status(400).json({ error: norm.error });
        return;
      }
      derivedUrl = norm.url;
      if (!derivedHost) derivedHost = norm.host;
      if (derivedPort === undefined) derivedPort = norm.port;
    }

    if (!derivedHost) {
      res.status(400).json({ error: '服务器地址或 ARTEX URL 不能为空' });
      return;
    }

    const desiredAccessMode: AccessMode = body.access_mode || (derivedUrl ? 'direct' : 'tunnel');
    const existing = !body.allow_duplicate
      ? db.findExistingNodeForUpsert({
          host: derivedHost,
          artex_url: derivedUrl,
          artex_port: derivedPort,
          access_mode: desiredAccessMode,
        })
      : null;

    if (existing) {
      const customName = body.name?.trim() || '';
      const shouldRename = customName !== '' && customName.toLowerCase() !== derivedHost.toLowerCase();
      const mergedTags = Array.from(new Set([...(existing.tags || []), ...(Array.isArray(body.tags) ? body.tags : [])]));
      const patch: Partial<NodeInput> = {
        name: shouldRename ? customName : existing.name,
        host: derivedHost,
        artex_port: derivedPort ?? existing.artex_port,
        access_mode: desiredAccessMode,
        tags: mergedTags,
      };
      if (derivedUrl) patch.artex_url = derivedUrl;
      if (body.ssh_port !== undefined) patch.ssh_port = body.ssh_port;
      if (body.ssh_user) patch.ssh_user = body.ssh_user;
      if (body.auth_type) patch.auth_type = body.auth_type;
      if (body.ssh_password) patch.ssh_password = body.ssh_password;
      if (body.ssh_private_key) patch.ssh_private_key = body.ssh_private_key;
      if (body.ssh_passphrase) patch.ssh_passphrase = body.ssh_passphrase;
      if (body.use_sudo !== undefined) patch.use_sudo = body.use_sudo;
      if (body.sudo_password) patch.sudo_password = body.sudo_password;
      if (body.deploy_dir) patch.deploy_dir = body.deploy_dir;
      if (body.deploy_mode) patch.deploy_mode = body.deploy_mode;
      if (body.artex_bind_addr) patch.artex_bind_addr = body.artex_bind_addr;
      if (body.artex_password) patch.artex_password = body.artex_password;

      tunnels.closeTunnel(existing.id);
      nodeProxies?.closeProxy(existing.id);
      const updated = db.updateNode(existing.id, patch)!;
      db.addLog({
        level: 'info',
        category: 'node',
        node_id: updated.id,
        node_name: updated.name,
        title: `合并更新已有节点「${updated.name}」`,
        detail: `${updated.artex_url || `${updated.host}:${updated.artex_port}`} (${updated.access_mode})`,
      });
      res.status(201).json({ node: updated, merged: true });
      return;
    }

    const created = db.createNode({
      name: body.name?.trim() || derivedHost,
      host: derivedHost,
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
      artex_port: derivedPort ?? 8787,
      artex_url: derivedUrl,
      access_mode: desiredAccessMode,
      artex_password: body.artex_password,
    });
    db.addLog({
      level: 'info',
      category: 'node',
      node_id: created.id,
      node_name: created.name,
      title: `接入节点「${created.name}」`,
      detail: `${created.host}:${created.artex_port} (${created.access_mode})`,
    });
    res.status(201).json({ node: created, merged: false });
  });

  app.post('/api/nodes/deduplicate', (_req, res) => {
    const out = db.deduplicateNodes();
    for (const id of out.removed_ids) {
      tunnels.closeTunnel(id);
      nodeProxies?.closeProxy(id);
    }
    res.json(out);
  });

  app.post('/api/nodes/batch-connect-url', async (req, res) => {
    const rawText = typeof req.body?.urls_text === 'string' ? req.body.urls_text : '';
    const sharedPassword = typeof req.body?.artex_password === 'string' ? req.body.artex_password : '';
    const tags = Array.isArray(req.body?.tags)
      ? (req.body.tags as unknown[]).map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const dryRun = Boolean(req.body?.dry_run);

    const parsedEntries: Array<{ rawLine: string; customName: string; rawUrl: string; linePassword: string }> = [];
    const seenUrls = new Set<string>();

    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      // Support formats:
      // 1) http://1.2.3.4/suffix/
      // 2) node-alias http://1.2.3.4/suffix/
      // 3) http://1.2.3.4/suffix/ | customPass
      const pipeParts = trimmed.split('|').map((p: string) => p.trim());
      const left = pipeParts[0] || '';
      const linePw = pipeParts[1] !== undefined && pipeParts[1] !== '' ? pipeParts[1] : sharedPassword;
      const urlMatch = /(https?:\/\/\S+)/i.exec(left);
      if (!urlMatch) {
        parsedEntries.push({ rawLine: trimmed, customName: '', rawUrl: left, linePassword: linePw });
        continue;
      }
      const rawUrl = urlMatch[1];
      const prefix = left.slice(0, urlMatch.index).trim();
      const norm = normalizeArtexBaseUrl(rawUrl);
      const dedupKey = norm.ok ? norm.url.toLowerCase() : rawUrl.toLowerCase();
      if (seenUrls.has(dedupKey)) continue;
      seenUrls.add(dedupKey);
      parsedEntries.push({ rawLine: trimmed, customName: prefix, rawUrl, linePassword: linePw });
    }

    if (parsedEntries.length === 0) {
      res.status(400).json({ error: '请粘贴至少一行有效的 http:// 或 https:// ARTEX 地址' });
      return;
    }

    const results: Array<{
      raw_url: string;
      normalized_url: string;
      ok: boolean;
      action: 'probed' | 'created' | 'merged' | 'failed';
      node?: NodePublic;
      version: string;
      auth_ok: boolean;
      tasks_count: number;
      error: string;
    }> = new Array(parsedEntries.length);

    const touchedNodeIds: string[] = [];

    await runWithConcurrency(parsedEntries, 4, async (entry, idx) => {
      const probe = await probeDirectArtexUrl(entry.rawUrl, entry.linePassword);
      if (!probe.ok) {
        results[idx] = {
          raw_url: entry.rawUrl,
          normalized_url: probe.normalized_url || entry.rawUrl,
          ok: false,
          action: 'failed',
          version: probe.version,
          auth_ok: probe.auth_ok,
          tasks_count: probe.tasks_count,
          error: probe.error || '连通性测试失败',
        };
        return;
      }

      if (dryRun) {
        results[idx] = {
          raw_url: entry.rawUrl,
          normalized_url: probe.normalized_url,
          ok: true,
          action: 'probed',
          version: probe.version,
          auth_ok: probe.auth_ok,
          tasks_count: probe.tasks_count,
          error: '',
        };
        return;
      }

      const existing = db.findExistingNodeForUpsert({
        host: probe.host,
        artex_url: probe.normalized_url,
        artex_port: probe.port,
        access_mode: 'direct',
      });

      let savedNode: NodePublic;
      let action: 'created' | 'merged';

      if (existing) {
        const shouldRename =
          entry.customName !== '' && entry.customName.toLowerCase() !== probe.host.toLowerCase();
        tunnels.closeTunnel(existing.id);
        nodeProxies?.closeProxy(existing.id);
        savedNode = db.updateNode(existing.id, {
          name: shouldRename ? entry.customName : existing.name,
          host: probe.host,
          artex_port: probe.port,
          artex_url: probe.normalized_url,
          access_mode: 'direct',
          tags: Array.from(new Set([...(existing.tags || []), ...tags])),
          ...(entry.linePassword ? { artex_password: entry.linePassword } : {}),
        })!;
        action = 'merged';
      } else {
        savedNode = db.createNode({
          name: entry.customName || probe.host,
          host: probe.host,
          artex_port: probe.port,
          artex_url: probe.normalized_url,
          access_mode: 'direct',
          tags,
          artex_password: entry.linePassword || undefined,
        });
        action = 'created';
      }

      db.updateNodeRuntime(savedNode.id, {
        status: 'running',
        artex_version: probe.version || savedNode.artex_version,
        artex_initialized: probe.initialized || probe.auth_ok,
        last_seen_at: new Date().toISOString(),
        last_error: '',
      });
      savedNode = db.getNode(savedNode.id)!;
      touchedNodeIds.push(savedNode.id);

      results[idx] = {
        raw_url: entry.rawUrl,
        normalized_url: probe.normalized_url,
        ok: true,
        action,
        node: savedNode,
        version: probe.version,
        auth_ok: probe.auth_ok,
        tasks_count: probe.tasks_count,
        error: '',
      };
    });

    if (!dryRun && touchedNodeIds.length > 0) {
      void orchestrator.syncClusterQuiet(touchedNodeIds);
      void orchestrator.collectSessionIndex(touchedNodeIds).catch(() => undefined);
    }

    res.json({ results });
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

    const created = db.withWriteTransaction(() => parsed.items.map((item) => db.createNode(item)));
    res.status(201).json({ created, errors: parsed.errors });
  });

  app.put('/api/nodes/:id', (req, res) => {
    const patch = { ...(req.body as Partial<NodeInput>) };
    if (typeof patch.artex_url === 'string' && patch.artex_url.trim() !== '') {
      const norm = normalizeArtexBaseUrl(patch.artex_url);
      if (!norm.ok) {
        res.status(400).json({ error: norm.error });
        return;
      }
      patch.artex_url = norm.url;
    }
    const previous = db.getNode(req.params.id);
    const updated = db.updateNode(req.params.id, patch);
    if (!updated) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const tunnelChanged = previous?.host !== updated.host || previous.ssh_port !== updated.ssh_port ||
      previous.ssh_user !== updated.ssh_user || previous.artex_port !== updated.artex_port ||
      previous.access_mode !== updated.access_mode;
    if (tunnelChanged) tunnels.closeTunnel(req.params.id);
    if (tunnelChanged || previous?.artex_url !== updated.artex_url || patch.artex_password !== undefined) {
      nodeProxies?.closeProxy(req.params.id);
    }
    res.json({ node: updated });
  });

  app.delete('/api/nodes/:id', (req, res) => {
    const existing = db.getNode(req.params.id);
    nodeProxies?.closeProxy(req.params.id);
    tunnels.closeTunnel(req.params.id);
    const ok = db.deleteNode(req.params.id);
    if (!ok) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    db.addLog({
      level: 'info',
      category: 'node',
      node_id: req.params.id,
      node_name: existing?.name || '',
      title: `移除节点「${existing?.name || req.params.id}」`,
    });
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
    if (node.access_mode === 'direct' && !node.has_ssh_password && !node.has_ssh_private_key) {
      try {
        const targetUrl = await artexClient.resolveBaseUrl(node);
        const probe = await probeDirectArtexUrl(targetUrl, secrets.artex_password);
        db.updateNodeRuntime(node.id, {
          status: probe.ok ? 'running' : 'error',
          ...(probe.version ? { artex_version: probe.version } : {}),
          artex_initialized: probe.initialized,
          last_seen_at: new Date().toISOString(),
          last_error: probe.ok ? '' : probe.error,
        });
        if (!probe.ok) {
          res.status(502).json({ error: probe.error, node: db.getNode(node.id), probe });
          return;
        }
        res.json({ node: db.getNode(node.id), probe });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        db.updateNodeRuntime(node.id, { status: 'error', last_error: msg });
        res.status(502).json({ error: msg, node: db.getNode(node.id) });
      }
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
        ...(pre.artex_version ? { artex_version: pre.artex_version } : {}),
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
      const result = await conn.execChecked(
        buildNodeLogsCommand(node.deploy_dir || '/opt/artex', cArgs, tail, service),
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
        buildNodeContainersCommand(node.deploy_dir || '/opt/artex', cArgs),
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
    nodeProxies?.closeProxy(req.params.id);
    nodeProxies?.unregisterTarget(req.params.id);
    const closed = tunnels.closeTunnel(req.params.id);
    res.json({ ok: closed });
  });

  app.post('/api/nodes/:id/sso-session', async (req, res) => {
    if (!nodeProxies) {
      res.status(503).json({ error: '子面板代理未启用' });
      return;
    }
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const rawNextPath = typeof req.body?.next_path === 'string' ? req.body.next_path : '/function/tasks/';
    const cleanPath = normalizeSubpanelEntryPath(rawNextPath);
    try {
      const targetBaseUrl = await artexClient.resolveBaseUrl(node);
      let jwt = '';
      let ssoError = '';
      try {
        jwt = await artexClient.ensureJWT(node);
      } catch (e) {
        ssoError = e instanceof Error ? e.message : String(e);
      }
      nodeProxies.registerTarget(node.id, targetBaseUrl, () => artexClient.resolveBaseUrl(node));
      const ticket = nodeProxies.issueSsoTicket(node.id, jwt, cleanPath);
      const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
      res.setHeader('Set-Cookie', nodeProxies.buildProxySetCookieHeader(node.id, isSecure));

      res.json({
        node_id: node.id,
        node_name: node.name,
        proxy_port: config.port,
        auto_logged_in: jwt !== '',
        has_saved_password: node.has_artex_password,
        sso_error: ssoError,
        sso_url: `/__fleet_node_sso/${encodeURIComponent(node.id)}?ticket=${encodeURIComponent(ticket)}`,
        direct_url: cleanPath,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Deploy Preview & Batch Jobs ───────────────────────────────────────────
  app.post('/api/deploy/preview', (req, res) => {
    const body = req.body as Partial<DeployParams>;
    const deployMode = body.deploy_mode || 'image';
    const imagePrefix = (body.image_prefix || config.defaultImagePrefix).trim();
    const imageTag = (body.image_tag || 'latest').trim();
    const firstLlmId =
      (Array.isArray(body.llm_template_ids) && body.llm_template_ids[0]) || body.llm_template_id || '';
    const tpl = firstLlmId ? db.getLLMTemplate(firstLlmId) : null;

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

    let nginxPreview = '';
    if (body.expose_nginx_random_path) {
      try {
        nginxPreview = renderArtexNginxConfig({
          suffix: body.nginx_path_prefix?.trim() || 'a1b2c3d4e5f6g7',
          artexPort: body.artex_port ?? 8787,
          nginxPort: body.nginx_port,
        });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }

    res.json({
      env_preview: envPreview,
      compose_preview: composePreview,
      selinux_overlay: renderSelinuxOverlayYaml(),
      nginx_preview: nginxPreview,
    });
  });

  app.post('/api/jobs/deploy', (req, res) => {
    try {
      const params = req.body as DeployParams;
      if (params.password_mode === 'shared') {
        const pw = params.shared_artex_password || '';
        if (pw !== '') {
          const bytes = Buffer.byteLength(pw, 'utf8');
          if (pw.length < 12 || bytes > 72) {
            res.status(400).json({ error: 'ARTEX 管理员密码长度必须在 12 到 72 字节之间' });
            return;
          }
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
      const templateIds = Array.isArray(req.body?.template_ids)
        ? (req.body.template_ids as string[])
        : req.body?.template_id
          ? [String(req.body.template_id)]
          : [];
      const job = orchestrator.startLLMSyncJob(nodeIds, templateIds);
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
    res.json(db.gatewayTemplateCatalog());
  });

  app.post('/api/llm-templates/cleanup-non-gateway', (req, res) => {
    const { gateway, ids } = req.body || {};
    if (typeof gateway !== 'string' || !Array.isArray(ids) || !ids.every(id => typeof id === 'string')) {
      res.status(400).json({ error: '请先核对网关地址和待删除模板列表' });
      return;
    }
    try {
      const deleted_count = db.cleanupNonGatewayTemplates(gateway, ids);
      db.addLog({ level: 'info', category: 'sub2api', title: `清理非 New API 旧模板 ${deleted_count} 项`, detail: '' });
      res.json({ deleted_count });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/llm-templates', (req, res) => {
    try {
      const body = req.body as Partial<LLMTemplateInput>;
      if (!body.name?.trim() || !body.model?.trim() || !body.format) {
        res.status(400).json({ error: '名称、Format 和 Model 不能为空' });
        return;
      }
      const gateway = db.configuredTemplateGateway();
      if (gateway && normalizeSub2ApiOrigin(body.base_url || '') !== gateway) {
        res.status(400).json({ error: '请使用已配置的 New API 网关地址' });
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
      const gateway = db.configuredTemplateGateway();
      if (gateway && req.body.base_url !== undefined && normalizeSub2ApiOrigin(req.body.base_url) !== gateway) {
        res.status(400).json({ error: '请使用已配置的 New API 网关地址' });
        return;
      }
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

  const pickPreferredModel = (models: Sub2ApiDiscoveredModel[]): Sub2ApiDiscoveredModel | null => {
    if (!models || models.length === 0) return null;
    const chat = models.find((m) => !/embed|whisper|tts|dall-e|moderation|rerank/i.test(m.id));
    return chat || models[0];
  };

  const resolveGatewayAutoKey = (
    secrets: ReturnType<typeof db.getSub2ApiSecrets>,
    overview: Sub2ApiOverview,
    rawKeysById: Map<string, string>,
  ): string => {
    if (secrets.client_api_key.trim()) return secrets.client_api_key.trim();
    for (const k of overview.api_keys || []) {
      if (k.status.toLowerCase() === 'active') {
        const raw = rawKeysById.get(k.id);
        if (raw && raw.trim()) return raw.trim();
      }
    }
    for (const raw of rawKeysById.values()) {
      if (raw && raw.trim()) return raw.trim();
    }
    return '';
  };

  const autoImportDefaultLlmFromGateway = (
    secrets: ReturnType<typeof db.getSub2ApiSecrets>,
    overview: Sub2ApiOverview,
    rawKeysById: Map<string, string>,
  ) => {
    if (!overview.connected || !secrets.enabled) return null;
    const catalog = db.gatewayTemplateCatalog();
    if (catalog.templates.length > 0 || (catalog.gateway && catalog.gateway !== secrets.base_url)) return null;
    const modelObj = pickPreferredModel(overview.models || []);
    const apiKey = resolveGatewayAutoKey(secrets, overview, rawKeysById);
    if (!modelObj || !apiKey) return null;

    const base = overview.base_url || secrets.base_url;
    const derived = deriveArtexTemplateFromSub2Api(base, modelObj.id, {
      format: overview.gateway_type === 'new-api' ? 'openai' : modelObj.suggested_format,
    });
    const name = overview.gateway_type === 'new-api' ? `new-api/${modelObj.id}` : derived.name;
    if (catalog.legacy.some(template => template.name === name)) return null;
    const template = db.createLLMTemplate({
      name,
      format: derived.format,
      base_url: derived.base_url,
      proxy: '',
      model: modelObj.id,
      api_key: apiKey,
      is_default: true,
      priority: 10,
      streaming: true,
      context_window_k: derived.context_window_k,
      max_tokens: 0,
    });
    db.addLog({
      level: 'info',
      category: 'sub2api',
      title: `自动从 ${overview.system_name || overview.gateway_type || '中转网关'} 导入默认模型「${template.name}」`,
      detail: `model=${template.model} format=${template.format} base_url=${template.base_url}`,
    });
    return template;
  };

  // ── Wei-Shaw/sub2api Gateway Integration ──────────────────────────────────
  app.get('/api/sub2api/config', (_req, res) => {
    res.json({ config: db.getSub2ApiConfig() });
  });

  app.put('/api/sub2api/config', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const rawGw = typeof body.gateway_type === 'string' ? body.gateway_type.trim() : undefined;
      const gateway_type: GatewayProtocol | undefined =
        rawGw === 'sub2api' || rawGw === 'new-api' || rawGw === 'auto' ? rawGw : undefined;
      const patch = {
        gateway_type,
        user_id: typeof body.user_id === 'string' ? body.user_id.trim() : undefined,
        base_url:
          typeof body.base_url === 'string'
            ? body.base_url.trim()
              ? normalizeSub2ApiOrigin(body.base_url)
              : ''
            : undefined,
        email: typeof body.email === 'string' ? body.email.trim() : undefined,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
        admin_api_key: typeof body.admin_api_key === 'string' ? body.admin_api_key : undefined,
        password: typeof body.password === 'string' ? body.password : undefined,
        client_api_key: typeof body.client_api_key === 'string' ? body.client_api_key : undefined,
      };
      const saved = db.saveSub2ApiConfig(patch);
      sub2apiKeyCache.clear();

      let autoImportedTemplate = null;
      const autoImportFlag = body.auto_import_default_llm !== false;
      const savedSecrets = db.getSub2ApiSecrets();
      if (autoImportFlag && savedSecrets.enabled && savedSecrets.base_url && db.gatewayTemplateCatalog().templates.length === 0) {
        try {
          const { overview, rawKeysById } = await fetchSub2ApiOverviewInternal(savedSecrets);
          cacheSub2ApiKeys(rawKeysById);
          autoImportedTemplate = autoImportDefaultLlmFromGateway(savedSecrets, overview, rawKeysById);
        } catch {
          // Saving config must succeed even when gateway probe is unreachable
        }
      }

      res.json({ config: saved, auto_imported_template: autoImportedTemplate });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/sub2api/test', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const saved = db.getSub2ApiSecrets();
      const rawGw = typeof body.gateway_type === 'string' ? body.gateway_type.trim() : '';
      const gateway_type: GatewayProtocol =
        rawGw === 'sub2api' || rawGw === 'new-api' || rawGw === 'auto' ? rawGw : saved.gateway_type;
      const secrets = {
        gateway_type,
        user_id:
          typeof body.user_id === 'string' && body.user_id.trim()
            ? body.user_id.trim()
            : saved.user_id,
        base_url:
          typeof body.base_url === 'string' && body.base_url.trim()
            ? normalizeSub2ApiOrigin(body.base_url)
            : saved.base_url,
        email:
          typeof body.email === 'string' && body.email.trim()
            ? body.email.trim()
            : saved.email,
        enabled: typeof body.enabled === 'boolean' ? body.enabled : saved.enabled,
        admin_api_key:
          typeof body.admin_api_key === 'string' && body.admin_api_key.trim()
            ? body.admin_api_key.trim()
            : saved.admin_api_key,
        password:
          typeof body.password === 'string' && body.password
            ? body.password
            : saved.password,
        client_api_key:
          typeof body.client_api_key === 'string' && body.client_api_key.trim()
            ? body.client_api_key.trim()
            : saved.client_api_key,
      };
      if (!secrets.base_url) {
        res.status(400).json({ error: '请填写 Sub2API 网关地址' });
        return;
      }
      const { overview, rawKeysById } = await fetchSub2ApiOverviewInternal(secrets);
      if (secrets.base_url === saved.base_url || !saved.base_url) {
        cacheSub2ApiKeys(rawKeysById);
      }
      const autoImportedTemplate =
        body.auto_import_default_llm !== false
          ? autoImportDefaultLlmFromGateway(secrets, overview, rawKeysById)
          : null;
      res.json({ ok: overview.connected, overview, auto_imported_template: autoImportedTemplate });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/sub2api/overview', async (_req, res) => {
    try {
      const configPub = db.getSub2ApiConfig();
      const secrets = db.getSub2ApiSecrets();
      if (!secrets.base_url) {
        res.json({ config: configPub, overview: null, auto_imported_template: null });
        return;
      }
      const { overview, rawKeysById } = await fetchSub2ApiOverviewInternal(secrets);
      cacheSub2ApiKeys(rawKeysById);
      res.json({ config: configPub, overview, auto_imported_template: null });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/sub2api/models', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        base_url?: string;
        api_key_id?: string;
        api_key?: string;
        platform?: string;
        group_name?: string;
      };
      const secrets = db.getSub2ApiSecrets();
      const targetUrl = body.base_url?.trim() || secrets.base_url;
      if (!targetUrl) {
        res.status(400).json({ error: '请先配置 Sub2API 网关地址' });
        return;
      }
      const key = await resolveSub2ApiKey(body.api_key_id, body.api_key);
      if (!key) {
        res.status(400).json({ error: '未找到可用的 API Key，请在下拉框选择已有 Key 或配置 Client API Key' });
        return;
      }
      const models = await fetchSub2ApiModelsForKey(targetUrl, key, {
        platform: body.platform,
        groupName: body.group_name,
      });
      res.json({ models });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/sub2api/keys', async (req, res) => {
    try {
      const body = (req.body || {}) as { name?: string; group_id?: number | null; group_name?: string };
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) {
        res.status(400).json({ error: '请输入 API Key 名称' });
        return;
      }
      const secrets = db.getSub2ApiSecrets();
      if (!secrets.base_url) {
        res.status(400).json({ error: '请先配置 Sub2API / New API 网关地址' });
        return;
      }
      const created = await createSub2ApiUserKey(secrets, {
        name,
        group_id: body.group_id !== undefined && body.group_id !== null ? Number(body.group_id) : null,
        group_name: typeof body.group_name === 'string' ? body.group_name.trim() : undefined,
      });
      if (created.raw_key) {
        sub2apiKeyCache.set(created.key.id, created.raw_key);
      }
      res.status(201).json({ key: created.key });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/sub2api/import-templates', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        items?: Array<{
          name?: string;
          model?: string;
          format?: LLMTemplateInput['format'];
          base_url?: string;
          platform?: string;
          group_name?: string;
          api_key_id?: string;
          api_key?: string;
          priority?: number;
          context_window_k?: number;
          max_tokens?: number;
          is_default?: boolean;
          streaming?: boolean;
        }>;
        sync_node_ids?: string[];
      };
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0) {
        res.status(400).json({ error: '请至少选择一个要导入的模型' });
        return;
      }
      const secrets = db.getSub2ApiSecrets();
      if (!secrets.base_url && items.some((it) => !it.base_url)) {
        res.status(400).json({ error: '请先配置 Sub2API 网关地址' });
        return;
      }

      const inputs: LLMTemplateInput[] = [];
      const names = new Set<string>();
      const defaultItem = items.find(it => it.is_default) || items[0];
      const newApi = secrets.gateway_type === 'new-api';

      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const model = String(it.model || '').trim();
        if (!model) throw new Error('模型 ID 不能为空');

        const apiKey = await resolveSub2ApiKey(it.api_key_id, it.api_key);
        if (!apiKey) throw new Error('请为所选模型配置可用的 Client API Key');
        const derived = secrets.base_url
          ? deriveArtexTemplateFromSub2Api(secrets.base_url, model, {
              platform: it.platform,
              groupName: it.group_name,
              format: newApi ? 'openai' : it.format,
            })
          : {
              format: it.format || 'openai',
              base_url: (it.base_url || '').trim(),
              name: (it.name || '').trim() || `sub2api/${model}`,
              context_window_k: 200,
            };

        const format = newApi ? 'openai' : it.format || derived.format;
        const baseUrl = it.base_url?.trim() || derived.base_url;
        if (secrets.base_url && normalizeSub2ApiOrigin(baseUrl) !== normalizeSub2ApiOrigin(secrets.base_url)) {
          throw new Error('模型地址与已保存网关不匹配，请重新同步');
        }
        const name = it.name?.trim() || (newApi ? `new-api/${model}` : derived.name);
        if (names.has(name)) throw new Error('所选模板名称重复，请修改后重试');
        names.add(name);

        inputs.push({
          name,
          format,
          base_url: newApi ? derived.base_url : baseUrl,
          proxy: '',
          model,
          api_key: apiKey,
          is_default: it === defaultItem,
          priority: it.priority ?? 10 + i,
          streaming: it.streaming ?? true,
          context_window_k: it.context_window_k ?? derived.context_window_k,
          max_tokens: it.max_tokens ?? 0,
        });
      }

      const results = db.withWriteTransaction(() => {
        const current = db.getSub2ApiSecrets();
        if (current.base_url !== secrets.base_url || current.gateway_type !== secrets.gateway_type) {
          throw new Error('网关已变更，请重新同步');
        }
        if (db.gatewayTemplateCatalog().legacy.some(template => names.has(template.name))) {
          throw new Error('已有其他网关的同名模板，请修改模板名或先清理旧模板');
        }
        return inputs.map(input => db.upsertLLMTemplateByName(input));
      });
      const imported = results.map(result => result.template);
      const createdCount = results.filter(result => result.action === 'created').length;
      const updatedCount = imported.length - createdCount;

      let job = null;
      const syncNodeIds = Array.isArray(body.sync_node_ids)
        ? body.sync_node_ids.filter((id) => typeof id === 'string' && id.trim() !== '')
        : [];
      if (syncNodeIds.length > 0) {
        job = orchestrator.startLLMSyncJob(
          syncNodeIds,
          imported.map((t) => t.id),
        );
      }

      db.addLog({
        level: 'info',
        category: 'sub2api',
        title: `Sub2API 导入 ${imported.length} 个模型模板（新增 ${createdCount} / 更新 ${updatedCount}）`,
        detail: syncNodeIds.length > 0 ? `并已下发至 ${syncNodeIds.length} 台节点` : '',
      });

      res.json({
        imported,
        created_count: createdCount,
        updated_count: updatedCount,
        job,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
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
    const body = req.body as FleetSettingsPatch;
    const settings = db.saveFleetSettings(body);
    scheduler?.reconfigure();
    db.addLog({
      level: 'info',
      category: 'system',
      title: '更新系统设置与模块开关',
      detail: `自动巡检=${settings.auto_sync_enabled ? `${settings.auto_sync_interval_sec}s` : '关闭'} · 界面模式=${settings.ui_mode === 'pro' ? '专业' : '极简'} · 审批监控=${settings.enabled_modules.command ? '开' : '关'} · 日志=${settings.enabled_modules.logs ? '开' : '关'}`,
    });
    res.json({
      settings,
      auto_sync: scheduler?.getStatus() ?? null,
    });
  });

  app.post('/api/dispatch/preview', (req, res) => {
    try {
      const body = req.body as Partial<BatchDispatchParams>;
      const rawGroups = normalizeDispatchGroups(body as BatchDispatchParams);
      const hydratedGroups = rawGroups.map((g) => {
        const tpl = g.template_id ? db.getTaskTemplate(g.template_id) : null;
        return {
          ...g,
          template_name: g.template_name || tpl?.name,
          label: g.label || tpl?.name || g.label,
          name_template: g.name_template || tpl?.name_template || '{target}',
          llm_template_ids:
            g.llm_template_ids && g.llm_template_ids.length > 0
              ? g.llm_template_ids
              : tpl?.llm_template_ids ?? [],
          scope_mode: g.scope_mode || tpl?.scope_mode || 'auto',
        };
      });

      const activeCounts: Record<string, number> = {};
      for (const snap of db.listSnapshots()) {
        activeCounts[snap.node_id] = snap.tasks.filter((t) =>
          ['running', 'queued'].includes(String(t.status || '').toLowerCase()),
        ).length;
      }

      const plan = buildMultiGroupDispatchPlan(hydratedGroups, db.listNodes(), activeCounts);

      res.json({
        targets_count: plan.totalTargets,
        nodes_count: plan.involvedNodeIds.length,
        groups_count: hydratedGroups.length,
        overlap_nodes: plan.overlapNodes,
        assignments: plan.assignments.map((a) => {
          const scope = inferTaskScope(a.target.target, a.group.scope_mode || 'auto');
          const fill = (tpl: string) => tpl.replace(/\{target\}/g, a.target.target);
          const llmNames = (a.group.llm_template_ids ?? [])
            .map((id) => db.getLLMTemplate(id)?.name)
            .filter((name): name is string => Boolean(name));
          return {
            group_index: a.groupIndex,
            group_label: a.groupLabel,
            template_name: a.group.template_name || '',
            llm_names: llmNames,
            node_id: a.node.id,
            node_name: a.node.name,
            target: a.target.target,
            name: a.target.name || (a.group.name_template ? fill(a.group.name_template) : a.target.target),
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

  // ── Idle-Only 1:1 File Dispatch Queue & .xlsx Scope Parsing ───────────────
  const prepareFileBatchItemsWithDedup = (opts: {
    attIds: string[];
    scopeMode: ScopeKindMode;
    parseScopeFromFile: boolean;
    extractCredentialsFromFile?: boolean;
    dedupTargets: boolean;
    maxPendingQueue?: number;
  }, generatedFiles: string[]) => {
    const itemsInput: Array<{
      attachment_id: string;
      file_name: string;
      size_bytes: number;
      parsed_scopes_count: number;
      parsed_scope_note: string;
      freshTargets: CanonicalAssetTarget[];
    }> = [];
    const dedupSummary: FileBatchDedupSummary = {
      checked: opts.dedupTargets,
      original_targets: 0,
      new_targets: 0,
      skipped_targets: 0,
      skipped_files: [],
    };
    const batchSeenKeys = new Set<string>();

    for (const attId of opts.attIds) {
      const att = db.getAttachment(attId);
      if (!att) continue;
      const resolved = resolveAttachmentPath(att.stored_path);
      const buf = resolved && fs.existsSync(resolved) ? fs.readFileSync(resolved) : null;

      if (opts.dedupTargets && buf) {
        const canonicalRes = extractCanonicalTargetsFromBuffer(att.original_name, buf, opts.scopeMode);
        if (canonicalRes.parsed && canonicalRes.targets.length > 0) {
          dedupSummary.original_targets += canonicalRes.rawCount;
          const existingSet = db.findExistingAssetTargets(canonicalRes.targets.map((t) => t.key));
          const fresh: CanonicalAssetTarget[] = [];
          let dupCount = canonicalRes.rawCount - canonicalRes.targets.length;
          for (const t of canonicalRes.targets) {
            if (existingSet.has(t.key) || batchSeenKeys.has(t.key)) {
              dupCount++;
            } else {
              batchSeenKeys.add(t.key);
              fresh.push(t);
            }
          }
          dedupSummary.new_targets += fresh.length;
          dedupSummary.skipped_targets += dupCount;

          if (fresh.length === 0) {
            dedupSummary.skipped_files.push(att.original_name);
            continue;
          }

          if (dupCount > 0) {
            const fileCreds =
              opts.extractCredentialsFromFile !== false
                ? extractCredentialsFromBuffer(att.original_name, buf)
                : [];
            const generated = buildDeduplicatedAssetFile(att.original_name, fresh, fileCreds);
            const newId = crypto.randomUUID();
            const dir = path.join(config.attachmentsDir, newId);
            fs.mkdirSync(dir);
            const targetPath = path.join(dir, sanitizeFilename(generated.fileName));
            generatedFiles.push(targetPath);
            fs.writeFileSync(targetPath, generated.buffer);
            const sha256 = crypto.createHash('sha256').update(generated.buffer).digest('hex');
            const dedupAtt = db.addAttachment({
              id: newId,
              template_id: '',
              original_name: generated.fileName,
              stored_path: targetPath,
              mime_type: generated.mimeType,
              size_bytes: generated.buffer.length,
              sha256,
            });
            itemsInput.push({
              attachment_id: dedupAtt.id,
              file_name: dedupAtt.original_name,
              size_bytes: dedupAtt.size_bytes,
              parsed_scopes_count: opts.parseScopeFromFile ? fresh.length : 0,
              parsed_scope_note: `已去重：保留 ${fresh.length} 条新目标（过滤 ${dupCount} 条重复）`,
              freshTargets: fresh,
            });
            continue;
          }

          itemsInput.push({
            attachment_id: att.id,
            file_name: att.original_name,
            size_bytes: att.size_bytes,
            parsed_scopes_count: opts.parseScopeFromFile ? canonicalRes.scopes.length : 0,
            parsed_scope_note: opts.parseScopeFromFile
              ? canonicalRes.note
              : '直接交由 Agent 读取原文件',
            freshTargets: fresh,
          });
          continue;
        }
      }

      let scopeCount = 0;
      let scopeNote = '';
      if (opts.parseScopeFromFile && buf) {
        const parsed = extractScopesFromAttachmentBuffer(att.original_name, buf, opts.scopeMode);
        scopeCount = parsed.scopes.length;
        scopeNote = parsed.note;
      } else if (!opts.parseScopeFromFile) {
        scopeNote = '直接交由 Agent 读取原文件';
      }
      itemsInput.push({
        attachment_id: att.id,
        file_name: att.original_name,
        size_bytes: att.size_bytes,
        parsed_scopes_count: scopeCount,
        parsed_scope_note: scopeNote,
        freshTargets: [],
      });
    }

    if (itemsInput.length) db.checkFileQueueCapacity(itemsInput.length, opts.maxPendingQueue);

    return { itemsInput, dedupSummary };
  };

  const commitRecordedTargetsForBatch = (
    batchItems: Array<{ id: string; attachment_id: string; file_name: string }>,
    batchId: string,
    prepared: Array<{ attachment_id: string; freshTargets: CanonicalAssetTarget[] }>,
  ): void => {
    const byAttId = new Map<string, CanonicalAssetTarget[]>();
    for (const p of prepared) {
      if (p.freshTargets.length > 0) {
        byAttId.set(p.attachment_id, p.freshTargets);
      }
    }
    const entries: Array<{
      target_key: string;
      display_value: string;
      scope_kind: string;
      source_file: string;
      batch_id: string;
      item_id: string;
    }> = [];
    for (const bi of batchItems) {
      const targets = byAttId.get(bi.attachment_id);
      if (!targets) continue;
      for (const t of targets) {
        entries.push({
          target_key: t.key,
          display_value: t.display,
          scope_kind: t.scope_kind,
          source_file: bi.file_name,
          batch_id: batchId,
          item_id: bi.id,
        });
      }
    }
    if (entries.length > 0) {
      db.recordAssetTargets(entries);
    }
  };

  const enqueueFiles = (
    options: Parameters<typeof prepareFileBatchItemsWithDedup>[0],
    save: (items: ReturnType<typeof prepareFileBatchItemsWithDedup>['itemsInput']) => FileDispatchBatchRecord,
  ) => {
    const generatedFiles: string[] = [];
    try {
      return db.withWriteTransaction(() => {
        const { itemsInput, dedupSummary } = prepareFileBatchItemsWithDedup(options, generatedFiles);
        if (!itemsInput.length) return { batch: null, dedupSummary };
        const batch = save(itemsInput);
        if (options.dedupTargets) {
          commitRecordedTargetsForBatch(batch.items.slice(-itemsInput.length), batch.id, itemsInput);
        }
        return { batch, dedupSummary };
      });
    } catch (err) {
      // Only these newly created UUID directories belong to the rolled-back transaction.
      for (const file of generatedFiles) {
        fs.rmSync(file, { force: true });
        fs.rmdirSync(path.dirname(file));
      }
      throw err;
    }
  };

  app.post('/api/dispatch/attachments/inspect', (req, res) => {
    try {
      const attachmentIds = Array.isArray(req.body?.attachment_ids)
        ? (req.body.attachment_ids as string[])
        : [];
      const scopeMode = (typeof req.body?.scope_mode === 'string' ? req.body.scope_mode : 'auto') as ScopeKindMode;
      const checkDedup = Boolean(req.body?.check_dedup);
      const batchSeen = new Set<string>();
      const results: Record<string, unknown> = {};
      for (const id of attachmentIds) {
        const att = db.getAttachment(id);
        if (!att) continue;
        const resolved = resolveAttachmentPath(att.stored_path);
        if (!resolved || !fs.existsSync(resolved)) {
          results[id] = {
            parsed: false,
            scopes: [],
            raw_targets_count: 0,
            sample_targets: [],
            fallback_to_agent: true,
            note: '附件文件丢失或路径无效',
          };
          continue;
        }
        const buf = fs.readFileSync(resolved);
        const baseRes = extractScopesFromAttachmentBuffer(att.original_name, buf, scopeMode);
        const fileCreds = extractCredentialsFromBuffer(att.original_name, buf);
        if (fileCreds.length > 0) {
          baseRes.extracted_credentials_count = fileCreds.length;
          baseRes.sample_credentials = fileCreds.slice(0, 5).map((c) => ({
            domain: c.domain,
            username: c.username,
            note: c.note || undefined,
          }));
        }
        if (checkDedup) {
          const canon = extractCanonicalTargetsFromBuffer(att.original_name, buf, scopeMode);
          if (canon.parsed && canon.targets.length > 0) {
            const existingSet = db.findExistingAssetTargets(canon.targets.map((t) => t.key));
            let newCount = 0;
            let dupCount = canon.rawCount - canon.targets.length;
            const dupSamples: string[] = [];
            for (const t of canon.targets) {
              if (existingSet.has(t.key) || batchSeen.has(t.key)) {
                dupCount++;
                if (dupSamples.length < 5) dupSamples.push(t.display);
              } else {
                batchSeen.add(t.key);
                newCount++;
              }
            }
            baseRes.total_targets = canon.rawCount;
            baseRes.new_targets_count = newCount;
            baseRes.duplicate_targets_count = dupCount;
            baseRes.duplicate_samples = dupSamples;
          }
        }
        results[id] = baseRes;
      }
      res.json({ results });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/dispatch/idle-nodes', async (req, res) => {
    try {
      const rawIds = typeof req.query.node_ids === 'string' ? req.query.node_ids.trim() : '';
      const node_ids = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const tag_filter = typeof req.query.tag_filter === 'string' ? req.query.tag_filter.trim() : undefined;
      const paused_as_idle = req.query.paused_as_idle === '1' || req.query.paused_as_idle === 'true';
      const nodes = await orchestrator.probeNodesIdleStatus({ node_ids, tag_filter, paused_as_idle });
      res.json({ nodes });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/dispatch/idle-status', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const node_ids = Array.isArray(body.node_ids) ? (body.node_ids as string[]) : undefined;
      const tag_filter = typeof body.tag_filter === 'string' ? body.tag_filter.trim() : undefined;
      const paused_as_idle = body.paused_as_idle !== undefined ? Boolean(body.paused_as_idle) : true;
      const nodes = await orchestrator.probeNodesIdleStatus({ node_ids, tag_filter, paused_as_idle });
      res.json({ nodes });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/dispatch/file-batches', (req, res) => {
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 30));
    res.json({
      batches: db.listFileDispatchBatches({ limit }),
      scheduler: scheduler?.getStatus() ?? null,
    });
  });

  app.post('/api/dispatch/file-batches', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        label?: string;
        template_id?: string;
        template_name?: string;
        attachment_ids?: string[];
        config?: Partial<FileDispatchBatchConfig>;
        paused_as_idle?: boolean;
        auto_watch?: boolean;
        dispatch_immediately?: boolean;
        dedup_targets?: boolean;
        max_pending_queue?: number;
      };
      const attIds = Array.isArray(body.attachment_ids)
        ? body.attachment_ids.filter((id) => typeof id === 'string' && id.trim() !== '')
        : [];
      if (attIds.length === 0) {
        res.status(400).json({ error: '请至少上传一个 .xlsx 或清单附件' });
        return;
      }

      const tpl = body.template_id ? db.getTaskTemplate(body.template_id) : null;
      const rawCfg = body.config || {};
      const gate = normalizeTargetGatePair(
        rawCfg.target_gate_mode ?? tpl?.target_gate_mode,
        rawCfg.target_gate ?? tpl?.target_gate,
      );
      const configBatch: FileDispatchBatchConfig = {
        name_template: (rawCfg.name_template ?? tpl?.name_template ?? '{filename}').trim() || '{filename}',
        category: (rawCfg.category ?? tpl?.category ?? '').trim(),
        description_template: rawCfg.description_template ?? tpl?.description ?? '对附件清单 {file} 中的目标开展安全测试',
        goal_template: rawCfg.goal_template ?? tpl?.goal ?? '',
        intercept_rules: Array.isArray(rawCfg.intercept_rules) ? rawCfg.intercept_rules : (tpl?.intercept_rules ?? []),
        credentials: Array.isArray(rawCfg.credentials) ? rawCfg.credentials : (tpl?.credentials ?? []),
        source_task_ids: Array.isArray(rawCfg.source_task_ids)
          ? rawCfg.source_task_ids
          : (tpl?.linked_task_hint || '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean),
        template_attachment_ids: Array.isArray(rawCfg.template_attachment_ids)
          ? rawCfg.template_attachment_ids.filter((id) => typeof id === 'string' && id.trim() !== '')
          : (tpl?.attachments.map((a) => a.id) ?? []),
        llm_template_ids: Array.isArray(rawCfg.llm_template_ids) ? rawCfg.llm_template_ids : (tpl?.llm_template_ids ?? []),
        auto_sync_missing_llm: rawCfg.auto_sync_missing_llm !== false,
        scope_mode: rawCfg.scope_mode ?? tpl?.scope_mode ?? 'auto',
        parse_scope_from_file: rawCfg.parse_scope_from_file !== false,
        extract_credentials_from_file: rawCfg.extract_credentials_from_file !== false,
        timeout_seconds: rawCfg.timeout_seconds ?? tpl?.timeout_seconds ?? 0,
        plan_heartbeat_seconds: normalizeHeartbeatSeconds(
          rawCfg.plan_heartbeat_seconds ?? tpl?.plan_heartbeat_seconds,
        ),
        target_gate: gate.target_gate,
        target_gate_mode: gate.target_gate_mode,
        seed_first_intent: rawCfg.seed_first_intent ?? tpl?.seed_first_intent ?? false,
        llm_rotate: rawCfg.llm_rotate ?? tpl?.llm_rotate ?? false,
        coverage_enabled: rawCfg.coverage_enabled ?? tpl?.coverage_enabled ?? true,
        node_ids: Array.isArray(rawCfg.node_ids) ? rawCfg.node_ids : [],
        tag_filter: (rawCfg.tag_filter || '').trim(),
      };

      const dedupTargets = Boolean(body.dedup_targets);
      const { batch, dedupSummary } = enqueueFiles({
        attIds,
        scopeMode: configBatch.scope_mode,
        parseScopeFromFile: configBatch.parse_scope_from_file,
        extractCredentialsFromFile: configBatch.extract_credentials_from_file,
        dedupTargets,
        maxPendingQueue: body.max_pending_queue,
      }, (items) => db.createFileDispatchBatch({
        label: body.label?.trim() || `${tpl?.name || '附件清单'} (${items.length} 个文件)`,
        template_id: tpl?.id || body.template_id || '',
        template_name: body.template_name || tpl?.name || '',
        config: configBatch,
        paused_as_idle: Boolean(body.paused_as_idle),
        auto_watch: Boolean(body.auto_watch),
        items,
      }));

      if (!batch) {
        if (dedupTargets && dedupSummary.skipped_files.length > 0) {
          res.status(400).json({
            error: '所选附件中的目标已全部历史去重跳过，无新增可派发目标',
            dedup_summary: dedupSummary,
          });
          return;
        }
        res.status(400).json({ error: '未找到有效的已上传附件记录' });
        return;
      }

      db.addLog({
        level: 'info',
        category: 'dispatch',
        title: `创建 1:1 附件分发批次「${batch.label}」(${batch.items.length} 个文件)`,
        detail: `后台续发已停用 · paused_as_idle=${batch.paused_as_idle ? '开' : '关'}${
          dedupTargets ? ` · dedup=开(新:${dedupSummary.new_targets}/跳过:${dedupSummary.skipped_targets})` : ''
        }`,
      });

      if (body.dispatch_immediately === false) {
        res.status(201).json({
          batch,
          dispatched_now: 0,
          skipped_pending: batch.counts.pending,
          node_statuses: [],
          dedup_summary: dedupSummary,
        });
        return;
      }

      const result = await orchestrator.processFileDispatchBatch(batch.id);
      res.status(201).json({ ...result, dedup_summary: dedupSummary });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/dispatch/file-batches/:id/append', async (req, res) => {
    try {
      const existingBatch = db.getFileDispatchBatch(req.params.id);
      if (!existingBatch) {
        res.status(404).json({ error: '文件分发批次不存在' });
        return;
      }
      const body = (req.body || {}) as {
        attachment_ids?: string[];
        dedup_targets?: boolean;
        max_pending_queue?: number;
        dispatch_immediately?: boolean;
      };
      const attIds = Array.isArray(body.attachment_ids)
        ? body.attachment_ids.filter((id) => typeof id === 'string' && id.trim() !== '')
        : [];
      if (attIds.length === 0) {
        res.status(400).json({ error: '请至少上传一个清单附件以追加到队列' });
        return;
      }

      const dedupTargets = body.dedup_targets !== undefined ? Boolean(body.dedup_targets) : true;
      const { batch: updatedBatch, dedupSummary } = enqueueFiles({
        attIds,
        scopeMode: existingBatch.config.scope_mode,
        parseScopeFromFile: existingBatch.config.parse_scope_from_file,
        extractCredentialsFromFile: existingBatch.config.extract_credentials_from_file !== false,
        dedupTargets,
        maxPendingQueue: body.max_pending_queue,
      }, (items) => {
        const updated = db.appendFileDispatchItems(existingBatch.id, items);
        if (!updated) throw new Error('文件分发批次不存在');
        return updated;
      });

      if (!updatedBatch) {
        if (dedupTargets && dedupSummary.skipped_files.length > 0) {
          res.status(400).json({
            error: '追加附件中的目标已全部历史去重跳过，无新增可入队目标',
            dedup_summary: dedupSummary,
          });
          return;
        }
        res.status(400).json({ error: '未找到有效的已上传附件记录' });
        return;
      }

      db.addLog({
        level: 'info',
        category: 'dispatch',
        title: `向队列「${updatedBatch.label || updatedBatch.id.slice(0, 8)}」追加 ${updatedBatch.items.length - existingBatch.items.length} 个文件`,
        detail: dedupTargets
          ? `新目标 ${dedupSummary.new_targets} 条 · 去重跳过 ${dedupSummary.skipped_targets} 条`
          : '',
      });

      if (body.dispatch_immediately === false) {
        res.json({
          batch: updatedBatch,
          dispatched_now: 0,
          skipped_pending: updatedBatch.counts.pending,
          node_statuses: [],
          dedup_summary: dedupSummary,
        });
        return;
      }

      const result = await orchestrator.processFileDispatchBatch(updatedBatch.id);
      res.json({ ...result, dedup_summary: dedupSummary });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/dispatch/asset-pool', (req, res) => {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    res.json(db.getAssetPoolSummary(limit));
  });

  app.delete('/api/dispatch/asset-pool', (req, res) => {
    const batchId = typeof req.query.batch_id === 'string' ? req.query.batch_id : undefined;
    const deleted = db.clearAssetTargets(batchId);
    db.addLog({
      level: 'info',
      category: 'dispatch',
      title: batchId ? `清理批次 ${batchId.slice(0, 8)} 资产去重记录` : '清空全局资产去重记录',
      detail: `已清理 ${deleted} 条目标指纹`,
    });
    res.json({ ok: true, deleted });
  });

  app.get('/api/dispatch/asset-pool/export', (req, res) => {
    const format = String(req.query.format || 'xlsx').toLowerCase() === 'csv' ? 'csv' : 'xlsx';
    const items = db.listAllAssetTargets();
    const headers = ['target', 'scope_kind', 'source_file', 'batch_id', 'first_seen_at'];
    const rows = items.map((it) => [
      it.display_value,
      it.scope_kind,
      it.source_file,
      it.batch_id,
      it.first_seen_at,
    ]);

    if (format === 'csv') {
      const lines = [headers.join(','), ...rows.map((r) => r.map(csvEscape).join(','))];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="artex-authorized-assets-pool.csv"');
      res.send(lines.join('\n') + '\n');
      return;
    }

    let buf: Buffer;
    try {
      buf = buildSimpleXlsxBuffer('AuthorizedAssets', headers, rows);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', 'attachment; filename="artex-authorized-assets-pool.xlsx"');
    res.send(buf);
  });

  app.post('/api/dispatch/file-batches/:id/dispatch-now', async (req, res) => {
    try {
      const result = await orchestrator.processFileDispatchBatch(req.params.id);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.patch('/api/dispatch/file-batches/:id', (req, res) => {
    try {
      const body = (req.body || {}) as {
        status?: FileDispatchBatchStatus;
        paused_as_idle?: boolean;
        auto_watch?: boolean;
      };
      const updated = db.updateFileDispatchBatch(req.params.id, {
        status: body.status,
        paused_as_idle: body.paused_as_idle,
        auto_watch: body.auto_watch,
      });
      if (!updated) {
        res.status(404).json({ error: '文件分发批次不存在' });
        return;
      }
      res.json({ batch: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/dispatch/file-batches/:id/retry-failed', async (req, res) => {
    try {
      const b = db.getFileDispatchBatch(req.params.id);
      if (!b) {
        res.status(404).json({ error: '文件分发批次不存在' });
        return;
      }
      db.resetFailedItemsToPending(b.id);
      const result = await orchestrator.processFileDispatchBatch(b.id);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/dispatch/file-batches/:id/cancel-pending', (req, res) => {
    const b = db.getFileDispatchBatch(req.params.id);
    if (!b) {
      res.status(404).json({ error: '文件分发批次不存在' });
      return;
    }
    const cancelled = db.cancelPendingItems(b.id);
    res.json({ cancelled, batch: db.getFileDispatchBatch(b.id) });
  });

  app.delete('/api/dispatch/file-batches/:id', (req, res) => {
    const ok = db.deleteFileDispatchBatch(req.params.id);
    if (!ok) {
      if (db.getFileDispatchBatch(req.params.id)) {
        res.status(409).json({ error: '批次正在分发，请等待当前分发完成' });
        return;
      }
      res.status(404).json({ error: '文件分发批次不存在' });
      return;
    }
    res.json({ ok: true });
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

  // ── Task Templates & Attachments ──────────────────────────────────────────
  const sanitizeFilename = (raw: string): string => {
    const base = path.basename(raw || 'attachment.bin').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
    return base && base !== '.' && base !== '..' ? base.slice(0, 120) : 'attachment.bin';
  };

  const resolveAttachmentPath = (storedPath: string): string | null => {
    const baseDir = path.resolve(config.attachmentsDir);
    const resolved = path.resolve(storedPath);
    if (!resolved.startsWith(baseDir + path.sep)) return null;
    return resolved;
  };

  const safeUnlinkAttachment = (storedPath: string): void => {
    const resolved = resolveAttachmentPath(storedPath);
    if (resolved && fs.existsSync(resolved)) {
      try {
        fs.unlinkSync(resolved);
      } catch {
        // ignore
      }
    }
  };

  app.get('/api/cluster/task-categories', async (_req, res) => {
    try {
      const allNodes = db.listNodes();
      const readyNodes = allNodes.filter(
        (n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt,
      );
      const snapByNode = new Map(db.listSnapshots().map((s) => [s.node_id, s]));
      const byKey = new Map<
        string,
        { name: string; task_count: number; template_count: number; nodeMap: Map<string, string> }
      >();
      const ensureEntry = (rawName: string) => {
        const clean = rawName.trim();
        const key = clean.toLowerCase();
        let entry = byKey.get(key);
        if (!entry) {
          entry = { name: clean, task_count: 0, template_count: 0, nodeMap: new Map<string, string>() };
          byKey.set(key, entry);
        }
        return entry;
      };

      for (const snap of snapByNode.values()) {
        for (const t of snap.tasks) {
          const catName = String((t as Record<string, unknown>).category_name || '').trim();
          if (catName) ensureEntry(catName).task_count += 1;
        }
      }
      for (const tpl of db.listTaskTemplates()) {
        if (tpl.category.trim()) ensureEntry(tpl.category).template_count += 1;
      }

      await Promise.all(
        readyNodes.map(async (node) => {
          try {
            const cats = await artexClient.listTaskCategories(node);
            const catNameById = new Map<number, string>();
            for (const c of cats) {
              const clean = (c.name || '').trim();
              if (!clean) continue;
              catNameById.set(Number(c.id), clean);
              ensureEntry(clean).nodeMap.set(node.id, node.name);
            }
            const snap = snapByNode.get(node.id);
            if (snap) {
              for (const t of snap.tasks) {
                const row = t as Record<string, unknown>;
                if (String(row.category_name || '').trim()) continue;
                const mapped = row.category_id != null ? catNameById.get(Number(row.category_id)) : undefined;
                if (mapped) ensureEntry(mapped).task_count += 1;
              }
            }
          } catch {
            // ignore offline or unauthenticated node
          }
        }),
      );

      const categories: ClusterTaskCategoryItem[] = Array.from(byKey.values())
        .map((e) => ({
          name: e.name,
          task_count: e.task_count,
          template_count: e.template_count,
          nodes: Array.from(e.nodeMap.entries()).map(([id, name]) => ({ id, name })),
        }))
        .sort(
          (a, b) =>
            b.nodes.length - a.nodes.length ||
            b.template_count - a.template_count ||
            a.name.localeCompare(b.name),
        );
      res.json({ categories });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/task-templates', (_req, res) => {
    res.json({ templates: db.listTaskTemplates() });
  });

  app.get('/api/task-templates/remote', async (req, res) => {
    try {
      const singleNodeId = typeof req.query.node_id === 'string' ? req.query.node_id.trim() : '';
      const allNodes = singleNodeId
        ? [db.getNode(singleNodeId)].filter((n): n is NonNullable<typeof n> => Boolean(n))
        : db.listNodes();
      const readyNodes = allNodes.filter(
        (n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt,
      );

      const results = await Promise.all(
        readyNodes.map(async (node) => {
          try {
            const [rawTemplates, categories] = await Promise.all([
              artexClient.listRemoteTaskTemplates(node),
              artexClient.listTaskCategories(node).catch(() => []),
            ]);
            const catMap = new Map(categories.map((c) => [Number(c.id), c.name]));
            const templates: RemoteNodeTaskTemplate[] = rawTemplates.map((t) => ({
              remote_id: Number(t.id),
              name: String(t.name || ''),
              description: String(t.description || ''),
              goal: String(t.goal || ''),
              category: t.category_id ? catMap.get(Number(t.category_id)) || '' : '',
              intercept_rules: Array.isArray(t.intercept_rules) ? t.intercept_rules : [],
            }));
            return { node_id: node.id, node_name: node.name, templates, error: '' };
          } catch (err) {
            return {
              node_id: node.id,
              node_name: node.name,
              templates: [] as RemoteNodeTaskTemplate[],
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }),
      );

      res.json({ nodes: results });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/task-templates/pull-from-nodes', (req, res) => {
    try {
      const rawList = Array.isArray(req.body?.templates)
        ? (req.body.templates as Array<Partial<TaskTemplateInput>>)
        : [];
      if (rawList.length === 0) {
        res.status(400).json({ error: '请至少选择一个远端 ARTEX 模板' });
        return;
      }
      const overwrite = Boolean(req.body?.overwrite);
      const existingByName = new Map(db.listTaskTemplates().map((t) => [t.name.trim().toLowerCase(), t]));
      let importedCount = 0;
      let skipped = 0;

      for (const item of rawList) {
        if (!item.name?.trim() || !item.goal?.trim()) continue;
        const key = item.name.trim().toLowerCase();
        const defaultNameTpl = /\{target\}/i.test(`${item.description || ''} ${item.goal || ''}`)
          ? '{target}'
          : '{filename}';
        const hit = existingByName.get(key);
        if (hit) {
          if (overwrite) {
            db.updateTaskTemplate(hit.id, {
              category: item.category ?? hit.category,
              name_template: item.name_template || hit.name_template,
              description: item.description ?? hit.description,
              goal: item.goal.trim(),
              intercept_rules: Array.isArray(item.intercept_rules) ? item.intercept_rules : hit.intercept_rules,
            });
            importedCount++;
          } else {
            skipped++;
          }
          continue;
        }
        const created = db.createTaskTemplate({
          name: item.name.trim(),
          category: item.category || '',
          name_template: item.name_template || defaultNameTpl,
          description: item.description || '',
          goal: item.goal.trim(),
          intercept_rules: Array.isArray(item.intercept_rules) ? item.intercept_rules : [],
          credentials: Array.isArray(item.credentials) ? item.credentials : [],
          linked_task_hint: item.linked_task_hint || '',
          scope_mode: item.scope_mode || 'auto',
          timeout_seconds: item.timeout_seconds ?? 0,
          plan_heartbeat_seconds: item.plan_heartbeat_seconds,
          target_gate: item.target_gate ?? true,
          target_gate_mode: item.target_gate_mode ?? 'auto',
          seed_first_intent: item.seed_first_intent ?? false,
          llm_rotate: item.llm_rotate ?? false,
          coverage_enabled: item.coverage_enabled ?? true,
          llm_template_ids: Array.isArray(item.llm_template_ids) ? item.llm_template_ids : [],
        });
        existingByName.set(key, created);
        importedCount++;
      }

      db.addLog({
        level: 'info',
        category: 'template',
        title: `从节点导入任务模板 (${importedCount} 个)`,
        detail: `跳过已存在 ${skipped} 个`,
      });
      res.json({ imported_count: importedCount, skipped, templates: db.listTaskTemplates() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/task-templates', (req, res) => {
    try {
      const body = req.body as Partial<TaskTemplateInput>;
      if (!body.name?.trim() || !body.goal?.trim()) {
        res.status(400).json({ error: '模板名称与测试目标 Goal 不能为空' });
        return;
      }
      const created = db.createTaskTemplate({
        name: body.name.trim(),
        category: body.category || '',
        name_template: body.name_template || '{target}',
        description: body.description || '',
        goal: body.goal.trim(),
        intercept_rules: Array.isArray(body.intercept_rules) ? body.intercept_rules : [],
        credentials: Array.isArray(body.credentials) ? body.credentials : [],
        linked_task_hint: body.linked_task_hint || '',
        scope_mode: body.scope_mode || 'auto',
        timeout_seconds: body.timeout_seconds ?? 0,
        plan_heartbeat_seconds: body.plan_heartbeat_seconds,
        target_gate: body.target_gate,
        target_gate_mode: body.target_gate_mode,
        seed_first_intent: body.seed_first_intent,
        llm_rotate: body.llm_rotate,
        coverage_enabled: body.coverage_enabled,
        llm_template_ids: Array.isArray(body.llm_template_ids) ? body.llm_template_ids : [],
        attachment_ids: Array.isArray(body.attachment_ids) ? body.attachment_ids : [],
      });
      db.addLog({
        level: 'info',
        category: 'template',
        title: `创建任务模板「${created.name}」`,
        detail: created.category ? `分类: ${created.category}` : '',
      });
      res.status(201).json({ template: created });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/task-templates/:id', (req, res) => {
    try {
      const updated = db.updateTaskTemplate(req.params.id, req.body as Partial<TaskTemplateInput>);
      if (!updated) {
        res.status(404).json({ error: '任务模板不存在' });
        return;
      }
      db.addLog({
        level: 'info',
        category: 'template',
        title: `更新任务模板「${updated.name}」`,
        detail: updated.category ? `分类: ${updated.category}` : '',
      });
      res.json({ template: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/task-templates/:id', (req, res) => {
    const existing = db.getTaskTemplate(req.params.id);
    const out = db.deleteTaskTemplate(req.params.id);
    if (!out.deleted) {
      res.status(404).json({ error: '任务模板不存在' });
      return;
    }
    for (const p of out.attachmentPaths) {
      safeUnlinkAttachment(p);
    }
    db.addLog({
      level: 'info',
      category: 'template',
      title: `删除任务模板「${existing?.name || req.params.id}」`,
    });
    res.json({ ok: true });
  });

  app.post('/api/task-templates/import', (req, res) => {
    try {
      const rawList = Array.isArray(req.body?.templates)
        ? (req.body.templates as Array<Partial<TaskTemplateInput>>)
        : [];
      if (rawList.length === 0) {
        res.status(400).json({ error: '请提供要导入的模板数组' });
        return;
      }
      const existingByName = new Map(db.listTaskTemplates().map((t) => [t.name.trim().toLowerCase(), t]));
      const imported = [];
      let skipped = 0;

      for (const item of rawList) {
        if (!item.name?.trim() || !item.goal?.trim()) continue;
        const key = item.name.trim().toLowerCase();
        const hit = existingByName.get(key);
        if (hit) {
          if (req.body?.overwrite) {
            const updated = db.updateTaskTemplate(hit.id, {
              category: item.category,
              name_template: item.name_template,
              description: item.description,
              goal: item.goal,
              intercept_rules: item.intercept_rules,
              credentials: item.credentials,
              linked_task_hint: item.linked_task_hint,
              scope_mode: item.scope_mode,
              timeout_seconds: item.timeout_seconds,
              plan_heartbeat_seconds: item.plan_heartbeat_seconds,
              target_gate: item.target_gate,
              target_gate_mode: item.target_gate_mode,
              seed_first_intent: item.seed_first_intent,
              llm_rotate: item.llm_rotate,
              coverage_enabled: item.coverage_enabled,
              llm_template_ids: Array.isArray(item.llm_template_ids) ? item.llm_template_ids : [],
            });
            if (updated) imported.push(updated);
          } else {
            skipped++;
          }
          continue;
        }
        const created = db.createTaskTemplate({
          name: item.name.trim(),
          category: item.category || '',
          name_template: item.name_template || '{target}',
          description: item.description || '',
          goal: item.goal.trim(),
          intercept_rules: Array.isArray(item.intercept_rules) ? item.intercept_rules : [],
          credentials: Array.isArray(item.credentials) ? item.credentials : [],
          linked_task_hint: item.linked_task_hint || '',
          scope_mode: item.scope_mode || 'auto',
          timeout_seconds: item.timeout_seconds ?? 0,
          plan_heartbeat_seconds: item.plan_heartbeat_seconds,
          target_gate: item.target_gate,
          target_gate_mode: item.target_gate_mode,
          seed_first_intent: item.seed_first_intent,
          llm_rotate: item.llm_rotate,
          coverage_enabled: item.coverage_enabled,
          llm_template_ids: Array.isArray(item.llm_template_ids) ? item.llm_template_ids : [],
        });
        existingByName.set(key, created);
        imported.push(created);
      }

      res.json({ imported_count: imported.length, skipped, templates: db.listTaskTemplates() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/jobs/sync-task-templates', (req, res) => {
    try {
      const nodeIds = Array.isArray(req.body?.node_ids) ? (req.body.node_ids as string[]) : [];
      const templateIds = Array.isArray(req.body?.template_ids) ? (req.body.template_ids as string[]) : [];
      const job = orchestrator.startTaskTemplateSyncJob(nodeIds, templateIds);
      res.status(202).json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post(
    '/api/attachments/upload',
    express.raw({ limit: '50mb', type: '*/*' }),
    (req, res) => {
      try {
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (buf.length === 0) {
          res.status(400).json({ error: '上传文件内容为空' });
          return;
        }
        const rawHeaderName = req.headers['x-file-name'];
        const rawQueryName = typeof req.query.filename === 'string' ? req.query.filename : '';
        let decodedName = rawQueryName || (typeof rawHeaderName === 'string' ? rawHeaderName : '');
        try {
          decodedName = decodeURIComponent(decodedName);
        } catch {
          // keep as-is
        }
        const safeName = sanitizeFilename(decodedName);
        const mimeType =
          typeof req.headers['x-file-mime'] === 'string' && req.headers['x-file-mime'].trim()
            ? req.headers['x-file-mime'].trim()
            : 'application/octet-stream';
        const templateId = typeof req.query.template_id === 'string' ? req.query.template_id.trim() : '';

        const id = crypto.randomUUID();
        const dir = path.join(config.attachmentsDir, id);
        fs.mkdirSync(dir, { recursive: true });
        const targetPath = path.join(dir, safeName);
        fs.writeFileSync(targetPath, buf);
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

        const attachment = db.addAttachment({
          id,
          template_id: templateId,
          original_name: safeName,
          stored_path: targetPath,
          mime_type: mimeType,
          size_bytes: buf.length,
          sha256,
        });
        res.status(201).json({ attachment });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  app.get('/api/attachments/:id/download', (req, res) => {
    const att = db.getAttachment(req.params.id);
    if (!att) {
      res.status(404).json({ error: '附件不存在' });
      return;
    }
    const resolved = resolveAttachmentPath(att.stored_path);
    if (!resolved || !fs.existsSync(resolved)) {
      res.status(404).json({ error: '附件文件丢失或路径无效' });
      return;
    }
    res.download(resolved, att.original_name);
  });

  app.delete('/api/attachments/:id', (req, res) => {
    const out = db.deleteAttachment(req.params.id);
    if (!out.deleted) {
      res.status(404).json({ error: '附件不存在' });
      return;
    }
    safeUnlinkAttachment(out.storedPath);
    res.json({ ok: true });
  });

  // ── Centralized Agent Sessions & Broadcast ────────────────────────────────
  app.use('/api/sessions', (req, res, next) => {
    for (const key of ['node_id', 'task_id']) {
      const value = req.query[key];
      if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
        res.status(400).json({ error: `无效的 ${key}` });
        return;
      }
    }
    next();
  });

  app.param('taskId', (_req, res, next, id: string) => {
    if (!id.trim() || id !== id.trim() || ['.', '..', 'active'].includes(id)) {
      res.status(400).json({ error: '请指定具体的任务 ID' });
      return;
    }
    next();
  });

  app.get('/api/sessions/index', (req, res) => {
    const nodeId = typeof req.query.node_id === 'string' ? req.query.node_id : undefined;
    const taskId = typeof req.query.task_id === 'string' ? req.query.task_id : undefined;
    const sessions = db.listSessionIndex({ nodeId, taskId });
    res.json({ sessions: sessions.map(({ credentials, milestones, ...summary }) => ({
      ...summary,
      ...(req.query.summary === '1' ? {} : { milestones, credentials: nodeId && taskId ? credentials : [] }),
    })) });
  });

  const annotateHarvested = <T extends { secret: string; is_harvested?: boolean }>(items: T[]): T[] => {
    const harvestedSet = db.getHarvestedCredentialHashes();
    return items.map((c) => {
      const clean = (c.secret || '').trim();
      const hash = clean ? crypto.createHash('sha256').update(clean).digest('hex') : '';
      return { ...c, is_harvested: Boolean(hash && harvestedSet.has(hash)) };
    });
  };

  const queryAggregatedCredentials = async (
    nodeId?: string,
    taskId?: string,
    preloadedActivities?: ReturnType<typeof db.listRecentActivitiesForIntel>,
  ) => {
    const sessions = db.listSessionIndex({ nodeId, taskId });
    if (nodeId && taskId && sessions.length === 1) {
      const node = db.getNode(nodeId);
      if (node) {
        sessions[0].credentials = await artexClient
          .listTaskCredentials(node, taskId)
          .catch(() => sessions[0].credentials);
      }
    }
    const activities =
      preloadedActivities ?? db.listRecentActivitiesForIntel({ nodeId, taskId, limit: taskId ? 500 : 4000 });
    const harvested = annotateHarvested(extractCredentialsAndKeys(sessions, activities));
    return credentialClassifier.annotateCredentials(harvested);
  };

  app.get('/api/sessions/highlights', async (req, res, next) => {
    const nodeId = typeof req.query.node_id === 'string' && req.query.node_id ? req.query.node_id : undefined;
    const taskId = typeof req.query.task_id === 'string' && req.query.task_id.trim() ? req.query.task_id.trim() : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const sessions = db.listSessionIndex({ nodeId, taskId });
    const sessionMetaMap = new Map(sessions.map((s) => [`${s.node_id}:${s.task_id}`, s]));
    const activities = db.listRecentActivitiesForIntel({ nodeId, taskId, limit: taskId ? 500 : 4000 });

    let highlights = extractImportantHighlights(activities, sessionMetaMap);
    let credentials;
    let pendingAiCount = 0;
    try {
      const credOut = await queryAggregatedCredentials(nodeId, taskId, activities);
      credentials = credOut.items;
      pendingAiCount = credOut.pendingCount;
      credentialClassifier.maybeAutoClassify(credentials);
    } catch (err) {
      next(err);
      return;
    }

    const milestones: Array<Record<string, unknown>> = [];
    for (const s of sessions) {
      for (const m of s.milestones || []) {
        milestones.push({
          ...m,
          node_id: s.node_id,
          node_name: s.node_name,
          task_id: s.task_id,
          task_name: s.task_name,
        });
      }
    }

    if (q) {
      highlights = highlights.filter(
        (h) =>
          h.title.toLowerCase().includes(q) ||
          h.content.toLowerCase().includes(q) ||
          h.node_name.toLowerCase().includes(q) ||
          h.task_name.toLowerCase().includes(q),
      );
      credentials = credentials.filter(
        (c) =>
          c.label.toLowerCase().includes(q) ||
          (c.provider_group || '').toLowerCase().includes(q) ||
          (c.ai_tag?.sub_provider || '').toLowerCase().includes(q) ||
          (c.ai_tag?.summary || '').toLowerCase().includes(q) ||
          (c.ai_tag?.base_url || '').toLowerCase().includes(q) ||
          c.domain.toLowerCase().includes(q) ||
          c.username.toLowerCase().includes(q) ||
          c.secret.toLowerCase().includes(q) ||
          c.note.toLowerCase().includes(q),
      );
    }

    const slimCredentials = credentials.map(({ context_snippet: _ctx, ...rest }) => rest);

    res.json({
      highlights,
      credentials: slimCredentials,
      credential_ai_status: credentialClassifier.getStatus(pendingAiCount),
      milestones: milestones.slice(0, 60),
      totals: {
        sessions: sessions.length,
        highlights: highlights.length,
        credentials: slimCredentials.length,
        milestones: milestones.length,
      },
    });
  });

  app.get('/api/sessions/credentials/ai-status', async (req, res, next) => {
    try {
      const nodeId = typeof req.query.node_id === 'string' && req.query.node_id ? req.query.node_id : undefined;
      const credOut = await queryAggregatedCredentials(nodeId);
      res.json({ status: credentialClassifier.getStatus(credOut.pendingCount) });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/sessions/credentials/ai-classify', async (req, res, next) => {
    try {
      const body = (req.body || {}) as {
        force?: boolean;
        node_id?: string;
        task_id?: string;
        auto_enabled?: boolean;
        sync?: boolean;
        model?: string;
      };
      if (typeof body.auto_enabled === 'boolean') {
        db.setCredentialAiAutoEnabled(body.auto_enabled);
        if (
          body.force === undefined &&
          body.sync === undefined &&
          !body.node_id &&
          !body.task_id &&
          !body.auto_enabled
        ) {
          const credOut = await queryAggregatedCredentials();
          res.json({ ok: true, status: credentialClassifier.getStatus(credOut.pendingCount) });
          return;
        }
      }

      const credOut = await queryAggregatedCredentials(body.node_id, body.task_id);
      const force = Boolean(body.force);
      const targetCount = force ? credOut.items.length : credOut.pendingCount;
      if (targetCount === 0) {
        res.json({
          ok: true,
          started: false,
          completed: true,
          status: credentialClassifier.getStatus(0),
        });
        return;
      }

      if (!credentialClassifier.hasLlmConfigured()) {
        res.status(400).json({ error: '尚未配置管理面板预设 LLM 模型（请先在「模型中心」或「New API」配置可用模型）' });
        return;
      }

      if (body.sync === true || targetCount <= 30) {
        await credentialClassifier.classifyCredentials(credOut.items, {
          force,
          modelOverride: body.model,
        });
        const refreshed = await queryAggregatedCredentials(body.node_id, body.task_id);
        res.json({
          ok: true,
          started: true,
          completed: true,
          status: credentialClassifier.getStatus(refreshed.pendingCount),
        });
        return;
      }

      void credentialClassifier
        .classifyCredentials(credOut.items, { force, modelOverride: body.model })
        .catch(() => {});
      res.status(202).json({
        ok: true,
        started: true,
        completed: false,
        status: credentialClassifier.getStatus(targetCount),
      });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/sessions/credentials/ai-tags', (_req, res) => {
    const cleared = db.clearCredentialAiTags();
    res.json({ ok: true, cleared });
  });

  app.post('/api/sessions/credentials/harvest', (req, res) => {
    const secrets = Array.isArray(req.body?.secrets)
      ? (req.body.secrets as unknown[]).map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    if (secrets.length === 0) {
      res.status(400).json({ error: '请提供待标记的凭据列表' });
      return;
    }
    const marked = db.markCredentialsHarvested(secrets);
    res.json({ ok: true, marked });
  });

  app.post('/api/sessions/credentials/unharvest', (req, res) => {
    const secrets = Array.isArray(req.body?.secrets)
      ? (req.body.secrets as unknown[]).map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    if (secrets.length === 0) {
      res.status(400).json({ error: '请提供待恢复未读的凭据列表' });
      return;
    }
    const unmarked = db.unmarkCredentialsHarvested(secrets);
    res.json({ ok: true, unmarked });
  });

  app.delete('/api/sessions/credentials/harvest', (_req, res) => {
    const cleared = db.clearHarvestedCredentials();
    res.json({ ok: true, cleared });
  });

  app.get('/api/sessions/credentials/export', async (req, res, next) => {
    const nodeId = typeof req.query.node_id === 'string' && req.query.node_id ? req.query.node_id : undefined;
    const taskId = typeof req.query.task_id === 'string' && req.query.task_id.trim() ? req.query.task_id.trim() : undefined;
    const rawFormat = String(req.query.format || 'csv').toLowerCase();
    const format: 'csv' | 'md' | 'json' =
      rawFormat === 'json' ? 'json' : rawFormat === 'md' || rawFormat === 'markdown' ? 'md' : 'csv';

    let credentials;
    try {
      const credOut = await queryAggregatedCredentials(nodeId, taskId);
      credentials = credOut.items;
      if (req.query.exclude_invalid === '1') {
        credentials = credentials.filter((c) => c.ai_tag?.tier !== 'invalid' && c.ai_tag?.tier !== 'mock');
      }
    } catch (err) {
      next(err);
      return;
    }
    const output = renderCredentialsExport(credentials, format);
    const suffix = taskId ? `-task-${sanitizeReportFilePart(taskId)}` : '';

    if (format === 'json') {
      res.attachment(`artex-cluster-credentials${suffix}.json`).type('application/json');
    } else if (format === 'md') {
      res.attachment(`artex-cluster-credentials${suffix}.md`).type('text/markdown');
    } else {
      res.attachment(`artex-cluster-credentials${suffix}.csv`).type('text/csv');
    }
    res.send(output);
  });

  app.get('/api/sessions/broadcast-templates', (_req, res) => {
    res.json({ templates: db.listBroadcastTemplates() });
  });

  app.post('/api/sessions/broadcast-templates', (req, res) => {
    const body = (req.body || {}) as { id?: string; name?: string; content?: string; is_default?: boolean };
    if (!body.name?.trim() || !body.content?.trim()) {
      res.status(400).json({ error: '群发模板名称与内容不能为空' });
      return;
    }
    const saved = db.upsertBroadcastTemplate({
      id: body.id,
      name: body.name,
      content: body.content,
      is_default: body.is_default,
    });
    res.status(body.id ? 200 : 201).json({ template: saved, templates: db.listBroadcastTemplates() });
  });

  app.delete('/api/sessions/broadcast-templates/:id', (req, res) => {
    const ok = db.deleteBroadcastTemplate(req.params.id);
    if (!ok) {
      res.status(404).json({ error: '群发模板不存在' });
      return;
    }
    res.json({ ok: true, templates: db.listBroadcastTemplates() });
  });

  app.post('/api/sessions/collect', async (req, res) => {
    try {
      const nodeIds = Array.isArray(req.body?.node_ids) ? (req.body.node_ids as string[]) : undefined;
      const out = await orchestrator.collectSessionIndex(nodeIds);
      res.json({ ...out, sessions: out.sessions.map(({ credentials, ...session }) => session) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/sessions/archive', async (req, res) => {
    try {
      const targets = Array.isArray(req.body?.targets)
        ? (req.body.targets as Array<{ node_id: string; task_id: string; include_workers?: boolean }>)
        : [];
      if (targets.length === 0) {
        res.status(400).json({ error: '请至少选择一个需要归档的节点任务会话' });
        return;
      }
      const results = await orchestrator.archiveTaskSessions(targets);
      res.json({ results });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/sessions/archive/search', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const nodeId = typeof req.query.node_id === 'string' && req.query.node_id ? req.query.node_id : undefined;
    const taskId = typeof req.query.task_id === 'string' && req.query.task_id ? req.query.task_id : undefined;
    const limit = Math.max(1, Math.min(300, Number(req.query.limit) || 100));
    res.json({ items: db.searchArchivedActivities({ q, nodeId, taskId, limit }) });
  });

  app.get('/api/sessions/archive/export', (req, res) => {
    const nodeId = typeof req.query.node_id === 'string' ? req.query.node_id : '';
    const taskId = typeof req.query.task_id === 'string' ? req.query.task_id : '';
    const format = String(req.query.format || 'md').toLowerCase();
    if (!nodeId || !taskId) {
      res.status(400).json({ error: '请指定 node_id 和 task_id' });
      return;
    }
    const items = db.listArchivedActivities(nodeId, taskId, { limit: 1000 });
    const node = db.getNode(nodeId);
    const idx = db.listSessionIndex({ nodeId }).find((s) => s.task_id === taskId);
    const nodeName = node?.name || idx?.node_name || nodeId;
    const filename = `session-${sanitizeReportFilePart(nodeName)}-task-${sanitizeReportFilePart(taskId)}`;

    if (format === 'json') {
      res.attachment(filename + '.json').type('application/json');
      res.send(JSON.stringify({ node_id: nodeId, node_name: nodeName, task_id: taskId, activities: items }, null, 2));
      return;
    }

    const md = renderSessionArchiveMarkdown({ nodeName, taskId, taskName: idx?.task_name }, items);
    res.attachment(filename + '.md').type('text/markdown');
    res.send(md);
  });

  app.post('/api/sessions/broadcast', async (req, res) => {
    try {
      const targets = Array.isArray(req.body?.targets) ? (req.body.targets as BroadcastTarget[]) : [];
      const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
      const attachmentIds = Array.isArray(req.body?.attachment_ids)
        ? (req.body.attachment_ids as string[])
        : [];
      if (targets.length === 0 || (!message && attachmentIds.length === 0)) {
        res.status(400).json({ error: '请选择目标会话并输入广播指令或附件' });
        return;
      }
      const results = await orchestrator.broadcastChatMessage(targets, message, attachmentIds);
      res.json({ results });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/nodes/:id/tasks/:taskId/action', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const { taskId } = req.params;
    const action = req.body?.action;
    if (!/^[A-Za-z0-9_-]+$/.test(taskId) || (action !== 'pause' && action !== 'resume' && action !== 'stop')) {
      res.status(400).json({ error: '请提供有效任务 ID 和 pause / resume / stop 操作' });
      return;
    }
    try {
      res.json(await orchestrator.suspendTask(node, taskId, action));
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/nodes/:id/tasks/:taskId/sessions', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const taskId = req.params.taskId;
    const archivedCount = db.countArchivedActivities(node.id, taskId);
    try {
      const [mainRes, intentsRes, tokRes, statusRes] = await Promise.allSettled([
        artexClient.listMainSessions(node, taskId),
        artexClient.listTaskIntents(node, taskId, 0, 300),
        artexClient.getTaskTokenStats(node, taskId),
        artexClient.getChatStatus(node, taskId),
      ]);
      const archivedSegments = mainRes.status === 'rejected' ? db.archivedMainSegments(node.id, taskId) : [];
      if (mainRes.status === 'rejected' && intentsRes.status === 'rejected' && !archivedCount) {
        throw mainRes.reason;
      }
      const mainData = mainRes.status === 'fulfilled' ? mainRes.value : {
        sessions: archivedSegments.map((seq) => ({ seq, created_at: '' })),
        current: archivedSegments[0] ?? 0,
      };
      const intentsData = intentsRes.status === 'fulfilled' ? intentsRes.value : { items: [], has_more: false };
      res.json({
        online: mainRes.status === 'fulfilled' || intentsRes.status === 'fulfilled',
        main_sessions: mainData.sessions,
        current_main_seg: mainData.current,
        intents: intentsData.items,
        has_more_intents: intentsData.has_more,
        tokens: tokRes.status === 'fulfilled' ? tokRes.value : {},
        chat_running: statusRes.status === 'fulfilled' ? statusRes.value.running : false,
        archived_count: archivedCount,
      });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : String(err),
        archived_count: archivedCount,
      });
    }
  });

  app.post('/api/nodes/:id/tasks/:taskId/sessions/new-main', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    try {
      const out = await artexClient.createMainSession(node, req.params.taskId);
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/nodes/:id/tasks/:taskId/sessions/history', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const taskId = req.params.taskId;
    const session = typeof req.query.session === 'string' && req.query.session ? req.query.session : 'main';
    const before = Math.max(0, Number(req.query.before) || 0);
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 200));
    const source = String(req.query.source || 'auto');

    const archivePage = () => {
      const key = session === 'main' ? `main:${db.archivedMainSegments(node.id, taskId)[0] ?? 0}` : session;
      const rows = db.listArchivedActivities(node.id, taskId, {
        sessionKey: key,
        beforeSeq: before || undefined,
        limit: limit + 1,
      });
      const items = rows.slice(-limit).map((a) => ({
        seq: a.seq,
        intent_id: a.intent_id || undefined,
        worker: a.worker,
        ts: a.ts,
        kind: a.kind,
        tool: a.tool || undefined,
        is_error: a.is_error,
        summary: a.summary,
        detail: a.detail || undefined,
        main_seg: a.session_key.startsWith('main:') ? Number(a.session_key.slice(5)) : a.main_seg,
        input_tokens: a.input_tokens || undefined,
        output_tokens: a.output_tokens || undefined,
        cache_read_tokens: a.cache_read_tokens || undefined,
        cache_write_tokens: a.cache_write_tokens || undefined,
      }));
      return {
        source: 'archive',
        items,
        snapshot_cursor: items.at(-1)?.seq ?? 0,
        earliest_cursor: items[0]?.seq ?? 0,
        has_more: rows.length > limit,
      };
    };
    if (source === 'archive') {
      res.json(archivePage());
      return;
    }

    try {
      if (session === 'audit') {
        // ARTEX returns activities oldest first. Keep only the requested tail plus
        // one sentinel while advancing through the task, including non-audit pages.
        const auditKinds = new Set(['llm_switch', 'llm_failover', 'intercept_request']);
        let auditItems: Array<Record<string, unknown>> = [];
        let cursor = 0;
        while (!res.destroyed) {
          const page = await artexClient.listTaskActivities(node, taskId, cursor, 500);
          if (!page.items.length) break;
          const next = Number(page.items.at(-1)?.seq);
          if (!Number.isSafeInteger(next) || next <= cursor) throw new Error('上游活动游标未前进');
          cursor = next;
          const events = page.items.filter((a) => auditKinds.has(String(a.kind)) && (!before || Number(a.seq) < before));
          auditItems = auditItems.concat(events).slice(-limit - 1);
          if (page.items.length < 500 || (before && cursor >= before)) break;
        }
        const items = auditItems.slice(-limit);
        res.json({
          source: 'live',
          items,
          snapshot_cursor: cursor,
          earliest_cursor: Number(items[0]?.seq ?? 0),
          has_more: auditItems.length > limit,
        });
        return;
      }

      const hist = await artexClient.getActivityHistory(node, taskId, session, before, limit);
      const histSeqs = hist.items.map((a) => Number(a.seq || 0));
      const existingMap = db.getArchivedDetailsMap(node.id, taskId, histSeqs);
      const hydrated = await hydrateLazyActivityDetails(artexClient, node, taskId, hist.items, existingMap, {
        maxText: 15,
        maxToolResult: 0,
      });
      const enrichedItems = hist.items.map((a) => {
        const seq = Number(a.seq || 0);
        const detail = hydrated.get(seq) || (typeof a.detail === 'string' ? a.detail : '');
        return detail ? { ...a, detail } : a;
      });
      res.json({ source: 'live', ...hist, items: enrichedItems });
    } catch (err) {
      if (source === 'auto') {
        const page = archivePage();
        if (page.items.length) {
          res.json({ ...page, fallback_reason: err instanceof Error ? err.message : String(err) });
          return;
        }
      }
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/nodes/:id/tasks/:taskId/activity/:activityId', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const actId = Number(req.params.activityId);
    if (!Number.isInteger(actId) || actId <= 0) {
      res.status(400).json({ error: '无效的活动 ID' });
      return;
    }
    try {
      const detail = await artexClient.getActivityDetail(node, req.params.taskId, actId);
      res.json({ detail });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/nodes/:id/tasks/:taskId/sessions/stream', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const lastEventId = Number(req.headers['last-event-id']);
    const since = Number.isSafeInteger(lastEventId) && lastEventId >= 0
      ? lastEventId : Math.max(0, Number(req.query.since) || 0);
    const ac = new AbortController();
    let keepalive: ReturnType<typeof setInterval> | null = null;
    let closed = false;

    res.once('close', () => {
      closed = true;
      if (keepalive) clearInterval(keepalive);
      ac.abort();
    });

    try {
      const upstream = await artexClient.openActivityStream(node, req.params.taskId, since, ac.signal);
      if (closed) return;
      if (!upstream.ok || !upstream.body) {
        const text = await upstream.text().catch(() => '');
        if (!closed) {
          res.status(502).json({ error: `上游 SSE 连接失败 (${upstream.status}): ${text}` });
        }
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      keepalive = setInterval(() => {
        if (!closed) res.write(': ping\n\n');
      }, 15000);

      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length > 0 && !closed) {
          res.write(decoder.decode(value, { stream: true }));
        }
      }
      if (keepalive) clearInterval(keepalive);
      if (!closed) res.end();
    } catch (err) {
      if (keepalive) clearInterval(keepalive);
      if (!closed && !res.headersSent) {
        res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
      } else if (!closed) {
        res.end();
      }
    }
  });

  app.post('/api/nodes/:id/tasks/:taskId/chat', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const message = typeof req.body?.message === 'string' ? req.body.message : '';
    const attachments = Array.isArray(req.body?.attachments)
      ? (req.body.attachments as Array<{ name: string; path: string; size: number }>)
      : undefined;
    const seg = typeof req.body?.seg === 'number' ? req.body.seg : undefined;
    if (!message.trim() && (!attachments || attachments.length === 0)) {
      res.status(400).json({ error: '请输入消息或选择附件' });
      return;
    }
    try {
      const out = await artexClient.sendChatMessage(node, req.params.taskId, message, attachments, seg);
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/nodes/:id/tasks/:taskId/chat/stop', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    try {
      const out = await artexClient.stopChat(node, req.params.taskId);
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post(
    '/api/nodes/:id/tasks/:taskId/chat/upload',
    express.raw({ limit: '50mb', type: '*/*' }),
    async (req, res) => {
      const node = db.getNode(req.params.id);
      if (!node) {
        res.status(404).json({ error: '节点不存在' });
        return;
      }
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (buf.length === 0) {
        res.status(400).json({ error: '上传文件内容为空' });
        return;
      }
      const rawHeaderName = req.headers['x-file-name'];
      const rawQueryName = typeof req.query.filename === 'string' ? req.query.filename : '';
      let decodedName = rawQueryName || (typeof rawHeaderName === 'string' ? rawHeaderName : '');
      try {
        decodedName = decodeURIComponent(decodedName);
      } catch {
        // keep as-is
      }
      const safeName = sanitizeFilename(decodedName);
      const mimeType =
        typeof req.headers['x-file-mime'] === 'string' && req.headers['x-file-mime'].trim()
          ? req.headers['x-file-mime'].trim()
          : 'application/octet-stream';
      try {
        const attachments = await artexClient.uploadChatFiles(node, 'task', req.params.taskId, [
          { name: safeName, buffer: buf, mimeType },
        ]);
        res.json({ attachments });
      } catch (err) {
        res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  // ── Per-Task LLM Isolation, Hot-Switch & Raw LLM Call Records ─────────────
  const buildTaskLLMResponse = async (
    node: ReturnType<typeof db.getNode> & {},
    taskId: string,
  ): Promise<TaskLLMStateResponse> => {
    const [taskRes, profRes, modelStatsRes, ctxRes] = await Promise.allSettled([
      artexClient.getTask(node, taskId),
      artexClient.listLLMProfiles(node),
      artexClient.getTaskTokenByModel(node, taskId),
      artexClient.getTaskLLMContextSummary(node, taskId, 30),
    ]);
    if (taskRes.status === 'rejected') {
      throw taskRes.reason;
    }
    const taskObj = taskRes.value;
    if (!matchesTask(taskObj.id, taskId)) throw new Error('上游返回的任务 ID 不匹配');
    const rawIds = Array.isArray(taskObj.llm_profile_ids)
      ? (taskObj.llm_profile_ids as Array<number | string>)
      : [];
    const llmProfileIds = rawIds
      .map((x) => Number(x))
      .filter((n) => Number.isSafeInteger(n) && n > 0);
    const activeRaw = Number(taskObj.active_llm_profile_id ?? 0);
    const activeId = Number.isSafeInteger(activeRaw) && activeRaw > 0 ? activeRaw : null;

    const rawProfiles = profRes.status === 'fulfilled' ? profRes.value : [];
    const availableProfiles: TaskLLMProfileOption[] = rawProfiles
      .map((p) => ({
        id: Number(p.id),
        name: String(p.name || ''),
        model: String(p.model || ''),
        format: String(p.format || ''),
        is_default: Boolean(p.is_default),
        priority: typeof p.priority === 'number' ? p.priority : Number(p.priority || 0),
      }))
      .filter((p) => Number.isSafeInteger(p.id) && p.id > 0);

    return {
      node_id: node.id,
      node_name: node.name,
      task_id: taskId,
      task_name: String(taskObj.name || taskObj.description || `Task #${taskId}`),
      task_status: String(taskObj.status || ''),
      llm_profile_ids: llmProfileIds,
      active_llm_profile_id: activeId,
      llm_rotate: Boolean(taskObj.llm_rotate),
      llm_failover_state: String(taskObj.llm_failover_state || ''),
      llm_failover_reason: String(taskObj.llm_failover_reason || ''),
      available_profiles: availableProfiles,
      by_model: modelStatsRes.status === 'fulfilled' ? modelStatsRes.value : [],
      context_summary:
        ctxRes.status === 'fulfilled'
          ? ctxRes.value
          : { enabled: false, by_worker_model: [], top_tasks: [] },
    };
  };

  app.get('/api/nodes/:id/tasks/:taskId/llm', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    try {
      const state = await buildTaskLLMResponse(node, req.params.taskId);
      res.json(state);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/nodes/:id/tasks/:taskId/llm', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const taskId = req.params.taskId;
    try {
      const body = (req.body || {}) as {
        llm_profile_ids?: Array<number | string>;
        llm_template_ids?: string[];
        active_llm_profile_id?: number | string | null;
        llm_rotate?: boolean;
        auto_sync_missing_llm?: boolean;
      };

      const selection = parseTaskModelSelection(body);
      if (!selection) {
        res.status(400).json({ error: '请提供有效的模型链，恢复默认池请显式传入空数组' });
        return;
      }
      const profileIds = selection.templateIds.length
        ? await orchestrator.resolveRemoteLlmProfileIds(node, selection.templateIds, body.auto_sync_missing_llm !== false)
        : selection.profileIds;
      const activeProfileId = selection.activeId;

      const updated = await orchestrator.updateTaskModel(node, taskId, {
        llm_profile_ids: profileIds,
        active_llm_profile_id: activeProfileId,
        llm_rotate: body.llm_rotate,
      });

      db.addLog({
        level: 'info',
        category: 'llm',
        node_id: node.id,
        node_name: node.name,
        title: `切换任务 #${taskId} 独立 LLM 模型链`,
        detail: `profiles=[${updated.llm_profile_ids.join(',')}] active=${updated.active_llm_profile_id ?? 'auto'} rotate=${Boolean(updated.llm_rotate)}`,
      });
      void orchestrator.syncClusterQuiet([node.id]);

      const state = await buildTaskLLMResponse(node, taskId);
      res.json(state);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/nodes/:id/tasks/:taskId/llm-records', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const taskId = req.params.taskId;
    const session = typeof req.query.session === 'string' ? req.query.session.trim() : '';
    const model = typeof req.query.model === 'string' ? req.query.model.trim() : '';
    const page = Math.max(0, Number(req.query.page) || 0);
    const size = Math.max(1, Math.min(100, Number(req.query.size) || 30));
    try {
      const out = await artexClient.listLLMRecords(node, {
        task: taskId,
        session,
        model,
        page,
        size,
      });
      if (out.records.some((record) => !matchesTask(record?.task_id, taskId))) {
        res.status(502).json({ error: '上游返回了无法核实任务归属的 LLM 列表' });
        return;
      }
      res.json({
        node_id: node.id,
        task_id: taskId,
        records: out.records,
        total: out.total,
        page,
        size,
      });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/nodes/:id/tasks/:taskId/llm-records/:recordId', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const recId = Number(req.params.recordId);
    if (!Number.isSafeInteger(recId) || recId <= 0) {
      res.status(400).json({ error: '无效的 LLM 记录 ID' });
      return;
    }
    try {
      const record = await artexClient.getLLMRecordDetail(node, recId);
      if (!record || record.id !== recId || !matchesTask(record.task_id, req.params.taskId)) {
        res.status(404).json({ error: '当前任务中未找到该 LLM 记录' });
        return;
      }
      res.json({ record });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/nodes/:id/tasks/:taskId/llm-records', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const taskId = req.params.taskId;
    try {
      const out = await artexClient.deleteTaskLLMRecords(node, taskId);
      db.addLog({
        level: 'info',
        category: 'llm',
        node_id: node.id,
        node_name: node.name,
        title: `清空任务 #${taskId} 的 LLM 原始调用记录`,
        detail: `deleted=${out.deleted}`,
      });
      res.json({ ok: true, deleted: out.deleted });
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

  // ── Cluster Task Reports Center (/api/reports) ──────────────────────────
  const buildReportCatalog = (nodeIdFilter = ''): ClusterReportSummaryItem[] => {
    const nodeMap = new Map(db.listNodes().map((n) => [n.id, n]));
    const cachedMap = new Map(
      db.listTaskReports(nodeIdFilter ? { nodeId: nodeIdFilter } : undefined).map((r) => [
        `${r.node_id}:${r.task_id}`,
        r,
      ]),
    );

    const findingCountByKey = new Map<string, number>();
    const map = new Map<string, ClusterReportSummaryItem>();

    for (const snap of db.listSnapshots()) {
      if (nodeIdFilter && snap.node_id !== nodeIdFilter) continue;
      const nodeName = nodeMap.get(snap.node_id)?.name || snap.node_id;
      for (const f of snap.findings) {
        const tid = String(f.task_id || f.TaskID || '');
        if (!tid) continue;
        const k = `${snap.node_id}:${tid}`;
        findingCountByKey.set(k, (findingCountByKey.get(k) || 0) + 1);
      }
      for (const t of snap.tasks) {
        const tid = String(t.id ?? '');
        if (!tid) continue;
        const key = `${snap.node_id}:${tid}`;
        const cached = cachedMap.get(key);
        map.set(key, {
          node_id: snap.node_id,
          node_name: nodeName,
          task_id: tid,
          task_name: String(
            String(t.name || '').trim() ||
              String(t.description || '').trim() ||
              String(t.goal || '').trim() ||
              cached?.task_name ||
              `#${tid}`,
          ),
          task_status: String(t.status || cached?.task_status || ''),
          findings_count: findingCountByKey.get(key) ?? cached?.findings_count ?? 0,
          has_report: Boolean(cached?.markdown),
          report_length: cached?.markdown ? Buffer.byteLength(cached.markdown, 'utf8') : 0,
          fetched_at: cached?.fetched_at || '',
          error: cached?.error || '',
        });
      }
    }

    for (const s of db.listSessionIndex(nodeIdFilter ? { nodeId: nodeIdFilter } : undefined)) {
      const key = `${s.node_id}:${s.task_id}`;
      const cached = cachedMap.get(key);
      if (!map.has(key)) {
        map.set(key, {
          node_id: s.node_id,
          node_name: s.node_name || nodeMap.get(s.node_id)?.name || s.node_id,
          task_id: s.task_id,
          task_name: s.task_name || s.goal_preview || cached?.task_name || `#${s.task_id}`,
          task_status: s.task_status || cached?.task_status || '',
          findings_count: findingCountByKey.get(key) ?? cached?.findings_count ?? 0,
          has_report: Boolean(cached?.markdown),
          report_length: cached?.markdown ? Buffer.byteLength(cached.markdown, 'utf8') : 0,
          fetched_at: cached?.fetched_at || '',
          error: cached?.error || '',
        });
      }
    }

    for (const [key, cached] of cachedMap.entries()) {
      if (!map.has(key)) {
        map.set(key, {
          node_id: cached.node_id,
          node_name: cached.node_name || nodeMap.get(cached.node_id)?.name || cached.node_id,
          task_id: cached.task_id,
          task_name: cached.task_name || `#${cached.task_id}`,
          task_status: cached.task_status || '',
          findings_count: cached.findings_count,
          has_report: Boolean(cached.markdown),
          report_length: cached.markdown ? Buffer.byteLength(cached.markdown, 'utf8') : 0,
          fetched_at: cached.fetched_at,
          error: cached.error,
        });
      }
    }

    return Array.from(map.values()).sort((a, b) => {
      const byNode = a.node_name.localeCompare(b.node_name);
      if (byNode !== 0) return byNode;
      const na = Number(a.task_id);
      const nb = Number(b.task_id);
      if (Number.isFinite(na) && Number.isFinite(nb)) return nb - na;
      return b.task_id.localeCompare(a.task_id);
    });
  };

  app.get('/api/reports', (req, res) => {
    const nodeId = typeof req.query.node_id === 'string' ? req.query.node_id.trim() : '';
    res.json({ items: buildReportCatalog(nodeId) });
  });

  app.get('/api/nodes/:id/tasks/:taskId/report', async (req, res) => {
    const node = db.getNode(req.params.id);
    if (!node) {
      res.status(404).json({ error: '节点不存在' });
      return;
    }
    const taskId = req.params.taskId;
    const forceRefresh = req.query.refresh === '1';
    const catalogItem = buildReportCatalog(node.id).find((x) => x.task_id === taskId);
    const existing = db.getTaskReport(node.id, taskId);
    const isStale = Boolean(
      existing &&
        catalogItem &&
        (catalogItem.findings_count !== existing.findings_count ||
          (catalogItem.task_status && catalogItem.task_status !== existing.task_status) ||
          (catalogItem.task_name && catalogItem.task_name !== existing.task_name)),
    );
    if (!forceRefresh && !isStale && existing && existing.markdown) {
      res.json({ report: existing, cached: true });
      return;
    }

    try {
      const markdown = await artexClient.getTaskReport(node, taskId);
      const record: TaskReportRecord = {
        node_id: node.id,
        task_id: taskId,
        node_name: node.name,
        task_name: catalogItem?.task_name || existing?.task_name || `#${taskId}`,
        task_status: catalogItem?.task_status || existing?.task_status || '',
        findings_count: catalogItem?.findings_count ?? existing?.findings_count ?? 0,
        markdown,
        fetched_at: new Date().toISOString(),
        error: '',
      };
      db.upsertTaskReport(record);
      res.json({ report: record, cached: false });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (existing?.markdown) {
        res.json({ report: { ...existing, error: errMsg }, cached: true, stale_error: errMsg });
        return;
      }
      res.status(502).json({ error: errMsg });
    }
  });

  app.post('/api/reports/batch-fetch', async (req, res) => {
    const rawTargets = Array.isArray(req.body?.targets)
      ? (req.body.targets as Array<{ node_id?: string; task_id?: string }>)
      : null;

    const catalog = buildReportCatalog();
    const catalogMap = new Map(catalog.map((c) => [`${c.node_id}:${c.task_id}`, c]));
    const targets: Array<{ node_id: string; task_id: string }> =
      rawTargets && rawTargets.length > 0
        ? rawTargets
            .filter((t) => typeof t.node_id === 'string' && typeof t.task_id === 'string')
            .map((t) => ({ node_id: String(t.node_id), task_id: String(t.task_id) }))
        : catalog.map((c) => ({ node_id: c.node_id, task_id: c.task_id }));

    let succeeded = 0;
    let failed = 0;

    await runWithConcurrency(targets, 4, async (target) => {
      const node = db.getNode(target.node_id);
      const meta = catalogMap.get(`${target.node_id}:${target.task_id}`);
      const prev = db.getTaskReport(target.node_id, target.task_id);
      if (!node) {
        failed += 1;
        return;
      }
      try {
        const markdown = await artexClient.getTaskReport(node, target.task_id);
        db.upsertTaskReport({
          node_id: node.id,
          task_id: target.task_id,
          node_name: node.name,
          task_name: meta?.task_name || prev?.task_name || `#${target.task_id}`,
          task_status: meta?.task_status || prev?.task_status || '',
          findings_count: meta?.findings_count ?? prev?.findings_count ?? 0,
          markdown,
          fetched_at: new Date().toISOString(),
          error: '',
        });
        succeeded += 1;
      } catch (err) {
        failed += 1;
        db.upsertTaskReport({
          node_id: node.id,
          task_id: target.task_id,
          node_name: node.name,
          task_name: meta?.task_name || prev?.task_name || `#${target.task_id}`,
          task_status: meta?.task_status || prev?.task_status || '',
          findings_count: meta?.findings_count ?? prev?.findings_count ?? 0,
          markdown: prev?.markdown || '',
          fetched_at: new Date().toISOString(),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

    res.json({
      total: targets.length,
      succeeded,
      failed,
      items: buildReportCatalog(),
    });
  });

  app.get('/api/reports/export', (req, res) => {
    const format = String(req.query.format || 'md').toLowerCase();
    const rawKeys = typeof req.query.keys === 'string' ? req.query.keys.trim() : '';
    const keyFilter = rawKeys
      ? new Set(
          rawKeys
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean),
        )
      : null;

    const allCached = db.listTaskReports().filter((r) => Boolean(r.markdown));
    const chosen = keyFilter
      ? allCached.filter((r) => keyFilter.has(`${r.node_id}:${r.task_id}`))
      : allCached;
    const generatedAt = new Date().toISOString();

    if (format === 'tar') {
      const files = chosen.map((r) => ({
        name: `${sanitizeReportFilePart(r.node_name || r.node_id)}_task${sanitizeReportFilePart(r.task_id)}_${sanitizeReportFilePart(r.task_name || 'report')}.md`,
        content: r.markdown,
      }));
      const tarBuf = buildMarkdownTarArchive(files);
      res.setHeader('Content-Type', 'application/x-tar');
      res.setHeader('Content-Disposition', 'attachment; filename="artex-task-reports.tar"');
      res.send(tarBuf);
      return;
    }

    if (format === 'html') {
      const html = renderCombinedReportsHtml(chosen, generatedAt);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="artex-task-reports.html"');
      res.send(html);
      return;
    }

    const md = renderCombinedReportsMarkdown(chosen, generatedAt);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="artex-task-reports.md"');
    res.send(md);
  });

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

  // ── Fleet Operation & Scheduling Logs ─────────────────────────────────────
  app.get('/api/logs/events', (req, res) => {
    const level = typeof req.query.level === 'string' ? req.query.level : '';
    const category = typeof req.query.category === 'string' ? req.query.category : '';
    const node_id = typeof req.query.node_id === 'string' ? req.query.node_id : '';
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
    res.json(db.listLogs({ level, category, node_id, q, limit }));
  });

  app.delete('/api/logs/events', (_req, res) => {
    const cleared = db.clearLogs();
    res.json({ ok: true, cleared });
  });

  app.get('/api/cluster/task-llm', (req, res) => {
    const filterNodeId = typeof req.query.node_id === 'string' ? req.query.node_id.trim() : '';
    const nodes = db.listNodes();
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const snapshots = db.listSnapshots();
    const rows: ClusterTaskLLMRow[] = [];

    for (const snap of snapshots) {
      if (filterNodeId && snap.node_id !== filterNodeId) continue;
      const node = nodeMap.get(snap.node_id);
      const nodeName = node?.name || snap.node_id;
      const poolChain = Array.isArray((snap.llm_pool as { chain?: unknown })?.chain)
        ? ((snap.llm_pool as { chain: Array<Record<string, unknown>> }).chain)
        : [];
      const availableProfiles: TaskLLMProfileOption[] = poolChain
        .map((c) => ({
          id: Number(c.profile_id ?? c.id ?? 0),
          name: String(c.name || ''),
          model: String(c.model || ''),
          format: String(c.format || ''),
          is_default: Boolean(c.active),
          priority: Number(c.priority ?? 0),
        }))
        .filter((p) => Number.isSafeInteger(p.id) && p.id > 0);
      const profileById = new Map(availableProfiles.map((p) => [p.id, p]));

      for (const t of snap.tasks || []) {
        const taskId = String(t.id ?? '');
        if (!taskId) continue;
        const rawIds = Array.isArray(t.llm_profile_ids)
          ? (t.llm_profile_ids as Array<number | string>)
          : [];
        const llmProfileIds = rawIds
          .map((x) => Number(x))
          .filter((n) => Number.isSafeInteger(n) && n > 0);
        const activeRaw = Number(t.active_llm_profile_id ?? t.llm_profile_id ?? 0);
        const activeId = Number.isSafeInteger(activeRaw) && activeRaw > 0 ? activeRaw : null;
        const selectedId = activeId ?? llmProfileIds[0];
        const matchedProfile = selectedId
          ? profileById.get(selectedId)
          : availableProfiles.find((p) => p.is_default);
        const tok = (t.tokens || {}) as Record<string, unknown>;

        rows.push({
          node_id: snap.node_id,
          node_name: nodeName,
          task_id: taskId,
          task_name: String(t.name || t.description || `Task #${taskId}`),
          task_status: String(t.status || ''),
          llm_profile_ids: llmProfileIds,
          active_llm_profile_id: activeId,
          active_profile_name: matchedProfile?.name || (selectedId ? `#${selectedId}` : '节点默认池'),
          active_model: matchedProfile?.model || '-',
          llm_rotate: Boolean(t.llm_rotate),
          llm_failover_state: String(t.llm_failover_state || ''),
          input_tokens: Number(tok.input_tokens || 0),
          output_tokens: Number(tok.output_tokens || 0),
          cache_read_tokens: Number(tok.cache_read_tokens || 0),
          available_profiles: availableProfiles,
        });
      }
    }

    rows.sort((a, b) => {
      const aActive = ['running', 'paused', 'queued'].includes(a.task_status.toLowerCase()) ? 1 : 0;
      const bActive = ['running', 'paused', 'queued'].includes(b.task_status.toLowerCase()) ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return b.task_id.localeCompare(a.task_id, undefined, { numeric: true });
    });

    res.json({ tasks: rows });
  });

  app.post('/api/cluster/task-llm/batch-update', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        targets?: Array<{ node_id: string; task_id: string }>;
        llm_template_ids?: string[];
        llm_profile_ids?: Array<number | string>;
        active_llm_profile_id?: number;
        llm_rotate?: boolean;
        auto_sync_missing_llm?: boolean;
      };
      const uniqueTargets = new Map<string, { node_id: string; task_id: string }>();
      for (const target of Array.isArray(body.targets) ? body.targets : []) {
        if (typeof target?.node_id !== 'string' || !target.node_id ||
            !(typeof target.task_id === 'string' || Number.isSafeInteger(target.task_id))) continue;
        const taskId = String(target.task_id).trim();
        if (!taskId || ['.', '..', 'active'].includes(taskId)) continue;
        uniqueTargets.set(JSON.stringify([target.node_id, taskId]), { node_id: target.node_id, task_id: taskId });
      }
      const targets = [...uniqueTargets.values()];
      if (targets.length === 0) {
        res.status(400).json({ error: '请至少选择一个目标任务' });
        return;
      }

      const selection = parseTaskModelSelection(body);
      if (!selection) {
        res.status(400).json({ error: '请提供有效的模型链，恢复默认池请显式传入空数组' });
        return;
      }
      const { templateIds: tplIds, profileIds: explicitProfileIds } = selection;

      const results: BatchTaskLLMUpdateResult[] = [];
      const touchedNodes = new Set<string>();
      const nodeProfilePromiseCache = new Map<string, Promise<number[]>>();

      await runWithConcurrency(targets, 4, async (target) => {
        const node = db.getNode(target.node_id);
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
          let resolvedIds = explicitProfileIds;
          if (tplIds.length > 0) {
            let p = nodeProfilePromiseCache.get(node.id);
            if (!p) {
              p = orchestrator.resolveRemoteLlmProfileIds(node, tplIds, body.auto_sync_missing_llm !== false);
              nodeProfilePromiseCache.set(node.id, p);
            }
            resolvedIds = await p;
          }
          const updated = await orchestrator.updateTaskModel(node, target.task_id, {
            llm_profile_ids: resolvedIds,
            active_llm_profile_id: selection.activeId,
            llm_rotate: body.llm_rotate,
          });
          touchedNodes.add(node.id);
          results.push({
            node_id: node.id,
            node_name: node.name,
            task_id: target.task_id,
            ok: true,
            ...updated,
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

      const okCount = results.filter((r) => r.ok).length;
      db.addLog({
        level: okCount === results.length ? 'info' : 'warn',
        category: 'llm',
        title: `批量切换 ${results.length} 个任务独立 LLM 模型`,
        detail: `成功 ${okCount}/${results.length}`,
      });
      if (touchedNodes.size > 0) {
        void orchestrator.syncClusterQuiet(Array.from(touchedNodes));
      }
      res.json({ results });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Recon Workbook Forge, 10-Slot Stack, Asset Registry & Stack Dispatch ──
  app.get('/api/recon/presets', (_req, res) => {
    res.json({ presets: reconForge.getPresets() });
  });

  app.get('/api/recon/config', (_req, res) => {
    res.json({ config: reconForge.getConfig() });
  });

  app.put('/api/recon/config', (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const patch: ReconConfigPatch = {
        shodan_api_key: typeof body.shodan_api_key === 'string' ? body.shodan_api_key : undefined,
        shodan_base_url: typeof body.shodan_base_url === 'string' ? body.shodan_base_url : undefined,
        proxy_url: typeof body.proxy_url === 'string' ? body.proxy_url : undefined,
        default_exclude_cn: typeof body.default_exclude_cn === 'boolean' ? body.default_exclude_cn : undefined,
        default_exclude_ddns: typeof body.default_exclude_ddns === 'boolean' ? body.default_exclude_ddns : undefined,
        default_exclude_cn_entities:
          typeof body.default_exclude_cn_entities === 'boolean' ? body.default_exclude_cn_entities : undefined,
        default_dedup_pool: typeof body.default_dedup_pool === 'boolean' ? body.default_dedup_pool : undefined,
        auto_forge_enabled: typeof body.auto_forge_enabled === 'boolean' ? body.auto_forge_enabled : undefined,
        stack_capacity: body.stack_capacity !== undefined ? Number(body.stack_capacity) : undefined,
        llm_model: typeof body.llm_model === 'string' ? body.llm_model : undefined,
        default_prompt_id: typeof body.default_prompt_id === 'string' ? body.default_prompt_id : undefined,
        default_asset_template_id:
          typeof body.default_asset_template_id === 'string' ? body.default_asset_template_id : undefined,
        target_domains_per_bullet:
          body.target_domains_per_bullet !== undefined ? Number(body.target_domains_per_bullet) : undefined,
        top_n: body.top_n !== undefined ? Number(body.top_n) : undefined,
        max_candidates: body.max_candidates !== undefined ? Number(body.max_candidates) : undefined,
        shodan_pages: body.shodan_pages !== undefined ? Number(body.shodan_pages) : undefined,
        probe_concurrency: body.probe_concurrency !== undefined ? Number(body.probe_concurrency) : undefined,
        use_llm_scoring: typeof body.use_llm_scoring === 'boolean' ? body.use_llm_scoring : undefined,
      };
      const cfg = db.saveReconConfig(patch);
      scheduler?.reconfigure();
      if (cfg.auto_forge_enabled) {
        reconForge.maybeTriggerAutoForge();
      }
      db.addLog({
        level: 'info',
        category: 'recon',
        title: '更新工作表工坊配置',
        detail: `key_set=${cfg.has_shodan_api_key} auto_forge=${cfg.auto_forge_enabled} stack_cap=${cfg.stack_capacity}`,
      });
      res.json({ config: cfg });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/recon/config/reveal-key', (_req, res) => {
    const secrets = db.getReconSecrets();
    res.json({
      has_shodan_api_key: Boolean(secrets.shodan_api_key),
      shodan_api_key: secrets.shodan_api_key || '',
    });
  });

  app.post('/api/recon/test-shodan', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const secrets = db.getReconSecrets();
      const apiKey =
        typeof body.shodan_api_key === 'string' && body.shodan_api_key.trim()
          ? body.shodan_api_key.trim()
          : secrets.shodan_api_key;
      const baseUrl =
        typeof body.shodan_base_url === 'string' && body.shodan_base_url.trim()
          ? body.shodan_base_url.trim().replace(/\/+$/, '')
          : secrets.shodan_base_url;
      const proxyUrl =
        typeof body.proxy_url === 'string'
          ? body.proxy_url.trim()
          : secrets.proxy_url;
      if (!apiKey) {
        res.status(400).json({ ok: false, error: '请先填写或保存 Shodan API Key' });
        return;
      }
      const result = await testShodanConnection(apiKey, { baseUrl, proxyUrl: proxyUrl || undefined });
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      let savedConfig = db.getReconConfig();
      if (typeof body.shodan_api_key === 'string' && body.shodan_api_key.trim() && body.save !== false) {
        savedConfig = db.saveReconConfig({
          shodan_api_key: apiKey,
          ...(typeof body.proxy_url === 'string' ? { proxy_url: proxyUrl } : {}),
        });
      }
      res.json({ ...result, saved: true, config: savedConfig });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/recon/prompts', (_req, res) => {
    res.json({ prompts: db.listReconPrompts() });
  });

  app.post('/api/recon/prompts', (req, res) => {
    try {
      const body = (req.body || {}) as Partial<ReconPromptInput> & { id?: string };
      if (!body.name?.trim() || !body.prompt_text?.trim()) {
        res.status(400).json({ error: '提示词名称与内容不能为空' });
        return;
      }
      const saved = db.upsertReconPrompt({
        id: body.id,
        name: body.name,
        description: body.description,
        prompt_text: body.prompt_text,
        target_techs: body.target_techs,
        queries: Array.isArray(body.queries) ? body.queries : [],
        is_default: Boolean(body.is_default),
      });
      res.status(body.id ? 200 : 201).json({ prompt: saved });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/recon/prompts/:id', (req, res) => {
    const ok = db.deleteReconPrompt(req.params.id);
    if (!ok) {
      res.status(404).json({ error: '提示词模板不存在' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/recon/asset-templates', (_req, res) => {
    res.json({ templates: db.listReconAssetTemplates() });
  });

  app.post('/api/recon/asset-templates/import-xlsx', (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const attachmentId = typeof body.attachment_id === 'string' ? body.attachment_id.trim() : '';
      if (!attachmentId) {
        res.status(400).json({ error: '缺少 attachment_id' });
        return;
      }
      const att = db.getAttachment(attachmentId);
      if (!att) {
        res.status(404).json({ error: '附件不存在' });
        return;
      }
      const resolved = resolveAttachmentPath(att.stored_path);
      if (!resolved || !fs.existsSync(resolved)) {
        res.status(404).json({ error: '附件文件丢失' });
        return;
      }
      const buf = fs.readFileSync(resolved);
      const sheets = inspectXlsxSheets(att.original_name, buf, 'auto');
      if (sheets.length === 0) {
        res.status(400).json({ error: '未能从上传文件中识别出工作表结构' });
        return;
      }
      const topSheet = sheets.find((s) => /top/i.test(s.name));
      const summarySheet = sheets.find((s) => /汇总|domain|summary/i.test(s.name));
      const candSheet = sheets.find((s) => /候选|candidate|all/i.test(s.name));
      const tpl = db.createReconAssetTemplate({
        name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : att.original_name.replace(/\.[^.]+$/, ''),
        source_file_name: att.original_name,
        sheets: sheets.map((s) => ({
          name: s.name,
          headers: s.sample_headers,
          sample_row_count: Math.max(0, s.row_count - 1),
        })),
        default_top_n: topSheet ? Math.max(5, topSheet.row_count - 1) : 20,
        default_target_domains: summarySheet ? Math.max(10, summarySheet.row_count - 1) : 573,
        default_max_candidates: candSheet ? Math.max(50, candSheet.row_count - 1) : 2231,
        is_default: Boolean(body.is_default),
      });
      res.status(201).json({ template: tpl });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete('/api/recon/asset-templates/:id', (req, res) => {
    const ok = db.deleteReconAssetTemplate(req.params.id);
    if (!ok) {
      res.status(404).json({ error: '资产表模板不存在' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/recon/stack', (req, res) => {
    const rawStatus = typeof req.query.status === 'string' ? req.query.status : 'ready';
    const status = rawStatus === 'all' || rawStatus === 'dispatched' || rawStatus === 'discarded' ? rawStatus : 'ready';
    const items = db.listAmmoStack({ status, limit: 100 });
    const cfg = db.getReconConfig();
    res.json({
      items,
      ready_count: db.countReadyAmmoStack(),
      capacity: cfg.stack_capacity || 10,
      top_item: db.peekTopAmmoStackItem(),
    });
  });

  app.post('/api/recon/stack/upload', (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const attachmentId = typeof body.attachment_id === 'string' ? body.attachment_id.trim() : '';
      if (!attachmentId) {
        res.status(400).json({ error: '缺少 attachment_id' });
        return;
      }
      const att = db.getAttachment(attachmentId);
      if (!att) {
        res.status(404).json({ error: '附件不存在' });
        return;
      }
      const resolved = resolveAttachmentPath(att.stored_path);
      if (!resolved || !fs.existsSync(resolved)) {
        res.status(404).json({ error: '附件文件不存在' });
        return;
      }
      const buf = fs.readFileSync(resolved);
      const rootCanon = extractCanonicalTargetsFromBuffer(att.original_name, buf, 'root_domain', {
        respectSmartSheetFilter: true,
      });
      const instanceCanon = extractCanonicalTargetsFromBuffer(att.original_name, buf, 'auto', {
        respectSmartSheetFilter: true,
      });
      if (rootCanon.targets.length > 0 && body.register_dedup !== false) {
        db.recordAssetTargets(
          rootCanon.targets.map((t) => ({
            target_key: t.key,
            display_value: t.display,
            scope_kind: t.scope_kind,
            source_file: att.original_name,
            batch_id: `stack-upload:${att.id}`,
            item_id: att.id,
          })),
        );
      }
      const item = db.pushAmmoStackItem({
        file_name: att.original_name,
        attachment_id: att.id,
        prompt_name: '本地上传入栈',
        template_name: '工作表附件',
        domain_count: rootCanon.targets.length,
        instance_count: instanceCanon.targets.length,
        top_preview: rootCanon.targets.slice(0, 5).map((t) => t.display),
      });
      res.status(201).json({
        item,
        ready_count: db.countReadyAmmoStack(),
        capacity: db.getReconConfig().stack_capacity || 10,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/recon/stack/:id/top', (req, res) => {
    const moved = db.moveAmmoStackItemToTop(req.params.id);
    if (!moved) {
      res.status(404).json({ error: '栈项不存在或状态不可置顶' });
      return;
    }
    res.json({ item: moved });
  });

  app.delete('/api/recon/stack/:id', (req, res) => {
    const ok = req.query.hard === '1' ? db.deleteAmmoStackItem(req.params.id) : db.discardAmmoStackItem(req.params.id);
    if (!ok) {
      res.status(404).json({ error: '栈项不存在' });
      return;
    }
    res.json({ ok: true, ready_count: db.countReadyAmmoStack() });
  });

  app.get('/api/recon/asset-registry', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
    res.json(db.queryAssetRegistryRootItems(limit, q));
  });

  app.post('/api/recon/asset-registry/normalize', (_req, res) => {
    const stats = db.normalizeAssetRegistryInPlace({ includeFileBatches: true });
    res.json({ ok: true, ...stats, ...db.queryAssetRegistryRootItems(100) });
  });

  app.post('/api/recon/asset-registry/import-xlsx', (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const attachmentId = typeof body.attachment_id === 'string' ? body.attachment_id.trim() : '';
      if (!attachmentId) {
        res.status(400).json({ error: '缺少 attachment_id' });
        return;
      }
      const att = db.getAttachment(attachmentId);
      if (!att) {
        res.status(404).json({ error: '附件不存在' });
        return;
      }
      const resolved = resolveAttachmentPath(att.stored_path);
      if (!resolved || !fs.existsSync(resolved)) {
        res.status(404).json({ error: '附件文件不存在' });
        return;
      }
      const buf = fs.readFileSync(resolved);
      const canon = extractCanonicalTargetsFromBuffer(att.original_name, buf, 'root_domain', {
        respectSmartSheetFilter: false,
      });
      const before = db.queryAssetRegistryRootItems(1).total_unique_targets;
      if (canon.targets.length > 0) {
        db.recordAssetTargets(
          canon.targets.map((t) => ({
            target_key: t.key,
            display_value: t.display,
            scope_kind: t.scope_kind,
            source_file: att.original_name,
            batch_id: `registry-import:${att.id}`,
            item_id: att.id,
          })),
        );
      }
      const after = db.queryAssetRegistryRootItems(1).total_unique_targets;
      res.json({
        ok: true,
        parsed_targets: canon.targets.length,
        added_unique_targets: Math.max(0, after - before),
        total_unique_targets: after,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/recon/runs', (req, res) => {
    try {
      const rawBody = { ...((req.body || {}) as Record<string, unknown>) };
      if (typeof rawBody.shodan_api_key === 'string' && rawBody.shodan_api_key.trim()) {
        db.saveReconConfig({ shodan_api_key: rawBody.shodan_api_key.trim() });
      }
      delete rawBody.shodan_api_key;
      const run = reconForge.startRun(rawBody as ReconRunRequest);
      res.status(201).json({ run });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/recon/runs', (req, res) => {
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 20));
    res.json({ runs: db.listReconRuns(limit) });
  });

  app.get('/api/recon/runs/:id', (req, res) => {
    const run = db.getReconRun(req.params.id);
    if (!run) {
      res.status(404).json({ error: '测绘任务不存在' });
      return;
    }
    res.json({ run });
  });

  app.post('/api/recon/runs/:id/cancel', (req, res) => {
    const run = reconForge.cancelRun(req.params.id);
    if (!run) {
      res.status(404).json({ error: '测绘任务不存在' });
      return;
    }
    res.json({ run });
  });

  app.get('/api/dispatch/next-seq', (_req, res) => {
    const current = db.getDispatchSeq();
    const next = current + 1;
    res.json({ current, next, prefix: `S${next}` });
  });

  app.put('/api/dispatch/seq', (req, res) => {
    const rawNext = req.body?.next_seq !== undefined ? Number(req.body.next_seq) - 1 : Number(req.body?.current ?? 0);
    const saved = db.setDispatchSeq(Math.max(0, Math.floor(rawNext)));
    res.json({ current: saved, next: saved + 1, prefix: `S${saved + 1}` });
  });

  app.post('/api/dispatch/fire-stack', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const result = await orchestrator.fireStackToIdleNodes({
        stack_item_id: typeof body.stack_item_id === 'string' ? body.stack_item_id : undefined,
        attachment_id: typeof body.attachment_id === 'string' ? body.attachment_id : undefined,
        template_id: typeof body.template_id === 'string' ? body.template_id : undefined,
        name: typeof body.name === 'string' ? body.name : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
        goal: typeof body.goal === 'string' ? body.goal : undefined,
        category: typeof body.category === 'string' ? body.category : undefined,
        node_ids: Array.isArray(body.node_ids) ? (body.node_ids as string[]) : undefined,
        max_count: body.max_count !== undefined ? Number(body.max_count) : 1,
        use_seq_rule: typeof body.use_seq_rule === 'boolean' ? body.use_seq_rule : true,
      });
      if (db.getReconConfig().auto_forge_enabled) {
        reconForge.maybeTriggerAutoForge();
      }
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/dispatch/auto-feeder', (_req, res) => {
    res.json({ config: db.getAutoFeederConfig() });
  });

  app.put('/api/dispatch/auto-feeder', (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const saved = db.saveAutoFeederConfig({
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      template_id: typeof body.template_id === 'string' ? body.template_id : undefined,
      interval_sec: body.interval_sec !== undefined ? Number(body.interval_sec) : undefined,
      quota_mode:
        body.quota_mode === 'unlimited' || body.quota_mode === 'quota' ? body.quota_mode : undefined,
      quota_total: body.quota_total !== undefined ? Number(body.quota_total) : undefined,
      dispatched_in_session:
        body.reset_count === true
          ? 0
          : body.dispatched_in_session !== undefined
            ? Number(body.dispatched_in_session)
            : undefined,
      reserve_idle_nodes:
        body.reserve_idle_nodes !== undefined ? Number(body.reserve_idle_nodes) : undefined,
      max_concurrent_nodes:
        body.max_concurrent_nodes !== undefined ? Number(body.max_concurrent_nodes) : undefined,
    });
    scheduler?.reconfigure();
    if (saved.enabled) {
      void orchestrator.tickAutoFeeder().then((dispatched) => {
        if (dispatched > 0 && db.getReconConfig().auto_forge_enabled) {
          reconForge.maybeTriggerAutoForge();
        }
      });
    }
    res.json({ config: saved });
  });

  app.delete('/api/recon/runs/:id', (req, res) => {
    const existing = db.getReconRun(req.params.id);
    if (!existing) {
      res.status(404).json({ error: '测绘任务不存在' });
      return;
    }
    db.deleteReconRun(req.params.id);
    res.json({ ok: true });
  });

  app.post('/api/recon/inspect-sheets', (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const attachmentId = typeof body.attachment_id === 'string' ? body.attachment_id.trim() : '';
      if (!attachmentId) {
        res.status(400).json({ error: '缺少 attachment_id 参数' });
        return;
      }
      const att = db.getAttachment(attachmentId);
      if (!att) {
        res.status(404).json({ error: '附件不存在' });
        return;
      }
      const resolved = resolveAttachmentPath(att.stored_path);
      if (!resolved || !fs.existsSync(resolved)) {
        res.status(404).json({ error: '附件文件丢失或路径无效' });
        return;
      }
      const scopeMode = (typeof body.scope_mode === 'string' ? body.scope_mode : 'auto') as ScopeKindMode;
      const buf = fs.readFileSync(resolved);
      const sheets = inspectXlsxSheets(att.original_name, buf, scopeMode);
      res.json({ attachment: att, sheets });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/recon/split-xlsx', (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const attachmentId = typeof body.attachment_id === 'string' ? body.attachment_id.trim() : '';
      if (!attachmentId) {
        res.status(400).json({ error: '缺少 attachment_id 参数' });
        return;
      }
      const att = db.getAttachment(attachmentId);
      if (!att) {
        res.status(404).json({ error: '附件不存在' });
        return;
      }
      const resolved = resolveAttachmentPath(att.stored_path);
      if (!resolved || !fs.existsSync(resolved)) {
        res.status(404).json({ error: '附件文件丢失或路径无效' });
        return;
      }

      const rawSheets = Array.isArray(body.selected_sheets)
        ? body.selected_sheets.map((s) => String(s).trim()).filter(Boolean)
        : [];
      const scopeMode = (typeof body.scope_mode === 'string' ? body.scope_mode : 'auto') as ScopeKindMode;
      const chunkSize = Math.max(1, Math.min(500, Math.round(Number(body.chunk_size) || 30)));
      const maxFiles = Math.max(1, Math.min(50, Math.round(Number(body.max_files) || 10)));
      const dedupTargets = body.dedup_targets !== false;

      const buf = fs.readFileSync(resolved);
      const sheetSummary = inspectXlsxSheets(att.original_name, buf, scopeMode);
      const selectedSheetsResolved =
        rawSheets.length > 0
          ? sheetSummary
              .filter((s) => rawSheets.some((sel) => sel.toLowerCase() === s.name.toLowerCase()))
              .map((s) => s.name)
          : sheetSummary.filter((s) => !s.excluded_by_default).map((s) => s.name);

      const canon = extractCanonicalTargetsFromBuffer(att.original_name, buf, scopeMode, {
        selectedSheets: rawSheets.length > 0 ? rawSheets : undefined,
        respectSmartSheetFilter: true,
      });

      if (!canon.parsed || canon.targets.length === 0) {
        res.status(400).json({ error: '所选工作表中未解析出有效域名、IP 或 URL 目标' });
        return;
      }

      const fileCreds = extractCredentialsFromBuffer(
        att.original_name,
        buf,
        rawSheets.length > 0 ? rawSheets : undefined,
      );

      let freshTargets = canon.targets;
      let skippedDuplicates = 0;
      if (dedupTargets) {
        const existingSet = db.findExistingAssetTargets(canon.targets.map((t) => t.key));
        freshTargets = canon.targets.filter((t) => {
          if (existingSet.has(t.key)) {
            skippedDuplicates++;
            return false;
          }
          return true;
        });
      }

      if (freshTargets.length === 0) {
        res.json({
          parts: [],
          total_targets: canon.targets.length,
          fresh_targets: 0,
          skipped_duplicates: skippedDuplicates,
          truncated_targets: 0,
          selected_sheets: selectedSheetsResolved,
        });
        return;
      }

      const maxUsableTargets = maxFiles * chunkSize;
      const usableTargets = freshTargets.slice(0, maxUsableTargets);
      const truncatedTargets = Math.max(0, freshTargets.length - usableTargets.length);

      const rawBaseName =
        typeof body.base_name === 'string' && body.base_name.trim()
          ? body.base_name.trim()
          : att.original_name.replace(/\.[^.]+$/, '') || 'assets';
      const safeBase = sanitizeFilename(rawBaseName.replace(/\.xlsx$/i, ''));

      const parts: SplitXlsxPartItem[] = [];
      const totalParts = Math.ceil(usableTargets.length / chunkSize);

      for (let i = 0; i < totalParts; i++) {
        const chunk = usableTargets.slice(i * chunkSize, (i + 1) * chunkSize);
        const partFileName = `${safeBase}_part${String(i + 1).padStart(2, '0')}.xlsx`;
        const built = buildDeduplicatedAssetFile(partFileName, chunk, fileCreds);
        const partId = crypto.randomUUID();
        const partDir = path.join(config.attachmentsDir, partId);
        fs.mkdirSync(partDir, { recursive: true });
        const storedPath = path.join(partDir, sanitizeFilename(partFileName));
        fs.writeFileSync(storedPath, built.buffer);
        const sha256 = crypto.createHash('sha256').update(built.buffer).digest('hex');

        const partAtt = db.addAttachment({
          id: partId,
          template_id: '',
          original_name: partFileName,
          stored_path: storedPath,
          mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          size_bytes: built.buffer.length,
          sha256,
        });

        const chunkCredCount = fileCreds.filter((c) => {
          const dom = c.domain.trim().toLowerCase().replace(/:\d+$/, '');
          return chunk.some(
            (t) =>
              t.scope_value.toLowerCase() === dom ||
              t.display.toLowerCase().includes(dom),
          );
        }).length;

        parts.push({
          attachment: partAtt,
          targets_count: chunk.length,
          credentials_count: chunkCredCount,
        });
      }

      db.addLog({
        level: 'info',
        category: 'recon',
        title: `大表智能拆弹完成：${att.original_name}`,
        detail: `sheets=${selectedSheetsResolved.join(',') || 'all'} fresh=${freshTargets.length} parts=${parts.length} skipped_dup=${skippedDuplicates}`,
      });

      res.json({
        parts,
        total_targets: canon.targets.length,
        fresh_targets: freshTargets.length,
        skipped_duplicates: skippedDuplicates,
        truncated_targets: truncatedTargets,
        selected_sheets: selectedSheetsResolved,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/sessions/status-hooks', (_req, res) => {
    res.json({
      rules: db.listStatusHookRules(),
      logs: db.listStatusHookLogs(40),
    });
  });

  app.post('/api/sessions/status-hooks', (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const validStatuses = new Set(['running', 'done', 'paused', 'stopped', 'failed', 'queued', 'any']);
    const fromStatus = String(body.from_status || '').trim().toLowerCase();
    const toStatus = String(body.to_status || '').trim().toLowerCase();
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!validStatuses.has(fromStatus) || !validStatuses.has(toStatus) || toStatus === 'any') {
      res.status(400).json({ error: '请选择有效的源状态与目标状态' });
      return;
    }
    if (Boolean(body.enabled) && !prompt) {
      res.status(400).json({ error: '启用规则前请填写自动发送给 Agent 的提示词内容' });
      return;
    }
    const rule = db.upsertStatusHookRule({
      id: typeof body.id === 'string' ? body.id : undefined,
      name: typeof body.name === 'string' ? body.name : '',
      from_status: fromStatus as Parameters<typeof db.upsertStatusHookRule>[0]['from_status'],
      to_status: toStatus as Parameters<typeof db.upsertStatusHookRule>[0]['to_status'],
      enabled: Boolean(body.enabled),
      prompt,
      auto_collect_after: typeof body.auto_collect_after === 'boolean' ? body.auto_collect_after : undefined,
      skip_manual_action: typeof body.skip_manual_action === 'boolean' ? body.skip_manual_action : undefined,
    });
    scheduler?.reconfigure();
    res.json({ rule, rules: db.listStatusHookRules() });
  });

  app.delete('/api/sessions/status-hooks/:id', (req, res) => {
    const deleted = db.deleteStatusHookRule(req.params.id);
    if (!deleted) {
      res.status(400).json({ error: '内置规则不可删除（可直接关闭开关），或规则不存在' });
      return;
    }
    scheduler?.reconfigure();
    res.json({ ok: true, rules: db.listStatusHookRules() });
  });

  app.delete('/api/sessions/status-hooks-logs', (_req, res) => {
    const cleared = db.clearStatusHookLogs();
    res.json({ ok: true, cleared });
  });

  // ── Serve Built Frontend SPA ──────────────────────────────────────────────
  if (fs.existsSync(config.webDistDir)) {
    app.use(
      express.static(config.webDistDir, {
        setHeaders: (res, filePath) => {
          if (path.basename(filePath) === 'index.html') {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        },
      }),
    );
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      const indexHtml = path.join(config.webDistDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.sendFile(indexHtml);
      } else {
        next();
      }
    });
  }

  return app;
}
