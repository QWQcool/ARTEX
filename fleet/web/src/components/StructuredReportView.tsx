import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clock,
  Layers,
  ListTree,
  Search,
  ShieldAlert,
  Target,
  Terminal,
} from 'lucide-react';
import {
  SEVERITY_META,
  SEVERITY_ORDER,
  type ParsedArtexReport,
  type ReportSeverity,
} from '../reportParser';
import { MarkdownContent, renderInline } from './MarkdownContent';

interface StructuredReportViewProps {
  parsed: ParsedArtexReport;
}

export const StructuredReportView: React.FC<StructuredReportViewProps> = ({ parsed }) => {
  const [sevFilter, setSevFilter] = useState<'all' | ReportSeverity>('all');
  const [keyword, setKeyword] = useState('');
  const [showDescExtra, setShowDescExtra] = useState(false);
  const [tocOpen, setTocOpen] = useState(false);
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const init: Record<string, boolean> = {};
    const autoCount = parsed.findings.length <= 8 ? parsed.findings.length : 3;
    parsed.findings.forEach((f, idx) => {
      init[f.id] = idx < autoCount;
    });
    setExpandedMap(init);
    setSevFilter('all');
    setKeyword('');
    setShowDescExtra(false);
    setTocOpen(parsed.findings.length > 6);
  }, [parsed]);

  const filteredFindings = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return parsed.findings.filter((f) => {
      if (sevFilter !== 'all' && f.severity !== sevFilter) return false;
      if (!q) return true;
      return (
        f.title.toLowerCase().includes(q) ||
        f.bodyMarkdown.toLowerCase().includes(q) ||
        String(f.index) === q
      );
    });
  }, [parsed.findings, sevFilter, keyword]);

  const totalFindings = parsed.findings.length;

  const setAllExpanded = (val: boolean) => {
    const next: Record<string, boolean> = {};
    for (const f of filteredFindings) next[f.id] = val;
    setExpandedMap((prev) => ({ ...prev, ...next }));
  };

  const jumpToFinding = (id: string) => {
    setExpandedMap((prev) => ({ ...prev, [id]: true }));
    window.setTimeout(() => {
      document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 30);
  };

  return (
    <div className="space-y-5">
      {/* Executive Summary Card */}
      <div className="rounded-xl border border-line bg-subtle/30 p-4 sm:p-5 space-y-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <h1 className="text-lg sm:text-xl font-bold text-ink leading-snug break-words">
              {parsed.title}
            </h1>
            <div className="flex flex-wrap items-center gap-3 text-xs text-ink-muted">
              {parsed.generatedAt && (
                <span className="inline-flex items-center gap-1 font-mono">
                  <Clock className="w-3.5 h-3.5" />
                  {parsed.generatedAt}
                </span>
              )}
              {parsed.confirmedCount !== null && (
                <span className="inline-flex items-center gap-1 font-medium text-ink">
                  <ShieldAlert className="w-3.5 h-3.5 text-rose-500" />
                  确认发现 <strong className="tabular-nums">{parsed.confirmedCount}</strong> 项
                </span>
              )}
              {parsed.excludedNote && <span className="text-ink-muted">{parsed.excludedNote}</span>}
            </div>
          </div>

          {parsed.descriptionExtra && (
            <button
              type="button"
              onClick={() => setShowDescExtra((v) => !v)}
              className="px-2.5 py-1 rounded-lg border border-line bg-surface hover:bg-subtle text-[11px] text-ink-secondary shrink-0 transition-colors"
            >
              {showDescExtra ? '收起任务背景' : '查看任务背景/附件'}
            </button>
          )}
        </div>

        {showDescExtra && parsed.descriptionExtra && (
          <div className="rounded-lg border border-line bg-surface p-3 text-xs">
            <MarkdownContent content={parsed.descriptionExtra} />
          </div>
        )}

        {parsed.goal && (
          <div className="rounded-lg border border-line bg-surface/90 px-3.5 py-2.5 text-xs text-ink-secondary flex items-start gap-2.5">
            <Target className="w-4 h-4 text-brand-fg shrink-0 mt-0.5" />
            <div className="min-w-0 leading-relaxed whitespace-pre-wrap break-words">
              <span className="font-semibold text-ink">任务目标：</span>
              {renderInline(parsed.goal)}
            </div>
          </div>
        )}

        {/* Severity Distribution Bar + Quick Filter Pills */}
        {totalFindings > 0 && (
          <div className="space-y-2 pt-1">
            <div className="h-2 w-full rounded-full overflow-hidden flex bg-muted-bg/60">
              {SEVERITY_ORDER.map((sev) => {
                const cnt = parsed.severityCounts[sev];
                if (cnt === 0) return null;
                return (
                  <div
                    key={sev}
                    style={{ width: `${(cnt / totalFindings) * 100}%` }}
                    className={`${SEVERITY_META[sev].barCls} transition-all`}
                    title={`${SEVERITY_META[sev].label}: ${cnt}`}
                  />
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <button
                type="button"
                onClick={() => setSevFilter('all')}
                className={`px-2.5 py-1 rounded-md border font-medium transition-colors ${
                  sevFilter === 'all'
                    ? 'bg-primary text-primary-ink border-primary'
                    : 'bg-surface border-line text-ink-secondary hover:bg-subtle'
                }`}
              >
                全部 ({totalFindings})
              </button>
              {SEVERITY_ORDER.map((sev) => {
                const cnt = parsed.severityCounts[sev];
                if (cnt === 0) return null;
                const meta = SEVERITY_META[sev];
                const active = sevFilter === sev;
                return (
                  <button
                    key={sev}
                    type="button"
                    onClick={() => setSevFilter(active ? 'all' : sev)}
                    className={`px-2.5 py-1 rounded-md border font-semibold transition-colors ${
                      active ? meta.pillActiveCls : `${meta.badgeCls} hover:opacity-85`
                    }`}
                  >
                    {meta.label} ({cnt})
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Asset Stats Chips */}
        {parsed.assets.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-line/70 text-[11px]">
            <span className="inline-flex items-center gap-1 text-ink-muted mr-1">
              <Layers className="w-3.5 h-3.5" /> 涉及资产：
            </span>
            {parsed.assets.map((a) => (
              <span
                key={a.label}
                className="px-2 py-0.5 rounded-md bg-surface border border-line text-ink-secondary font-mono"
              >
                {a.label} <strong className="text-ink">{a.count}</strong>
              </span>
            ))}
          </div>
        )}

        {parsed.summaryExtra && (
          <div className="pt-1 border-t border-line/70">
            <MarkdownContent content={parsed.summaryExtra} />
          </div>
        )}
      </div>

      {/* Findings Toolbar & TOC */}
      {totalFindings > 0 && (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="relative flex-1 min-w-48">
              <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="筛选报告内漏洞名称、组件或 PoC..."
                className="w-full h-8 pl-8 pr-3 rounded-lg border border-line bg-surface text-xs text-ink focus:outline-none focus:ring-1 focus:ring-brand"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setTocOpen((v) => !v)}
                className={`px-2.5 h-8 rounded-lg border inline-flex items-center gap-1.5 transition-colors ${
                  tocOpen
                    ? 'bg-brand-soft border-brand/40 text-brand-fg font-medium'
                    : 'bg-surface border-line text-ink-secondary hover:bg-subtle'
                }`}
              >
                <ListTree className="w-3.5 h-3.5" />
                <span>漏洞目录 ({filteredFindings.length})</span>
              </button>
              <button
                type="button"
                onClick={() => setAllExpanded(true)}
                className="px-2.5 h-8 rounded-lg border border-line bg-surface hover:bg-subtle text-ink-secondary transition-colors"
              >
                展开全部
              </button>
              <button
                type="button"
                onClick={() => setAllExpanded(false)}
                className="px-2.5 h-8 rounded-lg border border-line bg-surface hover:bg-subtle text-ink-secondary transition-colors"
              >
                收起全部
              </button>
            </div>
          </div>

          {tocOpen && filteredFindings.length > 0 && (
            <div className="rounded-xl border border-line bg-subtle/40 p-3 grid grid-cols-1 md:grid-cols-2 gap-1.5 max-h-56 overflow-y-auto">
              {filteredFindings.map((f) => {
                const meta = SEVERITY_META[f.severity];
                return (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => jumpToFinding(f.id)}
                    className="text-left px-2.5 py-1.5 rounded-lg hover:bg-surface border border-transparent hover:border-line flex items-center gap-2 text-xs transition-colors min-w-0"
                  >
                    <span className="font-mono text-[11px] text-ink-muted shrink-0">#{f.index}</span>
                    <span className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold shrink-0 ${meta.badgeCls}`}>
                      {f.rawSeverity}
                    </span>
                    <span className="text-ink-secondary truncate">{f.title}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Finding Cards */}
      {filteredFindings.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line py-10 px-4 text-center text-xs text-ink-muted">
          {totalFindings === 0 ? '本次任务未确认发现漏洞' : '当前筛选条件下无匹配漏洞'}
        </div>
      ) : (
        <div className="space-y-3">
          {filteredFindings.map((f) => {
            const meta = SEVERITY_META[f.severity];
            const isOpen = keyword.trim() !== '' || sevFilter !== 'all' ? (expandedMap[f.id] ?? true) : Boolean(expandedMap[f.id]);
            return (
              <div
                key={f.id}
                id={f.id}
                className={`rounded-xl border border-line border-l-4 ${meta.borderAccentCls} bg-surface overflow-hidden transition-shadow hover:shadow-xs`}
              >
                <button
                  type="button"
                  onClick={() => setExpandedMap((prev) => ({ ...prev, [f.id]: !isOpen }))}
                  className="w-full text-left px-4 py-3 hover:bg-subtle/40 flex items-start justify-between gap-3 transition-colors"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-ink-muted">#{f.index}</span>
                      <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold shrink-0 ${meta.badgeCls}`}>
                        {f.rawSeverity}
                      </span>
                      <span className="text-[15px] font-semibold text-ink leading-snug break-words">
                        {f.title}
                      </span>
                    </div>
                    {!isOpen && f.preview && (
                      <div className="text-xs text-ink-muted line-clamp-2 leading-relaxed pl-0.5">
                        {f.preview}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0 pt-0.5">
                    {f.pocCount > 0 && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-subtle border border-line text-[11px] font-mono text-ink-secondary">
                        <Terminal className="w-3 h-3" />
                        PoC ×{f.pocCount}
                      </span>
                    )}
                    {isOpen ? (
                      <ChevronDown className="w-4 h-4 text-ink-muted" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-ink-muted" />
                    )}
                  </div>
                </button>

                {isOpen && f.bodyMarkdown && (
                  <div className="px-4 sm:px-5 pb-4 pt-2 border-t border-line/70 bg-surface">
                    <MarkdownContent content={f.bodyMarkdown} defaultWrapCode={true} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Extra Trailing Sections (e.g., Coverage gaps) */}
      {parsed.extraSections.map((sec, idx) => (
        <div key={idx} className="rounded-xl border border-line bg-surface p-4 sm:p-5 space-y-2">
          <h2 className="text-base font-bold text-ink pl-3 border-l-[3px] border-brand-fg">{sec.heading}</h2>
          <MarkdownContent content={sec.markdown} defaultWrapCode={true} />
        </div>
      ))}
    </div>
  );
};
