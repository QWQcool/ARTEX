import net from 'node:net';
import type { DispatchStrategy, NodePublic, ParsedTarget, ScopeKindMode } from './types.js';

const TWO_LEVEL_TLDS = new Set([
  'co.uk',
  'org.uk',
  'gov.uk',
  'ac.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'co.jp',
  'ne.jp',
  'or.jp',
  'com.au',
  'net.au',
  'com.hk',
  'com.tw',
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

function extractRootDomain(host: string): string {
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return host;
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (TWO_LEVEL_TLDS.has(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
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
