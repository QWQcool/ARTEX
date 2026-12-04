import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Bell,
  Check,
  CheckSquare,
  Cpu,
  ExternalLink,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { apiFetch } from '../api';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS } from '../components/ui';
import type {
  AutoSyncStatus,
  ClusterTelemetry,
  FleetSettings,
  PendingInterceptItem,
} from '../types';

interface CommandCenterPageProps {
  nodesCount: number;
  onRefresh: () => Promise<void>;
  onOpenSession?: (nodeId: string, taskId?: string) => void;
  onEnterNodeById?: (nodeId: string, nextPath?: string) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type CmdTab = 'intercepts' | 'telemetry' | 'autosync';

export const CommandCenterPage: React.FC<CommandCenterPageProps> = ({
  nodesCount,
  onRefresh,
  onOpenSession,
  onEnterNodeById,
  notify,
}) => {
  const [tab, setTab] = useState<CmdTab>('intercepts');

  // Pending intercepts
  const [pending, setPending] = useState<PendingInterceptItem[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Record<string, boolean>>({});
  const [loadingPending, setLoadingPending] = useState(false);

  // Telemetry & LLM Pool
  const [telemetry, setTelemetry] = useState<ClusterTelemetry | null>(null);

  // Auto-sync settings
  const [settings, setSettings] = useState<FleetSettings>({
    auto_sync_enabled: true,
    auto_sync_interval_sec: 30,
    notify_webhook_url: '',
  });
  const [autoSyncStatus, setAutoSyncStatus] = useState<AutoSyncStatus | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  const loadData = useCallback(
    async (forceRefresh = false) => {
      setLoadingPending(forceRefresh);
      try {
        const [pRes, tRes, sRes] = await Promise.all([
          apiFetch<{ pending: PendingInterceptItem[]; auto_sync: AutoSyncStatus | null }>(
            `/api/intercepts/pending${forceRefresh ? '?refresh=1' : ''}`,
          ),
          apiFetch<ClusterTelemetry>('/api/cluster/telemetry'),
          apiFetch<{ settings: FleetSettings; auto_sync: AutoSyncStatus | null }>('/api/settings/fleet'),
        ]);
        setPending(pRes.pending || []);
        setTelemetry(tRes);
        setSettings(sRes.settings);
        setAutoSyncStatus(sRes.auto_sync || pRes.auto_sync);
      } catch (err) {
        if (forceRefresh) {
          notify('error', err instanceof Error ? err.message : String(err));
        }
      } finally {
        setLoadingPending(false);
      }
    },
    [notify],
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  const itemKey = (p: PendingInterceptItem) => `${p._node_id}:${p.id}`;
  const selectedItems = pending.filter((p) => selectedKeys[itemKey(p)]);

  const maxNodeTokens = useMemo(() => {
    const list = telemetry?.by_node || [];
    return Math.max(1, ...list.map((n) => n.total_tokens || 0));
  }, [telemetry]);

  const handleDecideOne = async (p: PendingInterceptItem, decision: 'allowed' | 'denied') => {
    try {
      await apiFetch('/api/intercepts/decide', {
        method: 'POST',
        body: JSON.stringify({ node_id: p._node_id, pending_id: p.id, decision }),
      });
      notify('success', `已${decision === 'allowed' ? '批准' : '拒绝'} ${p._node_name} 请求 #${p.id}`);
      await loadData(false);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleBatchDecide = async (decision: 'allowed' | 'denied') => {
    if (selectedItems.length === 0) return;
    try {
      await apiFetch('/api/intercepts/batch-decide', {
        method: 'POST',
        body: JSON.stringify({
          decision,
          items: selectedItems.map((p) => ({ node_id: p._node_id, pending_id: p.id })),
        }),
      });
      setSelectedKeys({});
      notify('success', `已批量${decision === 'allowed' ? '批准' : '拒绝'} ${selectedItems.length} 条审批请求`);
      await loadData(false);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetPools = async (nodeIds: string[]) => {
    if (nodeIds.length === 0) return;
    try {
      await apiFetch('/api/jobs/llm-pool/reset', {
        method: 'POST',
        body: JSON.stringify({ node_ids: nodeIds }),
      });
      notify('success', `已对 ${nodeIds.length} 台节点下发 LLM 熔断重置指令`);
      window.setTimeout(() => void loadData(false), 1500);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      const res = await apiFetch<{ settings: FleetSettings; auto_sync: AutoSyncStatus | null }>(
        '/api/settings/fleet',
        {
          method: 'PUT',
          body: JSON.stringify(settings),
        },
      );
      setSettings(res.settings);
      setAutoSyncStatus(res.auto_sync);
      notify('success', '后台自动同步与告警配置已保存并立即生效');
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSettings(false);
    }
  };

  const formatInput = (val: unknown): string => {
    if (typeof val === 'string') return val;
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return String(val ?? '');
    }
  };

  const tripped = telemetry?.totals.tripped_providers ?? 0;
  const degraded = telemetry?.totals.degraded_providers ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setTab('intercepts')}
            className={`px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-2 transition-colors ${
              tab === 'intercepts' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink hover:bg-subtle'
            }`}
          >
            <ShieldCheck className="w-4 h-4" />
            跨节点审批收件箱
            {pending.length > 0 && (
              <span className="px-1.5 py-0.5 text-[11px] rounded-full bg-rose-500 text-white font-bold">
                {pending.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setTab('telemetry')}
            className={`px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-2 transition-colors ${
              tab === 'telemetry' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink hover:bg-subtle'
            }`}
          >
            <Cpu className="w-4 h-4" />
            Token 消耗与 LLM 健康池
          </button>
          <button
            type="button"
            onClick={() => setTab('autosync')}
            className={`px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-2 transition-colors ${
              tab === 'autosync' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink hover:bg-subtle'
            }`}
          >
            <Bell className="w-4 h-4" />
            后台定时同步与告警
          </button>
        </div>

        {tab !== 'autosync' && (
          <button
            type="button"
            onClick={() => loadData(true)}
            disabled={loadingPending || nodesCount === 0}
            className={`px-3.5 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingPending ? 'animate-spin' : ''}`} />
            立即向全集群拉取最新状态
          </button>
        )}
      </div>

      {/* Tab 1: Intercept Inbox */}
      {tab === 'intercepts' && (
        <div className="space-y-4">
          {pending.length > 0 && (
            <div className="bg-surface border border-line rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  if (selectedItems.length === pending.length) {
                    setSelectedKeys({});
                  } else {
                    const next: Record<string, boolean> = {};
                    for (const p of pending) next[itemKey(p)] = true;
                    setSelectedKeys(next);
                  }
                }}
                className="text-xs text-ink-secondary flex items-center gap-1.5"
              >
                <CheckSquare className="w-4 h-4 text-brand-fg" />
                {selectedItems.length === pending.length ? '取消全选' : `全选 (${pending.length})`}
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={selectedItems.length === 0}
                  onClick={() => handleBatchDecide('allowed')}
                  className="px-3 py-1.5 bg-emerald-500/15 hover:bg-emerald-500/25 disabled:opacity-40 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 rounded-lg text-xs"
                >
                  批量批准 ({selectedItems.length})
                </button>
                <button
                  type="button"
                  disabled={selectedItems.length === 0}
                  onClick={() => handleBatchDecide('denied')}
                  className="px-3 py-1.5 bg-rose-500/15 hover:bg-rose-500/25 disabled:opacity-40 text-rose-700 dark:text-rose-300 border border-rose-500/30 rounded-lg text-xs"
                >
                  批量拒绝 ({selectedItems.length})
                </button>
              </div>
            </div>
          )}

          {pending.length === 0 ? (
            <div className="bg-surface border border-dashed border-line rounded-xl py-14 text-center text-sm text-ink-muted">
              {nodesCount === 0
                ? '当前还没有纳管节点。部署或导入节点后，这里会实时汇总各节点的待人工审批拦截请求。'
                : '当前全集群无待人工审批的拦截请求。后台自动同步会持续监控各节点。'}
            </div>
          ) : (
            <div className="space-y-3">
              {pending.map((p) => {
                const k = itemKey(p);
                const riskLevel = String(p.risk?.level || 'medium').toLowerCase();
                return (
                  <div key={k} className="bg-surface border border-line rounded-xl p-4 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={Boolean(selectedKeys[k])}
                          onChange={(e) => setSelectedKeys((prev) => ({ ...prev, [k]: e.target.checked }))}
                        />
                        <span className="px-2 py-0.5 rounded bg-brand-soft border border-brand/30 text-brand-fg text-xs font-medium">
                          {p._node_name}
                        </span>
                        <span className="text-xs font-mono text-ink-secondary">
                          #{p.id} · Task {p.task_id || '-'} · {p.agent_name}
                        </span>
                        <StatusBadge status={riskLevel} label={`风险: ${riskLevel.toUpperCase()}`} />
                      </div>
                      <div className="flex items-center gap-2">
                        {p.task_id && onOpenSession && (
                          <button
                            type="button"
                            onClick={() => onOpenSession(p._node_id, String(p.task_id))}
                            className={`px-2.5 py-1.5 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
                          >
                            <MessageSquare className="w-3.5 h-3.5 text-brand-fg" /> 查看会话
                          </button>
                        )}
                        {onEnterNodeById && (
                          <button
                            type="button"
                            onClick={() =>
                              onEnterNodeById(
                                p._node_id,
                                p.task_id
                                  ? `/function/tasks/detail/?id=${encodeURIComponent(String(p.task_id))}&tab=intercept`
                                  : '/system/intercept/approvals/',
                              )
                            }
                            className={`px-2.5 py-1.5 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
                          >
                            <ExternalLink className="w-3.5 h-3.5 text-brand-fg" /> 子面板
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleDecideOne(p, 'allowed')}
                          className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium rounded-lg flex items-center gap-1"
                        >
                          <Check className="w-3.5 h-3.5" /> 批准放行
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDecideOne(p, 'denied')}
                          className="px-3 py-1.5 bg-rose-600 hover:bg-rose-500 text-white text-xs font-medium rounded-lg flex items-center gap-1"
                        >
                          <X className="w-3.5 h-3.5" /> 拒绝拦截
                        </button>
                      </div>
                    </div>

                    <div className="text-xs text-ink-secondary">
                      工具：<code className="text-amber-600 dark:text-amber-300 font-mono">{p.tool_name}</code>
                      {p.reason && <span className="ml-3 text-ink-muted">原因: {p.reason}</span>}
                    </div>
                    <pre className="bg-terminal border border-line rounded-lg p-2.5 text-xs font-mono text-terminal-ink overflow-x-auto max-h-40">
                      {formatInput(p.tool_input)}
                    </pre>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Tab 2: Token Telemetry & LLM Pool */}
      {tab === 'telemetry' && telemetry && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <div className="bg-surface border border-line rounded-xl p-4">
              <div className="text-xs text-ink-muted">30日 LLM 调用数</div>
              <div className="text-xl font-bold text-ink mt-1">{telemetry.totals.calls.toLocaleString()}</div>
            </div>
            <div className="bg-surface border border-line rounded-xl p-4">
              <div className="text-xs text-ink-muted">Input Tokens</div>
              <div className="text-xl font-bold text-sky-500 mt-1">
                {telemetry.totals.input_tokens.toLocaleString()}
              </div>
            </div>
            <div className="bg-surface border border-line rounded-xl p-4">
              <div className="text-xs text-ink-muted">Output Tokens</div>
              <div className="text-xl font-bold text-brand-fg mt-1">
                {telemetry.totals.output_tokens.toLocaleString()}
              </div>
            </div>
            <div className="bg-surface border border-line rounded-xl p-4">
              <div className="text-xs text-ink-muted">估算费用 (EUR)</div>
              <div className="text-xl font-bold text-emerald-500 mt-1">
                €{telemetry.totals.cost_eur.toFixed(4)}
              </div>
            </div>
            <div className="bg-surface border border-line rounded-xl p-4">
              <div className="text-xs text-ink-muted">熔断 / 降级 Provider</div>
              <div
                className={`text-xl font-bold mt-1 ${
                  tripped > 0
                    ? 'text-rose-500'
                    : degraded > 0
                      ? 'text-amber-500'
                      : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {tripped} / {degraded}
              </div>
            </div>
          </div>

          {/* LLM Pool Grid */}
          <div className="bg-surface border border-line rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink flex items-center gap-2">
                <Activity className="w-4 h-4 text-emerald-500" /> 各节点 LLM Failover 熔断状态
              </h3>
              <button
                type="button"
                onClick={() => handleResetPools(telemetry.pools.map((p) => p.node_id))}
                disabled={telemetry.pools.length === 0}
                className={`px-3.5 py-1.5 text-xs flex items-center gap-1.5 ${BTN_PRIMARY}`}
              >
                <RotateCcw className="w-3.5 h-3.5" /> 一键全集群重置熔断器
              </button>
            </div>

            {telemetry.pools.length === 0 ? (
              <div className="py-10 text-center text-xs text-ink-muted border border-dashed border-line rounded-lg">
                暂无已同步节点的 LLM Pool 状态，点击右上角「立即向全集群拉取最新状态」采集。
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {telemetry.pools.map((pool) => (
                  <div key={pool.node_id} className="bg-subtle border border-line rounded-lg p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-ink">{pool.node_name}</span>
                      <button
                        type="button"
                        onClick={() => handleResetPools([pool.node_id])}
                        className="text-xs text-brand-fg hover:underline"
                      >
                        重置该节点
                      </button>
                    </div>
                    {pool.chain.length === 0 ? (
                      <div className="text-xs text-ink-muted">未配置 LLM Profile</div>
                    ) : (
                      <div className="space-y-1.5">
                        {pool.chain.map((m) => (
                          <div
                            key={m.profile_id}
                            className="flex items-center justify-between text-xs bg-surface px-2.5 py-1.5 rounded border border-line"
                          >
                            <div className="truncate">
                              <span className="text-ink font-medium">{m.name}</span>
                              <span className="text-ink-muted font-mono ml-2">{m.model}</span>
                            </div>
                            <StatusBadge
                              status={m.state === 'ok' ? 'success' : m.state === 'degraded' ? 'partial' : 'error'}
                              label={
                                m.state === 'ok'
                                  ? '正常'
                                  : m.state === 'degraded'
                                    ? `降级(${m.fails})`
                                    : `熔断(${m.cooldown_secs || 0}s)`
                              }
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Per-node Token Breakdown */}
          <div className="bg-surface border border-line rounded-xl overflow-hidden">
            <table className="w-full text-sm text-left">
              <thead className="bg-subtle text-xs text-ink-muted border-b border-line">
                <tr>
                  <th className="p-3">节点名称</th>
                  <th className="p-3">调用次数</th>
                  <th className="p-3">Input Tokens</th>
                  <th className="p-3">Output Tokens</th>
                  <th className="p-3">总 Tokens 与占比</th>
                  <th className="p-3">估算费用</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {telemetry.by_node.map((n) => {
                  const pct = Math.min(100, Math.round((n.total_tokens / maxNodeTokens) * 100));
                  return (
                    <tr key={n.node_id}>
                      <td className="p-3 font-medium text-ink">{n.node_name}</td>
                      <td className="p-3 text-ink-secondary">{n.calls.toLocaleString()}</td>
                      <td className="p-3 text-ink-secondary">{n.input_tokens.toLocaleString()}</td>
                      <td className="p-3 text-ink-secondary">{n.output_tokens.toLocaleString()}</td>
                      <td className="p-3">
                        <div className="flex items-center gap-3">
                          <span className="text-brand-fg font-semibold w-20">
                            {n.total_tokens.toLocaleString()}
                          </span>
                          <div className="flex-1 h-1.5 bg-subtle rounded-full overflow-hidden max-w-36">
                            <div style={{ width: `${pct}%` }} className="h-full bg-brand" />
                          </div>
                        </div>
                      </td>
                      <td className="p-3 text-emerald-600 dark:text-emerald-300">€{n.cost_eur.toFixed(4)}</td>
                    </tr>
                  );
                })}
                {telemetry.by_node.length === 0 && (
                  <tr>
                    <td colSpan={6} className="p-8 text-center text-xs text-ink-muted">
                      暂无 Token 用量记录
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Tab 3: Auto Sync & Webhook Settings */}
      {tab === 'autosync' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <form
            onSubmit={handleSaveSettings}
            className="lg:col-span-7 bg-surface border border-line rounded-xl p-5 space-y-4 text-sm"
          >
            <h3 className="text-sm font-semibold text-ink">后台自动巡检与待审批 Webhook 推送</h3>
            <label className="flex items-center gap-2.5 text-ink-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={settings.auto_sync_enabled}
                onChange={(e) => setSettings({ ...settings, auto_sync_enabled: e.target.checked })}
              />
              启用后台定时全集群同步（自动拉取任务、漏洞、待审批列表、Token 消耗）
            </label>
            <div>
              <label className="block text-xs text-ink-muted mb-1">轮询周期（秒，10~3600）</label>
              <input
                type="number"
                min={10}
                max={3600}
                value={settings.auto_sync_interval_sec}
                onChange={(e) => setSettings({ ...settings, auto_sync_interval_sec: Number(e.target.value) })}
                className={`${INPUT_CLS} w-48`}
              />
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">
                待人工审批通知 Webhook URL（可选，发现新拦截审批时发送 JSON POST）
              </label>
              <input
                value={settings.notify_webhook_url}
                onChange={(e) => setSettings({ ...settings, notify_webhook_url: e.target.value })}
                placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/... 或自定义回调"
                className={`${INPUT_CLS} font-mono text-xs`}
              />
            </div>

            <button
              type="submit"
              disabled={savingSettings}
              className={`px-5 py-2 text-sm ${BTN_PRIMARY}`}
            >
              {savingSettings ? '保存中...' : '保存并应用设置'}
            </button>
          </form>

          <div className="lg:col-span-5 bg-surface border border-line rounded-xl p-5 space-y-4">
            <h4 className="text-sm font-semibold text-ink">调度器实时状态与推送示例</h4>
            {autoSyncStatus && (
              <div className="bg-subtle border border-line rounded-lg p-3 text-xs text-ink-secondary space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-ink-muted">调度状态</span>
                  <StatusBadge
                    status={autoSyncStatus.enabled ? 'running' : 'stopped'}
                    label={autoSyncStatus.enabled ? `运行中 (${autoSyncStatus.interval_sec}s)` : '已暂停'}
                  />
                </div>
                <div className="flex justify-between">
                  <span className="text-ink-muted">Webhook 配置</span>
                  <span>{autoSyncStatus.webhook_configured ? '已配置' : '未配置'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-ink-muted">最近同步</span>
                  <span>{autoSyncStatus.last_run_at ? new Date(autoSyncStatus.last_run_at).toLocaleString() : '尚未运行'}</span>
                </div>
                {autoSyncStatus.last_error && (
                  <div className="text-rose-500 pt-1">错误: {autoSyncStatus.last_error}</div>
                )}
              </div>
            )}

            <div>
              <div className="text-xs text-ink-muted mb-1.5">Webhook JSON 载荷格式</div>
              <pre className="bg-terminal text-terminal-ink border border-line rounded-lg p-3 text-[11px] font-mono overflow-x-auto">
{`{
  "event": "artex_pending_intercepts",
  "count": 1,
  "timestamp": "2026-12-04T10:30:00.000Z",
  "items": [
    { "node_name": "hk-1", "id": 12, "tool_name": "bash" }
  ]
}`}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
