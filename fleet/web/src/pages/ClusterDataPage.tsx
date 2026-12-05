import React, { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Download, ExternalLink, FileCode2, FileText, MessageSquare, Pause, Play, RefreshCw } from 'lucide-react';
import { apiFetch, withTokenQuery } from '../api';
import { CopyButton } from '../components/CopyButton';
import { Drawer } from '../components/Drawer';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_PRIMARY, BTN_SECONDARY } from '../components/ui';
import type { ClusterSummary } from '../types';
import { formatTaskCreatedAt, formatTaskRuntime, taskRuntimeSeconds } from '../taskTime';

type TimeColumn = 'created' | 'runtime';

interface ClusterDataPageProps {
  cluster: ClusterSummary | null;
  syncing: boolean;
  onSyncCluster: () => void;
  onOpenSession?: (nodeId: string, taskId?: string) => void;
  onEnterNodeById?: (nodeId: string, nextPath?: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

function formatAssetsText(f: Record<string, unknown>): string {
  if (Array.isArray(f.assets)) {
    const joined = f.assets
      .map((a) =>
        typeof a === 'object' && a
          ? String((a as Record<string, unknown>).value || (a as Record<string, unknown>).label || '')
          : String(a),
      )
      .filter(Boolean)
      .join(', ');
    if (joined) return joined;
  }
  return String(f.url || f.endpoint || '-');
}

export const ClusterDataPage: React.FC<ClusterDataPageProps> = ({
  cluster,
  syncing,
  onSyncCluster,
  onOpenSession,
  onEnterNodeById,
  onRefresh,
  notify,
}) => {
  const [subTab, setSubTab] = useState<'findings' | 'tasks'>('findings');
  const [nodeFilter, setNodeFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');
  const [dedup, setDedup] = useState(true);
  const [now, setNow] = useState(Date.now);
  const [sort, setSort] = useState<{ column: TimeColumn; ascending: boolean }>({
    column: 'created', ascending: false,
  });
  useEffect(() => {
    if (subTab !== 'tasks') return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [subTab]);

  const [selectedTasks, setSelectedTasks] = useState<Record<string, { nodeId: string; taskId: string }>>({});

  // Finding detail drawer
  const [detailDrawer, setDetailDrawer] = useState<{
    title: string;
    nodeName: string;
    loading: boolean;
    data: Record<string, unknown>;
  } | null>(null);
  const [showRawJson, setShowRawJson] = useState(false);

  const snapshots = cluster?.snapshots || [];
  const rawFindings = dedup && cluster?.deduped_findings ? cluster.deduped_findings : cluster?.findings || [];

  const findings = useMemo(() => {
    return rawFindings.filter((f) => {
      if (nodeFilter) {
        const matchesDirect = String(f._node_id || '') === nodeFilter;
        const matchesSource =
          Array.isArray(f._sources) &&
          (f._sources as Array<{ node_id: string }>).some((s) => s.node_id === nodeFilter);
        if (!matchesDirect && !matchesSource) return false;
      }
      if (severityFilter && String(f.severity || f.Severity || '').toLowerCase() !== severityFilter) {
        return false;
      }
      return true;
    });
  }, [rawFindings, nodeFilter, severityFilter]);

  const tasks = useMemo(() => {
    return (cluster?.tasks || [])
      .filter((task) => !nodeFilter || task._node_id === nodeFilter)
      .map((task) => {
        const created = String(task.task_created_at || task.created_at || '');
        const runtime = taskRuntimeSeconds(task, now);
        const value = sort.column === 'created' ? Date.parse(created) : runtime;
        return { task, created, runtime, value };
      })
      .sort((a, b) => {
        if (!Number.isFinite(a.value)) return Number.isFinite(b.value) ? 1 : 0;
        if (!Number.isFinite(b.value)) return -1;
        return sort.ascending ? a.value - b.value : b.value - a.value;
      });
  }, [cluster, nodeFilter, now, sort]);

  const timeHeader = (column: TimeColumn, label: string) => {
    const active = sort.column === column;
    const direction = sort.ascending ? 'ascending' : 'descending';
    return (
      <th className="p-3 whitespace-nowrap" aria-sort={active ? direction : 'none'}>
        <button type="button" className="hover:text-ink" onClick={() =>
          setSort({ column, ascending: active && !sort.ascending })
        }>
          {label} {active ? (sort.ascending ? '↑' : '↓') : '⇅'}
        </button>
      </th>
    );
  };

  const sev = cluster?.totals.severity || { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const totalFindingsRaw = cluster?.totals.findings ?? 0;
  const hasExportableData = (cluster?.tasks?.length ?? 0) > 0 || (cluster?.findings?.length ?? 0) > 0;
  const dedupQs = dedup ? '&dedup=1' : '';

  const openFindingDetail = async (f: Record<string, unknown>) => {
    const nodeId = String(f._node_id || '');
    const nodeName = String(f._node_name || '');
    const findingId = String(f.finding_id ?? f.id ?? '');
    const title = String(f.title || f.name || '漏洞详情');

    setShowRawJson(false);
    setDetailDrawer({ title, nodeName, loading: Boolean(nodeId && findingId), data: f });
    if (!nodeId || !findingId) return;

    try {
      const res = await apiFetch<{ finding: Record<string, unknown> }>(
        `/api/nodes/${encodeURIComponent(nodeId)}/findings/${encodeURIComponent(findingId)}`,
      );
      setDetailDrawer({ title, nodeName, loading: false, data: { ...f, ...res.finding } });
    } catch {
      setDetailDrawer((prev) => (prev ? { ...prev, loading: false } : prev));
    }
  };

  const taskKey = (t: Record<string, unknown>) => `${String(t._node_id || '')}:${String(t.id || '')}`;

  const handleBatchTaskControl = async (action: 'pause' | 'resume') => {
    const picked = Object.values(selectedTasks);
    if (picked.length === 0) return;

    const byNode = new Map<string, string[]>();
    for (const p of picked) {
      if (!p.nodeId || !p.taskId) continue;
      const arr = byNode.get(p.nodeId) || [];
      arr.push(p.taskId);
      byNode.set(p.nodeId, arr);
    }

    try {
      await apiFetch('/api/jobs/tasks/control', {
        method: 'POST',
        body: JSON.stringify({
          action,
          items: Array.from(byNode.entries()).map(([node_id, task_ids]) => ({ node_id, task_ids })),
        }),
      });
      setSelectedTasks({});
      notify('success', `已对 ${picked.length} 个任务下发 ${action === 'pause' ? '暂停' : '恢复'} 指令`);
      window.setTimeout(() => void onRefresh(), 1500);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const toggleAllTasks = () => {
    if (tasks.length === 0) return;
    if (Object.keys(selectedTasks).length === tasks.length) {
      setSelectedTasks({});
      return;
    }
    const next: Record<string, { nodeId: string; taskId: string }> = {};
    for (const { task: t } of tasks) {
      next[taskKey(t)] = { nodeId: String(t._node_id || ''), taskId: String(t.id || '') };
    }
    setSelectedTasks(next);
  };

  const selectedCount = Object.keys(selectedTasks).length;

  const exportLinkCls = (extra = '') =>
    hasExportableData
      ? `px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY} ${extra}`
      : 'px-3 py-2 text-xs flex items-center gap-1.5 rounded-lg border border-line bg-muted-bg text-ink-muted pointer-events-none opacity-60';

  return (
    <div className="space-y-6">
      {/* Header Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-ink">漏洞与任务中心</h2>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={onSyncCluster}
            disabled={syncing}
            className={`px-4 py-2 text-sm flex items-center gap-2 ${BTN_PRIMARY}`}
          >
            <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? '同步中...' : '立即同步全集群数据'}
          </button>
          <a href={withTokenQuery(`/api/cluster/export?format=md${dedupQs}`)} className={exportLinkCls()}>
            <FileText className="w-4 h-4 text-brand-fg" /> 导出 MD
          </a>
          <a href={withTokenQuery(`/api/cluster/export?format=html${dedupQs}`)} className={exportLinkCls()}>
            <FileCode2 className="w-4 h-4 text-amber-500" /> 导出 HTML
          </a>
          <a href={withTokenQuery(`/api/cluster/export?format=json${dedupQs}`)} className={exportLinkCls()}>
            <Download className="w-4 h-4 text-sky-500" /> 导出 JSON
          </a>
          <a href={withTokenQuery(`/api/cluster/export?format=csv${dedupQs}`)} className={exportLinkCls()}>
            <Download className="w-4 h-4 text-emerald-500" /> 导出 CSV
          </a>
        </div>
      </div>

      {/* Severity Cards */}
      <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
        <div className="bg-surface border border-line rounded-xl p-3.5">
          <div className="text-xs text-ink-muted">已同步节点</div>
          <div className="text-xl font-bold text-ink mt-1">{cluster?.totals.nodes_synced ?? 0}</div>
        </div>
        <div className="bg-surface border border-rose-500/30 rounded-xl p-3.5">
          <div className="text-xs text-rose-600 dark:text-rose-300">Critical</div>
          <div className="text-xl font-bold text-rose-500 mt-1">{sev.critical}</div>
        </div>
        <div className="bg-surface border border-orange-500/30 rounded-xl p-3.5">
          <div className="text-xs text-orange-600 dark:text-orange-300">High</div>
          <div className="text-xl font-bold text-orange-500 mt-1">{sev.high}</div>
        </div>
        <div className="bg-surface border border-amber-500/30 rounded-xl p-3.5">
          <div className="text-xs text-amber-600 dark:text-amber-300">Medium</div>
          <div className="text-xl font-bold text-amber-500 mt-1">{sev.medium}</div>
        </div>
        <div className="bg-surface border border-sky-500/30 rounded-xl p-3.5">
          <div className="text-xs text-sky-600 dark:text-sky-300">Low</div>
          <div className="text-xl font-bold text-sky-500 mt-1">{sev.low}</div>
        </div>
        <div className="bg-surface border border-line rounded-xl p-3.5">
          <div className="text-xs text-ink-muted">Info</div>
          <div className="text-xl font-bold text-ink-secondary mt-1">{sev.info}</div>
        </div>
      </div>

      {totalFindingsRaw > 0 && (
        <div className="h-2 w-full rounded-full bg-subtle overflow-hidden flex">
          {sev.critical > 0 && (
            <div style={{ width: `${(sev.critical / totalFindingsRaw) * 100}%` }} className="bg-rose-600" />
          )}
          {sev.high > 0 && (
            <div style={{ width: `${(sev.high / totalFindingsRaw) * 100}%` }} className="bg-orange-500" />
          )}
          {sev.medium > 0 && (
            <div style={{ width: `${(sev.medium / totalFindingsRaw) * 100}%` }} className="bg-amber-500" />
          )}
          {sev.low > 0 && (
            <div style={{ width: `${(sev.low / totalFindingsRaw) * 100}%` }} className="bg-sky-500" />
          )}
          {sev.info > 0 && (
            <div style={{ width: `${(sev.info / totalFindingsRaw) * 100}%` }} className="bg-zinc-400" />
          )}
        </div>
      )}

      {/* Node Sync Snapshots */}
      {snapshots.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {snapshots.map((s) => (
            <div
              key={s.node_id}
              className="px-3 py-1.5 bg-surface border border-line rounded-lg text-xs flex items-center gap-2"
            >
              <span className="text-ink font-medium">{s.node_name}</span>
              {s.sync_error ? (
                <StatusBadge status="error" label="同步失败" />
              ) : (
                <span className="text-ink-muted">
                  {s.task_count} 任务 / {s.finding_count} 漏洞
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Filter & Sub-tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setSubTab('findings')}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              subTab === 'findings' ? 'bg-brand text-white' : 'bg-surface border border-line text-ink-muted hover:text-ink'
            }`}
          >
            跨节点漏洞汇总 ({findings.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('tasks')}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              subTab === 'tasks' ? 'bg-brand text-white' : 'bg-surface border border-line text-ink-muted hover:text-ink'
            }`}
          >
            跨节点任务汇总 ({tasks.length})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {subTab === 'findings' && (
            <label className="flex items-center gap-1.5 text-xs text-ink-secondary cursor-pointer">
              <input type="checkbox" checked={dedup} onChange={(e) => setDedup(e.target.checked)} />
              跨节点去重 ({cluster?.totals.deduped_findings ?? findings.length})
            </label>
          )}
          <select
            value={nodeFilter}
            onChange={(e) => setNodeFilter(e.target.value)}
            className="h-8 px-3 bg-surface border border-line rounded-lg text-xs text-ink"
          >
            <option value="">全部节点</option>
            {snapshots.map((s) => (
              <option key={s.node_id} value={s.node_id}>
                {s.node_name}
              </option>
            ))}
          </select>
          {subTab === 'findings' && (
            <select
              value={severityFilter}
              onChange={(e) => setSeverityFilter(e.target.value)}
              className="h-8 px-3 bg-surface border border-line rounded-lg text-xs text-ink"
            >
              <option value="">全部等级</option>
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
              <option value="info">Info</option>
            </select>
          )}
        </div>
      </div>

      {/* Batch Task Control Bar */}
      {subTab === 'tasks' && selectedCount > 0 && (
        <div className="bg-brand-soft border border-brand/40 rounded-xl px-4 py-2.5 flex items-center justify-between">
          <span className="text-xs text-brand-fg font-medium">已选 {selectedCount} 个跨节点任务</span>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => handleBatchTaskControl('pause')}
              className="px-3 py-1.5 bg-amber-500/15 hover:bg-amber-500/25 text-amber-700 dark:text-amber-300 border border-amber-500/30 rounded-lg text-xs flex items-center gap-1"
            >
              <Pause className="w-3.5 h-3.5" /> 批量暂停
            </button>
            <button
              type="button"
              onClick={() => handleBatchTaskControl('resume')}
              className="px-3 py-1.5 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 rounded-lg text-xs flex items-center gap-1"
            >
              <Play className="w-3.5 h-3.5" /> 批量恢复
            </button>
          </div>
        </div>
      )}

      {/* Table */}
      <div className="bg-surface border border-line rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          {subTab === 'findings' ? (
            <table className="w-full text-sm text-left">
              <thead className="bg-subtle text-xs text-ink-muted border-b border-line">
                <tr>
                  <th className="p-3 whitespace-nowrap">来源节点</th>
                  <th className="p-3 whitespace-nowrap">严重等级</th>
                  <th className="p-3">漏洞标题 (点击查看详情)</th>
                  <th className="p-3 whitespace-nowrap">分类 / 状态</th>
                  <th className="p-3">关联目标</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {findings.map((f, idx) => {
                  const s = String(f.severity || f.Severity || 'info').toLowerCase();
                  const assets = formatAssetsText(f);
                  const sources = Array.isArray(f._sources)
                    ? (f._sources as Array<{ node_name: string }>).map((src) => src.node_name)
                    : [String(f._node_name || '-')];
                  return (
                    <tr
                      key={idx}
                      onClick={() => openFindingDetail(f)}
                      className="hover:bg-subtle/60 cursor-pointer transition-colors"
                    >
                      <td className="p-3">
                        <div className="flex flex-wrap gap-1">
                          {sources.map((name, i) => (
                            <span
                              key={i}
                              className="px-2 py-0.5 text-xs rounded bg-brand-soft text-brand-fg border border-brand/30"
                            >
                              {name}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="p-3">
                        <StatusBadge status={s} label={s.toUpperCase()} />
                      </td>
                      <td className="p-3 text-ink font-medium">{String(f.title || f.name || '-')}</td>
                      <td className="p-3 text-xs text-ink-muted">
                        {String(f.vuln_class || f.category || '-')} · {String(f.status || '-')}
                      </td>
                      <td className="p-3 text-xs font-mono text-ink-secondary max-w-xs truncate">{assets}</td>
                    </tr>
                  );
                })}
                {findings.length === 0 && (
                  <tr>
                    <td colSpan={5} className="p-10 text-center text-xs text-ink-muted">
                      暂无漏洞快照，点击「立即同步全集群数据」刷新。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full text-sm text-left">
              <thead className="bg-subtle text-xs text-ink-muted border-b border-line">
                <tr>
                  <th className="p-3 w-14 whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={tasks.length > 0 && selectedCount === tasks.length}
                        onChange={toggleAllTasks}
                        disabled={tasks.length === 0}
                      />
                      <span>选择</span>
                    </div>
                  </th>
                  <th className="p-3 whitespace-nowrap">来源节点</th>
                  <th className="p-3 whitespace-nowrap">任务 ID</th>
                  <th className="p-3 whitespace-nowrap">状态</th>
                  {timeHeader('created', '创建时间')}
                  {timeHeader('runtime', '运行时长')}
                  <th className="p-3">描述 / 目标</th>
                  <th className="p-3 whitespace-nowrap">Goals 进度</th>
                  <th className="p-3 whitespace-nowrap">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {tasks.map(({ task: t, created, runtime }) => {
                  const k = taskKey(t);
                  return (
                    <tr key={k} className="hover:bg-subtle/50 transition-colors">
                      <td className="p-3">
                        <input
                          type="checkbox"
                          checked={Boolean(selectedTasks[k])}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setSelectedTasks((prev) => {
                              const next = { ...prev };
                              if (checked) {
                                next[k] = { nodeId: String(t._node_id || ''), taskId: String(t.id || '') };
                              } else {
                                delete next[k];
                              }
                              return next;
                            });
                          }}
                        />
                      </td>
                      <td className="p-3 text-xs text-brand-fg font-medium">{String(t._node_name || '-')}</td>
                      <td className="p-3 text-xs font-mono text-ink-muted">{String(t.id || '-')}</td>
                      <td className="p-3">
                        <StatusBadge status={String(t.status || 'unknown')} label={String(t.status || 'unknown')} />
                      </td>
                      <td className="p-3 text-xs tabular-nums whitespace-nowrap" title={created}>{formatTaskCreatedAt(created)}</td>
                      <td className="p-3 text-xs tabular-nums whitespace-nowrap">{formatTaskRuntime(runtime)}</td>
                      <td className="p-3 text-ink max-w-md truncate">{String(t.description || t.goal || '-')}</td>
                      <td className="p-3 text-xs text-ink-muted tabular-nums">
                        {String(t.goals_met ?? 0)} / {String(t.goals_total ?? 0)}
                      </td>
                      <td className="p-3 whitespace-nowrap">
                        <div className="inline-flex items-center gap-2.5">
                          {onOpenSession && (
                            <button
                              type="button"
                              onClick={() => onOpenSession(String(t._node_id || ''), String(t.id || ''))}
                              className="text-xs text-brand-fg hover:underline inline-flex items-center gap-1"
                            >
                              <MessageSquare className="w-3.5 h-3.5" /> 会话
                            </button>
                          )}
                          {onEnterNodeById && (
                            <button
                              type="button"
                              onClick={() =>
                                onEnterNodeById(
                                  String(t._node_id || ''),
                                  t.id ? `/function/tasks/detail/?id=${encodeURIComponent(String(t.id))}` : '/function/tasks/',
                                )
                              }
                              className="text-xs text-ink-secondary hover:text-ink hover:underline inline-flex items-center gap-1"
                            >
                              <ExternalLink className="w-3.5 h-3.5" /> 子面板
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {tasks.length === 0 && (
                  <tr>
                    <td colSpan={9} className="p-10 text-center text-xs text-ink-muted">
                      暂无任务快照，点击「立即同步全集群数据」刷新。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Finding Evidence Detail Drawer */}
      <Drawer
        open={Boolean(detailDrawer)}
        onClose={() => setDetailDrawer(null)}
        title={detailDrawer?.title || '漏洞详情'}
        subtitle={detailDrawer ? `来源节点: ${detailDrawer.nodeName}` : ''}
        maxWidth="max-w-3xl"
        headerExtra={
          detailDrawer ? (
            <CopyButton text={JSON.stringify(detailDrawer.data, null, 2)} label="复制 JSON" />
          ) : undefined
        }
      >
        {detailDrawer && (
          <div className="space-y-4 text-sm">
            {detailDrawer.loading && <div className="text-xs text-brand-fg">正在向节点拉取完整漏洞证据...</div>}

            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
              <div className="bg-subtle border border-line rounded-lg p-3">
                <div className="text-ink-muted">严重等级</div>
                <div className="mt-1">
                  <StatusBadge
                    status={String(detailDrawer.data.severity || detailDrawer.data.Severity || 'info')}
                    label={String(detailDrawer.data.severity || detailDrawer.data.Severity || 'info').toUpperCase()}
                  />
                </div>
              </div>
              <div className="bg-subtle border border-line rounded-lg p-3">
                <div className="text-ink-muted">漏洞分类</div>
                <div className="mt-1 font-medium text-ink">
                  {String(detailDrawer.data.vuln_class || detailDrawer.data.category || '-')}
                </div>
              </div>
              <div className="bg-subtle border border-line rounded-lg p-3">
                <div className="text-ink-muted">当前状态</div>
                <div className="mt-1 font-medium text-ink">{String(detailDrawer.data.status || '-')}</div>
              </div>
              <div className="bg-subtle border border-line rounded-lg p-3">
                <div className="text-ink-muted">Finding ID</div>
                <div className="mt-1 font-mono text-ink">
                  {String(detailDrawer.data.finding_id ?? detailDrawer.data.id ?? '-')}
                </div>
              </div>
            </div>

            <div className="bg-subtle border border-line rounded-lg p-3.5 space-y-1 text-xs">
              <div className="text-ink-muted">关联目标与资产</div>
              <div className="font-mono text-ink break-all">{formatAssetsText(detailDrawer.data)}</div>
            </div>

            {['description', 'summary', 'evidence', 'impact', 'remediation'].map((key) => {
              const val = detailDrawer.data[key];
              if (!val) return null;
              const text = typeof val === 'string' ? val : JSON.stringify(val, null, 2);
              return (
                <div key={key} className="bg-subtle border border-line rounded-lg p-3.5 space-y-1.5">
                  <div className="text-xs font-semibold uppercase tracking-wide text-ink-muted">{key}</div>
                  <pre className="text-xs text-ink-secondary whitespace-pre-wrap font-sans leading-relaxed">
                    {text}
                  </pre>
                </div>
              );
            })}

            <div className="border border-line rounded-lg overflow-hidden">
              <button
                type="button"
                onClick={() => setShowRawJson((prev) => !prev)}
                className="w-full px-3.5 py-2.5 bg-subtle text-xs font-medium text-ink flex items-center justify-between"
              >
                <span>完整原始 JSON 数据</span>
                {showRawJson ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
              </button>
              {showRawJson && (
                <pre className="bg-terminal text-terminal-ink p-3.5 text-xs font-mono overflow-auto max-h-[45vh] whitespace-pre-wrap">
                  {JSON.stringify(detailDrawer.data, null, 2)}
                </pre>
              )}
            </div>
          </div>
        )}
      </Drawer>
    </div>
  );
};
