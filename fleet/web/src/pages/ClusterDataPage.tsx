import React, { useMemo, useState } from 'react';
import { Download, FileCode2, FileText, Pause, Play, RefreshCw } from 'lucide-react';
import { apiFetch, withTokenQuery } from '../api';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import type { ClusterSummary } from '../types';

interface ClusterDataPageProps {
  cluster: ClusterSummary | null;
  syncing: boolean;
  onSyncCluster: () => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

export const ClusterDataPage: React.FC<ClusterDataPageProps> = ({
  cluster,
  syncing,
  onSyncCluster,
  onRefresh,
  notify,
}) => {
  const [subTab, setSubTab] = useState<'findings' | 'tasks'>('findings');
  const [nodeFilter, setNodeFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');
  const [dedup, setDedup] = useState(true);

  // Task selection for batch pause/resume
  const [selectedTasks, setSelectedTasks] = useState<Record<string, { nodeId: string; taskId: string }>>({});

  // Finding detail modal
  const [detailModal, setDetailModal] = useState<{
    title: string;
    nodeName: string;
    loading: boolean;
    data: Record<string, unknown>;
  } | null>(null);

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
    return (cluster?.tasks || []).filter((t) => {
      if (nodeFilter && String(t._node_id || '') !== nodeFilter) return false;
      return true;
    });
  }, [cluster, nodeFilter]);

  const sev = cluster?.totals.severity || { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const dedupQs = dedup ? '&dedup=1' : '';

  const openFindingDetail = async (f: Record<string, unknown>) => {
    const nodeId = String(f._node_id || '');
    const nodeName = String(f._node_name || '');
    const findingId = String(f.finding_id ?? f.id ?? '');
    const title = String(f.title || f.name || '漏洞详情');

    setDetailModal({ title, nodeName, loading: Boolean(nodeId && findingId), data: f });
    if (!nodeId || !findingId) return;

    try {
      const res = await apiFetch<{ finding: Record<string, unknown> }>(
        `/api/nodes/${encodeURIComponent(nodeId)}/findings/${encodeURIComponent(findingId)}`,
      );
      setDetailModal({ title, nodeName, loading: false, data: { ...f, ...res.finding } });
    } catch {
      setDetailModal((prev) => (prev ? { ...prev, loading: false } : prev));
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

  const selectedCount = Object.keys(selectedTasks).length;

  return (
    <div className="space-y-6">
      {/* Header Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-100">分布式集群数据汇总中心</h2>
          <p className="text-xs text-slate-400">
            聚合所有 ARTEX 节点的任务与漏洞，支持跨节点去重、点击查看 HTTP 证据详情与多格式报告导出。
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={onSyncCluster}
            disabled={syncing}
            className="px-4 py-2 bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white text-sm font-medium rounded-lg flex items-center gap-2"
          >
            <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? '同步中...' : '立即同步全集群数据'}
          </button>
          <a
            href={withTokenQuery(`/api/cluster/export?format=md${dedupQs}`)}
            className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded-lg border border-slate-700 flex items-center gap-1.5"
          >
            <FileText className="w-4 h-4 text-violet-400" /> 导出 Markdown
          </a>
          <a
            href={withTokenQuery(`/api/cluster/export?format=html${dedupQs}`)}
            className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded-lg border border-slate-700 flex items-center gap-1.5"
          >
            <FileCode2 className="w-4 h-4 text-amber-400" /> 导出 HTML
          </a>
          <a
            href={withTokenQuery(`/api/cluster/export?format=json${dedupQs}`)}
            className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded-lg border border-slate-700 flex items-center gap-1.5"
          >
            <Download className="w-4 h-4 text-sky-400" /> JSON
          </a>
          <a
            href={withTokenQuery(`/api/cluster/export?format=csv${dedupQs}`)}
            className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded-lg border border-slate-700 flex items-center gap-1.5"
          >
            <Download className="w-4 h-4 text-emerald-400" /> CSV
          </a>
        </div>
      </div>

      {/* Severity Cards */}
      <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-3.5">
          <div className="text-xs text-slate-400">已同步节点</div>
          <div className="text-xl font-bold text-slate-100 mt-1">{cluster?.totals.nodes_synced ?? 0}</div>
        </div>
        <div className="bg-slate-900/80 border border-rose-500/30 rounded-xl p-3.5">
          <div className="text-xs text-rose-300">Critical</div>
          <div className="text-xl font-bold text-rose-400 mt-1">{sev.critical}</div>
        </div>
        <div className="bg-slate-900/80 border border-orange-500/30 rounded-xl p-3.5">
          <div className="text-xs text-orange-300">High</div>
          <div className="text-xl font-bold text-orange-400 mt-1">{sev.high}</div>
        </div>
        <div className="bg-slate-900/80 border border-amber-500/30 rounded-xl p-3.5">
          <div className="text-xs text-amber-300">Medium</div>
          <div className="text-xl font-bold text-amber-400 mt-1">{sev.medium}</div>
        </div>
        <div className="bg-slate-900/80 border border-sky-500/30 rounded-xl p-3.5">
          <div className="text-xs text-sky-300">Low</div>
          <div className="text-xl font-bold text-sky-400 mt-1">{sev.low}</div>
        </div>
        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-3.5">
          <div className="text-xs text-slate-400">Info</div>
          <div className="text-xl font-bold text-slate-200 mt-1">{sev.info}</div>
        </div>
      </div>

      {/* Node Sync Snapshots */}
      {snapshots.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {snapshots.map((s) => (
            <div
              key={s.node_id}
              className="px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs flex items-center gap-2"
            >
              <span className="text-slate-200 font-medium">{s.node_name}</span>
              {s.sync_error ? (
                <StatusBadge status="error" label="同步失败" />
              ) : (
                <span className="text-slate-400">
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
            className={`px-4 py-2 rounded-lg text-sm font-medium ${
              subTab === 'findings' ? 'bg-violet-600 text-white' : 'bg-slate-900 text-slate-400'
            }`}
          >
            跨节点漏洞汇总 ({findings.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('tasks')}
            className={`px-4 py-2 rounded-lg text-sm font-medium ${
              subTab === 'tasks' ? 'bg-violet-600 text-white' : 'bg-slate-900 text-slate-400'
            }`}
          >
            跨节点任务汇总 ({tasks.length})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {subTab === 'findings' && (
            <label className="flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={dedup}
                onChange={(e) => setDedup(e.target.checked)}
                className="rounded border-slate-700 bg-slate-900"
              />
              跨节点去重 ({cluster?.totals.deduped_findings ?? findings.length})
            </label>
          )}
          <select
            value={nodeFilter}
            onChange={(e) => setNodeFilter(e.target.value)}
            className="px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs text-slate-200"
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
              className="px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs text-slate-200"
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
        <div className="bg-violet-950/40 border border-violet-500/40 rounded-xl px-4 py-2.5 flex items-center justify-between">
          <span className="text-xs text-violet-200 font-medium">已选 {selectedCount} 个跨节点任务</span>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => handleBatchTaskControl('pause')}
              className="px-3 py-1.5 bg-amber-600/20 hover:bg-amber-600/30 text-amber-300 border border-amber-500/30 rounded-lg text-xs flex items-center gap-1"
            >
              <Pause className="w-3.5 h-3.5" /> 批量暂停
            </button>
            <button
              type="button"
              onClick={() => handleBatchTaskControl('resume')}
              className="px-3 py-1.5 bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/30 rounded-lg text-xs flex items-center gap-1"
            >
              <Play className="w-3.5 h-3.5" /> 批量恢复
            </button>
          </div>
        </div>
      )}

      {/* Table */}
      <div className="bg-slate-900/80 border border-slate-800 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          {subTab === 'findings' ? (
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-950 text-xs text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="p-3">来源节点</th>
                  <th className="p-3">严重等级</th>
                  <th className="p-3">漏洞标题 (点击看详情)</th>
                  <th className="p-3">分类 / 状态</th>
                  <th className="p-3">关联目标</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {findings.map((f, idx) => {
                  const s = String(f.severity || f.Severity || 'info').toLowerCase();
                  const assets = Array.isArray(f.assets)
                    ? f.assets
                        .map((a) =>
                          typeof a === 'object' && a
                            ? String((a as Record<string, unknown>).value || (a as Record<string, unknown>).label || '')
                            : String(a),
                        )
                        .filter(Boolean)
                        .join(', ')
                    : String(f.url || f.endpoint || '-');
                  const sources = Array.isArray(f._sources)
                    ? (f._sources as Array<{ node_name: string }>).map((src) => src.node_name)
                    : [String(f._node_name || '-')];
                  return (
                    <tr
                      key={idx}
                      onClick={() => openFindingDetail(f)}
                      className="hover:bg-slate-800/40 cursor-pointer transition-colors"
                    >
                      <td className="p-3">
                        <div className="flex flex-wrap gap-1">
                          {sources.map((name, i) => (
                            <span
                              key={i}
                              className="px-2 py-0.5 text-xs rounded bg-violet-500/15 text-violet-300 border border-violet-500/30"
                            >
                              {name}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="p-3">
                        <StatusBadge status={s} label={s.toUpperCase()} />
                      </td>
                      <td className="p-3 text-slate-100 font-medium">{String(f.title || f.name || '-')}</td>
                      <td className="p-3 text-xs text-slate-400">
                        {String(f.vuln_class || f.category || '-')} · {String(f.status || '-')}
                      </td>
                      <td className="p-3 text-xs font-mono text-slate-300 max-w-xs truncate">{assets || '-'}</td>
                    </tr>
                  );
                })}
                {findings.length === 0 && (
                  <tr>
                    <td colSpan={5} className="p-10 text-center text-xs text-slate-500">
                      暂无漏洞快照，请点击右上角「立即同步全集群数据」。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-950 text-xs text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="p-3 w-10">选择</th>
                  <th className="p-3">来源节点</th>
                  <th className="p-3">任务 ID</th>
                  <th className="p-3">状态</th>
                  <th className="p-3">描述 / 目标</th>
                  <th className="p-3">Goals 进度</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {tasks.map((t, idx) => {
                  const k = taskKey(t);
                  return (
                    <tr key={idx}>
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
                          className="rounded border-slate-700 bg-slate-900"
                        />
                      </td>
                      <td className="p-3 text-xs text-violet-300 font-medium">{String(t._node_name || '-')}</td>
                      <td className="p-3 text-xs font-mono text-slate-400">{String(t.id || '-')}</td>
                      <td className="p-3">
                        <StatusBadge status={String(t.status || 'unknown')} label={String(t.status || 'unknown')} />
                      </td>
                      <td className="p-3 text-slate-100 max-w-md truncate">
                        {String(t.description || t.goal || '-')}
                      </td>
                      <td className="p-3 text-xs text-slate-400">
                        {String(t.goals_met ?? 0)} / {String(t.goals_total ?? 0)}
                      </td>
                    </tr>
                  );
                })}
                {tasks.length === 0 && (
                  <tr>
                    <td colSpan={6} className="p-10 text-center text-xs text-slate-500">
                      暂无任务快照，请点击右上角「立即同步全集群数据」。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Finding Evidence Detail Modal */}
      <Modal
        open={Boolean(detailModal)}
        onClose={() => setDetailModal(null)}
        title={detailModal?.title || '漏洞详情'}
        subtitle={detailModal ? `来源节点: ${detailModal.nodeName}` : ''}
        maxWidth="max-w-4xl"
      >
        {detailModal && (
          <div className="space-y-3 text-xs">
            {detailModal.loading && <div className="text-violet-300">正在向节点拉取完整漏洞证据...</div>}
            <pre className="bg-slate-950 border border-slate-800 rounded-lg p-3.5 font-mono text-slate-200 overflow-auto max-h-[65vh] whitespace-pre-wrap">
              {JSON.stringify(detailModal.data, null, 2)}
            </pre>
          </div>
        )}
      </Modal>
    </div>
  );
};
