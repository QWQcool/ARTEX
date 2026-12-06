import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { FleetDB } from './db.js';
import { computeCredentialTagKey } from './phase3.js';
import { normalizeSub2ApiOrigin } from './sub2api.js';
import type {
  AggregatedCredentialItem,
  CredentialAiClassifyStatus,
  CredentialAiTagRecord,
  CredentialAiTagSummary,
  CredentialAiTier,
} from './types.js';

export type CredentialLlmChatFn = (
  systemPrompt: string,
  userPrompt: string,
  modelUsed: string,
) => Promise<string | null>;

const VALID_TIERS = new Set<CredentialAiTier>(['paid', 'free', 'invalid', 'mock', 'unverified']);

const OBVIOUS_MOCK_RE =
  /(?:-test\b|mocktest|justformock|1234567890abcdef|verysecretlongkey|scope-restricted|test-setup-token|direct-messages-test|subagent-(?:stream-)?key-test|silent-handshake-test|global-disable-passthrough|example|placeholder|dummy|fake[_-]?key|your[_-]?(?:api[_-]?)?key)/i;

function isDeterministicMock(secret: string): boolean {
  const s = (secret || '').trim();
  if (!s) return false;
  if (OBVIOUS_MOCK_RE.test(s)) return true;
  if (/^(?:sk|gsk_|AIza)[xX*01_-]{12,}$/.test(s)) return true;
  return false;
}

function buildSecretShapeHint(secret: string): string {
  const s = (secret || '').trim();
  if (!s) return '(empty)';
  if (s.length <= 12) return `${s.slice(0, 3)}*** (len=${s.length})`;
  return `${s.slice(0, 8)}...${s.slice(-4)} (len=${s.length})`;
}

function extractBaseUrlDeterministic(snippet: string): string {
  if (!snippet) return '';
  const m =
    /(?:BASE_URL|API_BASE|API_URL|ENDPOINT|GATEWAY|base_url|apiUrl)\s*[:=]\s*['"`]?(https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]+)/i.exec(
      snippet,
    ) ||
    /(https?:\/\/[A-Za-z0-9.-]+(?::\d+)?\/v1(?:\/)?)(?=[\s'"`),;]|$)/i.exec(snippet);
  if (!m?.[1]) return '';
  const url = m[1].replace(/[.,;'"`)\]]+$/, '');
  if (/api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|openrouter\.ai|api\.groq\.com/i.test(url)) {
    return '';
  }
  return url.slice(0, 160);
}

function defaultSubProvider(c: AggregatedCredentialItem): string {
  switch (c.provider_group || c.kind) {
    case 'oai':
    case 'openai_key':
      return 'OpenAI';
    case 'ant':
    case 'anthropic_key':
      return 'Anthropic';
    case 'gemini':
    case 'gemini_key':
      return 'Gemini';
    case 'or':
    case 'openrouter_key':
      return 'OpenRouter';
    case 'groq':
    case 'groq_key':
      return 'Groq';
    case 'github_token':
      return 'GitHub';
    case 'aws_ak':
      return 'AWS';
    case 'slack_token':
      return 'Slack';
    case 'account':
      return '站点账号';
    default:
      return '通用/中转';
  }
}

function parseJsonArrayFromLlm(raw: string): Array<Record<string, unknown>> | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const tryParse = (str: string): Array<Record<string, unknown>> | null => {
    try {
      const val = JSON.parse(str) as unknown;
      if (Array.isArray(val)) return val as Array<Record<string, unknown>>;
      if (val && typeof val === 'object' && Array.isArray((val as { items?: unknown }).items)) {
        return (val as { items: Array<Record<string, unknown>> }).items;
      }
      return null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(cleaned);
  if (direct) return direct;
  const firstBracket = cleaned.indexOf('[');
  const lastBracket = cleaned.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    return tryParse(cleaned.slice(firstBracket, lastBracket + 1));
  }
  return null;
}

const CLASSIFIER_SYSTEM_PROMPT = `你是 ArtexFleet 安全资产管理面板的凭据语义归类引擎。
你的任务是根据每条凭据的「前缀格式提示 (shape)」、「来源域名/账号」以及「从子 Agent 会话中截取的脱敏上下文片段 (context)」，客观准确地输出 JSON 数组分类结果。
注意：context 中当前待判定的目标凭据已被标记为 <<TARGET_KEY>>（或其首尾掩码），相邻出现的其它凭据已被替换为 <OTHER_KEY>；请严格只根据针对 <<TARGET_KEY>> 的描述做判定，切勿把 <OTHER_KEY> 的状态张冠李戴！

严格分类准则（严禁无依据臆测）：
1. tier（核心价值等级，仅限以下 5 个枚举值之一）：
   - "paid"：上下文中明确已验证可用且有付费额度/余额（如 Paid Tier 1~5、充值余额 > 0、is_free_tier=false、实测付费高阶模型正常响应、或明确标注有效付费 Key / 登录成功的正式高权限账号）。
   - "free"：上下文中表明属于免费套餐或零余额受限状态（如 Free Tier、is_free_tier=true、免费试用层、429 insufficient_quota / credit balance too low / 余额为 0 / 欠费限流、或 AIza 仅限 Google Maps/Firebase 未开通大模型 API）。
   - "invalid"：上下文中已明确验证失效（如 401 Unauthorized、invalid_api_key、revoked、disabled、key not found、账号封禁或密码错误）。
   - "mock"：上下文或格式表明属于单元测试桩、示例文档占位符、假数据。
   - "unverified"：仅从配置文件（.env / JSON / 数据库 / 源码）提取出凭据，上下文中没有任何实测死活、额度或套餐结论。拿不准时必须标为 "unverified"！
2. sub_provider（10字内精炼归属名）：
   - 对已知厂商写标准名（如 "OpenAI", "Anthropic", "Gemini", "OpenRouter", "Groq"）；
   - 对 sk 通用/中转或其它凭据，根据上下文识别真实平台（如 "DeepSeek", "Moonshot", "SiliconFlow", "DashScope", "NewAPI中转", "OneAPI中转", "LiteLLM网关", "Google Maps", "GitHub", "AWS", "后台账号" 等，未知则写 "通用中转"）。
3. base_url：若该凭据搭配了非官方自建中转站/网关接口地址（如 https://xxx/v1），从上下文提取完整 URL；若为官方默认接口或上下文未提及则填 ""。
4. summary：16字以内的极简中文判据摘要（如 "Tier3付费可用"、"Free层/零余额429"、"401已吊销失效"、"仅.env提取待验"、"仅Maps权限非Gemini"）。

仅输出合法 JSON 数组（不要任何 Markdown 代码块以外的解释文字），格式如下：
[{"idx":0,"tier":"paid","sub_provider":"OpenAI","base_url":"","summary":"Tier3实测可用"}]`;

function scrubOtherSecretsFromContext(context: string, targetSecret: string): string {
  if (!context) return '';
  let out = targetSecret ? context.split(targetSecret).join('<<TARGET_KEY>>') : context;
  // Redact any other neighboring API keys/tokens in the same .env or sentence as <OTHER_KEY>
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
    '<OTHER_KEY>',
  );
  return out;
}

export class CredentialClassifierManager {
  private running = false;
  private processed = 0;
  private total = 0;
  private classified = 0;
  private lastRunAt = '';
  private lastError = '';
  private preferredEndpointId = '';
  private activePromise: Promise<{ processed: number; classified: number }> | null = null;

  constructor(
    private readonly db: FleetDB,
    private readonly llmChat?: CredentialLlmChatFn,
  ) {}

  resolveLlmCandidates(
    modelOverride?: string,
  ): Array<{ id: string; name: string; baseUrl: string; apiKey: string; model: string; isAnthropic: boolean }> {
    const out: Array<{ id: string; name: string; baseUrl: string; apiKey: string; model: string; isAnthropic: boolean }> =
      [];
    const seen = new Set<string>();
    const tpls = this.db.listLLMTemplates();

    // Order: preferred healthy endpoint -> explicit model match -> is_default -> remaining templates
    const ordered = [...tpls].sort((a, b) => {
      const score = (x: typeof a) => {
        if (this.preferredEndpointId && x.id === this.preferredEndpointId) return 0;
        if (modelOverride && x.model.toLowerCase() === modelOverride.toLowerCase()) return 1;
        if (x.is_default) return 2;
        return 3;
      };
      return score(a) - score(b);
    });

    for (const t of ordered) {
      const full = this.db.getLLMTemplate(t.id);
      if (!full || !full.base_url || !full.api_key) continue;
      const cleanBase = full.base_url.replace(/\/+$/, '');
      const isAnthropic = full.format === 'anthropic' || /\/anthropic(?:\/|$)/i.test(cleanBase);
      const dedup = `${cleanBase}|${full.model}|${full.api_key.slice(-6)}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      out.push({
        id: full.id,
        name: full.name,
        baseUrl: cleanBase,
        apiKey: full.api_key,
        model: modelOverride || full.model,
        isAnthropic,
      });
    }

    const sub = this.db.getSub2ApiSecrets();
    if (sub.base_url && sub.base_url.trim() && (sub.client_api_key || sub.admin_api_key)) {
      try {
        const origin = normalizeSub2ApiOrigin(sub.base_url);
        const apiKey = sub.client_api_key || sub.admin_api_key;
        const dedup = `${origin}/v1|${modelOverride || 'deepseek-v4.1-flash'}|${apiKey.slice(-6)}`;
        if (origin && !seen.has(dedup)) {
          out.push({
            id: '__sub2api__',
            name: 'NewAPI',
            baseUrl: `${origin}/v1`,
            apiKey,
            model: modelOverride || 'deepseek-v4.1-flash',
            isAnthropic: false,
          });
        }
      } catch {
        // ignore invalid sub2api url
      }
    }

    return out;
  }

  resolveLlmEndpoint(modelOverride?: string): { baseUrl: string; apiKey: string; model: string } | null {
    const first = this.resolveLlmCandidates(modelOverride)[0];
    return first ? { baseUrl: first.baseUrl, apiKey: first.apiKey, model: first.model } : null;
  }

  hasLlmConfigured(): boolean {
    return Boolean(this.llmChat || this.resolveLlmEndpoint());
  }

  computeContextHash(item: AggregatedCredentialItem): string {
    const payload = `${item.kind}|${item.domain}|${item.username}|${item.note}|${item.context_snippet || ''}`;
    return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
  }

  needsClassification(
    item: AggregatedCredentialItem,
    existing: CredentialAiTagRecord | undefined,
    force = false,
  ): boolean {
    if (force) return true;
    if (!existing) return true;
    // Re-evaluate previously unverified credentials if richer session context arrived later
    if (existing.tier === 'unverified') {
      const curCtxHash = this.computeContextHash(item);
      if (existing.context_hash && existing.context_hash !== curCtxHash) {
        return true;
      }
    }
    return false;
  }

  annotateCredentials(items: AggregatedCredentialItem[]): {
    items: AggregatedCredentialItem[];
    pendingCount: number;
  } {
    const tagMap = this.db.getCredentialAiTagsMap();
    let pendingCount = 0;
    const enriched = items.map((c) => {
      const keyHash = computeCredentialTagKey(c);
      const hit = tagMap.get(keyHash);
      if (this.needsClassification(c, hit, false)) {
        pendingCount++;
      }
      if (hit) {
        const tag: CredentialAiTagSummary = {
          tier: hit.tier,
          sub_provider: hit.sub_provider,
          base_url: hit.base_url,
          summary: hit.summary,
          model_used: hit.model_used,
          updated_at: hit.updated_at,
        };
        return { ...c, ai_tag: tag };
      }
      if (isDeterministicMock(c.secret)) {
        return {
          ...c,
          ai_tag: {
            tier: 'mock' as const,
            sub_provider: defaultSubProvider(c),
            base_url: '',
            summary: '测试桩/占位假Key',
          },
        };
      }
      return c;
    });
    return { items: enriched, pendingCount };
  }

  getStatus(pendingCount = 0): CredentialAiClassifyStatus {
    return {
      running: this.running,
      processed: this.processed,
      total: this.total,
      classified: this.classified,
      pending_unclassified: pendingCount,
      auto_enabled: this.db.getCredentialAiAutoEnabled(),
      last_run_at: this.lastRunAt,
      last_error: this.lastError,
    };
  }

  maybeAutoClassify(items: AggregatedCredentialItem[]): void {
    if (this.running || !this.db.getCredentialAiAutoEnabled() || !this.hasLlmConfigured()) {
      return;
    }
    const tagMap = this.db.getCredentialAiTagsMap();
    const hasPending = items.some((c) => this.needsClassification(c, tagMap.get(computeCredentialTagKey(c)), false));
    if (!hasPending) return;
    void this.classifyCredentials(items, { force: false }).catch(() => {});
  }

  async classifyCredentials(
    items: AggregatedCredentialItem[],
    opts?: { force?: boolean; modelOverride?: string },
  ): Promise<{ processed: number; classified: number }> {
    if (this.activePromise) {
      return this.activePromise;
    }
    const force = Boolean(opts?.force);
    const tagMap = this.db.getCredentialAiTagsMap();
    const candidates = items.filter((c) =>
      this.needsClassification(c, tagMap.get(computeCredentialTagKey(c)), force),
    );
    if (candidates.length === 0) {
      return { processed: 0, classified: 0 };
    }

    const ep = this.resolveLlmEndpoint(opts?.modelOverride);
    if (!this.llmChat && !ep) {
      this.lastError = '尚未配置可用的管理面板预设 LLM 模型';
      throw new Error(this.lastError);
    }
    const modelName = ep?.model || opts?.modelOverride || 'fleet-llm';

    this.running = true;
    this.processed = 0;
    this.total = candidates.length;
    this.classified = 0;
    this.lastError = '';

    const runPromise = (async () => {
      try {
        const ts = new Date().toISOString();
        const immediateRecords: CredentialAiTagRecord[] = [];
        const llmQueue: AggregatedCredentialItem[] = [];

        for (const item of candidates) {
          if (isDeterministicMock(item.secret)) {
            immediateRecords.push({
              cred_key_hash: computeCredentialTagKey(item),
              tier: 'mock',
              sub_provider: defaultSubProvider(item),
              base_url: '',
              summary: '测试桩/示例假Key',
              context_hash: this.computeContextHash(item),
              model_used: 'rule',
              updated_at: ts,
            });
          } else {
            llmQueue.push(item);
          }
        }

        if (immediateRecords.length > 0) {
          this.db.upsertCredentialAiTags(immediateRecords);
          this.processed += immediateRecords.length;
          this.classified += immediateRecords.length;
        }

        const BATCH_SIZE = 25;
        const batches: AggregatedCredentialItem[][] = [];
        for (let i = 0; i < llmQueue.length; i += BATCH_SIZE) {
          batches.push(llmQueue.slice(i, i + BATCH_SIZE));
        }

        // Run up to 2 batches concurrently for fast throughput without overloading gateway
        let cursor = 0;
        const workerCount = Math.min(2, batches.length);
        const workers = Array.from({ length: workerCount }, async () => {
          while (cursor < batches.length) {
            const batchIdx = cursor++;
            const batch = batches[batchIdx];
            if (!batch) break;
            const saved = await this.classifySingleBatch(batch, modelName, opts?.modelOverride);
            this.processed += batch.length;
            this.classified += saved;
          }
        });
        await Promise.all(workers);

        this.lastRunAt = new Date().toISOString();
        return { processed: this.processed, classified: this.classified };
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.running = false;
        this.activePromise = null;
      }
    })();

    this.activePromise = runPromise;
    return runPromise;
  }

  private async classifySingleBatch(
    batch: AggregatedCredentialItem[],
    modelName: string,
    modelOverride?: string,
  ): Promise<number> {
    const promptItems = batch.map((c, idx) => ({
      idx,
      kind: c.kind,
      group: c.provider_group || '',
      shape: buildSecretShapeHint(c.secret),
      domain: c.domain || undefined,
      username: c.username || undefined,
      label: c.label,
      context: scrubOtherSecretsFromContext(c.context_snippet || c.note || '', c.secret).slice(0, 560),
    }));

    const userPrompt = `请对以下 ${promptItems.length} 条凭据逐条归类并返回 JSON 数组：\n${JSON.stringify(promptItems)}`;
    const llmRes = await this.callLlm(CLASSIFIER_SYSTEM_PROMPT, userPrompt, modelName, modelOverride);
    const rawReply = llmRes?.content || null;
    const actualModel = llmRes?.usedModel || modelName;
    const ts = new Date().toISOString();

    const parsedArr = rawReply ? parseJsonArrayFromLlm(rawReply) : null;
    if (!parsedArr) {
      if (!rawReply && !this.lastError) {
        this.lastError = '模型调用未返回有效内容';
      }
      return 0;
    }

    const byIdx = new Map<number, Record<string, unknown>>();
    for (const entry of parsedArr) {
      const idx = Number(entry.idx);
      if (Number.isInteger(idx) && idx >= 0 && idx < batch.length) {
        byIdx.set(idx, entry);
      }
    }

    const toSave: CredentialAiTagRecord[] = [];
    batch.forEach((item, idx) => {
      const hit = byIdx.get(idx);
      const rawTier = String(hit?.tier || 'unverified').toLowerCase().trim() as CredentialAiTier;
      const tier: CredentialAiTier = VALID_TIERS.has(rawTier) ? rawTier : 'unverified';
      const subProvider =
        String(hit?.sub_provider || '')
          .trim()
          .slice(0, 24) || defaultSubProvider(item);
      const llmBaseUrl = String(hit?.base_url || '')
        .trim()
        .slice(0, 180);
      const baseUrl =
        /^https?:\/\//i.test(llmBaseUrl)
          ? llmBaseUrl
          : extractBaseUrlDeterministic(item.context_snippet || '');
      const summary =
        String(hit?.summary || '')
          .trim()
          .slice(0, 36) ||
        (tier === 'paid'
          ? '上下文验证付费可用'
          : tier === 'free'
            ? '免费层或零余额受限'
            : tier === 'invalid'
              ? '上下文确认已失效'
              : tier === 'mock'
                ? '测试/示例占位符'
                : '仅配置提取待核验');

      toSave.push({
        cred_key_hash: computeCredentialTagKey(item),
        tier,
        sub_provider: subProvider,
        base_url: baseUrl,
        summary,
        context_hash: this.computeContextHash(item),
        model_used: actualModel,
        updated_at: ts,
      });
    });

    return this.db.upsertCredentialAiTags(toSave);
  }

  private async callLlm(
    systemPrompt: string,
    userPrompt: string,
    modelName: string,
    modelOverride?: string,
  ): Promise<{ content: string; usedModel: string } | null> {
    if (this.llmChat) {
      const txt = await this.llmChat(systemPrompt, userPrompt, modelName);
      return txt ? { content: txt, usedModel: modelName } : null;
    }
    const candidates = this.resolveLlmCandidates(modelOverride);
    if (candidates.length === 0) return null;

    let lastErrMsg = '';
    for (const ep of candidates) {
      try {
        const endpointUrl = ep.isAnthropic
          ? ep.baseUrl.endsWith('/v1')
            ? `${ep.baseUrl}/messages`
            : `${ep.baseUrl}/v1/messages`
          : ep.baseUrl.endsWith('/v1')
            ? `${ep.baseUrl}/chat/completions`
            : `${ep.baseUrl}/v1/chat/completions`;
        const parsed = new URL(endpointUrl);
        const isHttps = parsed.protocol === 'https:';
        const payload = ep.isAnthropic
          ? JSON.stringify({
              model: ep.model,
              max_tokens: 4096,
              temperature: 0.1,
              system: systemPrompt,
              messages: [{ role: 'user', content: userPrompt }],
            })
          : JSON.stringify({
              model: ep.model,
              temperature: 0.1,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
              ],
            });
        const headers: Record<string, string | number> = ep.isAnthropic
          ? {
              'Content-Type': 'application/json',
              'x-api-key': ep.apiKey,
              Authorization: `Bearer ${ep.apiKey}`,
              'anthropic-version': '2023-06-01',
              'Content-Length': Buffer.byteLength(payload),
            }
          : {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${ep.apiKey}`,
              'Content-Length': Buffer.byteLength(payload),
            };

        const body = await new Promise<string>((resolve, reject) => {
          const reqFn = isHttps ? https.request : http.request;
          const r = reqFn(
            {
              hostname: parsed.hostname,
              port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
              path: `${parsed.pathname}${parsed.search}`,
              method: 'POST',
              headers,
              timeout: 40_000,
              rejectUnauthorized: false,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => {
                const txt = Buffer.concat(chunks).toString('utf8');
                if ((res.statusCode || 500) >= 400) {
                  reject(new Error(`[${ep.name}] HTTP ${res.statusCode}: ${txt.slice(0, 160)}`));
                } else {
                  resolve(txt);
                }
              });
            },
          );
          r.on('timeout', () => r.destroy(new Error(`[${ep.name}] LLM timeout`)));
          r.on('error', reject);
          r.write(payload);
          r.end();
        });

        let content = '';
        if (ep.isAnthropic) {
          const json = JSON.parse(body) as { content?: Array<{ type?: string; text?: string }> };
          content = (json.content || [])
            .map((b) => b.text || '')
            .join('')
            .trim();
        } else {
          const json = JSON.parse(body) as { choices?: Array<{ message?: { content?: string } }> };
          content = json.choices?.[0]?.message?.content?.trim() || '';
        }

        if (content) {
          this.preferredEndpointId = ep.id;
          this.lastError = '';
          return { content, usedModel: `${ep.name}:${ep.model}` };
        }
      } catch (err) {
        lastErrMsg = err instanceof Error ? err.message : String(err);
      }
    }

    if (lastErrMsg) {
      this.lastError = lastErrMsg;
    }
    return null;
  }
}
