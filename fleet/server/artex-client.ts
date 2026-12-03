import type { FleetDB } from './db.js';
import type { TunnelManager } from './tunnel.js';
import type { LLMTemplatePublic, NodePublic } from './types.js';

export interface ArtexProfileDTO {
  id: number;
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
    existingId?: number,
  ): Promise<void> {
    const token = await this.ensureJWT(node);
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
    if (existingId && existingId > 0) {
      payload.id = existingId;
    }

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

  async fetchClusterSnapshot(node: NodePublic): Promise<{
    stats: Record<string, unknown>;
    tasks: Array<Record<string, unknown>>;
    findings: Array<Record<string, unknown>>;
    finding_stats: Record<string, unknown>;
  }> {
    const [stats, tasks, findings, finding_stats] = await Promise.all([
      this.getStats(node),
      this.listTasks(node),
      this.listFindings(node),
      this.findingStats(node),
    ]);
    return { stats, tasks, findings, finding_stats };
  }
}
