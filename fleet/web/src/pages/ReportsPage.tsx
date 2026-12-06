import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Archive,
  BookOpen,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Code2,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  LayoutList,
  Maximize2,
  Minimize2,
  RefreshCw,
  Search,
} from 'lucide-react';
import { apiFetch, withTokenQuery } from '../api';
import { CopyButton } from '../components/CopyButton';
import { MarkdownContent } from '../components/MarkdownContent';
import { StatusBadge } from '../components/StatusBadge';
import { StructuredReportView } from '../components/StructuredReportView';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS } from '../components/ui';
import { parseArtexReportMarkdown } from '../reportParser';
import type { ClusterReportSummaryItem, NodePublic, TaskReportRecord } from '../types';

type ReportViewMode = 'structured' | 'rendered' | 'raw';

interface ReportsPageProps {
  nodes: NodePublic[];
  onEnterNodeById: (nodeId: string, nextPath?: string) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

function itemKey(item: { node_id: string; task_id: string }): string {
  return `${item.node_id}:${item.task_id}`;
}

export const ReportsPage: React.FC<ReportsPageProps> = ({
  nodes,
  onEnterNodeById,
  notify,
}) => {
  const [items, setItems] = useState<ClusterReportSummaryItem[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [batchFetching, setBatchFetching] = useState(false);

  const [nodeFilter, setNodeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [search, setSearch] = useState('');

  const [checkedKeys, setCheckedKeys] = useState<Record<string, boolean>>({});
  const [selectedKey, setSelectedKey] = useState('');
  const [activeReport, setActiveReport] = useState<TaskReportRecord | null>(null);
  const [loadingReport, setLoadingReport] = useState(false);
  const [reportError, setReportError] = useState('');
  const [viewMode, setViewMode] = useState<ReportViewMode>('structured');
  const [wideFocus, setWideFocus] = useState(false);
  const [expandedMachines, setExpandedMachines] = useState<Record<string, boolean>>({});

  const parsedReport = useMemo(
    () => (activeReport?.markdown ? parseArtexReportMarkdown(activeReport.markdown) : null),
    [activeReport?.markdown],
  );
  const effectiveViewMode: ReportViewMode =
    viewMode === 'structured' && !parsedReport?.isStructured ? 'rendered' : viewMode;

  const loadCatalog = useCallback(async () => {
    setLoadingList(true);
    try {
      const res = await apiFetch<{ items: ClusterReportSummaryItem[] }>('/api/reports');
      setItems(res.items || []);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingList(false);
    }
  }, [notify]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (nodeFilter && item.node_id !== nodeFilter) return false;
      if (statusFilter) {
        const st = item.task_status.toLowerCase();
        if (statusFilter === 'done') {
          if (st !== 'done' && st !== 'completed' && st !== 'success') return false;
        } else if (statusFilter === 'failed') {
          if (st !== 'failed' && st !== 'error' && st !== 'timeout') return false;
        } else if (statusFilter === 'queued') {
          if (st !== 'queued' && st !== 'pending') return false;
        } else if (st !== statusFilter.toLowerCase()) {
          return false;
        }
      }
      if (!q) return true;
      return (
        item.node_name.toLowerCase().includes(q) ||
        item.task_name.toLowerCase().includes(q) ||
        item.task_id.toLowerCase().includes(q)
      );
    });
  }, [items, nodeFilter, statusFilter, search]);

  const groupedByMachine = useMemo(() => {
    const map = new Map<string, { nodeId: string; nodeName: string; items: ClusterReportSummaryItem[] }>();
    for (const item of filteredItems) {
      let grp = map.get(item.node_id);
      if (!grp) {
        grp = { nodeId: item.node_id, nodeName: item.node_name || item.node_id, items: [] };
        map.set(item.node_id, grp);
      }
      grp.items.push(item);
    }
    const orderIdx = new Map<string, number>();
    nodes.forEach((n, idx) => orderIdx.set(n.id, idx));
    return Array.from(map.values()).sort((a, b) => {
      const ra = orderIdx.has(a.nodeId) ? orderIdx.get(a.nodeId)! : 999;
      const rb = orderIdx.has(b.nodeId) ? orderIdx.get(b.nodeId)! : 999;
      return ra - rb;
    });
  }, [filteredItems, nodes]);

  const openReport = useCallback(
    async (item: { node_id: string; task_id: string }, forceRefresh = false) => {
      const key = itemKey(item);
      setSelectedKey(key);
      setLoadingReport(true);
      setReportError('');
      try {
        const qs = forceRefresh ? '?refresh=1' : '';
        const res = await apiFetch<{ report: TaskReportRecord; stale_error?: string }>(
          `/api/nodes/${encodeURIComponent(item.node_id)}/tasks/${encodeURIComponent(item.task_id)}/report${qs}`,
        );
        setActiveReport(res.report);
        if (res.stale_error) {
          notify('error', `拉取最新报告失败（已显示缓存）：${res.stale_error}`);
        }
        setItems((prev) =>
          prev.map((x) =>
            itemKey(x) === key
              ? {
                  ...x,
                  has_report: Boolean(res.report.markdown),
                  fetched_at: res.report.fetched_at,
                  error: res.stale_error || '',
                }
              : x,
          ),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setReportError(msg);
        setActiveReport(null);
      } finally {
        setLoadingReport(false);
      }
    },
    [notify],
  );

  // Auto-open first item when list loads and nothing selected
  useEffect(() => {
    if (!selectedKey && filteredItems.length > 0) {
      void openReport(filteredItems[0], false);
    }
  }, [filteredItems, selectedKey, openReport]);

  const checkedList = useMemo(
    () => filteredItems.filter((i) => checkedKeys[itemKey(i)]),
    [filteredItems, checkedKeys],
  );

  const toggleAllVisible = () => {
    if (checkedList.length === filteredItems.length && filteredItems.length > 0) {
      setCheckedKeys({});
    } else {
      const next: Record<string, boolean> = {};
      for (const it of filteredItems) next[itemKey(it)] = true;
      setCheckedKeys(next);
    }
  };

  const handleBatchFetch = async () => {
    const targets = checkedList.length > 0 ? checkedList : filteredItems;
    if (targets.length === 0) {
      notify('error', '当前列表没有可拉取的任务');
      return;
    }
    setBatchFetching(true);
    try {
      const res = await apiFetch<{
        total: number;
        succeeded: number;
        failed: number;
        items: ClusterReportSummaryItem[];
      }>('/api/reports/batch-fetch', {
        method: 'POST',
        body: JSON.stringify({
          targets: targets.map((t) => ({ node_id: t.node_id, task_id: t.task_id })),
        }),
      });
      setItems(res.items || []);
      notify('success', `报告拉取完成：成功 ${res.succeeded} / ${res.total}（失败 ${res.failed}）`);
      if (selectedKey) {
        const [nid, tid] = selectedKey.split(':');
        if (nid && tid) {
          void openReport({ node_id: nid, task_id: tid }, false);
        }
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBatchFetching(false);
    }
  };

  const exportKeysQs = useMemo(() => {
    if (checkedList.length === 0) return '';
    return `&keys=${encodeURIComponent(checkedList.map((i) => itemKey(i)).join(','))}`;
  }, [checkedList]);

  const hasAnyCached = useMemo(() => items.some((i) => i.has_report), [items]);
  const exportCls = hasAnyCached
    ? `px-3 py-2 text-xs inline-flex items-center gap-1.5 ${BTN_SECONDARY}`
    : 'px-3 py-2 text-xs inline-flex items-center gap-1.5 rounded-lg border border-line bg-muted-bg text-ink-muted pointer-events-none opacity-60';

  const handleDownloadSingleMd = () => {
    if (!activeReport?.markdown) return;
    const blob = new Blob([activeReport.markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeReport.node_name || activeReport.node_id}_task${activeReport.task_id}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4">
      {/* Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-ink">报告中心</h2>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={batchFetching || filteredItems.length === 0}
            onClick={() => void handleBatchFetch()}
            className={`px-3.5 py-2 text-xs inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${batchFetching ? 'animate-spin' : ''}`} />
            {batchFetching
              ? '拉取中...'
              : checkedList.length > 0
                ? `批量拉取已选 (${checkedList.length})`
                : `批量拉取全部 (${filteredItems.length})`}
          </button>
          <a href={withTokenQuery(`/api/reports/export?format=md${exportKeysQs}`)} className={exportCls}>
            <FileText className="w-3.5 h-3.5 text-brand-fg" /> 导出 MD
          </a>
          <a href={withTokenQuery(`/api/reports/export?format=html${exportKeysQs}`)} className={exportCls}>
            <FileCode2 className="w-3.5 h-3.5 text-amber-500" /> 导出 HTML
          </a>
          <a href={withTokenQuery(`/api/reports/export?format=tar${exportKeysQs}`)} className={exportCls}>
            <Archive className="w-3.5 h-3.5 text-emerald-500" /> 打包 .tar
          </a>
        </div>
      </div>

      {/* Filters Bar */}
      <div className="bg-surface border border-line rounded-xl p-3 flex flex-wrap items-center gap-2.5 text-xs">
        <div className="w-44 shrink-0">
          <select
            value={nodeFilter}
            onChange={(e) => setNodeFilter(e.target.value)}
            className={`${SELECT_CLS} h-8 text-xs`}
          >
            <option value="">全部节点</option>
            {nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name}
              </option>
            ))}
          </select>
        </div>
        <div className="w-36 shrink-0">
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className={`${SELECT_CLS} h-8 text-xs`}
          >
            <option value="">全部状态</option>
            <option value="running">运行中</option>
            <option value="done">已完成</option>
            <option value="paused">已暂停</option>
            <option value="stopped">已停止</option>
            <option value="failed">失败 / 超时</option>
            <option value="queued">排队中</option>
          </select>
        </div>
        <div className="relative flex-1 min-w-52">
          <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索任务名称、ID 或节点..."
            className={`${INPUT_CLS} h-8 pl-8 text-xs`}
          />
        </div>
        <button
          type="button"
          onClick={() => setWideFocus((v) => !v)}
          className={`px-3 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
          title={wideFocus ? '显示左侧任务目录' : '收起任务目录以宽屏阅读'}
        >
          {wideFocus ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          {wideFocus ? '显示目录' : '宽屏阅读'}
        </button>
        <button
          type="button"
          disabled={loadingList}
          onClick={() => void loadCatalog()}
          className={`px-3 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingList ? 'animate-spin' : ''}`} /> 刷新目录
        </button>
      </div>

      {/* Split Pane: Collapsible Machine Dropdowns (Default Collapsed) + Expanded Report Viewer */}
      <div className="flex flex-col lg:flex-row gap-3 items-start">
        {/* Left Task Catalog */}
        {!wideFocus && (
        <div className="w-full lg:w-[292px] xl:w-[310px] shrink-0 bg-surface border border-line rounded-xl overflow-hidden">
          <div className="px-3 py-2.5 border-b border-line flex items-center justify-between gap-2 text-xs bg-subtle/40">
            <button
              type="button"
              onClick={toggleAllVisible}
              className="inline-flex items-center gap-1.5 text-ink-secondary hover:text-ink"
            >
              <CheckSquare className="w-3.5 h-3.5 text-brand-fg" />
              {checkedList.length === filteredItems.length && filteredItems.length > 0
                ? '取消全选'
                : `全选 (${filteredItems.length})`}
            </button>
            <div className="flex items-center gap-2 text-[11px]">
              {!nodeFilter && groupedByMachine.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const allOpen = groupedByMachine.every((g) => expandedMachines[g.nodeId]);
                    if (allOpen) {
                      setExpandedMachines({});
                    } else {
                      const next: Record<string, boolean> = {};
                      for (const g of groupedByMachine) next[g.nodeId] = true;
                      setExpandedMachines(next);
                    }
                  }}
                  className="text-brand-fg hover:underline"
                >
                  {groupedByMachine.every((g) => expandedMachines[g.nodeId]) ? '全部收起' : '展开全部'}
                </button>
              )}
              <span className="text-ink-muted tabular-nums">
                已缓存 {items.filter((i) => i.has_report).length}/{items.length}
              </span>
            </div>
          </div>

          <div className="divide-y divide-line max-h-[calc(100vh-15rem)] overflow-y-auto">
            {groupedByMachine.length === 0 ? (
              <div className="py-14 px-4 text-center text-xs text-ink-muted">
                暂无任务数据（请先在总览同步集群或启动任务）
              </div>
            ) : (
              groupedByMachine.map((group) => {
                const allGroupChecked =
                  group.items.length > 0 && group.items.every((it) => Boolean(checkedKeys[itemKey(it)]));
                const forceOpen = Boolean(nodeFilter) || Boolean(search.trim());
                const isOpen = forceOpen || Boolean(expandedMachines[group.nodeId]);
                const runningCnt = group.items.filter(
                  (it) => it.task_status.toLowerCase() === 'running',
                ).length;
                const totalFindings = group.items.reduce((sum, it) => sum + (it.findings_count || 0), 0);
                const containsSelected = group.items.some((it) => itemKey(it) === selectedKey);

                return (
                  <div key={group.nodeId}>
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        if (forceOpen) return;
                        setExpandedMachines((prev) => ({
                          ...prev,
                          [group.nodeId]: !prev[group.nodeId],
                        }));
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          if (!forceOpen) {
                            setExpandedMachines((prev) => ({
                              ...prev,
                              [group.nodeId]: !prev[group.nodeId],
                            }));
                          }
                        }
                      }}
                      className={`px-3 py-2 flex items-center justify-between gap-1.5 text-xs cursor-pointer select-none transition-colors ${
                        containsSelected && !isOpen
                          ? 'bg-brand-soft/45 hover:bg-brand-soft/60'
                          : 'bg-subtle/50 hover:bg-subtle'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <input
                          type="checkbox"
                          checked={allGroupChecked}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => {
                            const nextChecked = e.target.checked;
                            setCheckedKeys((prev) => {
                              const next = { ...prev };
                              for (const it of group.items) {
                                next[itemKey(it)] = nextChecked;
                              }
                              return next;
                            });
                          }}
                          className="shrink-0 cursor-pointer"
                          title={`全选 ${group.nodeName} 的报告`}
                        />
                        {isOpen ? (
                          <ChevronDown className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                        )}
                        <span className="font-semibold text-ink truncate" title={group.nodeName}>
                          {group.nodeName}
                        </span>
                      </div>

                      <div className="flex items-center gap-1 shrink-0 text-[10px] tabular-nums">
                        {runningCnt > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-600 dark:text-sky-300 font-medium">
                            运行 {runningCnt}
                          </span>
                        )}
                        {totalFindings > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-subtle border border-line text-ink-secondary">
                            {totalFindings} 洞
                          </span>
                        )}
                        <span className="px-1.5 py-0.5 rounded bg-surface border border-line font-mono text-ink-muted">
                          {group.items.length}
                        </span>
                      </div>
                    </div>

                    {isOpen && (
                      <div className="divide-y divide-line/60 border-t border-line/60 bg-surface">
                        {group.items.map((item) => {
                          const key = itemKey(item);
                          const selected = key === selectedKey;
                          const checked = Boolean(checkedKeys[key]);
                          return (
                            <div
                              key={key}
                              className={`pl-5 pr-3 py-2.5 flex items-start gap-2 transition-colors cursor-pointer ${
                                selected
                                  ? 'bg-brand-soft/60 border-l-2 border-l-brand'
                                  : 'hover:bg-subtle/60 border-l-2 border-l-transparent'
                              }`}
                              onClick={() => void openReport(item, false)}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) =>
                                  setCheckedKeys((prev) => ({ ...prev, [key]: e.target.checked }))
                                }
                                className="mt-0.5 shrink-0 cursor-pointer"
                              />
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-xs font-semibold text-ink truncate">{item.task_name}</span>
                                  {item.task_status && <StatusBadge status={item.task_status} />}
                                </div>
                                <div className="flex items-center justify-between gap-2 text-[11px] text-ink-muted">
                                  <span className="font-mono text-brand-fg/85 truncate">
                                    {item.node_name} · #{item.task_id}
                                  </span>
                                  <span className="flex items-center gap-1.5 shrink-0 tabular-nums">
                                    <span>{item.findings_count} 漏洞</span>
                                    <span
                                      className={`px-1.5 py-0.5 rounded text-[10px] ${
                                        item.error
                                          ? 'bg-rose-500/15 text-rose-500'
                                          : item.has_report
                                            ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                            : 'bg-subtle text-ink-muted'
                                      }`}
                                    >
                                      {item.error ? '失败' : item.has_report ? '已缓存' : '未拉取'}
                                    </span>
                                  </span>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
        )}

        {/* Right Markdown Viewer */}
        <div className="flex-1 min-w-0 w-full bg-surface border border-line rounded-xl overflow-hidden min-h-[540px] flex flex-col">
          {activeReport ? (
            <>
              <div className="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2.5 bg-subtle/40">
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-ink truncate flex items-center gap-2">
                    <FileText className="w-4 h-4 text-brand-fg shrink-0" />
                    <span className="truncate">{activeReport.task_name}</span>
                  </div>
                  <div className="text-[11px] text-ink-muted mt-0.5 font-mono">
                    {activeReport.node_name} · #{activeReport.task_id} · 漏洞 {activeReport.findings_count} ·{' '}
                    {activeReport.fetched_at ? new Date(activeReport.fetched_at).toLocaleString() : '-'}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <div className="inline-flex rounded-lg bg-surface border border-line p-0.5 text-[11px] mr-1">
                    {parsedReport?.isStructured && (
                      <button
                        type="button"
                        onClick={() => setViewMode('structured')}
                        className={`px-2 py-1 rounded-md inline-flex items-center gap-1 transition-colors ${
                          effectiveViewMode === 'structured'
                            ? 'bg-primary text-primary-ink font-medium'
                            : 'text-ink-secondary hover:text-ink'
                        }`}
                      >
                        <LayoutList className="w-3 h-3" /> 结构化阅读
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setViewMode('rendered')}
                      className={`px-2 py-1 rounded-md inline-flex items-center gap-1 transition-colors ${
                        effectiveViewMode === 'rendered'
                          ? 'bg-primary text-primary-ink font-medium'
                          : 'text-ink-secondary hover:text-ink'
                      }`}
                    >
                      <BookOpen className="w-3 h-3" /> 渲染文档
                    </button>
                    <button
                      type="button"
                      onClick={() => setViewMode('raw')}
                      className={`px-2 py-1 rounded-md inline-flex items-center gap-1 transition-colors ${
                        effectiveViewMode === 'raw'
                          ? 'bg-primary text-primary-ink font-medium'
                          : 'text-ink-secondary hover:text-ink'
                      }`}
                    >
                      <Code2 className="w-3 h-3" /> 原始 MD
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={loadingReport}
                    onClick={() => void openReport(activeReport, true)}
                    className={`px-2.5 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingReport ? 'animate-spin' : ''}`} /> 刷新
                  </button>
                  <CopyButton text={activeReport.markdown} label="复制 MD" />
                  <button
                    type="button"
                    onClick={handleDownloadSingleMd}
                    className={`px-2.5 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  >
                    <Download className="w-3.5 h-3.5" /> 下载 .md
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onEnterNodeById(
                        activeReport.node_id,
                        `/function/tasks/detail/?id=${encodeURIComponent(activeReport.task_id)}&tab=report`,
                      )
                    }
                    className={`px-2.5 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  >
                    <ExternalLink className="w-3.5 h-3.5 text-brand-fg" /> 子面板报告
                  </button>
                </div>
              </div>

              <div className="p-5 sm:p-6 flex-1 max-h-[calc(100vh-14.5rem)] overflow-y-auto">
                {loadingReport && !activeReport.markdown ? (
                  <div className="py-20 text-center text-xs text-ink-muted">正在加载报告...</div>
                ) : activeReport.markdown ? (
                  effectiveViewMode === 'structured' && parsedReport ? (
                    <StructuredReportView parsed={parsedReport} />
                  ) : effectiveViewMode === 'raw' ? (
                    <pre className="p-4 rounded-xl border border-zinc-800 bg-zinc-950 text-zinc-200 font-mono text-xs leading-6 whitespace-pre-wrap break-words">
                      {activeReport.markdown}
                    </pre>
                  ) : (
                    <MarkdownContent content={activeReport.markdown} />
                  )
                ) : (
                  <div className="py-20 text-center text-xs text-ink-muted">暂无报告内容</div>
                )}
              </div>
            </>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center p-10 text-center text-xs text-ink-muted space-y-3">
              <FileText className="w-8 h-8 opacity-40" />
              {loadingReport ? (
                <span>正在拉取原生 ARTEX Markdown 报告...</span>
              ) : reportError ? (
                <div className="space-y-2">
                  <div className="text-rose-500">{reportError}</div>
                  {selectedKey && (
                    <button
                      type="button"
                      onClick={() => {
                        const [nid, tid] = selectedKey.split(':');
                        if (nid && tid) void openReport({ node_id: nid, task_id: tid }, true);
                      }}
                      className={`px-3 py-1.5 ${BTN_SECONDARY}`}
                    >
                      重试
                    </button>
                  )}
                </div>
              ) : (
                <span>选择左侧任务以查看原生 Markdown 报告</span>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
