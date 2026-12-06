import crypto from 'node:crypto';
import net from 'node:net';
import type {
  AggregatedCredentialItem,
  ArchivedActivityRecord,
  BatchDispatchParams,
  DispatchGroupInput,
  DispatchStrategy,
  NodePublic,
  ParsedTarget,
  ScopeKindMode,
  SessionHighlightItem,
  SessionIndexRecord,
} from './types.js';

const TWO_LEVEL_TLDS = new Set([
  'co.uk',
  'org.uk',
  'gov.uk',
  'ac.uk',
  'me.uk',
  'net.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'ac.cn',
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'go.jp',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'com.hk',
  'org.hk',
  'edu.hk',
  'gov.hk',
  'net.hk',
  'com.tw',
  'org.tw',
  'edu.tw',
  'gov.tw',
  'net.tw',
  'co.kr',
  'or.kr',
  'ac.kr',
  'go.kr',
  'com.br',
  'net.br',
  'org.br',
  'gov.br',
  'edu.br',
  'com.sg',
  'edu.sg',
  'gov.sg',
  'org.sg',
  'co.nz',
  'org.nz',
  'ac.nz',
  'govt.nz',
  'com.mx',
  'org.mx',
  'gob.mx',
  'edu.mx',
  'co.in',
  'net.in',
  'org.in',
  'ac.in',
  'gov.in',
  'com.tr',
  'org.tr',
  'edu.tr',
  'gov.tr',
  'com.ar',
  'org.ar',
  'gob.ar',
  'co.za',
  'org.za',
  'ac.za',
  'gov.za',
  'com.my',
  'org.my',
  'edu.my',
  'gov.my',
  'com.ph',
  'org.ph',
  'gov.ph',
  'com.vn',
  'org.vn',
  'gov.vn',
  'co.id',
  'or.id',
  'ac.id',
  'go.id',
  'co.th',
  'in.th',
  'or.th',
  'ac.th',
  'go.th',
  'com.ua',
  'org.ua',
  'gov.ua',
  'com.pl',
  'net.pl',
  'org.pl',
  'co.il',
  'org.il',
  'ac.il',
  'gov.il',
]);

const REGISTRY_IGNORED_HOSTS = new Set([
  'localhost',
  'schemas.openxmlformats.org',
  'schemas.microsoft.com',
  'www.w3.org',
  'purl.org',
  'ns.adobe.com',
  'open-xml.org',
]);

const REGISTRY_NON_TLD_EXT = new Set([
  'xlsx', 'xlsm', 'xls', 'csv', 'tsv', 'pdf', 'doc', 'docx', 'ppt', 'pptx',
  'txt', 'md', 'log', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico',
  'zip', 'rar', '7z', 'tar', 'gz', 'xml', 'json', 'yaml', 'yml', 'toml',
  'ini', 'conf', 'cfg', 'env', 'rels', 'js', 'mjs', 'cjs', 'jsx', 'ts',
  'tsx', 'css', 'html', 'htm', 'php', 'jsp', 'asp', 'aspx', 'py', 'go',
  'java', 'rb', 'rs', 'sh', 'bat', 'ps1', 'exe', 'dll', 'so', 'sql', 'db',
]);

export function parseTargetsText(text: string): ParsedTarget[] {
  const out: ParsedTarget[] = [];
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split('|').map((s) => s.trim());
    const target = parts[0];
    if (!target) continue;
    out.push({
      raw: trimmed,
      target,
      name: parts[1] || undefined,
      goal: parts[2] || undefined,
    });
  }
  return out;
}

export function extractRootDomain(host: string): string {
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return host;
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (TWO_LEVEL_TLDS.has(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

/**
 * Normalize any target string strictly into a registrable root domain (eTLD+1).
 * Subdomains are folded into their apex domain; standalone pure IPs and CIDRs
 * are intentionally excluded from the global asset deduplication registry.
 */
export function normalizeRegistryRootOrIp(
  rawInput: string,
): { target_key: string; display_value: string; scope_kind: 'root_domain' } | null {
  let cleaned = (rawInput || '')
    .trim()
    .replace(/^(?:domain|url|ip|cidr):/i, '')
    .replace(/[.,;:!?)\]}'"`，；。！？、]+$/g, '')
    .trim();
  if (!cleaned) return null;

  const { host, isCidr } = extractHostOrCidr(cleaned);
  if (!host || /\s/.test(host)) return null;
  if (isCidr || net.isIP(host) !== 0) return null;

  if (
    REGISTRY_IGNORED_HOSTS.has(host) ||
    host.endsWith('.in-addr.arpa') ||
    host.endsWith('.ip6.arpa') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return null;
  }

  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) return null;
  if (
    !labels.every(
      (lbl) => lbl.length >= 1 && lbl.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(lbl),
    )
  ) {
    return null;
  }
  const tld = labels[labels.length - 1];
  if (REGISTRY_NON_TLD_EXT.has(tld)) return null;
  if (!/^(?:[a-z]{2,18}|xn--[a-z0-9-]{2,59})$/.test(tld)) return null;

  const root = extractRootDomain(host);
  if (!root || REGISTRY_IGNORED_HOSTS.has(root)) return null;
  return { target_key: `domain:${root}`, display_value: root, scope_kind: 'root_domain' };
}

export function extractHostOrCidr(rawTarget: string): { host: string; isCidr: boolean } {
  const trimmed = rawTarget.trim();
  if (!trimmed) return { host: '', isCidr: false };

  // Detect CIDR first before treating '/' as URL path
  if (/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(trimmed) || (!trimmed.includes('://') && /^[0-9a-fA-F:]+\/\d{1,3}$/.test(trimmed))) {
    return { host: trimmed, isCidr: true };
  }

  let candidate = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    try {
      const u = new URL(candidate);
      candidate = u.hostname;
    } catch {
      // fall through
    }
  } else {
    candidate = candidate.split('/')[0];
    if (candidate.startsWith('[')) {
      const end = candidate.indexOf(']');
      if (end > 0) candidate = candidate.slice(1, end);
    } else if ((candidate.match(/:/g) || []).length === 1) {
      candidate = candidate.split(':')[0];
    }
  }

  candidate = candidate.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  return { host: candidate, isCidr: false };
}

export function inferTaskScope(
  rawTarget: string,
  mode: ScopeKindMode = 'auto',
): { kind: 'cidr' | 'ip' | 'subdomain' | 'root_domain'; value: string } | null {
  if (mode === 'none') return null;
  const { host, isCidr } = extractHostOrCidr(rawTarget);
  if (!host || /\s/.test(host)) return null;

  if (isCidr) {
    if (mode === 'auto' || mode === 'cidr') {
      return { kind: 'cidr', value: host };
    }
    return null;
  }

  if (net.isIP(host) !== 0) {
    if (mode === 'cidr') {
      const suffix = net.isIPv6(host) ? '/128' : '/32';
      return { kind: 'cidr', value: `${host}${suffix}` };
    }
    if (mode === 'auto' || mode === 'ip') {
      return { kind: 'ip', value: host };
    }
    return null;
  }

  if (mode === 'ip' || mode === 'cidr') return null;

  const root = extractRootDomain(host);
  if (mode === 'root_domain') {
    return { kind: 'root_domain', value: root };
  }
  if (mode === 'subdomain') {
    return { kind: 'subdomain', value: host };
  }
  return host === root
    ? { kind: 'root_domain', value: host }
    : { kind: 'subdomain', value: host };
}

export function assignTargetsToNodes(
  targets: ParsedTarget[],
  nodes: NodePublic[],
  strategy: DispatchStrategy,
  activeTaskCountByNode: Record<string, number> = {},
  tagFilter?: string,
): Array<{ node: NodePublic; target: ParsedTarget }> {
  if (targets.length === 0 || nodes.length === 0) return [];

  let pool = nodes;
  if (strategy === 'by_tag' && tagFilter && tagFilter.trim() !== '') {
    const tag = tagFilter.trim().toLowerCase();
    const matched = nodes.filter((n) => n.tags.some((t) => t.toLowerCase() === tag));
    if (matched.length === 0) return [];
    pool = matched;
  }

  if (strategy === 'broadcast') {
    const assignments: Array<{ node: NodePublic; target: ParsedTarget }> = [];
    for (const target of targets) {
      for (const node of pool) {
        assignments.push({ node, target });
      }
    }
    return assignments;
  }

  if (strategy === 'least_busy') {
    const counts = new Map<string, number>();
    for (const n of pool) {
      counts.set(n.id, activeTaskCountByNode[n.id] ?? 0);
    }
    return targets.map((target) => {
      let best = pool[0];
      let bestCount = counts.get(best.id) ?? 0;
      for (let i = 1; i < pool.length; i++) {
        const cur = pool[i];
        const c = counts.get(cur.id) ?? 0;
        if (c < bestCount) {
          best = cur;
          bestCount = c;
        }
      }
      counts.set(best.id, bestCount + 1);
      return { node: best, target };
    });
  }

  // round_robin & by_tag default to deterministic round-robin
  return targets.map((target, idx) => ({
    node: pool[idx % pool.length],
    target,
  }));
}

export function extractFindingAssetsText(finding: Record<string, unknown>): string {
  if (Array.isArray(finding.assets)) {
    const vals = finding.assets
      .map((a) => {
        if (typeof a === 'string') return a.trim();
        if (a && typeof a === 'object') {
          const obj = a as Record<string, unknown>;
          return String(obj.value || obj.label || obj.name || '').trim();
        }
        return '';
      })
      .filter(Boolean)
      .sort();
    if (vals.length > 0) return vals.join(', ');
  }
  return String(finding.url || finding.endpoint || finding.target || '').trim();
}

export interface DedupFindingSource {
  node_id: string;
  node_name: string;
  finding_id: string | number;
}

export function deduplicateFindings(
  findings: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  for (const f of findings) {
    const sev = String(f.severity || f.Severity || 'info').toLowerCase().trim();
    const cls = String(f.vuln_class || f.category || '').toLowerCase().trim();
    const title = String(f.title || f.name || '').toLowerCase().trim();
    const assetKey = extractFindingAssetsText(f).toLowerCase();
    const key = `${sev}::${cls}::${title}::${assetKey}`;

    const src: DedupFindingSource = {
      node_id: String(f._node_id || ''),
      node_name: String(f._node_name || ''),
      finding_id: (f.finding_id ?? f.id ?? '') as string | number,
    };

    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        ...f,
        _sources: [src],
        _occurrence_count: 1,
      });
    } else {
      const sources = existing._sources as DedupFindingSource[];
      if (!sources.some((s) => s.node_id === src.node_id && String(s.finding_id) === String(src.finding_id))) {
        sources.push(src);
      }
      existing._occurrence_count = sources.length;
    }
  }
  return Array.from(map.values());
}

export interface ClusterReportInput {
  generatedAt: string;
  nodesSynced: number;
  tasks: Array<Record<string, unknown>>;
  findings: Array<Record<string, unknown>>;
  severityCounts: Record<string, number>;
  deduplicated: boolean;
}

export function renderClusterMarkdownReport(input: ClusterReportInput): string {
  const lines: string[] = [
    '# ARTEX 分布式集群渗透汇总报告',
    '',
    `- **生成时间**: ${input.generatedAt}`,
    `- **已同步节点数**: ${input.nodesSynced}`,
    `- **任务总数**: ${input.tasks.length}`,
    `- **漏洞总数 (${input.deduplicated ? '跨节点去重后' : '原始全量'})**: ${input.findings.length}`,
    `- **严重度分布**: Critical=${input.severityCounts.critical ?? 0}, High=${input.severityCounts.high ?? 0}, Medium=${input.severityCounts.medium ?? 0}, Low=${input.severityCounts.low ?? 0}, Info=${input.severityCounts.info ?? 0}`,
    '',
    '## 一、漏洞发现汇总',
    '',
    '| 严重度 | 漏洞标题 | 类型 | 关联资产 / 目标 | 来源节点 | 状态 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];

  for (const f of input.findings) {
    const sev = String(f.severity || f.Severity || 'info').toUpperCase();
    const title = String(f.title || f.name || '-').replace(/\|/g, '\\|');
    const cls = String(f.vuln_class || f.category || '-').replace(/\|/g, '\\|');
    const assets = (extractFindingAssetsText(f) || '-').replace(/\|/g, '\\|');
    const sources = Array.isArray(f._sources)
      ? (f._sources as DedupFindingSource[]).map((s) => s.node_name).join(', ')
      : String(f._node_name || f.node_name || '-');
    const status = String(f.status || '-');
    lines.push(`| ${sev} | ${title} | ${cls} | ${assets} | ${sources} | ${status} |`);
  }

  lines.push('', '## 二、集群任务列表', '', '| 来源节点 | 任务 ID | 状态 | 描述 / 目标 | Goals |', '| --- | --- | --- | --- | --- |');
  for (const t of input.tasks) {
    const node = String(t._node_name || t.node_name || '-');
    const id = String(t.id || '-');
    const status = String(t.status || '-');
    const desc = String(t.description || t.goal || '-').replace(/\|/g, '\\|').slice(0, 120);
    const goals = `${t.goals_met ?? 0}/${t.goals_total ?? 0}`;
    lines.push(`| ${node} | ${id} | ${status} | ${desc} | ${goals} |`);
  }

  lines.push('');
  return lines.join('\n');
}

export function extractImportantHighlights(
  activities: ArchivedActivityRecord[],
  sessionMetaMap?: Map<string, SessionIndexRecord>,
): SessionHighlightItem[] {
  const out: SessionHighlightItem[] = [];
  for (const a of activities) {
    const isMain = a.session_key === 'main' || a.session_key.startsWith('main:');
    if (!isMain || (a.kind !== 'text' && a.kind !== 'result')) continue;
    const content = (a.detail || a.summary || '').trim();
    if (!content || content.length < 30) continue;

    const hasTable = /\|\s*[-:]{2,}\s*\|/.test(content);
    const tags: string[] = [];
    if (hasTable) tags.push('表格成果');
    if (/\b(?:sk-[a-z0-9_-]{10,}|gsk_[a-z0-9_-]{10,}|ghp_[a-z0-9]{10,}|akia[0-9a-z]{12,})\b|(?:key|token|密码|凭据|secret|api\s*key)/i.test(content)) {
      tags.push('凭据/Key');
    }
    if (/漏洞|cve-\d+|xss|sqli|sql\s*注入|ssrf|rce|越权|idor|bola|root|shell|提权|未授权|高危|critical/i.test(content)) {
      tags.push('漏洞/权限');
    }
    if (/总结|汇总|成果|清单|战果|结论|summary|findings|report/i.test(content)) {
      tags.push('阶段汇总');
    }

    const isImportant = tags.length > 0 || (a.kind === 'result' && content.length >= 100) || content.length >= 280;
    if (!isImportant) continue;

    const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const headingLine = lines.find((l) => /^#{1,4}\s+/.test(l)) || lines[0] || `会话 #${a.seq}`;
    const title = headingLine.replace(/^#+\s*/, '').slice(0, 90);
    const meta = sessionMetaMap?.get(`${a.node_id}:${a.task_id}`);

    out.push({
      id: `${a.node_id}:${a.task_id}:${a.seq}`,
      node_id: a.node_id,
      node_name: a.node_name || meta?.node_name || a.node_id,
      task_id: a.task_id,
      task_name: meta?.task_name || `Task #${a.task_id}`,
      seq: a.seq,
      ts: a.ts,
      worker: a.worker || 'mainagent',
      kind: a.kind,
      title,
      tags,
      has_table: hasTable,
      content,
    });
  }
  return out;
}

const SECRET_PATTERNS: Array<{ kind: string; provider_group: string; label: string; regex: RegExp }> = [
  { kind: 'anthropic_key', provider_group: 'ant', label: 'Anthropic Key', regex: /\bsk-ant-(?:api\d+-|oat\d+-|usr-)[A-Za-z0-9_-]{16,}\b/g },
  { kind: 'openai_key', provider_group: 'oai', label: 'OpenAI Key', regex: /\bsk-(?:proj-|svcacct-)[A-Za-z0-9_-]{16,}\b/g },
  { kind: 'openrouter_key', provider_group: 'or', label: 'OpenRouter Key', regex: /\bsk-or-v1-[a-f0-9]{48,}\b/g },
  { kind: 'gemini_key', provider_group: 'gemini', label: 'Gemini Key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'groq_key', provider_group: 'groq', label: 'Groq Key', regex: /\bgsk_[A-Za-z0-9]{20,}\b/g },
  { kind: 'github_token', provider_group: 'other', label: 'GitHub Token', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { kind: 'aws_ak', provider_group: 'other', label: 'AWS AccessKey', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'slack_token', provider_group: 'other', label: 'Slack Token', regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { kind: 'generic_sk', provider_group: 'sk', label: 'Generic API Key', regex: /\bsk-[A-Za-z0-9]{24,}\b/g },
];

export function computeCredentialTagKey(item: {
  secret?: string;
  domain?: string;
  username?: string;
}): string {
  const cleanSecret = (item.secret || '').trim();
  const raw = cleanSecret
    ? `sec:${cleanSecret}`
    : `acct:${(item.domain || '').trim().toLowerCase()}:${(item.username || '').trim()}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}

const VERDICT_HINT_RE =
  /付费|免费|余额|额度|可用|有效|失效|吊销|封禁|受限|欠费|白板|tier\s*\d|free[_\s-]?tier|is_free_tier|insufficient_quota|invalid_api_key|401|403|429|revoked|quota|credit|balance|base_url|api_base|https?:\/\/[^\s"'<>]+/i;

function buildContextSnippetAroundMatch(fullText: string, matchIndex: number, secretVal: string): string {
  // Check if the exact line containing the match already has verdict info (e.g. a Markdown summary table row)
  const lineStart = fullText.lastIndexOf('\n', matchIndex);
  const lineEnd = fullText.indexOf('\n', matchIndex + secretVal.length);
  const exactLine = fullText.slice(lineStart + 1, lineEnd === -1 ? fullText.length : lineEnd).trim();
  if (exactLine && VERDICT_HINT_RE.test(exactLine) && exactLine.length <= 420) {
    return exactLine.split(secretVal).join('<<TARGET_KEY>>').replace(/\s+/g, ' ').trim();
  }

  const start = Math.max(0, matchIndex - 180);
  const end = Math.min(fullText.length, matchIndex + secretVal.length + 220);
  return fullText
    .slice(start, end)
    .split(secretVal)
    .join('<<TARGET_KEY>>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function mergeContextSnippets(existing: string | undefined, incoming: string | undefined): string {
  const cur = (existing || '').trim();
  const next = (incoming || '').trim();
  if (!next) return cur;
  if (!cur) return next;
  if (cur.includes(next.slice(0, Math.min(60, next.length)))) return cur;
  const incomingHasVerdict = VERDICT_HINT_RE.test(next);
  const combined = incomingHasVerdict ? `${next} | ${cur}` : `${cur} | ${next}`;
  return combined.slice(0, 720);
}

export function extractCredentialsAndKeys(
  sessions: SessionIndexRecord[],
  activities: ArchivedActivityRecord[],
): AggregatedCredentialItem[] {
  const map = new Map<string, AggregatedCredentialItem>();

  const addEntry = (
    item: Omit<AggregatedCredentialItem, 'id' | 'sources'>,
    src: { node_id: string; node_name: string; task_id: string; task_name?: string; seq?: number },
  ) => {
    const dedupKey = `${item.source}::${item.kind}::${item.domain}::${item.username}::${item.secret}`;
    const existing = map.get(dedupKey);
    if (!existing) {
      map.set(dedupKey, {
        id: crypto.createHash('sha256').update(dedupKey).digest('hex').slice(0, 20),
        ...item,
        sources: [src],
      });
    } else {
      existing.context_snippet = mergeContextSnippets(existing.context_snippet, item.context_snippet);
      if (!existing.sources.some((s) => s.node_id === src.node_id && s.task_id === src.task_id)) {
        existing.sources.push(src);
      }
    }
  };

  // 1. Remote structured Task Credentials from ARTEX /api/tasks/{id}/credentials
  for (const s of sessions) {
    for (const rawCred of s.credentials || []) {
      const domain = String(rawCred.domain || '').trim();
      const username = String(rawCred.username || '').trim();
      const password = String(rawCred.password || '').trim();
      if (!domain && !username && !password) continue;
      const rawNote = String(rawCred.note || '');
      const taskCtx = [domain ? `domain=${domain}` : '', username ? `user=${username}` : '', rawNote]
        .filter(Boolean)
        .join(' · ')
        .slice(0, 480);
      addEntry(
        {
          source: 'task_credentials',
          kind: 'account',
          provider_group: 'other',
          label: `${String(rawCred.source || 'agent')} 账号`,
          domain,
          username,
          secret: password,
          note: rawNote,
          context_snippet: taskCtx,
        },
        { node_id: s.node_id, node_name: s.node_name, task_id: s.task_id, task_name: s.task_name },
      );
    }
  }

  // 2. Regex-extracted API Keys / Tokens from captured transcripts
  for (const a of activities) {
    const text = `${a.summary}\n${a.detail}`;
    if (!text.trim()) continue;
    for (const pat of SECRET_PATTERNS) {
      pat.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pat.regex.exec(text)) !== null) {
        const val = match[0];
        if (/^(sk-[x*]+|.*placeholder.*|.*example.*)$/i.test(val)) continue;
        // Skip generic_sk if already covered by more specific sk-ant-/sk-proj-/sk-svcacct- prefix
        if (
          pat.kind === 'generic_sk' &&
          (val.startsWith('sk-ant-') || val.startsWith('sk-proj-') || val.startsWith('sk-svcacct-') || val.startsWith('sk-or-v1-'))
        ) {
          continue;
        }
        const sMeta = sessions.find((s) => s.node_id === a.node_id && s.task_id === a.task_id);
        const snippet = buildContextSnippetAroundMatch(text, match.index, val);
        addEntry(
          {
            source: 'session_extract',
            kind: pat.kind,
            provider_group: pat.provider_group,
            label: pat.label,
            domain: '',
            username: '',
            secret: val,
            note: `从 ${a.worker || 'agent'} 会话 #${a.seq} 自动提取`,
            context_snippet: snippet,
          },
          { node_id: a.node_id, node_name: a.node_name, task_id: a.task_id, task_name: sMeta?.task_name, seq: a.seq },
        );
      }
    }
  }

  // 3. Enrich extracted keys with same-task summary tables citing a masked form (e.g. sk-9A8b...5Q4r)
  if (map.size > 0 && activities.length > 0) {
    const byTask = new Map<string, ArchivedActivityRecord[]>();
    for (const a of activities) {
      const k = `${a.node_id}:${a.task_id}`;
      let arr = byTask.get(k);
      if (!arr) {
        arr = [];
        byTask.set(k, arr);
      }
      arr.push(a);
    }
    for (const arr of byTask.values()) {
      arr.sort((x, y) => x.seq - y.seq);
    }

    for (const item of map.values()) {
      if (!item.secret || item.secret.length < 14) continue;
      const src = item.sources[0];
      if (!src) continue;
      const taskActs = byTask.get(`${src.node_id}:${src.task_id}`);
      if (!taskActs || taskActs.length === 0) continue;

      const suffix4 = item.secret.slice(-4);
      const prefix6 = item.secret.slice(0, Math.min(6, item.secret.length));
      for (let i = taskActs.length - 1; i >= 0; i--) {
        const act = taskActs[i];
        if (src.seq !== undefined && act.seq === src.seq) continue;
        const body = `${act.summary}\n${act.detail}`;
        if (!body.includes(suffix4) || !body.includes(prefix6) || !VERDICT_HINT_RE.test(body)) {
          continue;
        }
        // Extract the specific line mentioning prefix6...suffix4 to prevent cross-row bleed in tables
        for (const rawLine of body.split(/\r?\n/)) {
          if (rawLine.includes(suffix4) && rawLine.includes(prefix6) && VERDICT_HINT_RE.test(rawLine)) {
            const cleanedLine = rawLine.split(item.secret).join('<<TARGET_KEY>>').trim().slice(0, 360);
            item.context_snippet = mergeContextSnippets(item.context_snippet, cleanedLine);
            break;
          }
        }
        break;
      }
    }
  }

  return Array.from(map.values());
}

export function csvEscape(value: unknown): string {
  const text = String(value ?? '');
  const safe = /^[\s\u0000-\u001f]*[=+@\-＝＋＠－]|^[\t\r\n]/u.test(text) ? "'" + text : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function markdownCell(value: string): string {
  return escapeHtml(value || '-')
    .replace(/\r\n?|\n/g, ' ')
    .replace(/([\\`*_[\]~|])/g, '\\$1');
}

export function renderCredentialsExport(
  items: AggregatedCredentialItem[],
  format: 'csv' | 'md' | 'json',
): string {
  if (format === 'json') {
    return JSON.stringify({ exported_at: new Date().toISOString(), count: items.length, credentials: items }, null, 2);
  }
  if (format === 'csv') {
    const hasAiTags = items.some((it) => Boolean(it.ai_tag));
    const rows = [
      hasAiTags
        ? 'source,kind,label,domain,username,secret,sources,note,ai_tier,ai_sub_provider,ai_base_url,ai_summary'
        : 'source,kind,label,domain,username,secret,sources,note',
    ];
    for (const it of items) {
      const srcs = it.sources.map((s) => `${s.node_name}#${s.task_id}`).join('; ');
      const baseCols = [it.source, it.kind, it.label, it.domain, it.username, it.secret, srcs, it.note];
      const allCols = hasAiTags
        ? [
            ...baseCols,
            it.ai_tag?.tier || '',
            it.ai_tag?.sub_provider || '',
            it.ai_tag?.base_url || '',
            it.ai_tag?.summary || '',
          ]
        : baseCols;
      rows.push(allCols.map(csvEscape).join(','));
    }
    return rows.join('\n');
  }
  const lines = [
    '# ARTEX 集群提取凭据与 Key 汇总',
    '',
    '| 来源类型 | 标签 | 域名 / 服务 | 用户名 | Secret / Key | 来源节点任务 | 备注 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const it of items) {
    const srcs = it.sources.map((s) => `${s.node_name} (#${s.task_id})`).join(', ');
    const cells = [it.source, it.label, it.domain, it.username, it.secret, srcs, it.note];
    lines.push(`| ${cells.map(markdownCell).join(' | ')} |`);
  }
  lines.push('');
  return lines.join('\n');
}

export function normalizeDispatchGroups(params: BatchDispatchParams): DispatchGroupInput[] {
  if (Array.isArray(params.groups) && params.groups.length > 0) {
    return params.groups;
  }
  return [
    {
      id: 'default',
      label: params.template_name || '默认分发组',
      template_id: params.template_id,
      template_name: params.template_name,
      targets_text: params.targets_text || '',
      node_ids: params.node_ids,
      tag_filter: params.tag_filter,
      strategy: params.strategy || 'least_busy',
      name_template: params.name_template,
      category: params.category,
      description_template: params.description_template,
      goal_template: params.goal_template,
      intercept_rules: params.intercept_rules,
      credentials: params.credentials,
      source_task_ids: params.source_task_ids,
      attachment_ids: params.attachment_ids,
      scope_mode: params.scope_mode || 'auto',
      timeout_seconds: params.timeout_seconds,
      plan_heartbeat_seconds: params.plan_heartbeat_seconds,
      target_gate: params.target_gate,
      target_gate_mode: params.target_gate_mode,
      seed_first_intent: params.seed_first_intent,
      llm_rotate: params.llm_rotate,
      coverage_enabled: params.coverage_enabled,
    },
  ];
}

export interface MultiGroupAssignment {
  groupIndex: number;
  groupLabel: string;
  group: DispatchGroupInput;
  node: NodePublic;
  target: ParsedTarget;
}

export interface MultiGroupPlan {
  assignments: MultiGroupAssignment[];
  overlapNodes: Array<{ node_id: string; node_name: string; groups: string[] }>;
  totalTargets: number;
  involvedNodeIds: string[];
}

export function buildMultiGroupDispatchPlan(
  groups: DispatchGroupInput[],
  allNodes: NodePublic[],
  initialActiveCounts: Record<string, number> = {},
): MultiGroupPlan {
  const counts: Record<string, number> = { ...initialActiveCounts };
  const readyNodes = allNodes.filter(
    (n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt,
  );
  const nodeMap = new Map(allNodes.map((n) => [n.id, n]));
  const nodeGroupsMap = new Map<string, Set<string>>();
  const assignments: MultiGroupAssignment[] = [];
  let totalTargets = 0;

  for (let idx = 0; idx < groups.length; idx++) {
    const group = groups[idx];
    const groupLabel = (group.label || group.template_name || `分组 #${idx + 1}`).trim();
    const targets = parseTargetsText(group.targets_text || '');
    totalTargets += targets.length;
    if (targets.length === 0) continue;

    const candidateNodes =
      Array.isArray(group.node_ids) && group.node_ids.length > 0
        ? group.node_ids.map((id) => nodeMap.get(id)).filter((n): n is NodePublic => Boolean(n))
        : readyNodes;

    const assigned = assignTargetsToNodes(
      targets,
      candidateNodes,
      group.strategy || 'least_busy',
      counts,
      group.tag_filter,
    );

    for (const item of assigned) {
      counts[item.node.id] = (counts[item.node.id] ?? 0) + 1;
      let set = nodeGroupsMap.get(item.node.id);
      if (!set) {
        set = new Set<string>();
        nodeGroupsMap.set(item.node.id, set);
      }
      set.add(groupLabel);
      assignments.push({
        groupIndex: idx,
        groupLabel,
        group,
        node: item.node,
        target: item.target,
      });
    }
  }

  const overlapNodes: Array<{ node_id: string; node_name: string; groups: string[] }> = [];
  for (const [nodeId, groupSet] of nodeGroupsMap.entries()) {
    if (groupSet.size > 1) {
      overlapNodes.push({
        node_id: nodeId,
        node_name: nodeMap.get(nodeId)?.name || nodeId,
        groups: Array.from(groupSet),
      });
    }
  }

  return {
    assignments,
    overlapNodes,
    totalTargets,
    involvedNodeIds: Array.from(nodeGroupsMap.keys()),
  };
}

export function formatAttachmentsDescriptionBlock(
  uploaded: Array<{ name: string; abs?: string; path: string }>,
): string {
  if (!uploaded || uploaded.length === 0) return '';
  const lines = uploaded.map((u) => `- ${u.name}: ${u.abs || u.path}`);
  return `\n\n附件文件（供 Worker 用 Read/Bash 打开）：\n${lines.join('\n')}`;
}

export function deriveSessionKeyFromActivity(act: Record<string, unknown>): string {
  const intentId = act.intent_id;
  if (intentId !== undefined && intentId !== null && String(intentId).trim() !== '') {
    return `intent:${String(intentId).trim()}`;
  }
  const worker = String(act.worker || '').trim();
  if (worker === 'planner') return 'plan';
  return 'main';
}

export function renderSessionArchiveMarkdown(
  meta: { nodeName: string; taskId: string; taskName?: string },
  activities: ArchivedActivityRecord[],
): string {
  const lines: string[] = [
    `# ARTEX Agent 会话归档 · ${markdownCell(meta.taskName || `Task #${meta.taskId}`)}`,
    '',
    `- **节点**: ${markdownCell(meta.nodeName)}`,
    `- **Task ID**: ${markdownCell(meta.taskId)}`,
    `- **归档条数**: ${activities.length}`,
    '',
    '---',
    '',
  ];
  for (const a of activities) {
    const header = `### [#${a.seq}] ${a.worker || 'agent'} · ${a.kind}${a.tool ? ` (${a.tool})` : ''} · ${a.ts}`;
    lines.push(escapeHtml(header));
    if (a.summary) lines.push('', a.summary.replace(/</g, '&lt;'));
    if (a.detail && a.detail !== a.summary) {
      let width = 3;
      for (const run of a.detail.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
      const fence = '`'.repeat(width);
      lines.push('', fence + 'text', a.detail, fence);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderClusterHtmlReport(input: ClusterReportInput): string {
  const findingRows = input.findings
    .map((f) => {
      const sev = String(f.severity || f.Severity || 'info').toUpperCase();
      const title = escapeHtml(f.title || f.name || '-');
      const cls = escapeHtml(f.vuln_class || f.category || '-');
      const assets = escapeHtml(extractFindingAssetsText(f) || '-');
      const sources = escapeHtml(
        Array.isArray(f._sources)
          ? (f._sources as DedupFindingSource[]).map((s) => s.node_name).join(', ')
          : f._node_name || f.node_name || '-',
      );
      const status = escapeHtml(f.status || '-');
      return `<tr><td><span class="badge sev-${escapeHtml(sev.toLowerCase())}">${escapeHtml(sev)}</span></td><td>${title}</td><td>${cls}</td><td><code>${assets}</code></td><td>${sources}</td><td>${status}</td></tr>`;
    })
    .join('\n');

  const taskRows = input.tasks
    .map(
      (t) =>
        `<tr><td>${escapeHtml(t._node_name || t.node_name || '-')}</td><td><code>${escapeHtml(t.id || '-')}</code></td><td>${escapeHtml(t.status || '-')}</td><td>${escapeHtml(t.description || t.goal || '-')}</td><td>${escapeHtml(t.goals_met ?? 0)}/${escapeHtml(t.goals_total ?? 0)}</td></tr>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>ARTEX 分布式集群渗透汇总报告</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 32px; line-height: 1.5; }
  h1, h2 { color: #f8fafc; }
  .meta { display: flex; flex-wrap: wrap; gap: 16px; margin-bottom: 24px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 12px 16px; min-width: 140px; }
  .card .k { font-size: 12px; color: #94a3b8; }
  .card .v { font-size: 20px; font-weight: 700; margin-top: 4px; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; margin-bottom: 32px; font-size: 13px; background: #1e293b; }
  th, td { border: 1px solid #334155; padding: 8px 10px; text-align: left; }
  th { background: #0f172a; color: #94a3b8; }
  code { font-family: ui-monospace, monospace; font-size: 12px; color: #a5b4fc; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 600; }
  .sev-critical { background: #7f1d1d; color: #fecaca; }
  .sev-high { background: #7c2d12; color: #fed7aa; }
  .sev-medium { background: #78350f; color: #fde68a; }
  .sev-low { background: #0c4a6e; color: #bae6fd; }
  .sev-info { background: #334155; color: #cbd5e1; }
</style>
</head>
<body>
  <h1>ARTEX 分布式集群渗透汇总报告</h1>
  <p>生成时间：${escapeHtml(input.generatedAt)} · 模式：${input.deduplicated ? '跨节点去重' : '原始全量'}</p>
  <div class="meta">
    <div class="card"><div class="k">已同步节点</div><div class="v">${escapeHtml(input.nodesSynced)}</div></div>
    <div class="card"><div class="k">任务总数</div><div class="v">${escapeHtml(input.tasks.length)}</div></div>
    <div class="card"><div class="k">漏洞总数</div><div class="v">${escapeHtml(input.findings.length)}</div></div>
    <div class="card"><div class="k">Critical / High</div><div class="v">${escapeHtml(input.severityCounts.critical ?? 0)} / ${escapeHtml(input.severityCounts.high ?? 0)}</div></div>
  </div>
  <h2>一、漏洞发现汇总</h2>
  <table>
    <thead><tr><th>严重度</th><th>漏洞标题</th><th>类型</th><th>关联资产</th><th>来源节点</th><th>状态</th></tr></thead>
    <tbody>${findingRows || '<tr><td colspan="6">暂无漏洞数据</td></tr>'}</tbody>
  </table>
  <h2>二、集群任务列表</h2>
  <table>
    <thead><tr><th>来源节点</th><th>任务 ID</th><th>状态</th><th>描述 / 目标</th><th>Goals</th></tr></thead>
    <tbody>${taskRows || '<tr><td colspan="5">暂无任务数据</td></tr>'}</tbody>
  </table>
</body>
</html>
`;
}
