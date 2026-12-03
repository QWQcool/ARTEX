import React from 'react';
import {
  Activity,
  AlertTriangle,
  Cpu,
  ExternalLink,
  Network,
  Play,
  RefreshCw,
  Rocket,
  Send,
  Server,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge';
import type { ClusterSummary, JobRecord, NodePublic, TunnelInfo } from '../types';

export type NavTab = 'dashboard' | 'nodes' | 'deploy' | 'dispatch' | 'command' | 'ops' | 'cluster';

interface DashboardPageProps {
  nodes: NodePublic[];
  jobs: JobRecord[];
  tunnels: TunnelInfo[];
  cluster: ClusterSummary | null;
  onNavigate: (tab: NavTab) => void;
  onOpenConsole: (node: NodePublic) => void;
  onPreflightAll: () => void;
  onSyncCluster: () => void;
  onSelectJob: (jobId: string) => void;
}

export const DashboardPage: React.FC<DashboardPageProps> = ({
  nodes,
  jobs,
  tunnels,
  cluster,
  onNavigate,
  onOpenConsole,
  onPreflightAll,
  onSyncCluster,
  onSelectJob,
}) => {
  const runningCount = nodes.filter((n) => n.status === 'running').length;
  const errorCount = nodes.filter((n) => n.status === 'error').length;

  const cards = [
    { label: '服务器总数', value: nodes.length, icon: Server, color: 'text-sky-400' },
    { label: 'ARTEX 运行中', value: runningCount, icon: Activity, color: 'text-emerald-400' },
    { label: '异常节点', value: errorCount, icon: AlertTriangle, color: 'text-rose-400' },
    { label: '待人工审批', value: cluster?.totals.pending_intercepts ?? 0, icon: ShieldCheck, color: 'text-rose-400' },
    { label: '集群任务总数', value: cluster?.totals.tasks ?? 0, icon: Play, color: 'text-indigo-400' },
    { label: '集群漏洞汇总', value: cluster?.totals.findings ?? 0, icon: ShieldAlert, color: 'text-amber-400' },
    {
      label: '30日 Tokens',
      value: (cluster?.totals.total_tokens ?? 0).toLocaleString(),
      icon: Cpu,
      color: 'text-violet-400',
    },
    { label: '活跃 SSH 隧道', value: tunnels.length, icon: Network, color: 'text-cyan-400' },
  ];

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-3">
        {cards.map((c) => {
          const Icon = c.icon;
          return (
            <div
              key={c.label}
              className="bg-slate-900/80 border border-slate-800 rounded-xl p-4 flex flex-col justify-between"
            >
              <div className="flex items-center justify-between text-slate-400 text-xs">
                <span>{c.label}</span>
                <Icon className={`w-4 h-4 ${c.color}`} />
              </div>
              <div className="text-xl font-bold text-slate-100 mt-2">{c.value}</div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => onNavigate('nodes')}
          className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-100 text-sm font-medium rounded-lg border border-slate-700 flex items-center gap-2 transition-colors"
        >
          <Server className="w-4 h-4 text-sky-400" /> 添加 / 导入服务器
        </button>
        <button
          type="button"
          onClick={() => onNavigate('deploy')}
          className="px-4 py-2 bg-violet-600 hover:bg-violet-500 text-white text-sm font-medium rounded-lg flex items-center gap-2 transition-colors"
        >
          <Rocket className="w-4 h-4" /> 批量部署 ARTEX
        </button>
        <button
          type="button"
          onClick={() => onNavigate('dispatch')}
          className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-100 text-sm font-medium rounded-lg border border-slate-700 flex items-center gap-2 transition-colors"
        >
          <Send className="w-4 h-4 text-indigo-400" /> 批量分发任务
        </button>
        <button
          type="button"
          onClick={() => onNavigate('command')}
          className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-100 text-sm font-medium rounded-lg border border-slate-700 flex items-center gap-2 transition-colors"
        >
          <ShieldCheck className="w-4 h-4 text-rose-400" /> 审批收件箱 ({cluster?.totals.pending_intercepts ?? 0})
        </button>
        <button
          type="button"
          onClick={onPreflightAll}
          disabled={nodes.length === 0}
          className="px-4 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-100 text-sm font-medium rounded-lg border border-slate-700 flex items-center gap-2 transition-colors"
        >
          <RefreshCw className="w-4 h-4 text-emerald-400" /> 批量探测
        </button>
        <button
          type="button"
          onClick={onSyncCluster}
          disabled={nodes.length === 0}
          className="px-4 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-100 text-sm font-medium rounded-lg border border-slate-700 flex items-center gap-2 transition-colors"
        >
          <ShieldAlert className="w-4 h-4 text-amber-400" /> 同步全集群数据
        </button>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <div className="xl:col-span-2 bg-slate-900/70 border border-slate-800 rounded-xl p-5">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-slate-200">节点健康网格</h2>
            <button
              type="button"
              onClick={() => onNavigate('nodes')}
              className="text-xs text-violet-400 hover:text-violet-300"
            >
              管理全部节点 →
            </button>
          </div>
          {nodes.length === 0 ? (
            <div className="py-12 text-center text-sm text-slate-400 border border-dashed border-slate-800 rounded-lg">
              还没有纳管服务器，请先到「服务器管理」添加或批量导入。
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {nodes.map((node) => (
                <div
                  key={node.id}
                  className="bg-slate-950/70 border border-slate-800/90 rounded-lg p-3.5 flex flex-col gap-2"
                >
                  <div className="flex items-center justify-between">
                    <div className="min-w-0">
                      <div className="font-medium text-sm text-slate-100 truncate">{node.name}</div>
                      <div className="text-xs text-slate-400 font-mono truncate">
                        {node.ssh_user}@{node.host}:{node.ssh_port}
                      </div>
                    </div>
                    <StatusBadge status={node.status} />
                  </div>
                  <div className="text-xs text-slate-400 flex flex-wrap gap-x-3 gap-y-1">
                    <span>OS: {node.os_info?.id || '-'} / {node.os_info?.arch || '-'}</span>
                    <span>Docker: {node.docker_info?.running ? '就绪' : '未就绪'}</span>
                    <span>版本: {node.artex_version || '-'}</span>
                  </div>
                  {node.last_error && (
                    <div className="text-xs text-rose-400 truncate" title={node.last_error}>
                      错误: {node.last_error}
                    </div>
                  )}
                  <div className="flex items-center justify-between pt-1 border-t border-slate-800/70">
                    <div className="flex gap-1 flex-wrap">
                      {node.tags.slice(0, 3).map((t) => (
                        <span key={t} className="px-1.5 py-0.5 text-[10px] rounded bg-slate-800 text-slate-300">
                          {t}
                        </span>
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={() => onOpenConsole(node)}
                      className="text-xs text-violet-400 hover:text-violet-300 flex items-center gap-1"
                    >
                      <ExternalLink className="w-3.5 h-3.5" /> 打开控制台
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="bg-slate-900/70 border border-slate-800 rounded-xl p-5">
          <h2 className="text-sm font-semibold text-slate-200 mb-4">最近批量任务</h2>
          {jobs.length === 0 ? (
            <div className="py-12 text-center text-sm text-slate-400 border border-dashed border-slate-800 rounded-lg">
              暂无任务记录
            </div>
          ) : (
            <div className="space-y-2.5 max-h-[420px] overflow-y-auto pr-1">
              {jobs.slice(0, 12).map((job) => (
                <button
                  type="button"
                  key={job.id}
                  onClick={() => onSelectJob(job.id)}
                  className="w-full text-left bg-slate-950/70 hover:bg-slate-800/70 border border-slate-800 rounded-lg p-3 transition-colors"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wide text-slate-200">
                      {job.kind}
                    </span>
                    <StatusBadge status={job.status} />
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-xs text-slate-400">
                    <span>
                      成功 {job.succeeded_nodes} / 失败 {job.failed_nodes} / 总计 {job.total_nodes}
                    </span>
                    <span>{new Date(job.created_at).toLocaleTimeString()}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
