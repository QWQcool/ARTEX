import { maskSecret } from './crypto.js';
import type {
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
    const derived = deriveArtexTemplateFromSub2Api(origin, id, {
      platform: opts?.platform || ownedBy,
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

export async function fetchSub2ApiOverviewInternal(secrets: Sub2ApiSecrets): Promise<{
  overview: Sub2ApiOverview;
  rawKeysById: Map<string, string>;
}> {
  const origin = normalizeSub2ApiOrigin(secrets.base_url);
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
  input: { name: string; group_id?: number | null },
): Promise<{ key: Sub2ApiApiKeyPublic; raw_key: string }> {
  const origin = normalizeSub2ApiOrigin(secrets.base_url);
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
