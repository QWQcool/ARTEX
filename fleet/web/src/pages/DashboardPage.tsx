import React from 'react';
import {
  Activity,
  AlertTriangle,
  Cpu,
  Crosshair,
  ExternalLink,
  FileSpreadsheet,
  Link2,
  MessageSquare,
  Network,
  Play,
  RefreshCw,
  Rocket,
  Send,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_PRIMARY, BTN_SECONDARY } from '../components/ui';
import type { ClusterSummary, FleetUiMode, JobRecord, NavTab, NodePublic, TunnelInfo } from '../types';

export type { NavTab };

interface DashboardPageProps {
  nodes: NodePublic[];
  jobs: JobRecord[];
  tunnels: TunnelInfo[];
  cluster: ClusterSummary | null;
  uiMode?: FleetUiMode;
  onNavigate: (tab: NavTab) => void;
  onEnterNodePanel?: (node: NodePublic, nextPath?: string) => void;
  onOpenConsole: (node: NodePublic) => void;
  onOpenSession: (nodeId: string, taskId?: string) => void;
  onPreflightAll: () => void;
  onSyncCluster: () => void;
  onSelectJob: (jobId: string) => void;
}

export const DashboardPage: React.FC<DashboardPageProps> = ({
  nodes,
  jobs,
  tunnels,
  cluster,
  uiMode = 'simple',
  onNavigate,
  onEnterNodePanel,
  onOpenConsole,
  onOpenSession,
  onPreflightAll,
  onSyncCluster,
  onSelectJob,
}) => {
  const runningCount = nodes.filter((n) => n.status === 'running').length;
  const errorCount = nodes.filter((n) => n.status === 'error').length;
  const hasNodes = nodes.length > 0;
  const sev = cluster?.totals.severity || { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const totalFindings = cluster?.totals.findings ?? 0;

  const cards = [
    { label: '服务器总数', value: nodes.length, icon: Server, color: 'text-ink-muted' },
    { label: 'ARTEX 运行中', value: runningCount, icon: Activity, color: 'text-emerald-500' },
    { label: '异常节点', value: errorCount, icon: AlertTriangle, color: errorCount > 0 ? 'text-rose-500' : 'text-ink-muted' },
    {
      label: '待人工审批',
      value: cluster?.totals.pending_intercepts ?? 0,
      icon: ShieldCheck,
      color: (cluster?.totals.pending_intercepts ?? 0) > 0 ? 'text-rose-500' : 'text-emerald-500',
    },
    { label: '集群任务总数', value: cluster?.totals.tasks ?? 0, icon: Play, color: 'text-brand-fg' },
    { label: '集群漏洞汇总', value: totalFindings, icon: ShieldAlert, color: totalFindings > 0 ? 'text-amber-500' : 'text-ink-muted' },
    {
      label: '30日 Tokens',
      value: (cluster?.totals.total_tokens ?? 0).toLocaleString(),
      icon: Cpu,
      color: 'text-ink-muted',
    },
    { label: '活跃 SSH 隧道', value: tunnels.length, icon: Network, color: tunnels.length > 0 ? 'text-brand-fg' : 'text-ink-muted' },
  ];

  return (
    <div className="space-y-6">
      {/* KPI Cards: clean 4 columns on lg+ */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {cards.map((c) => {
          const Icon = c.icon;
          return (
            <div
              key={c.label}
              className="bg-surface border border-line rounded-xl p-4 flex flex-col justify-between shadow-xs"
            >
              <div className="flex items-center justify-between text-ink-muted text-xs">
                <span>{c.label}</span>
                <Icon className={`w-4 h-4 ${c.color}`} />
              </div>
              <div className="text-2xl font-bold text-ink mt-2 tracking-tight">{c.value}</div>
            </div>
          );
        })}
      </div>

      {!hasNodes && (
        <div className="bg-surface border border-dashed border-line rounded-xl px-5 py-6 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-ink-muted">暂未接入 ARTEX 节点，可直连已有实例或添加 SSH 服务器进行批量部署。</div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => onNavigate('connect')}
              className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_PRIMARY}`}
            >
              <Link2 className="w-3.5 h-3.5" /> 接入 ARTEX
            </button>
            <button
              type="button"
              onClick={() => onNavigate('nodes')}
              className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
            >
              <Server className="w-3.5 h-3.5" /> 添加服务器
            </button>
          </div>
        </div>
      )}

      {/* Quick Actions */}
      {uiMode !== 'pro' ? (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => onNavigate('dispatch')}
            disabled={!hasNodes}
            className={`px-3.5 py-2 text-xs flex items-center gap-1.5 ${hasNodes ? BTN_PRIMARY : BTN_SECONDARY}`}
          >
            <Sparkles className="w-3.5 h-3.5" /> 一键开火
          </button>
          <button
            type="button"
            onClick={() => onNavigate('recon')}
            className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Crosshair className="w-3.5 h-3.5 text-brand-fg" /> 造弹工坊
          </button>
          <button
            type="button"
            onClick={() => onNavigate('sessions')}
            className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <MessageSquare className="w-3.5 h-3.5 text-brand-fg" /> 战果与会话
          </button>
          <button
            type="button"
            onClick={() => onNavigate('reports')}
            className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-brand-fg" /> 报告中心
          </button>
          <button
            type="button"
            onClick={() => onNavigate('connect')}
            className={`px-3 py-2 text-xs flex items-center gap-1.5 ${hasNodes ? BTN_SECONDARY : BTN_PRIMARY}`}
          >
            <Link2 className="w-3.5 h-3.5" /> 接入 ARTEX
          </button>
          <button
            type="button"
            onClick={onSyncCluster}
            disabled={!hasNodes}
            className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Activity className="w-3.5 h-3.5" /> 同步全集群数据
          </button>
          {(cluster?.totals.pending_intercepts ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => onNavigate('command')}
              className="px-3 py-2 text-xs flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300 hover:bg-rose-500/20"
            >
              <ShieldCheck className="w-3.5 h-3.5" /> 待审批 ({cluster?.totals.pending_intercepts ?? 0})
            </button>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => onNavigate('connect')}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${hasNodes ? BTN_SECONDARY : BTN_PRIMARY}`}
          >
            <Link2 className="w-3.5 h-3.5" /> 接入 ARTEX
          </button>
          <button
            type="button"
            onClick={() => onNavigate('nodes')}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Server className="w-3.5 h-3.5" /> 服务器管理
          </button>
          <button
            type="button"
            onClick={() => onNavigate('deploy')}
            disabled={!hasNodes}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${hasNodes ? BTN_PRIMARY : BTN_SECONDARY}`}
          >
            <Rocket className="w-3.5 h-3.5" /> 批量部署 ARTEX
          </button>
          <button
            type="button"
            onClick={() => onNavigate('llm')}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Cpu className="w-3.5 h-3.5 text-brand-fg" /> LLM 模型中心
          </button>
          <button
            type="button"
            onClick={() => onNavigate('templates')}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <ShieldAlert className="w-3.5 h-3.5 text-brand-fg" /> 任务模板库
          </button>
          <button
            type="button"
            onClick={() => onNavigate('dispatch')}
            disabled={!hasNodes}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Send className="w-3.5 h-3.5 text-brand-fg" /> 批量分发任务
          </button>
          <button
            type="button"
            onClick={() => onNavigate('recon')}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Crosshair className="w-3.5 h-3.5 text-brand-fg" /> 造弹工坊
          </button>
          <button
            type="button"
            onClick={() => onNavigate('sessions')}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <MessageSquare className="w-3.5 h-3.5 text-brand-fg" /> 战果与会话
          </button>
          <button
            type="button"
            onClick={() => onNavigate('reports')}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-brand-fg" /> 报告中心
          </button>
          <button
            type="button"
            onClick={() => onNavigate('command')}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" /> 审批收件箱 ({cluster?.totals.pending_intercepts ?? 0})
          </button>
          <button
            type="button"
            onClick={onPreflightAll}
            disabled={!hasNodes}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <RefreshCw className="w-3.5 h-3.5" /> 批量探测
          </button>
          <button
            type="button"
            onClick={onSyncCluster}
            disabled={!hasNodes}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Activity className="w-3.5 h-3.5" /> 同步全集群数据
          </button>
        </div>
      )}

      {/* Severity distribution strip when findings exist */}
      {totalFindings > 0 && (
        <div className="bg-surface border border-line rounded-xl p-4 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-ink">集群漏洞严重度分布 ({totalFindings})</span>
            <div className="flex flex-wrap gap-3 text-ink-muted">
              <span>Critical: {sev.critical}</span>
              <span>High: {sev.high}</span>
              <span>Medium: {sev.medium}</span>
              <span>Low: {sev.low}</span>
              <span>Info: {sev.info}</span>
            </div>
          </div>
          <div className="h-2.5 w-full rounded-full bg-subtle overflow-hidden flex">
            {sev.critical > 0 && (
              <div style={{ width: `${(sev.critical / totalFindings) * 100}%` }} className="bg-rose-600" />
            )}
            {sev.high > 0 && (
              <div style={{ width: `${(sev.high / totalFindings) * 100}%` }} className="bg-orange-500" />
            )}
            {sev.medium > 0 && (
              <div style={{ width: `${(sev.medium / totalFindings) * 100}%` }} className="bg-amber-500" />
            )}
            {sev.low > 0 && (
              <div style={{ width: `${(sev.low / totalFindings) * 100}%` }} className="bg-sky-500" />
            )}
            {sev.info > 0 && (
              <div style={{ width: `${(sev.info / totalFindings) * 100}%` }} className="bg-zinc-400" />
            )}
          </div>
        </div>
      )}

      {/* Grid + Recent Jobs */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <div className="xl:col-span-2 bg-surface border border-line rounded-xl p-5">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-ink">节点健康网格</h2>
            <button
              type="button"
              onClick={() => onNavigate('nodes')}
              className="text-xs text-brand-fg hover:underline"
            >
              管理全部节点 →
            </button>
          </div>
          {!hasNodes ? (
            <div className="py-12 text-center text-sm text-ink-muted border border-dashed border-line rounded-lg">
              还没有纳管服务器，点击上方「添加 / 导入服务器」开始配置。
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {nodes.map((node) => {
                const memTotal = node.os_info?.memTotalMb ?? 0;
                const memFree = node.os_info?.memFreeMb ?? 0;
                const memUsedPct = memTotal > 0 ? Math.max(0, Math.min(100, Math.round(((memTotal - memFree) / memTotal) * 100))) : 0;

                return (
                  <div
                    key={node.id}
                    className="bg-subtle/70 border border-line rounded-lg p-3.5 flex flex-col gap-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-medium text-sm text-ink truncate">{node.name}</div>
                        <div className="text-xs text-ink-muted font-mono truncate">
                          {node.ssh_user}@{node.host}:{node.ssh_port}
                        </div>
                      </div>
                      <StatusBadge status={node.status} />
                    </div>

                    <div className="text-xs text-ink-secondary flex flex-wrap gap-x-3 gap-y-1">
                      <span>OS: {node.os_info?.id || '-'} / {node.os_info?.arch || '-'}</span>
                      <span>Docker: {node.docker_info?.running ? '就绪' : '未就绪'}</span>
                      <span>版本: {node.artex_version || '-'}</span>
                    </div>

                    {memTotal > 0 && (
                      <div className="space-y-1 pt-0.5">
                        <div className="flex justify-between text-[11px] text-ink-muted">
                          <span>内存占用 {memUsedPct}% ({Math.round(memTotal / 1024)}G)</span>
                          <span>磁盘余 {node.os_info?.diskFreeGb ?? '-'}G</span>
                        </div>
                        <div className="h-1.5 w-full bg-muted-bg rounded-full overflow-hidden">
                          <div
                            style={{ width: `${memUsedPct}%` }}
                            className={`h-full ${memUsedPct > 85 ? 'bg-rose-500' : 'bg-brand'}`}
                          />
                        </div>
                      </div>
                    )}

                    {node.last_error && (
                      <div className="text-xs text-rose-500 truncate" title={node.last_error}>
                        错误: {node.last_error}
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-line">
                      <div className="flex gap-1 flex-wrap min-w-0">
                        {node.tags.slice(0, 3).map((t) => (
                          <span key={t} className="px-1.5 py-0.5 text-[10px] rounded bg-muted-bg text-ink-secondary whitespace-nowrap">
                            {t}
                          </span>
                        ))}
                      </div>
                      <div className="flex items-center gap-3 shrink-0 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => onOpenSession(node.id)}
                          className="text-xs text-ink-secondary hover:text-ink hover:underline flex items-center gap-1 whitespace-nowrap"
                        >
                          <MessageSquare className="w-3.5 h-3.5 shrink-0" /> 会话
                        </button>
                        {onEnterNodePanel && (
                          <button
                            type="button"
                            onClick={() => onEnterNodePanel(node)}
                            className="text-xs text-brand-fg hover:underline flex items-center gap-1 font-medium whitespace-nowrap"
                          >
                            <ExternalLink className="w-3.5 h-3.5 shrink-0" /> 进入子面板
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onOpenConsole(node)}
                          className="text-xs text-ink-muted hover:text-ink hover:underline flex items-center gap-1 whitespace-nowrap"
                        >
                          凭据
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="bg-surface border border-line rounded-xl p-5">
          <h2 className="text-sm font-semibold text-ink mb-4">最近批量任务</h2>
          {jobs.length === 0 ? (
            <div className="py-12 text-center text-sm text-ink-muted border border-dashed border-line rounded-lg">
              暂无任务记录
            </div>
          ) : (
            <div className="space-y-2.5 max-h-[440px] overflow-y-auto pr-1">
              {jobs.slice(0, 12).map((job) => (
                <button
                  type="button"
                  key={job.id}
                  onClick={() => onSelectJob(job.id)}
                  className="w-full text-left bg-subtle hover:bg-muted-bg border border-line rounded-lg p-3 transition-colors"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wide text-ink">
                      {job.kind}
                    </span>
                    <StatusBadge status={job.status} />
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-xs text-ink-muted">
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
