import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Bell,
  Check,
  CheckSquare,
  Cpu,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { apiFetch } from '../api';
import { StatusBadge } from '../components/StatusBadge';
import type {
  AutoSyncStatus,
  ClusterTelemetry,
  FleetSettings,
  PendingInterceptItem,
} from '../types';

interface CommandCenterPageProps {
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type CmdTab = 'intercepts' | 'telemetry' | 'autosync';

export const CommandCenterPage: React.FC<CommandCenterPageProps> = ({ onRefresh, notify }) => {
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

  const loadData = useCallback(async (forceRefresh = false) => {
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
  }, [notify]);

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  const itemKey = (p: PendingInterceptItem) => `${p._node_id}:${p.id}`;

  const selectedItems = pending.filter((p) => selectedKeys[itemKey(p)]);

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

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setTab('intercepts')}
            className={`px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-2 ${
              tab === 'intercepts' ? 'bg-violet-600 text-white' : 'text-slate-400 hover:bg-slate-900'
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
            className={`px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-2 ${
              tab === 'telemetry' ? 'bg-violet-600 text-white' : 'text-slate-400 hover:bg-slate-900'
            }`}
          >
            <Cpu className="w-4 h-4" />
            Token 消耗与 LLM 健康池
          </button>
          <button
            type="button"
            onClick={() => setTab('autosync')}
            className={`px-4 py-2 rounded-lg text-sm font-medium flex items-center gap-2 ${
              tab === 'autosync' ? 'bg-violet-600 text-white' : 'text-slate-400 hover:bg-slate-900'
            }`}
          >
            <Bell className="w-4 h-4" />
            后台定时同步与告警
          </button>
        </div>

        <button
          type="button"
          onClick={() => loadData(true)}
          disabled={loadingPending}
          className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded-lg border border-slate-700 flex items-center gap-1.5"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingPending ? 'animate-spin' : ''}`} />
          立即向全集群拉取最新状态
        </button>
      </div>

      {/* Tab 1: Intercept Inbox */}
      {tab === 'intercepts' && (
        <div className="space-y-4">
          {pending.length > 0 && (
            <div className="bg-slate-900/80 border border-slate-800 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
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
                className="text-xs text-slate-300 flex items-center gap-1.5"
              >
                <CheckSquare className="w-4 h-4 text-violet-400" />
                {selectedItems.length === pending.length ? '取消全选' : `全选 (${pending.length})`}
              </button>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={selectedItems.length === 0}
                  onClick={() => handleBatchDecide('allowed')}
                  className="px-3 py-1.5 bg-emerald-600/20 hover:bg-emerald-600/30 disabled:opacity-40 text-emerald-300 border border-emerald-500/30 rounded-lg text-xs"
                >
                  批量批准 ({selectedItems.length})
                </button>
                <button
                  type="button"
                  disabled={selectedItems.length === 0}
                  onClick={() => handleBatchDecide('denied')}
                  className="px-3 py-1.5 bg-rose-600/20 hover:bg-rose-600/30 disabled:opacity-40 text-rose-300 border border-rose-500/30 rounded-lg text-xs"
                >
                  批量拒绝 ({selectedItems.length})
                </button>
              </div>
            </div>
          )}

          {pending.length === 0 ? (
            <div className="bg-slate-900/60 border border-dashed border-slate-800 rounded-xl py-14 text-center text-sm text-slate-400">
              当前全集群无待人工审批的拦截请求。后台自动同步会持续监控各节点。
            </div>
          ) : (
            <div className="space-y-3">
              {pending.map((p) => {
                const k = itemKey(p);
                const riskLevel = String(p.risk?.level || 'medium').toLowerCase();
                return (
                  <div
                    key={k}
                    className="bg-slate-900/90 border border-slate-800 rounded-xl p-4 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={Boolean(selectedKeys[k])}
                          onChange={(e) => setSelectedKeys((prev) => ({ ...prev, [k]: e.target.checked }))}
                          className="rounded border-slate-700 bg-slate-950"
                        />
                        <span className="px-2 py-0.5 rounded bg-violet-500/15 border border-violet-500/30 text-violet-300 text-xs font-medium">
                          {p._node_name}
                        </span>
                        <span className="text-xs font-mono text-slate-300">
                          #{p.id} · Task {p.task_id || '-'} · {p.agent_name}
                        </span>
                        <StatusBadge status={riskLevel} label={`风险: ${riskLevel.toUpperCase()}`} />
                      </div>
                      <div className="flex items-center gap-2">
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

                    <div className="text-xs text-slate-300">
                      工具：<code className="text-amber-300">{p.tool_name}</code>
                      {p.reason && <span className="ml-3 text-slate-400">原因: {p.reason}</span>}
                    </div>
                    <pre className="bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-xs font-mono text-slate-300 overflow-x-auto max-h-40">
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
            <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-3.5">
              <div className="text-xs text-slate-400">30日 LLM 调用数</div>
              <div className="text-xl font-bold text-slate-100 mt-1">{telemetry.totals.calls.toLocaleString()}</div>
            </div>
            <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-3.5">
              <div className="text-xs text-slate-400">Input Tokens</div>
              <div className="text-xl font-bold text-sky-400 mt-1">
                {telemetry.totals.input_tokens.toLocaleString()}
              </div>
            </div>
            <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-3.5">
              <div className="text-xs text-slate-400">Output Tokens</div>
              <div className="text-xl font-bold text-violet-400 mt-1">
                {telemetry.totals.output_tokens.toLocaleString()}
              </div>
            </div>
            <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-3.5">
              <div className="text-xs text-slate-400">估算费用 (EUR)</div>
              <div className="text-xl font-bold text-emerald-400 mt-1">
                €{telemetry.totals.cost_eur.toFixed(4)}
              </div>
            </div>
            <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-3.5">
              <div className="text-xs text-slate-400">熔断 / 降级 Provider</div>
              <div className="text-xl font-bold text-rose-400 mt-1">
                {telemetry.totals.tripped_providers} / {telemetry.totals.degraded_providers}
              </div>
            </div>
          </div>

          {/* LLM Pool Grid */}
          <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-200 flex items-center gap-2">
                <Activity className="w-4 h-4 text-emerald-400" /> 各节点 LLM Failover 熔断状态
              </h3>
              <button
                type="button"
                onClick={() => handleResetPools(telemetry.pools.map((p) => p.node_id))}
                disabled={telemetry.pools.length === 0}
                className="px-3.5 py-1.5 bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white text-xs font-medium rounded-lg flex items-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5" /> 一键全集群重置熔断器
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {telemetry.pools.map((pool) => (
                <div key={pool.node_id} className="bg-slate-950/70 border border-slate-800 rounded-lg p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium text-slate-100">{pool.node_name}</span>
                    <button
                      type="button"
                      onClick={() => handleResetPools([pool.node_id])}
                      className="text-xs text-violet-400 hover:underline"
                    >
                      重置该节点
                    </button>
                  </div>
                  {pool.chain.length === 0 ? (
                    <div className="text-xs text-slate-500">未配置 LLM Profile</div>
                  ) : (
                    <div className="space-y-1.5">
                      {pool.chain.map((m) => (
                        <div
                          key={m.profile_id}
                          className="flex items-center justify-between text-xs bg-slate-900 px-2.5 py-1.5 rounded border border-slate-800/80"
                        >
                          <div className="truncate">
                            <span className="text-slate-200 font-medium">{m.name}</span>
                            <span className="text-slate-400 font-mono ml-2">{m.model}</span>
                          </div>
                          <StatusBadge
                            status={m.state === 'ok' ? 'success' : m.state === 'degraded' ? 'partial' : 'error'}
                            label={m.state === 'ok' ? '正常' : m.state === 'degraded' ? `降级(${m.fails})` : `熔断(${m.cooldown_secs || 0}s)`}
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Per-node Token Breakdown */}
          <div className="bg-slate-900/80 border border-slate-800 rounded-xl overflow-hidden">
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-950 text-xs text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="p-3">节点名称</th>
                  <th className="p-3">调用次数</th>
                  <th className="p-3">Input Tokens</th>
                  <th className="p-3">Output Tokens</th>
                  <th className="p-3">总 Tokens</th>
                  <th className="p-3">估算费用</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {telemetry.by_node.map((n) => (
                  <tr key={n.node_id}>
                    <td className="p-3 font-medium text-slate-100">{n.node_name}</td>
                    <td className="p-3 text-slate-300">{n.calls.toLocaleString()}</td>
                    <td className="p-3 text-slate-300">{n.input_tokens.toLocaleString()}</td>
                    <td className="p-3 text-slate-300">{n.output_tokens.toLocaleString()}</td>
                    <td className="p-3 text-violet-300 font-semibold">{n.total_tokens.toLocaleString()}</td>
                    <td className="p-3 text-emerald-300">€{n.cost_eur.toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Tab 3: Auto Sync & Webhook Settings */}
      {tab === 'autosync' && (
        <form onSubmit={handleSaveSettings} className="bg-slate-900/80 border border-slate-800 rounded-xl p-5 max-w-2xl space-y-4 text-sm">
          <h3 className="text-sm font-semibold text-slate-100">后台自动巡检与待审批 Webhook 推送</h3>
          <label className="flex items-center gap-2.5 text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.auto_sync_enabled}
              onChange={(e) => setSettings({ ...settings, auto_sync_enabled: e.target.checked })}
              className="rounded border-slate-700 bg-slate-950"
            />
            启用后台定时全集群同步（自动拉取任务、漏洞、待审批列表、Token 消耗）
          </label>
          <div>
            <label className="block text-xs text-slate-400 mb-1">轮询周期（秒，10~3600）</label>
            <input
              type="number"
              min={10}
              max={3600}
              value={settings.auto_sync_interval_sec}
              onChange={(e) => setSettings({ ...settings, auto_sync_interval_sec: Number(e.target.value) })}
              className="w-48 px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">
              待人工审批通知 Webhook URL（可选，发现新拦截审批时发送 JSON POST）
            </label>
            <input
              value={settings.notify_webhook_url}
              onChange={(e) => setSettings({ ...settings, notify_webhook_url: e.target.value })}
              placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/... 或自定义回调"
              className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 font-mono text-xs"
            />
          </div>

          {autoSyncStatus && (
            <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 text-xs text-slate-400 space-y-1">
              <div>调度状态：{autoSyncStatus.enabled ? `运行中 (每 ${autoSyncStatus.interval_sec}s)` : '已暂停'}</div>
              <div>最近同步：{autoSyncStatus.last_run_at ? new Date(autoSyncStatus.last_run_at).toLocaleString() : '尚未运行'}</div>
              {autoSyncStatus.last_error && <div className="text-rose-400">错误: {autoSyncStatus.last_error}</div>}
            </div>
          )}

          <button
            type="submit"
            disabled={savingSettings}
            className="px-5 py-2 bg-violet-600 hover:bg-violet-500 text-white font-medium rounded-lg"
          >
            {savingSettings ? '保存中...' : '保存并应用设置'}
          </button>
        </form>
      )}
    </div>
  );
};
