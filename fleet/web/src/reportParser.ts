export type ReportSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface ParsedReportFinding {
  index: number;
  id: string;
  severity: ReportSeverity;
  rawSeverity: string;
  title: string;
  preview: string;
  bodyMarkdown: string;
  pocCount: number;
}

export interface ParsedReportAssetStat {
  label: string;
  count: number;
}

export interface ParsedReportSection {
  heading: string;
  markdown: string;
}

export interface ParsedArtexReport {
  isStructured: boolean;
  title: string;
  descriptionExtra: string;
  goal: string;
  generatedAt: string;
  confirmedCount: number | null;
  excludedNote: string;
  assets: ParsedReportAssetStat[];
  summaryExtra: string;
  findings: ParsedReportFinding[];
  severityCounts: Record<ReportSeverity, number>;
  extraSections: ParsedReportSection[];
}

export const SEVERITY_ORDER: ReportSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];

export const SEVERITY_META: Record<
  ReportSeverity,
  {
    label: string;
    badgeCls: string;
    borderAccentCls: string;
    barCls: string;
    pillActiveCls: string;
  }
> = {
  critical: {
    label: 'CRITICAL',
    badgeCls: 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/35',
    borderAccentCls: 'border-l-rose-500',
    barCls: 'bg-rose-500',
    pillActiveCls: 'bg-rose-600 text-white border-rose-600',
  },
  high: {
    label: 'HIGH',
    badgeCls: 'bg-orange-500/15 text-orange-600 dark:text-orange-300 border-orange-500/35',
    borderAccentCls: 'border-l-orange-500',
    barCls: 'bg-orange-500',
    pillActiveCls: 'bg-orange-600 text-white border-orange-600',
  },
  medium: {
    label: 'MEDIUM',
    badgeCls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/35',
    borderAccentCls: 'border-l-amber-500',
    barCls: 'bg-amber-500',
    pillActiveCls: 'bg-amber-500 text-zinc-950 border-amber-500',
  },
  low: {
    label: 'LOW',
    badgeCls: 'bg-sky-500/15 text-sky-600 dark:text-sky-300 border-sky-500/35',
    borderAccentCls: 'border-l-sky-500',
    barCls: 'bg-sky-500',
    pillActiveCls: 'bg-sky-600 text-white border-sky-600',
  },
  info: {
    label: 'INFO',
    badgeCls: 'bg-zinc-500/15 text-zinc-600 dark:text-zinc-300 border-zinc-500/30',
    borderAccentCls: 'border-l-zinc-400',
    barCls: 'bg-zinc-400',
    pillActiveCls: 'bg-zinc-600 text-white border-zinc-600',
  },
};

export function normalizeReportSeverity(raw: string): ReportSeverity {
  const s = raw.trim().toLowerCase();
  if (s === 'critical' || s === '高危' || s === '严重') return s === '高危' ? 'high' : 'critical';
  if (s === 'high') return 'high';
  if (s === 'medium' || s === 'med' || s === '中危') return 'medium';
  if (s === 'low' || s === '低危') return 'low';
  return 'info';
}

function countFencedBlocks(md: string): number {
  let count = 0;
  let inFence = false;
  for (const line of md.split('\n')) {
    if (line.trimStart().startsWith('```')) {
      if (!inFence) count += 1;
      inFence = !inFence;
    }
  }
  return count;
}

function extractBodyPreview(md: string): string {
  let inFence = false;
  for (const rawLine of md.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;
    if (/^\*\*PoC/i.test(trimmed) || trimmed.startsWith('**Detailed report:**') || trimmed.startsWith('**详细报告')) {
      continue;
    }
    const clean = trimmed
      .replace(/^[-*+]\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1');
    if (clean) return clean;
  }
  return '';
}

function parseAssetLine(raw: string): ParsedReportAssetStat[] {
  const out: ParsedReportAssetStat[] = [];
  for (const part of raw.split(/[、,]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const m = /^(.+?)\s+(\d+)$/.exec(trimmed);
    if (m) {
      out.push({ label: m[1].trim(), count: Number(m[2]) });
    }
  }
  return out;
}

/**
 * Parse ARTEX native Chinese/English penetration test Markdown reports cleanly,
 * respecting fenced code blocks so `#` shell comments are never misread as headings.
 */
export function parseArtexReportMarkdown(markdown: string): ParsedArtexReport {
  const normalized = (markdown || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  const h2Sections: Array<{ heading: string; lines: string[] }> = [];
  const headerLines: string[] = [];
  let currentH2: { heading: string; lines: string[] } | null = null;
  let inFence = false;

  for (const line of lines) {
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence;
    }
    if (!inFence && /^##\s+(.+)$/.test(line)) {
      const heading = line.replace(/^##\s+/, '').trim();
      currentH2 = { heading, lines: [] };
      h2Sections.push(currentH2);
    } else if (currentH2) {
      currentH2.lines.push(line);
    } else {
      headerLines.push(line);
    }
  }

  let rawTitle = '';
  const descriptionLines: string[] = [];
  let goal = '';
  let generatedAt = '';
  let headerMode: 'desc' | 'goal' | 'done' = 'desc';

  for (const line of headerLines) {
    const trimmed = line.trim();
    if (!rawTitle && /^#\s+(.+)$/.test(trimmed)) {
      rawTitle = trimmed
        .replace(/^#\s+/, '')
        .replace(/^(?:渗透测试报告|Penetration Test Report)\s*[—–-]*\s*/i, '')
        .trim();
      continue;
    }

    const goalMatch = /^-\s*\*\*(?:任务目标|Task goal)\*\*[：:]\s*(.*)$/i.exec(trimmed);
    if (goalMatch) {
      goal = goalMatch[1]
        .trim()
        .replace(/^(?:-\s*)?\*\*(?:任务目标|Task goal)\*\*[：:]\s*/i, '')
        .trim();
      headerMode = 'goal';
      continue;
    }

    const genMatch = /^-\s*\*\*(?:生成时间|Generated at)\*\*[：:]\s*(.*)$/i.exec(trimmed);
    if (genMatch) {
      generatedAt = genMatch[1].trim();
      headerMode = 'done';
      continue;
    }

    if (!trimmed) continue;

    if (headerMode === 'goal') {
      goal = goal ? `${goal}\n${trimmed}` : trimmed;
    } else if (headerMode === 'desc') {
      descriptionLines.push(trimmed);
    }
  }

  const assets: ParsedReportAssetStat[] = [];
  let confirmedCount: number | null = null;
  let excludedNote = '';
  const summaryExtraLines: string[] = [];
  const findings: ParsedReportFinding[] = [];
  const extraSections: ParsedReportSection[] = [];

  for (const sec of h2Sections) {
    const lowerH = sec.heading.toLowerCase();
    if (lowerH === '摘要' || lowerH === 'summary') {
      for (const line of sec.lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const cntMatch = /^-\s*(?:确认发现|Confirmed findings)[：:]\s*\*\*(\d+)\*\*/i.exec(trimmed);
        if (cntMatch) {
          confirmedCount = Number(cntMatch[1]);
          continue;
        }
        const excMatch = /^-\s*(?:经甄别忽略|Left out after triage).*$/i.exec(trimmed);
        if (excMatch) {
          excludedNote = trimmed.replace(/^-\s*/, '');
          continue;
        }
        const assetMatch = /^-\s*(?:资产|Assets)[：:]\s*(.+)$/i.exec(trimmed);
        if (assetMatch) {
          assets.push(...parseAssetLine(assetMatch[1]));
          continue;
        }
        summaryExtraLines.push(line);
      }
      continue;
    }

    if (lowerH === '发现' || lowerH === 'findings') {
      const findingChunks: Array<{ heading: string; lines: string[] }> = [];
      let curFinding: { heading: string; lines: string[] } | null = null;
      let fInFence = false;
      for (const fline of sec.lines) {
        if (fline.trimStart().startsWith('```')) {
          fInFence = !fInFence;
        }
        if (!fInFence && /^###\s+(.+)$/.test(fline)) {
          curFinding = { heading: fline.replace(/^###\s+/, '').trim(), lines: [] };
          findingChunks.push(curFinding);
        } else if (curFinding) {
          curFinding.lines.push(fline);
        }
      }

      findingChunks.forEach((chunk, idx) => {
        const hMatch = /^(?:(\d+)\.\s*)?\[([A-Za-z\u4e00-\u9fa5_-]+)\]\s*(.+)$/.exec(chunk.heading);
        const index = hMatch?.[1] ? Number(hMatch[1]) : idx + 1;
        const rawSeverity = hMatch?.[2] ? hMatch[2].toUpperCase() : 'INFO';
        const severity = normalizeReportSeverity(rawSeverity);
        const title = hMatch?.[3]?.trim() || chunk.heading;
        const bodyMarkdown = chunk.lines.join('\n').trim();
        findings.push({
          index,
          id: `finding-${index}-${idx}`,
          severity,
          rawSeverity,
          title,
          preview: extractBodyPreview(bodyMarkdown),
          bodyMarkdown,
          pocCount: countFencedBlocks(bodyMarkdown),
        });
      });
      continue;
    }

    const bodyMd = sec.lines.join('\n').trim();
    if (bodyMd) {
      extraSections.push({ heading: sec.heading, markdown: bodyMd });
    }
  }

  const severityCounts: Record<ReportSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const f of findings) {
    severityCounts[f.severity] += 1;
  }

  const isStructured = findings.length > 0 || Boolean(goal || generatedAt || assets.length > 0);
  return {
    isStructured,
    title: rawTitle || '安全评估报告',
    descriptionExtra: descriptionLines.join('\n'),
    goal,
    generatedAt,
    confirmedCount: confirmedCount ?? (findings.length > 0 ? findings.length : null),
    excludedNote,
    assets,
    summaryExtra: summaryExtraLines.join('\n').trim(),
    findings,
    severityCounts,
    extraSections,
  };
}
