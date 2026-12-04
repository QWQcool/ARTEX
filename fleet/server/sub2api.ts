import { maskSecret } from './crypto.js';
import type {
  DetectedGatewayProtocol,
  GatewayProtocol,
  LLMTemplateInput,
  Sub2ApiAccount,
  Sub2ApiApiKeyPublic,
  Sub2ApiDashboardStats,
  Sub2ApiDiscoveredModel,
  Sub2ApiGroup,
  Sub2ApiModelStat,
  Sub2ApiOverview,
  Sub2ApiProfile,
  Sub2ApiSecrets,
} from './types.js';

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v !== undefined && v !== null ? String(v).trim() : '';
}

function asNum(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function asNullableNum(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function isLikelyRedacted(val: string): boolean {
  if (!val) return false;
  return /\*{3,}|\.{3}|•{3,}/.test(val);
}

/** Normalize a Sub2API gateway base URL into a clean origin (+ optional subpath) without /api/v1 or /v1 suffix. */
export function normalizeSub2ApiOrigin(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('Sub2API 网关地址不能为空');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Sub2API 网关地址格式无效，请填写 http:// 或 https:// 开头的完整 URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Sub2API 网关地址仅支持 http:// 或 https://');
  }
  let pathname = parsed.pathname.replace(/\/+$/, '');
  pathname = pathname.replace(/\/api\/v1$/i, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

/**
 * Derive upstream ARTEX-compatible provider format and base_url for a Sub2API model.
 * CRITICAL: ARTEX appends /v1/messages for `anthropic` (so base_url has NO /v1),
 * whereas `openai` and `openai-responses` append /chat/completions or /responses (so base_url REQUIRES /v1).
 */
export function deriveArtexTemplateFromSub2Api(
  baseUrl: string,
  modelId: string,
  opts?: {
    platform?: string;
    groupName?: string;
    format?: LLMTemplateInput['format'];
  },
): {
  format: 'anthropic' | 'openai' | 'openai-responses';
  base_url: string;
  name: string;
  context_window_k: number;
} {
  const origin = normalizeSub2ApiOrigin(baseUrl);
  const platform = (opts?.platform || '').trim().toLowerCase();
  const model = (modelId || '').trim();

  let format: 'anthropic' | 'openai' | 'openai-responses';
  if (opts?.format === 'anthropic' || opts?.format === 'openai' || opts?.format === 'openai-responses') {
    format = opts.format;
  } else if (platform === 'anthropic' || /^claude/i.test(model)) {
    format = 'anthropic';
  } else if (platform === 'openai' && /codex/i.test(model)) {
    format = 'openai-responses';
  } else {
    format = 'openai';
  }

  const base_url = format === 'anthropic' ? origin : `${origin}/v1`;
  const groupSeg = (opts?.groupName || '').trim();
  const name = `sub2api/${groupSeg ? `${groupSeg}/` : ''}${model}`;

  return {
    format,
    base_url,
    name,
    context_window_k: 200,
  };
}

function extractItems(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.map(asRecord).filter((x): x is Record<string, unknown> => x !== null);
  }
  const obj = asRecord(data);
  if (!obj) return [];
  const candidate = obj.items ?? obj.list ?? obj.data ?? obj.records;
  if (Array.isArray(candidate)) {
    return candidate.map(asRecord).filter((x): x is Record<string, unknown> => x !== null);
  }
  return [];
}

async function sub2apiJson<T = unknown>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 15000,
): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...init,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  const obj = asRecord(parsed);
  if (!res.ok) {
    const errMsg = asStr(obj?.message || obj?.error || obj?.detail) || text.slice(0, 200) || `HTTP ${res.status}`;
    throw new Error(`HTTP ${res.status}: ${errMsg}`);
  }

  if (obj && typeof obj.code === 'number') {
    if (obj.code !== 0) {
      throw new Error(asStr(obj.message || obj.error) || `Sub2API code ${obj.code}`);
    }
    return ('data' in obj ? obj.data : obj) as T;
  }

  if (obj && 'data' in obj && !('items' in obj) && !('object' in obj)) {
    return obj.data as T;
  }

  return (parsed ?? {}) as T;
}

export async function loginSub2Api(
  baseUrl: string,
  email: string,
  password: string,
): Promise<{ token: string; user: Record<string, unknown> | null }> {
  const origin = normalizeSub2ApiOrigin(baseUrl);
  const data = await sub2apiJson<Record<string, unknown>>(`${origin}/api/v1/auth/login`, {
    method: 'POST',
    body: JSON.stringify({ email: email.trim(), password }),
  });
  const obj = asRecord(data) || {};
  const token = asStr(obj.access_token || obj.token);
  if (!token) {
    throw new Error('Sub2API 登录响应未返回 access_token');
  }
  return {
    token,
    user: asRecord(obj.user),
  };
}

export async function fetchSub2ApiModelsForKey(
  baseUrl: string,
  apiKey: string,
  opts?: { platform?: string; groupName?: string },
): Promise<Sub2ApiDiscoveredModel[]> {
  const origin = normalizeSub2ApiOrigin(baseUrl);
  const key = apiKey.trim();
  if (!key) {
    throw new Error('缺少用于查询 /v1/models 的有效 API Key');
  }

  const res = await fetch(`${origin}/v1/models`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${key}`,
      'x-api-key': key,
    },
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  const obj = asRecord(parsed);
  if (!res.ok) {
    const errMsg = asStr(asRecord(obj?.error)?.message || obj?.message || obj?.error) || `HTTP ${res.status}`;
    throw new Error(`查询 /v1/models 失败 (${errMsg})`);
  }

  const rawList = Array.isArray(obj?.data)
    ? (obj?.data as unknown[])
    : Array.isArray(asRecord(obj?.data)?.data)
      ? (asRecord(obj?.data)?.data as unknown[])
      : Array.isArray(parsed)
        ? (parsed as unknown[])
        : [];

  const seen = new Set<string>();
  const out: Sub2ApiDiscoveredModel[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    const id = asStr(rec?.id || rec?.model || item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const ownedBy = asStr(rec?.owned_by || rec?.provider);
    const endpoints = Array.isArray(rec?.supported_endpoint_types)
      ? rec.supported_endpoint_types.map((e) => asStr(e).toLowerCase())
      : [];
    const inferredPlatform =
      endpoints.includes('anthropic') && !endpoints.includes('openai')
        ? 'anthropic'
        : opts?.platform || ownedBy;
    const derived = deriveArtexTemplateFromSub2Api(origin, id, {
      platform: inferredPlatform,
      groupName: opts?.groupName,
    });
    out.push({
      id,
      owned_by: ownedBy,
      suggested_format: derived.format,
      suggested_base_url: derived.base_url,
      suggested_name: derived.name,
    });
  }

  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

function normalizeGroup(rec: Record<string, unknown>): Sub2ApiGroup {
  return {
    id: asNum(rec.id),
    name: asStr(rec.name) || `group-${asNum(rec.id)}`,
    description: asStr(rec.description),
    platform: asStr(rec.platform),
    rate_multiplier: asNum(rec.rate_multiplier, 1),
    is_exclusive: Boolean(rec.is_exclusive),
    status: asStr(rec.status || 'active'),
    subscription_type: asStr(rec.subscription_type || 'standard'),
    daily_limit_usd: asNullableNum(rec.daily_limit_usd),
    weekly_limit_usd: asNullableNum(rec.weekly_limit_usd),
    monthly_limit_usd: asNullableNum(rec.monthly_limit_usd),
  };
}

function normalizeApiKey(
  rec: Record<string, unknown>,
  source: 'user' | 'admin_group' | 'client_config',
  fallbackGroup?: Sub2ApiGroup,
): { publicKey: Sub2ApiApiKeyPublic; rawKey: string } {
  const id = asStr(rec.id || rec.name || Math.random());
  const rawCandidate = asStr(rec.key || rec.api_key);
  const redactedUpstream = isLikelyRedacted(rawCandidate);
  const usableRaw = rawCandidate && !redactedUpstream ? rawCandidate : '';
  const nestedGroup = asRecord(rec.group);
  const groupId = rec.group_id !== undefined && rec.group_id !== null
    ? asNum(rec.group_id)
    : nestedGroup?.id !== undefined
      ? asNum(nestedGroup.id)
      : fallbackGroup?.id ?? null;
  const groupName = asStr(rec.group_name || nestedGroup?.name) || fallbackGroup?.name || '';
  const platform = asStr(rec.platform || nestedGroup?.platform) || fallbackGroup?.platform || '';

  return {
    publicKey: {
      id,
      name: asStr(rec.name) || `key-${id}`,
      key_hint: redactedUpstream ? rawCandidate : maskSecret(rawCandidate),
      has_key: usableRaw !== '',
      group_id: groupId,
      group_name: groupName,
      platform,
      status: asStr(rec.status || 'active'),
      quota: asNum(rec.quota),
      quota_used: asNum(rec.quota_used),
      current_concurrency: asNum(rec.current_concurrency),
      rate_limit_5h: asNum(rec.rate_limit_5h),
      rate_limit_1d: asNum(rec.rate_limit_1d),
      rate_limit_7d: asNum(rec.rate_limit_7d),
      usage_5h: asNum(rec.usage_5h),
      usage_1d: asNum(rec.usage_1d),
      usage_7d: asNum(rec.usage_7d),
      expires_at: asStr(rec.expires_at),
      source,
    },
    rawKey: usableRaw,
  };
}

function normalizeAccount(rec: Record<string, unknown>): Sub2ApiAccount {
  return {
    id: asNum(rec.id),
    name: asStr(rec.name) || `account-${asNum(rec.id)}`,
    platform: asStr(rec.platform),
    type: asStr(rec.type),
    concurrency: asNum(rec.concurrency),
    priority: asNum(rec.priority),
    rate_multiplier: asNum(rec.rate_multiplier, 1),
    status: asStr(rec.status || 'active'),
    error_message: asStr(rec.error_message),
    last_used_at: asStr(rec.last_used_at),
    expires_at: asStr(rec.expires_at),
  };
}

function normalizeModelStats(data: unknown): Sub2ApiModelStat[] {
  const list = Array.isArray(data)
    ? extractItems(data)
    : (() => {
        const obj = asRecord(data);
        if (!obj) return [];
        return extractItems(obj.models ?? obj.items ?? obj.list ?? obj);
      })();

  return list.map((rec) => {
    const input = asNum(rec.input_tokens);
    const output = asNum(rec.output_tokens);
    const total = asNum(rec.total_tokens, input + output);
    return {
      model: asStr(rec.model || rec.name || '-'),
      requests: asNum(rec.requests || rec.total_requests),
      input_tokens: input,
      output_tokens: output,
      total_tokens: total,
      cost: asNum(rec.cost),
      actual_cost: asNum(rec.actual_cost, asNum(rec.cost)),
    };
  });
}

function normalizeDashboardStats(data: unknown): Sub2ApiDashboardStats | null {
  const rec = asRecord(data);
  if (!rec) return null;
  return {
    total_requests: asNum(rec.total_requests),
    today_requests: asNum(rec.today_requests),
    total_tokens: asNum(rec.total_tokens),
    today_tokens: asNum(rec.today_tokens),
    total_cost: asNum(rec.total_cost),
    today_cost: asNum(rec.today_cost),
    active_accounts: asNum(rec.active_accounts),
    total_accounts: asNum(rec.total_accounts),
    error_accounts: asNum(rec.error_accounts),
    total_users: asNum(rec.total_users),
    total_api_keys: asNum(rec.total_api_keys),
    active_api_keys: asNum(rec.active_api_keys),
  };
}

async function newApiRawJson(
  url: string,
  init: RequestInit = {},
  timeoutMs = 15000,
): Promise<{ parsed: unknown; headers: Headers }> {
  const headers = new Headers(init.headers);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, {
    ...init,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  const obj = asRecord(parsed);
  if (!res.ok) {
    const errMsg = asStr(obj?.message || obj?.error || obj?.detail) || text.slice(0, 200) || `HTTP ${res.status}`;
    throw new Error(`HTTP ${res.status}: ${errMsg}`);
  }
  if (obj && typeof obj.success === 'boolean' && !obj.success) {
    throw new Error(asStr(obj.message || obj.message_key || obj.error) || 'New API 请求失败');
  }
  return { parsed: parsed ?? {}, headers: res.headers };
}

function extractCookieHeader(headers: Headers): string {
  const withGetSet = headers as unknown as { getSetCookie?: () => string[] };
  const rawList = typeof withGetSet.getSetCookie === 'function'
    ? withGetSet.getSetCookie()
    : headers.get('set-cookie')
      ? [headers.get('set-cookie')!]
      : [];
  return rawList
    .map((c) => c.split(';')[0].trim())
    .filter((pair) => pair.includes('='))
    .join('; ');
}

function newApiChannelPlatform(channelType: number): string {
  switch (channelType) {
    case 1:
    case 3:
    case 8:
    case 20:
      return 'openai';
    case 14:
      return 'anthropic';
    case 24:
      return 'gemini';
    case 40:
      return 'doubao';
    default:
      return `channel-${channelType || 0}`;
  }
}

function normalizeNewApiSk(rawKey: string): { usableRaw: string; hint: string; hasKey: boolean } {
  const trimmed = rawKey.trim();
  if (!trimmed) return { usableRaw: '', hint: '', hasKey: false };
  if (isLikelyRedacted(trimmed)) return { usableRaw: '', hint: trimmed, hasKey: false };
  const normalized = trimmed.startsWith('sk-') ? trimmed : `sk-${trimmed}`;
  return { usableRaw: normalized, hint: maskSecret(normalized), hasKey: true };
}

function normalizeNewApiToken(
  rec: Record<string, unknown>,
  quotaPerUnit: number,
  source: 'user' | 'admin_group' | 'client_config' = 'user',
): { publicKey: Sub2ApiApiKeyPublic; rawKey: string } {
  const id = asStr(rec.id || rec.name || Math.random());
  const { usableRaw, hint, hasKey } = normalizeNewApiSk(asStr(rec.key));
  const unlimited = Boolean(rec.unlimited_quota);
  const remainQuota = unlimited ? 0 : Number((asNum(rec.remain_quota) / quotaPerUnit).toFixed(4));
  const usedQuota = Number((asNum(rec.used_quota) / quotaPerUnit).toFixed(4));
  const groupName = asStr(rec.group || 'default');
  const status = asNum(rec.status, 1) === 1 ? 'active' : 'disabled';
  const expiredTs = asNum(rec.expired_time, -1);
  const expiresAt = expiredTs > 0 ? new Date(expiredTs * 1000).toISOString() : '';

  return {
    publicKey: {
      id,
      name: asStr(rec.name) || `token-${id}`,
      key_hint: hint,
      has_key: hasKey,
      group_id: null,
      group_name: groupName,
      platform: '',
      status,
      quota: remainQuota,
      quota_used: usedQuota,
      current_concurrency: 0,
      rate_limit_5h: 0,
      rate_limit_1d: 0,
      rate_limit_7d: 0,
      usage_5h: 0,
      usage_1d: 0,
      usage_7d: 0,
      expires_at: expiresAt,
      source,
    },
    rawKey: usableRaw,
  };
}

export async function detectGatewayProtocol(
  origin: string,
  configured: GatewayProtocol = 'auto',
): Promise<{ kind: DetectedGatewayProtocol; statusData: Record<string, unknown> | null }> {
  if (configured === 'sub2api') {
    return { kind: 'sub2api', statusData: null };
  }

  let statusData: Record<string, unknown> | null = null;
  try {
    const res = await fetch(`${origin}/api/status`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const parsed = (await res.json()) as unknown;
      const obj = asRecord(parsed);
      const dataObj = asRecord(obj?.data);
      if (
        obj?.success === true &&
        dataObj &&
        ('system_name' in dataObj || 'quota_per_unit' in dataObj || 'version' in dataObj)
      ) {
        statusData = dataObj;
        return { kind: 'new-api', statusData };
      }
    }
  } catch {
    // ignore status probe failure and fall back cleanly
  }

  if (configured === 'new-api') {
    return { kind: 'new-api', statusData };
  }
  return { kind: 'sub2api', statusData: null };
}

async function loginNewApi(
  origin: string,
  username: string,
  password: string,
): Promise<{ headers: Record<string, string>; user: Record<string, unknown> | null; userId: string }> {
  const { parsed, headers } = await newApiRawJson(`${origin}/api/user/login`, {
    method: 'POST',
    body: JSON.stringify({ username: username.trim(), password }),
  });
  const obj = asRecord(parsed) || {};
  const user = asRecord(obj.data);
  const userId = asStr(user?.id);
  const cookie = extractCookieHeader(headers);
  const token = asStr(user?.token);
  const authHeaders: Record<string, string> = {};
  if (cookie) authHeaders.Cookie = cookie;
  else if (token) authHeaders.Authorization = `Bearer ${token}`;
  else throw new Error('New API 登录未返回会话 Cookie 或 Token');
  if (userId) authHeaders['New-Api-User'] = userId;
  return { headers: authHeaders, user, userId };
}

async function fetchNewApiOverviewInternal(
  origin: string,
  secrets: Sub2ApiSecrets,
  initialStatusData: Record<string, unknown> | null,
): Promise<{ overview: Sub2ApiOverview; rawKeysById: Map<string, string> }> {
  const warnings: string[] = [];
  const rawKeysById = new Map<string, string>();

  let statusData = initialStatusData;
  if (!statusData) {
    try {
      const { parsed } = await newApiRawJson(`${origin}/api/status`, {}, 6000);
      statusData = asRecord(asRecord(parsed)?.data);
    } catch (err) {
      warnings.push(`New API 状态探测失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const version = asStr(statusData?.version).replace(/^v/i, '');
  const systemName = asStr(statusData?.system_name) || 'New API';
  const quotaPerUnit = Math.max(1, asNum(statusData?.quota_per_unit, 500000));

  const groupsMap = new Map<number, Sub2ApiGroup>();
  const pricingEndpoints = new Map<string, string[]>();
  const pricingModels: Sub2ApiDiscoveredModel[] = [];

  try {
    const { parsed } = await newApiRawJson(`${origin}/api/pricing`, {}, 8000);
    const pr = asRecord(parsed);
    const groupRatio = asRecord(pr?.group_ratio) || {};
    const usableGroup = asRecord(pr?.usable_group) || {};
    const autoGroups = Array.isArray(pr?.auto_groups) ? pr.auto_groups.map((x) => asStr(x)).filter(Boolean) : [];
    const allGroupNames = Array.from(
      new Set([...autoGroups, ...Object.keys(groupRatio), ...Object.keys(usableGroup)].filter(Boolean)),
    );
    allGroupNames.forEach((gName, idx) => {
      groupsMap.set(idx + 1, {
        id: idx + 1,
        name: gName,
        description: asStr(usableGroup[gName]) || gName,
        platform: '',
        rate_multiplier: asNum(groupRatio[gName], 1),
        is_exclusive: false,
        status: 'active',
        subscription_type: 'standard',
        daily_limit_usd: null,
        weekly_limit_usd: null,
        monthly_limit_usd: null,
      });
    });

    for (const item of extractItems(pr?.data)) {
      const modelId = asStr(item.model_name || item.id);
      if (!modelId) continue;
      const eps = Array.isArray(item.supported_endpoint_types)
        ? item.supported_endpoint_types.map((e) => asStr(e).toLowerCase())
        : [];
      pricingEndpoints.set(modelId, eps);
      const platformHint = eps.includes('anthropic') && !eps.includes('openai') ? 'anthropic' : asStr(item.owner_by || 'openai');
      const derived = deriveArtexTemplateFromSub2Api(origin, modelId, { platform: platformHint });
      pricingModels.push({
        id: modelId,
        owned_by: asStr(item.owner_by || platformHint),
        suggested_format: derived.format,
        suggested_base_url: derived.base_url,
        suggested_name: derived.name,
      });
    }
  } catch {
    // /api/pricing is optional on older One API builds
  }

  const accessToken = secrets.admin_api_key.trim();
  const hasLoginCreds = Boolean(secrets.email.trim() && secrets.password);
  const clientKey = secrets.client_api_key.trim();

  let cookieSession: { headers: Record<string, string>; user: Record<string, unknown> | null; userId: string } | null = null;
  if (hasLoginCreds) {
    try {
      cookieSession = await loginNewApi(origin, secrets.email, secrets.password);
    } catch (err) {
      warnings.push(`New API 登录失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const tokenHeaders: Record<string, string> | null = accessToken
    ? {
        Authorization: `Bearer ${accessToken}`,
        'New-Api-User': secrets.user_id.trim() || cookieSession?.userId || '1',
      }
    : null;
  const authHeaders: Record<string, string> | null = tokenHeaders || cookieSession?.headers || null;

  let profile: Sub2ApiProfile | null = null;
  let roleNum = asNum(cookieSession?.user?.role, 0);
  const keysMap = new Map<string, Sub2ApiApiKeyPublic>();
  let accounts: Sub2ApiAccount[] = [];
  let dashboardStats: Sub2ApiDashboardStats | null = null;
  let authSuccess = false;

  if (authHeaders) {
    const [selfRes, tokRes] = await Promise.allSettled([
      newApiRawJson(`${origin}/api/user/self`, { headers: authHeaders }),
      newApiRawJson(`${origin}/api/token/?p=0&size=100`, { headers: authHeaders }),
    ]);

    if (selfRes.status === 'fulfilled') {
      authSuccess = true;
      const u = asRecord(asRecord(selfRes.value.parsed)?.data) || cookieSession?.user;
      if (u) {
        roleNum = asNum(u.role, roleNum);
        const quota = asNum(u.quota);
        const usedQuota = asNum(u.used_quota);
        profile = {
          id: (u.id as number | string) ?? '',
          email: asStr(u.email),
          username: asStr(u.username || u.display_name),
          role: roleNum >= 100 ? 'root' : roleNum >= 10 ? 'admin' : 'user',
          balance: Number((quota / quotaPerUnit).toFixed(4)),
          frozen_balance: 0,
          concurrency: 0,
          status: asNum(u.status, 1) === 1 ? 'active' : 'disabled',
          total_recharged: Number(((quota + usedQuota) / quotaPerUnit).toFixed(4)),
        };
      }
    } else {
      warnings.push(`拉取用户信息失败: ${selfRes.reason instanceof Error ? selfRes.reason.message : String(selfRes.reason)}`);
    }

    if (tokRes.status === 'fulfilled') {
      authSuccess = true;
      const d = asRecord(tokRes.value.parsed)?.data;
      const tokenItems = extractItems(asRecord(d)?.items ?? d);
      for (const rec of tokenItems) {
        const { publicKey, rawKey } = normalizeNewApiToken(rec, quotaPerUnit, 'user');
        keysMap.set(publicKey.id, publicKey);
        if (rawKey) rawKeysById.set(publicKey.id, rawKey);
      }
    } else {
      warnings.push(`拉取令牌列表失败: ${tokRes.reason instanceof Error ? tokRes.reason.message : String(tokRes.reason)}`);
    }

    if (roleNum >= 10 || Boolean(accessToken)) {
      try {
        const chRes = await newApiRawJson(`${origin}/api/channel/?p=0&page_size=100`, { headers: authHeaders });
        const d = asRecord(chRes.parsed)?.data;
        const chItems = extractItems(asRecord(d)?.items ?? d);
        accounts = chItems.map((ch) => ({
          id: asNum(ch.id),
          name: asStr(ch.name) || `channel-${asNum(ch.id)}`,
          platform: newApiChannelPlatform(asNum(ch.type)),
          type: String(ch.type ?? ''),
          concurrency: 0,
          priority: asNum(ch.priority),
          rate_multiplier: 1,
          status: asNum(ch.status, 1) === 1 ? 'active' : 'disabled',
          error_message: '',
          last_used_at: asNum(ch.test_time) > 0 ? new Date(asNum(ch.test_time) * 1000).toISOString() : '',
          expires_at: '',
        }));
      } catch {
        // non-admin tokens return 401/403 on /api/channel; ignore quietly
      }
    }
  }

  if (clientKey) {
    const normalizedClient = clientKey.startsWith('sk-') ? clientKey : `sk-${clientKey}`;
    rawKeysById.set('__client__', normalizedClient);
    keysMap.set('__client__', {
      id: '__client__',
      name: '已配置的默认 Client Key',
      key_hint: maskSecret(normalizedClient),
      has_key: true,
      group_id: null,
      group_name: 'default',
      platform: '',
      status: 'active',
      quota: 0,
      quota_used: 0,
      current_concurrency: 0,
      rate_limit_5h: 0,
      rate_limit_1d: 0,
      rate_limit_7d: 0,
      usage_5h: 0,
      usage_1d: 0,
      usage_7d: 0,
      expires_at: '',
      source: 'client_config',
    });
  }

  const apiKeys = Array.from(keysMap.values());
  let probeKey = clientKey ? (clientKey.startsWith('sk-') ? clientKey : `sk-${clientKey}`) : '';
  let probeGroupName = '';
  if (!probeKey) {
    const activeCandidate =
      apiKeys.find((k) => k.has_key && k.status === 'active' && rawKeysById.has(k.id)) ||
      apiKeys.find((k) => k.has_key && rawKeysById.has(k.id));
    if (activeCandidate) {
      probeKey = rawKeysById.get(activeCandidate.id) || '';
      probeGroupName = activeCandidate.group_name;
    }
  }

  let models: Sub2ApiDiscoveredModel[] = [];
  let modelsSuccess = false;
  if (probeKey) {
    try {
      const probed = await fetchSub2ApiModelsForKey(origin, probeKey, { groupName: probeGroupName });
      models = probed.map((m) => {
        const eps = pricingEndpoints.get(m.id);
        if (eps && eps.includes('anthropic') && !eps.includes('openai')) {
          const derived = deriveArtexTemplateFromSub2Api(origin, m.id, { platform: 'anthropic', groupName: probeGroupName });
          return { ...m, suggested_format: derived.format, suggested_base_url: derived.base_url };
        }
        return m;
      });
      modelsSuccess = true;
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : String(err));
    }
  } else if (pricingModels.length > 0) {
    models = pricingModels.sort((a, b) => a.id.localeCompare(b.id));
  }

  if (accounts.length > 0 || apiKeys.length > 0) {
    dashboardStats = {
      total_requests: 0,
      today_requests: 0,
      total_tokens: 0,
      today_tokens: 0,
      total_cost: 0,
      today_cost: 0,
      active_accounts: accounts.filter((a) => a.status === 'active').length,
      total_accounts: accounts.length,
      error_accounts: accounts.filter((a) => a.status !== 'active').length,
      total_users: profile ? 1 : 0,
      total_api_keys: apiKeys.length,
      active_api_keys: apiKeys.filter((k) => k.status === 'active').length,
    };
  }

  const mode: Sub2ApiOverview['mode'] = accessToken
    ? 'admin_key'
    : roleNum >= 10
      ? 'jwt_admin'
      : cookieSession
        ? 'jwt_user'
        : clientKey
          ? 'client_key'
          : 'none';

  const authAttempted = Boolean(accessToken || hasLoginCreds || clientKey);
  const anySuccess =
    authSuccess ||
    modelsSuccess ||
    (!authAttempted && (Boolean(statusData) || groupsMap.size > 0 || pricingModels.length > 0));

  return {
    overview: {
      connected: anySuccess,
      gateway_type: 'new-api',
      system_name: systemName,
      base_url: origin,
      mode,
      version,
      profile,
      dashboard_stats: dashboardStats,
      model_stats: [],
      groups: Array.from(groupsMap.values()),
      accounts,
      api_keys: apiKeys,
      subscriptions: [],
      models,
      warnings,
      error: !anySuccess ? warnings[0] || '未能连接到 New API，请检查网关地址与凭据' : '',
      fetched_at: new Date().toISOString(),
    },
    rawKeysById,
  };
}

export async function fetchSub2ApiOverviewInternal(secrets: Sub2ApiSecrets): Promise<{
  overview: Sub2ApiOverview;
  rawKeysById: Map<string, string>;
}> {
  const origin = normalizeSub2ApiOrigin(secrets.base_url);
  const detected = await detectGatewayProtocol(origin, secrets.gateway_type || 'auto');
  if (detected.kind === 'new-api') {
    return fetchNewApiOverviewInternal(origin, secrets, detected.statusData);
  }

  const warnings: string[] = [];
  const rawKeysById = new Map<string, string>();

  let jwtToken = '';
  let loginUser: Record<string, unknown> | null = null;

  if (secrets.email.trim() && secrets.password) {
    try {
      const logged = await loginSub2Api(origin, secrets.email, secrets.password);
      jwtToken = logged.token;
      loginUser = logged.user;
    } catch (err) {
      warnings.push(`邮箱登录失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let profile: Sub2ApiProfile | null = null;
  if (jwtToken) {
    try {
      const p = await sub2apiJson<Record<string, unknown>>(`${origin}/api/v1/user/profile`, {
        headers: { Authorization: `Bearer ${jwtToken}` },
      });
      const src = asRecord(p) || loginUser;
      if (src) {
        profile = {
          id: (src.id as number | string) ?? '',
          email: asStr(src.email),
          username: asStr(src.username),
          role: asStr(src.role || 'user'),
          balance: asNum(src.balance),
          frozen_balance: asNum(src.frozen_balance),
          concurrency: asNum(src.concurrency),
          status: asStr(src.status || 'active'),
          total_recharged: asNum(src.total_recharged),
        };
      }
    } catch (err) {
      if (loginUser) {
        profile = {
          id: (loginUser.id as number | string) ?? '',
          email: asStr(loginUser.email),
          username: asStr(loginUser.username),
          role: asStr(loginUser.role || 'user'),
          balance: asNum(loginUser.balance),
          frozen_balance: asNum(loginUser.frozen_balance),
          concurrency: asNum(loginUser.concurrency),
          status: asStr(loginUser.status || 'active'),
          total_recharged: asNum(loginUser.total_recharged),
        };
      } else {
        warnings.push(`拉取账户信息失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const hasAdminKey = secrets.admin_api_key.trim() !== '';
  const isJwtAdmin = Boolean(jwtToken && profile?.role?.toLowerCase() === 'admin');
  const adminHeaders: Record<string, string> | null = hasAdminKey
    ? { 'x-api-key': secrets.admin_api_key.trim() }
    : isJwtAdmin
      ? { Authorization: `Bearer ${jwtToken}` }
      : null;

  const userHeaders: Record<string, string> | null = jwtToken
    ? { Authorization: `Bearer ${jwtToken}` }
    : null;

  const mode: Sub2ApiOverview['mode'] = hasAdminKey
    ? 'admin_key'
    : isJwtAdmin
      ? 'jwt_admin'
      : jwtToken
        ? 'jwt_user'
        : secrets.client_api_key.trim()
          ? 'client_key'
          : 'none';

  let version = '';
  let dashboardStats: Sub2ApiDashboardStats | null = null;
  let modelStats: Sub2ApiModelStat[] = [];
  const groupsMap = new Map<number, Sub2ApiGroup>();
  let accounts: Sub2ApiAccount[] = [];
  const keysMap = new Map<string, Sub2ApiApiKeyPublic>();
  let subscriptions: Array<Record<string, unknown>> = [];
  let anySuccess = Boolean(jwtToken && profile);

  // Admin endpoints
  if (adminHeaders) {
    const [verRes, statsRes, modelsRes, groupsRes, accRes] = await Promise.allSettled([
      sub2apiJson<unknown>(`${origin}/api/v1/admin/system/version`, { headers: adminHeaders }),
      sub2apiJson<unknown>(`${origin}/api/v1/admin/dashboard/stats`, { headers: adminHeaders }),
      sub2apiJson<unknown>(`${origin}/api/v1/admin/dashboard/models`, { headers: adminHeaders }),
      sub2apiJson<unknown>(`${origin}/api/v1/admin/groups/all`, { headers: adminHeaders }).catch(() =>
        sub2apiJson<unknown>(`${origin}/api/v1/admin/groups?page=1&page_size=200`, { headers: adminHeaders }),
      ),
      sub2apiJson<unknown>(`${origin}/api/v1/admin/accounts?page=1&page_size=200`, { headers: adminHeaders }),
    ]);

    if (verRes.status === 'fulfilled') {
      anySuccess = true;
      const v = verRes.value;
      const obj = asRecord(v);
      version = typeof v === 'string' ? v : asStr(obj?.version || obj?.current_version || obj?.tag);
    } else {
      warnings.push(`Admin 版本探测失败: ${verRes.reason instanceof Error ? verRes.reason.message : String(verRes.reason)}`);
    }

    if (statsRes.status === 'fulfilled') {
      anySuccess = true;
      dashboardStats = normalizeDashboardStats(statsRes.value);
    } else {
      warnings.push(`Admin 统计失败: ${statsRes.reason instanceof Error ? statsRes.reason.message : String(statsRes.reason)}`);
    }

    if (modelsRes.status === 'fulfilled') {
      anySuccess = true;
      modelStats = normalizeModelStats(modelsRes.value);
    }

    if (groupsRes.status === 'fulfilled') {
      anySuccess = true;
      for (const rec of extractItems(groupsRes.value)) {
        const g = normalizeGroup(rec);
        groupsMap.set(g.id, g);
      }
    } else {
      warnings.push(`Admin 分组列表失败: ${groupsRes.reason instanceof Error ? groupsRes.reason.message : String(groupsRes.reason)}`);
    }

    if (accRes.status === 'fulfilled') {
      anySuccess = true;
      accounts = extractItems(accRes.value).map(normalizeAccount);
    }

    // Fetch group API keys (up to 25 groups)
    const groupList = Array.from(groupsMap.values()).slice(0, 25);
    const groupKeyResults = await Promise.allSettled(
      groupList.map(async (g) => {
        const data = await sub2apiJson<unknown>(
          `${origin}/api/v1/admin/groups/${g.id}/api-keys?page=1&page_size=100`,
          { headers: adminHeaders },
        );
        return { group: g, items: extractItems(data) };
      }),
    );
    for (const r of groupKeyResults) {
      if (r.status === 'fulfilled') {
        anySuccess = true;
        for (const rec of r.value.items) {
          const { publicKey, rawKey } = normalizeApiKey(rec, 'admin_group', r.value.group);
          keysMap.set(publicKey.id, publicKey);
          if (rawKey) rawKeysById.set(publicKey.id, rawKey);
        }
      }
    }
  }

  // User portal endpoints (runs alongside admin so user's own keys/balance/subscriptions are included)
  if (userHeaders) {
    const [uKeysRes, uGroupsRes, uStatsRes, uModelsRes, uSubsRes] = await Promise.allSettled([
      sub2apiJson<unknown>(`${origin}/api/v1/keys?page=1&page_size=100`, { headers: userHeaders }),
      sub2apiJson<unknown>(`${origin}/api/v1/groups/available`, { headers: userHeaders }),
      !dashboardStats
        ? sub2apiJson<unknown>(`${origin}/api/v1/usage/dashboard/stats`, { headers: userHeaders })
        : Promise.resolve(null),
      modelStats.length === 0
        ? sub2apiJson<unknown>(`${origin}/api/v1/usage/dashboard/models`, { headers: userHeaders })
        : Promise.resolve(null),
      sub2apiJson<unknown>(`${origin}/api/v1/subscriptions/active`, { headers: userHeaders }),
    ]);

    if (uKeysRes.status === 'fulfilled') {
      anySuccess = true;
      for (const rec of extractItems(uKeysRes.value)) {
        const gid = rec.group_id !== undefined && rec.group_id !== null ? asNum(rec.group_id) : undefined;
        const g = gid !== undefined ? groupsMap.get(gid) : undefined;
        const { publicKey, rawKey } = normalizeApiKey(rec, 'user', g);
        const existing = keysMap.get(publicKey.id);
        keysMap.set(publicKey.id, {
          ...(existing || publicKey),
          ...publicKey,
          group_name: publicKey.group_name || existing?.group_name || '',
          platform: publicKey.platform || existing?.platform || '',
          has_key: publicKey.has_key || Boolean(existing?.has_key),
        });
        if (rawKey) rawKeysById.set(publicKey.id, rawKey);
      }
    } else {
      warnings.push(`拉取用户 API Keys 失败: ${uKeysRes.reason instanceof Error ? uKeysRes.reason.message : String(uKeysRes.reason)}`);
    }

    if (uGroupsRes.status === 'fulfilled') {
      anySuccess = true;
      for (const rec of extractItems(uGroupsRes.value)) {
        const g = normalizeGroup(rec);
        if (!groupsMap.has(g.id)) groupsMap.set(g.id, g);
      }
    }

    if (uStatsRes.status === 'fulfilled' && uStatsRes.value) {
      anySuccess = true;
      dashboardStats = normalizeDashboardStats(uStatsRes.value);
    }

    if (uModelsRes.status === 'fulfilled' && uModelsRes.value && modelStats.length === 0) {
      anySuccess = true;
      modelStats = normalizeModelStats(uModelsRes.value);
    }

    if (uSubsRes.status === 'fulfilled') {
      anySuccess = true;
      subscriptions = extractItems(uSubsRes.value);
    }
  }

  // Client API key entry
  const clientKey = secrets.client_api_key.trim();
  if (clientKey) {
    rawKeysById.set('__client__', clientKey);
    keysMap.set('__client__', {
      id: '__client__',
      name: '已配置的默认 Client Key',
      key_hint: maskSecret(clientKey),
      has_key: true,
      group_id: null,
      group_name: 'Client Gateway',
      platform: '',
      status: 'active',
      quota: 0,
      quota_used: 0,
      current_concurrency: 0,
      rate_limit_5h: 0,
      rate_limit_1d: 0,
      rate_limit_7d: 0,
      usage_5h: 0,
      usage_1d: 0,
      usage_7d: 0,
      expires_at: '',
      source: 'client_config',
    });
  }

  // Probe /v1/models using client key or first active discovered key
  const apiKeys = Array.from(keysMap.values());
  let probeKey = clientKey;
  let probePlatform = '';
  let probeGroupName = '';
  if (!probeKey) {
    const activeCandidate =
      apiKeys.find((k) => k.has_key && k.status.toLowerCase() === 'active' && rawKeysById.has(k.id)) ||
      apiKeys.find((k) => k.has_key && rawKeysById.has(k.id));
    if (activeCandidate) {
      probeKey = rawKeysById.get(activeCandidate.id) || '';
      probePlatform = activeCandidate.platform;
      probeGroupName = activeCandidate.group_name;
    }
  }

  let models: Sub2ApiDiscoveredModel[] = [];
  if (probeKey) {
    try {
      models = await fetchSub2ApiModelsForKey(origin, probeKey, {
        platform: probePlatform,
        groupName: probeGroupName,
      });
      anySuccess = true;
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : String(err));
    }
  }

  const groups = Array.from(groupsMap.values()).sort((a, b) => a.id - b.id);
  const errorSummary = !anySuccess
    ? warnings[0] || '未能连接到 Sub2API，请检查网关地址与凭据'
    : '';

  return {
    overview: {
      connected: anySuccess,
      gateway_type: 'sub2api',
      system_name: 'Sub2API',
      base_url: origin,
      mode,
      version,
      profile,
      dashboard_stats: dashboardStats,
      model_stats: modelStats,
      groups,
      accounts,
      api_keys: apiKeys,
      subscriptions,
      models,
      warnings,
      error: errorSummary,
      fetched_at: new Date().toISOString(),
    },
    rawKeysById,
  };
}

export async function createSub2ApiUserKey(
  secrets: Sub2ApiSecrets,
  input: { name: string; group_id?: number | null; group_name?: string },
): Promise<{ key: Sub2ApiApiKeyPublic; raw_key: string }> {
  const origin = normalizeSub2ApiOrigin(secrets.base_url);
  const detected = await detectGatewayProtocol(origin, secrets.gateway_type || 'auto');

  if (detected.kind === 'new-api') {
    let authHeaders: Record<string, string> | null = null;
    if (secrets.admin_api_key.trim()) {
      authHeaders = {
        Authorization: `Bearer ${secrets.admin_api_key.trim()}`,
        'New-Api-User': secrets.user_id.trim() || '1',
      };
    } else if (secrets.email.trim() && secrets.password) {
      const logged = await loginNewApi(origin, secrets.email, secrets.password);
      authHeaders = logged.headers;
    } else {
      throw new Error('在 New API 新建令牌需要配置 Access Token（含 User ID）或用户名密码');
    }

    const tokenName = input.name.trim();
    await newApiRawJson(`${origin}/api/token/`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: tokenName,
        remain_quota: 0,
        expired_time: -1,
        unlimited_quota: true,
        model_limits_enabled: false,
        model_limits: '',
        group: input.group_name?.trim() || 'default',
      }),
    });

    const listRes = await newApiRawJson(`${origin}/api/token/?p=0&size=20`, { headers: authHeaders });
    const d = asRecord(listRes.parsed)?.data;
    const tokenItems = extractItems(asRecord(d)?.items ?? d);
    const matching = tokenItems
      .filter((r) => asStr(r.name) === tokenName)
      .sort((a, b) => asNum(b.id) - asNum(a.id));
    const chosen = matching[0] || tokenItems[0];
    if (!chosen) {
      throw new Error('New API 创建令牌成功，但未在列表中检索到对应记录');
    }
    const { publicKey, rawKey } = normalizeNewApiToken(chosen, 500000, 'user');
    return { key: publicKey, raw_key: rawKey };
  }

  if (!secrets.email.trim() || !secrets.password) {
    throw new Error('新建 Sub2API Key 需要配置账户邮箱与密码以获取用户 JWT');
  }
  const { token } = await loginSub2Api(origin, secrets.email, secrets.password);
  const payload: Record<string, unknown> = {
    name: input.name.trim(),
  };
  if (input.group_id !== undefined && input.group_id !== null && Number.isFinite(input.group_id)) {
    payload.group_id = Number(input.group_id);
  }
  const created = await sub2apiJson<Record<string, unknown>>(`${origin}/api/v1/keys`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  const { publicKey, rawKey } = normalizeApiKey(created, 'user');
  return { key: publicKey, raw_key: rawKey };
}
