import React, { useMemo, useState } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import { withTokenQuery } from '../api';
import { StatusBadge } from '../components/StatusBadge';
import type { ClusterSummary } from '../types';

interface ClusterDataPageProps {
  cluster: ClusterSummary | null;
  syncing: boolean;
  onSyncCluster: () => void;
}

export const ClusterDataPage: React.FC<ClusterDataPageProps> = ({
  cluster,
  syncing,
  onSyncCluster,
}) => {
  const [subTab, setSubTab] = useState<'findings' | 'tasks'>('findings');
  const [nodeFilter, setNodeFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');

  const snapshots = cluster?.snapshots || [];
  const findings = useMemo(() => {
    return (cluster?.findings || []).filter((f) => {
      if (nodeFilter && String(f._node_id || '') !== nodeFilter) return false;
      if (severityFilter && String(f.severity || f.Severity || '').toLowerCase() !== severityFilter) {
        return false;
      }
      return true;
    });
  }, [cluster, nodeFilter, severityFilter]);

  const tasks = useMemo(() => {
    return (cluster?.tasks || []).filter((t) => {
      if (nodeFilter && String(t._node_id || '') !== nodeFilter) return false;
      return true;
    });
  }, [cluster, nodeFilter]);

  const sev = cluster?.totals.severity || { critical: 0, high: 0, medium: 0, low: 0, info: 0 };

  return (
    <div className="space-y-6">
      {/* Header Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-100">分布式集群数据汇总中心</h2>
          <p className="text-xs text-slate-400">
            通过控制面聚合各分布式 ARTEX 节点的扫描任务与漏洞发现，统一查阅和导出。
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
            href={withTokenQuery('/api/cluster/export?format=json')}
            className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm rounded-lg border border-slate-700 flex items-center gap-1.5"
          >
            <Download className="w-4 h-4 text-sky-400" /> 导出 JSON
          </a>
          <a
            href={withTokenQuery('/api/cluster/export?format=csv')}
            className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm rounded-lg border border-slate-700 flex items-center gap-1.5"
          >
            <Download className="w-4 h-4 text-emerald-400" /> 导出 CSV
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

        <div className="flex gap-2">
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

      {/* Table */}
      <div className="bg-slate-900/80 border border-slate-800 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          {subTab === 'findings' ? (
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-950 text-xs text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="p-3">来源节点</th>
                  <th className="p-3">严重等级</th>
                  <th className="p-3">漏洞标题</th>
                  <th className="p-3">分类 / 状态</th>
                  <th className="p-3">关联目标</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {findings.map((f, idx) => {
                  const s = String(f.severity || f.Severity || 'info').toLowerCase();
                  const assets = Array.isArray(f.assets)
                    ? f.assets
                        .map((a) => (typeof a === 'object' && a ? String((a as Record<string, unknown>).value || (a as Record<string, unknown>).label || '') : String(a)))
                        .filter(Boolean)
                        .join(', ')
                    : String(f.url || f.endpoint || '-');
                  return (
                    <tr key={idx}>
                      <td className="p-3 text-xs text-violet-300 font-medium">{String(f._node_name || '-')}</td>
                      <td className="p-3">
                        <StatusBadge status={s} label={s.toUpperCase()} />
                      </td>
                      <td className="p-3 text-slate-100">{String(f.title || f.name || '-')}</td>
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
                  <th className="p-3">来源节点</th>
                  <th className="p-3">任务 ID</th>
                  <th className="p-3">状态</th>
                  <th className="p-3">描述 / 目标</th>
                  <th className="p-3">Goals 进度</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {tasks.map((t, idx) => (
                  <tr key={idx}>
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
                ))}
                {tasks.length === 0 && (
                  <tr>
                    <td colSpan={5} className="p-10 text-center text-xs text-slate-500">
                      暂无任务快照，请点击右上角「立即同步全集群数据」。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
};
