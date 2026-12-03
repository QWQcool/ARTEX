import type { FleetDB } from './db.js';
import type { TunnelManager } from './tunnel.js';
import type { LLMTemplatePublic, NodePublic } from './types.js';

export interface ArtexProfileDTO {
  id: number | string;
  name: string;
  format: string;
  base_url?: string;
  proxy?: string;
  model: string;
  is_default?: boolean;
  priority?: number;
  streaming?: boolean;
  context_window_k?: number;
  max_tokens?: number;
}

export function buildSaveLLMProfilePayload(
  template: LLMTemplatePublic & { api_key: string },
  existingId?: number | string,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    name: template.name,
    format: template.format,
    base_url: template.base_url,
    proxy: template.proxy,
    model: template.model,
    api_key: template.api_key,
    is_default: template.is_default,
    priority: template.priority,
    streaming: template.streaming,
    context_window_k: template.context_window_k,
    max_tokens: template.max_tokens,
  };
  if (existingId !== undefined && existingId !== null && String(existingId).trim() !== '') {
    const numericId = typeof existingId === 'number' ? existingId : Number(String(existingId).trim());
    if (Number.isSafeInteger(numericId) && numericId > 0) {
      payload.id = numericId;
    }
  }
  return payload;
}

export class ArtexClient {
  private readonly db: FleetDB;
  private readonly tunnels: TunnelManager;

  constructor(db: FleetDB, tunnels: TunnelManager) {
    this.db = db;
    this.tunnels = tunnels;
  }

  async resolveBaseUrl(node: NodePublic): Promise<string> {
    if (node.access_mode === 'direct') {
      return `http://${node.host}:${node.artex_port}`;
    }
    const info = await this.tunnels.ensureTunnel(node.id);
    return info.url;
  }

  private async request<T>(
    node: NodePublic,
    method: string,
    apiPath: string,
    opts: { token?: string; body?: unknown; timeoutMs?: number } = {},
  ): Promise<{ status: number; data: T }> {
    const base = await this.resolveBaseUrl(node);
    const url = `${base}${apiPath}`;
    const headers: Record<string, string> = {};
    if (opts.token) {
      headers.Authorization = `Bearer ${opts.token}`;
    }
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15000),
    });
    const text = await res.text();
    let data: unknown = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    return { status: res.status, data: data as T };
  }

  async health(node: NodePublic): Promise<boolean> {
    try {
      const { status, data } = await this.request<{ ok?: boolean }>(node, 'GET', '/api/health', {
        timeoutMs: 5000,
      });
      return status === 200 && Boolean(data?.ok);
    } catch {
      return false;
    }
  }

  async authStatus(node: NodePublic): Promise<{ initialized: boolean }> {
    const { status, data } = await this.request<{ initialized?: boolean; error?: string }>(
      node,
      'GET',
      '/api/auth/status',
    );
    if (status !== 200) {
      throw new Error(`GET /api/auth/status 返回 ${status}: ${data?.error || ''}`);
    }
    return { initialized: Boolean(data.initialized) };
  }

  async authInit(node: NodePublic, setupToken: string, password: string): Promise<string> {
    const { status, data } = await this.request<{ token?: string; error?: string }>(
      node,
      'POST',
      '/api/auth/init',
      { body: { password, setup_token: setupToken } },
    );
    if (status !== 200 || !data.token) {
      throw new Error(`POST /api/auth/init 失败 (${status}): ${data.error || JSON.stringify(data)}`);
    }
    this.db.updateNodeRuntime(node.id, {
      artex_initialized: true,
      artex_password: password,
      artex_jwt: data.token,
    });
    return data.token;
  }

  async authLogin(node: NodePublic, password: string): Promise<string> {
    const { status, data } = await this.request<{ token?: string; error?: string }>(
      node,
      'POST',
      '/api/auth/login',
      { body: { username: 'ARTEX', password } },
    );
    if (status !== 200 || !data.token) {
      throw new Error(`POST /api/auth/login 失败 (${status}): ${data.error || JSON.stringify(data)}`);
    }
    this.db.updateNodeRuntime(node.id, {
      artex_initialized: true,
      artex_password: password,
      artex_jwt: data.token,
    });
    return data.token;
  }

  async ensureJWT(node: NodePublic): Promise<string> {
    const secrets = this.db.getNodeSecrets(node.id);
    if (!secrets) throw new Error(`找不到节点凭据: ${node.name}`);

    if (secrets.artex_jwt) {
      const check = await this.request<Record<string, unknown>>(node, 'GET', '/api/stats', {
        token: secrets.artex_jwt,
        timeoutMs: 8000,
      });
      if (check.status === 200) {
        return secrets.artex_jwt;
      }
    }

    if (secrets.artex_password) {
      return await this.authLogin(node, secrets.artex_password);
    }

    throw new Error(`节点 ${node.name} 未保存 ARTEX 管理员密码或 JWT，请补充密码后重试`);
  }

  async listLLMProfiles(node: NodePublic): Promise<ArtexProfileDTO[]> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ profiles?: ArtexProfileDTO[]; error?: string }>(
      node,
      'GET',
      '/api/llm/profiles',
      { token },
    );
    if (status !== 200) {
      throw new Error(`获取 LLM Profiles 失败 (${status}): ${data?.error || ''}`);
    }
    return data.profiles || [];
  }

  async saveLLMProfile(
    node: NodePublic,
    template: LLMTemplatePublic & { api_key: string },
    existingId?: number | string,
  ): Promise<void> {
    const token = await this.ensureJWT(node);
    const payload = buildSaveLLMProfilePayload(template, existingId);

    const { status, data } = await this.request<{ error?: string }>(
      node,
      'POST',
      '/api/llm/profiles',
      { token, body: payload },
    );
    if (status !== 200) {
      throw new Error(`下发 LLM Profile 失败 (${status}): ${data?.error || JSON.stringify(data)}`);
    }
  }

  async getStats(node: NodePublic): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(node, 'GET', '/api/stats', { token });
    if (status !== 200) {
      throw new Error(`GET /api/stats 失败 (${status})`);
    }
    return data;
  }

  async listTasks(node: NodePublic): Promise<Array<Record<string, unknown>>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<
      Array<Record<string, unknown>> | { tasks?: Array<Record<string, unknown>> }
    >(node, 'GET', '/api/tasks', { token });
    if (status !== 200) {
      throw new Error(`GET /api/tasks 失败 (${status})`);
    }
    if (Array.isArray(data)) return data;
    return data.tasks || [];
  }

  async listFindings(node: NodePublic): Promise<Array<Record<string, unknown>>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<
      Array<Record<string, unknown>> | { findings?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>> }
    >(node, 'GET', '/api/exploration/findings?limit=200', { token });
    if (status !== 200) {
      throw new Error(`GET /api/exploration/findings 失败 (${status})`);
    }
    if (Array.isArray(data)) return data;
    return data.findings || data.items || [];
  }

  async findingStats(node: NodePublic): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'GET',
      '/api/exploration/findings/stats',
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/exploration/findings/stats 失败 (${status})`);
    }
    return data;
  }

  async createTask(
    node: NodePublic,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      '/api/tasks',
      { token, body: payload, timeoutMs: 20000 },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`POST /api/tasks 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`);
    }
    return data;
  }

  async addTaskScope(
    node: NodePublic,
    taskId: string,
    kind: string,
    value: string,
    reason = 'Added by ArtexFleet',
  ): Promise<void> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      `/api/tasks/${encodeURIComponent(taskId)}/scope`,
      { token, body: { kind, value, reason } },
    );
    if (status < 200 || status >= 300) {
      throw new Error(
        `POST /api/tasks/${taskId}/scope 失败 (${status}): ${String(data?.error || JSON.stringify(data))}`,
      );
    }
  }

  async controlTasksBatch(
    node: NodePublic,
    taskIds: string[],
    action: 'pause' | 'resume',
  ): Promise<Array<Record<string, unknown>>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ items?: Array<Record<string, unknown>>; error?: string }>(
      node,
      'POST',
      '/api/tasks/control/batch',
      { token, body: { task_ids: taskIds, action } },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`POST /api/tasks/control/batch 失败 (${status}): ${data?.error || ''}`);
    }
    return data.items || [];
  }

  async listPendingIntercepts(node: NodePublic): Promise<Array<Record<string, unknown>>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<{ pending?: Array<Record<string, unknown>>; error?: string }>(
      node,
      'GET',
      '/api/intercept/pending',
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/intercept/pending 失败 (${status}): ${data?.error || ''}`);
    }
    return data.pending || [];
  }

  async decideIntercept(
    node: NodePublic,
    pendingId: number,
    decision: 'allowed' | 'denied',
  ): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      `/api/intercept/pending/${pendingId}/decide`,
      { token, body: { decision } },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`审批失败 (${status}): ${String(data?.error || JSON.stringify(data))}`);
    }
    return data;
  }

  async batchDecideIntercepts(
    node: NodePublic,
    ids: number[],
    decision: 'allowed' | 'denied',
  ): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      '/api/intercept/pending/batch-decide',
      { token, body: { ids, decision } },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`批量审批失败 (${status}): ${String(data?.error || JSON.stringify(data))}`);
    }
    return data;
  }

  async getTokenUsage(node: NodePublic, days = 30): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'GET',
      `/api/tokens/usage?days=${days}`,
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/tokens/usage 失败 (${status})`);
    }
    return data;
  }

  async getLLMPoolStatus(node: NodePublic): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'GET',
      '/api/llm/pool',
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/llm/pool 失败 (${status})`);
    }
    return data;
  }

  async resetLLMPool(node: NodePublic, id = 0): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'POST',
      '/api/llm/pool/reset',
      { token, body: { id } },
    );
    if (status < 200 || status >= 300) {
      throw new Error(`POST /api/llm/pool/reset 失败 (${status})`);
    }
    return data;
  }

  async getFindingDetail(node: NodePublic, findingId: string): Promise<Record<string, unknown>> {
    const token = await this.ensureJWT(node);
    const { status, data } = await this.request<Record<string, unknown>>(
      node,
      'GET',
      `/api/exploration/findings/${encodeURIComponent(findingId)}`,
      { token },
    );
    if (status !== 200) {
      throw new Error(`GET /api/exploration/findings/${findingId} 失败 (${status})`);
    }
    return data;
  }

  async fetchClusterSnapshot(node: NodePublic): Promise<{
    stats: Record<string, unknown>;
    tasks: Array<Record<string, unknown>>;
    findings: Array<Record<string, unknown>>;
    finding_stats: Record<string, unknown>;
    pending_intercepts: Array<Record<string, unknown>>;
    token_usage: Record<string, unknown>;
    llm_pool: Record<string, unknown>;
  }> {
    const [stats, tasks, findings, finding_stats] = await Promise.all([
      this.getStats(node),
      this.listTasks(node),
      this.listFindings(node),
      this.findingStats(node),
    ]);

    const [pendingRes, usageRes, poolRes] = await Promise.allSettled([
      this.listPendingIntercepts(node),
      this.getTokenUsage(node, 30),
      this.getLLMPoolStatus(node),
    ]);

    return {
      stats,
      tasks,
      findings,
      finding_stats,
      pending_intercepts: pendingRes.status === 'fulfilled' ? pendingRes.value : [],
      token_usage: usageRes.status === 'fulfilled' ? usageRes.value : {},
      llm_pool: poolRes.status === 'fulfilled' ? poolRes.value : {},
    };
  }
}
