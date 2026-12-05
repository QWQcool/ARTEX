import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Boxes,
  ListChecks,
  RefreshCw,
  ScrollText,
  Search,
  Terminal,
  Trash2,
} from 'lucide-react';
import { apiFetch } from '../api';
import { ConfirmModal } from '../components/ConfirmModal';
import { CopyButton } from '../components/CopyButton';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS } from '../components/ui';
import type { FleetLogCategory, FleetLogLevel, FleetLogRecord, JobRecord, NodePublic } from '../types';

interface LogsPageProps {
  nodes: NodePublic[];
  jobs: JobRecord[];
  onRefreshJobs: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type LogSubTab = 'events' | 'jobs' | 'containers';

const CATEGORY_LABELS: Record<FleetLogCategory, string> = {
  file_watch: '附件调度',
  dispatch: '批量分发',
  template: '模板库',
  llm: 'LLM 模型',
  sub2api: 'Sub2API',
  session: 'Agent 会话',
  sync: '巡检同步',
  node: '节点管理',
  recon: '造弹工坊',
  system: '系统设置',
};

const LEVEL_BADGE_CLS: Record<FleetLogLevel, string> = {
  info: 'bg-sky-500/10 text-sky-600 dark:text-sky-300 border-sky-500/30',
  warn: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
  error: 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/30',
};

export const LogsPage: React.FC<LogsPageProps> = ({ nodes, jobs, onRefreshJobs, notify }) => {
  const [subTab, setSubTab] = useState<LogSubTab>('events');

  // Tab 1: Fleet Operation & Scheduler Events
  const [events, setEvents] = useState<FleetLogRecord[]>([]);
  const [eventsTotal, setEventsTotal] = useState(0);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [levelFilter, setLevelFilter] = useState('');
  const [catFilter, setCatFilter] = useState('');
  const [nodeFilter, setNodeFilter] = useState('');
  const [keyword, setKeyword] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  // Tab 2: Batch Jobs
  const [jobList, setJobList] = useState<JobRecord[]>(jobs);
  const [selectedJobId, setSelectedJobId] = useState<string>(() => jobs[0]?.id || '');
  const [selectedJobDetail, setSelectedJobDetail] = useState<JobRecord | null>(null);
  const [selectedJobNodeId, setSelectedJobNodeId] = useState('');
  const [loadingJob, setLoadingJob] = useState(false);

  // Tab 3: Container Logs
  const [containerNodeId, setContainerNodeId] = useState<string>(() => {
    const sshNode = nodes.find((n) => n.has_ssh_password || n.has_ssh_private_key);
    return sshNode?.id || nodes[0]?.id || '';
  });
  const [serviceName, setServiceName] = useState('');
  const [tailLines, setTailLines] = useState(200);
  const [containerLogText, setContainerLogText] = useState('');
  const [containerFilter, setContainerFilter] = useState('');
  const [loadingContainer, setLoadingContainer] = useState(false);
  const [containerError, setContainerError] = useState('');

  const loadEvents = useCallback(async () => {
    setLoadingEvents(true);
    try {
      const qs = new URLSearchParams();
      if (levelFilter) qs.set('level', levelFilter);
      if (catFilter) qs.set('category', catFilter);
      if (nodeFilter) qs.set('node_id', nodeFilter);
      if (keyword.trim()) qs.set('q', keyword.trim());
      qs.set('limit', '150');
      const res = await apiFetch<{ events: FleetLogRecord[]; total: number }>(`/api/logs/events?${qs.toString()}`);
      setEvents(res.events || []);
      setEventsTotal(res.total || 0);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingEvents(false);
    }
  }, [levelFilter, catFilter, nodeFilter, keyword, notify]);

  useEffect(() => {
    if (subTab !== 'events') return;
    void loadEvents();
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      void loadEvents();
    }, 10_000);
    return () => window.clearInterval(id);
  }, [subTab, autoRefresh, loadEvents]);

  const handleClearEvents = async () => {
    setClearing(true);
    try {
      const res = await apiFetch<{ cleared: number }>('/api/logs/events', { method: 'DELETE' });
      notify('success', `已清空 ${res.cleared} 条总控日志`);
      setClearConfirmOpen(false);
      await loadEvents();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setClearing(false);
    }
  };

  // Sync recent jobs
  const loadJobsList = useCallback(async () => {
    try {
      const res = await apiFetch<{ jobs: JobRecord[] }>('/api/jobs?limit=50');
      setJobList(res.jobs || []);
      if (!selectedJobId && res.jobs?.[0]?.id) {
        setSelectedJobId(res.jobs[0].id);
      }
      await onRefreshJobs();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  }, [selectedJobId, onRefreshJobs, notify]);

  const loadJobDetail = useCallback(async (jobId: string) => {
    if (!jobId) {
      setSelectedJobDetail(null);
      return;
    }
    setLoadingJob(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>(`/api/jobs/${encodeURIComponent(jobId)}`);
      setSelectedJobDetail(res.job);
      setSelectedJobNodeId((prev) =>
        res.job.nodes?.some((n) => n.node_id === prev) ? prev : res.job.nodes?.[0]?.node_id || '',
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingJob(false);
    }
  }, [notify]);

  useEffect(() => {
    setJobList(jobs);
  }, [jobs]);

  useEffect(() => {
    if (subTab === 'jobs' && selectedJobId) {
      void loadJobDetail(selectedJobId);
    }
  }, [subTab, selectedJobId, loadJobDetail]);

  const selectedNodeObj = useMemo(
    () => nodes.find((n) => n.id === containerNodeId) ?? null,
    [nodes, containerNodeId],
  );

  const hasSshCreds = Boolean(
    selectedNodeObj && (selectedNodeObj.has_ssh_password || selectedNodeObj.has_ssh_private_key),
  );

  const handlePullContainerLogs = async () => {
    if (!containerNodeId) return;
    setLoadingContainer(true);
    setContainerError('');
    try {
      const qs = new URLSearchParams({ tail: String(tailLines) });
      if (serviceName.trim()) qs.set('service', serviceName.trim());
      const res = await apiFetch<{ logs: string }>(
        `/api/nodes/${encodeURIComponent(containerNodeId)}/logs?${qs.toString()}`,
      );
      setContainerLogText(res.logs || '（返回日志为空）');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setContainerError(msg);
      notify('error', msg);
    } finally {
      setLoadingContainer(false);
    }
  };

  const filteredContainerLines = useMemo(() => {
    if (!containerLogText) return '';
    const q = containerFilter.trim().toLowerCase();
    if (!q) return containerLogText;
    const matched = containerLogText
      .split('\n')
      .filter((line) => line.toLowerCase().includes(q));
    return matched.length > 0 ? matched.join('\n') : `（无匹配 "${containerFilter.trim()}" 的日志行）`;
  }, [containerLogText, containerFilter]);

  const activeJobNode = useMemo(
    () =>
      selectedJobDetail?.nodes?.find((n) => n.node_id === selectedJobNodeId) ||
      selectedJobDetail?.nodes?.[0] ||
      null,
    [selectedJobDetail, selectedJobNodeId],
  );

  return (
    <div className="space-y-5">
      {/* Header + 3 subtabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <h2 className="text-base font-semibold text-ink">集群日志中心</h2>
          <div className="inline-flex rounded-lg bg-surface border border-line p-1 text-xs">
            <button
              type="button"
              onClick={() => setSubTab('events')}
              className={`px-3 py-1 rounded-md inline-flex items-center gap-1.5 transition-colors ${
                subTab === 'events' ? 'bg-primary text-primary-ink font-medium' : 'text-ink-secondary hover:text-ink'
              }`}
            >
              <ScrollText className="w-3.5 h-3.5" />
              操作与调度日志
            </button>
            <button
              type="button"
              onClick={() => setSubTab('jobs')}
              className={`px-3 py-1 rounded-md inline-flex items-center gap-1.5 transition-colors ${
                subTab === 'jobs' ? 'bg-primary text-primary-ink font-medium' : 'text-ink-secondary hover:text-ink'
              }`}
            >
              <ListChecks className="w-3.5 h-3.5" />
              批量作业日志
            </button>
            <button
              type="button"
              onClick={() => setSubTab('containers')}
              className={`px-3 py-1 rounded-md inline-flex items-center gap-1.5 transition-colors ${
                subTab === 'containers'
                  ? 'bg-primary text-primary-ink font-medium'
                  : 'text-ink-secondary hover:text-ink'
              }`}
            >
              <Boxes className="w-3.5 h-3.5" />
              节点容器日志
            </button>
          </div>
        </div>
      </div>

      {/* SubTab 1: Fleet Operation & Scheduler Logs */}
      {subTab === 'events' && (
        <div className="bg-surface border border-line rounded-xl p-4 space-y-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
              <div className="relative w-56">
                <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void loadEvents();
                  }}
                  placeholder="搜索标题、详情或节点名..."
                  className={`${INPUT_CLS} pl-8 h-8 text-xs`}
                />
              </div>

              <select
                value={levelFilter}
                onChange={(e) => setLevelFilter(e.target.value)}
                className={`${SELECT_CLS} max-w-28 h-8 text-xs`}
              >
                <option value="">全部级别</option>
                <option value="info">INFO</option>
                <option value="warn">WARN</option>
                <option value="error">ERROR</option>
              </select>

              <select
                value={catFilter}
                onChange={(e) => setCatFilter(e.target.value)}
                className={`${SELECT_CLS} max-w-36 h-8 text-xs`}
              >
                <option value="">全部分类</option>
                {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>

              <select
                value={nodeFilter}
                onChange={(e) => setNodeFilter(e.target.value)}
                className={`${SELECT_CLS} max-w-44 h-8 text-xs`}
              >
                <option value="">全部节点</option>
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoRefresh}
                  onChange={(e) => setAutoRefresh(e.target.checked)}
                />
                <span>10s 自动刷新</span>
              </label>

              <button
                type="button"
                disabled={loadingEvents}
                onClick={() => void loadEvents()}
                className={`px-3 h-8 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingEvents ? 'animate-spin' : ''}`} />
                刷新
              </button>

              <button
                type="button"
                disabled={eventsTotal === 0}
                onClick={() => setClearConfirmOpen(true)}
                className="px-3 h-8 rounded-lg border border-rose-500/30 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 disabled:opacity-40 inline-flex items-center gap-1.5"
              >
                <Trash2 className="w-3.5 h-3.5" />
                清空 ({eventsTotal})
              </button>
            </div>
          </div>

          {events.length === 0 ? (
            <div className="py-12 text-center text-ink-muted border border-dashed border-line rounded-lg">
              暂无匹配的总控调度或操作事件（后台补发、批量分发、模板变更、节点操作、配置修改等会自动记录在此）。
            </div>
          ) : (
            <div className="divide-y divide-line border border-line rounded-lg overflow-hidden">
              {events.map((ev) => (
                <div key={ev.id} className="px-3.5 py-2.5 hover:bg-subtle/40 transition-colors space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span
                        className={`px-1.5 py-0.5 rounded border text-[10px] font-mono uppercase ${LEVEL_BADGE_CLS[ev.level]}`}
                      >
                        {ev.level}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-subtle border border-line text-[11px] text-ink-secondary">
                        {CATEGORY_LABELS[ev.category] || ev.category}
                      </span>
                      {ev.node_name && (
                        <span className="px-1.5 py-0.5 rounded bg-brand-soft text-brand-fg font-medium text-[11px]">
                          {ev.node_name}
                        </span>
                      )}
                      <span className="font-medium text-ink">{ev.title}</span>
                    </div>
                    <span className="text-[11px] font-mono text-ink-muted shrink-0">
                      {new Date(ev.ts).toLocaleString('zh-CN', { hour12: false })}
                    </span>
                  </div>
                  {ev.detail && (
                    <div className="text-[11px] font-mono text-ink-muted whitespace-pre-wrap break-all pl-1">
                      {ev.detail}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* SubTab 2: Batch Jobs Execution Logs */}
      {subTab === 'jobs' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start text-xs">
          <div className="lg:col-span-4 bg-surface border border-line rounded-xl overflow-hidden">
            <div className="px-4 py-2.5 border-b border-line flex items-center justify-between">
              <span className="font-semibold text-ink">近期批量作业 ({jobList.length})</span>
              <button
                type="button"
                onClick={() => void loadJobsList()}
                className="text-ink-secondary hover:text-ink inline-flex items-center gap-1"
              >
                <RefreshCw className="w-3 h-3" /> 刷新
              </button>
            </div>
            <div className="divide-y divide-line max-h-[65vh] overflow-y-auto">
              {jobList.length === 0 ? (
                <div className="py-10 text-center text-ink-muted">暂无历史批量作业记录</div>
              ) : (
                jobList.map((j) => {
                  const active = selectedJobId === j.id;
                  return (
                    <button
                      key={j.id}
                      type="button"
                      onClick={() => setSelectedJobId(j.id)}
                      className={`w-full text-left px-3.5 py-2.5 transition-colors ${
                        active ? 'bg-brand-soft/60' : 'hover:bg-subtle/60'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-ink">{j.kind}</span>
                        <StatusBadge status={j.status} />
                      </div>
                      <div className="flex items-center justify-between gap-2 mt-1 text-[11px] text-ink-muted">
                        <span>
                          成功 {j.succeeded_nodes}/{j.total_nodes}
                          {j.failed_nodes > 0 ? ` · 失败 ${j.failed_nodes}` : ''}
                        </span>
                        <span className="font-mono">{j.created_at.slice(5, 19).replace('T', ' ')}</span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          <div className="lg:col-span-8 bg-surface border border-line rounded-xl p-4 space-y-3 min-h-[420px]">
            {loadingJob ? (
              <div className="py-16 text-center text-ink-muted">正在加载作业日志...</div>
            ) : !selectedJobDetail ? (
              <div className="py-16 text-center text-ink-muted">请在左侧选择一条批量作业查看详细日志</div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-line">
                  <div className="flex items-center gap-2">
                    <Terminal className="w-4 h-4 text-brand-fg" />
                    <span className="font-mono font-semibold text-sm text-ink">{selectedJobDetail.kind}</span>
                    <StatusBadge status={selectedJobDetail.status} />
                  </div>
                  <button
                    type="button"
                    onClick={() => void loadJobDetail(selectedJobDetail.id)}
                    className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  >
                    <RefreshCw className="w-3 h-3" /> 刷新作业详情
                  </button>
                </div>

                {selectedJobDetail.nodes && selectedJobDetail.nodes.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {selectedJobDetail.nodes.map((n) => (
                      <button
                        key={n.node_id}
                        type="button"
                        onClick={() => setSelectedJobNodeId(n.node_id)}
                        className={`px-2.5 py-1 rounded-md border text-[11px] inline-flex items-center gap-1.5 ${
                          activeJobNode?.node_id === n.node_id
                            ? 'bg-primary text-primary-ink border-primary'
                            : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                        }`}
                      >
                        <span>{n.node_name}</span>
                        <span className="opacity-75 font-mono">({n.status})</span>
                      </button>
                    ))}
                  </div>
                )}

                {activeJobNode && (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap gap-1.5">
                        {activeJobNode.steps.map((s) => (
                          <span
                            key={s.key}
                            className={`px-2 py-0.5 rounded text-[11px] border ${
                              s.status === 'success'
                                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                                : s.status === 'failed'
                                  ? 'bg-rose-500/10 border-rose-500/30 text-rose-600 dark:text-rose-300'
                                  : 'bg-subtle border-line text-ink-muted'
                            }`}
                          >
                            {s.label}: {s.detail || s.status}
                          </span>
                        ))}
                      </div>
                      {activeJobNode.log_text && <CopyButton text={activeJobNode.log_text} />}
                    </div>

                    {activeJobNode.error && (
                      <div className="px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-600 dark:text-rose-300 font-mono">
                        {activeJobNode.error}
                      </div>
                    )}

                    <pre className="p-3.5 rounded-lg bg-zinc-950 text-zinc-100 font-mono text-[11px] leading-relaxed overflow-auto max-h-[48vh] whitespace-pre-wrap break-all">
                      {activeJobNode.log_text || '（该节点暂无终端输出）'}
                    </pre>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* SubTab 3: Container Logs */}
      {subTab === 'containers' && (
        <div className="bg-surface border border-line rounded-xl p-4 space-y-4 text-xs">
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-52">
              <label className="block text-ink-secondary font-medium mb-1">目标服务器节点</label>
              <select
                value={containerNodeId}
                onChange={(e) => {
                  setContainerNodeId(e.target.value);
                  setContainerLogText('');
                  setContainerError('');
                }}
                className={SELECT_CLS}
              >
                {nodes.length === 0 && <option value="">暂无节点</option>}
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name} ({n.host})
                  </option>
                ))}
              </select>
            </div>

            <div className="w-40">
              <label className="block text-ink-secondary font-medium mb-1">Compose 服务</label>
              <select
                value={serviceName}
                onChange={(e) => setServiceName(e.target.value)}
                className={SELECT_CLS}
              >
                <option value="">全部容器</option>
                <option value="artex">artex</option>
                <option value="postgres">postgres</option>
                <option value="redis">redis</option>
              </select>
            </div>

            <div className="w-28">
              <label className="block text-ink-secondary font-medium mb-1">尾部行数</label>
              <select
                value={tailLines}
                onChange={(e) => setTailLines(Number(e.target.value))}
                className={SELECT_CLS}
              >
                <option value={100}>100 行</option>
                <option value={200}>200 行</option>
                <option value={500}>500 行</option>
                <option value={1000}>1000 行</option>
              </select>
            </div>

            <div className="flex-1 min-w-[180px]">
              <label className="block text-ink-secondary font-medium mb-1">关键词过滤</label>
              <input
                value={containerFilter}
                onChange={(e) => setContainerFilter(e.target.value)}
                placeholder="本地实时过滤，如 error / target_gate..."
                className={INPUT_CLS}
              />
            </div>

            <button
              type="button"
              disabled={!containerNodeId || !hasSshCreds || loadingContainer}
              onClick={() => void handlePullContainerLogs()}
              className={`px-4 h-9 inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingContainer ? 'animate-spin' : ''}`} />
              {loadingContainer ? '拉取中...' : '拉取容器日志'}
            </button>
          </div>

          {selectedNodeObj && !hasSshCreds && (
            <div className="flex items-center gap-2 px-3 py-2.5 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-700 dark:text-amber-300">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>
                节点「{selectedNodeObj.name}」当前通过 URL 直连接入且未保存 SSH 凭据；如需在线拉取 Docker 容器日志，请先在「服务器管理」补充 SSH 账号凭据。
              </span>
            </div>
          )}

          {containerError && (
            <div className="px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-600 dark:text-rose-300 font-mono">
              {containerError}
            </div>
          )}

          <div className="space-y-1.5">
            {containerLogText && (
              <div className="flex items-center justify-between text-[11px] text-ink-muted">
                <span>共 {filteredContainerLines.split('\n').length} 行输出</span>
                <CopyButton text={filteredContainerLines} />
              </div>
            )}
            <pre className="p-3.5 rounded-lg bg-zinc-950 text-zinc-100 font-mono text-[11px] leading-relaxed overflow-auto max-h-[58vh] whitespace-pre-wrap break-all">
              {filteredContainerLines || '请选择具备 SSH 凭据的节点并点击「拉取容器日志」'}
            </pre>
          </div>
        </div>
      )}

      <ConfirmModal
        open={clearConfirmOpen}
        onClose={() => setClearConfirmOpen(false)}
        onConfirm={() => void handleClearEvents()}
        title="清空总控操作与调度日志"
        message={`确认清空全部 ${eventsTotal} 条总控事件日志？此操作不可恢复（不会影响服务器节点容器日志或任务数据）。`}
        confirmLabel="确认清空"
        busy={clearing}
        danger
      />
    </div>
  );
};
