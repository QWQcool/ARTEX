import React, { useCallback, useEffect, useState } from 'react';
import { Activity, Cpu, Link2, Pencil, Plus, RefreshCw, RotateCcw, Send, Trash2 } from 'lucide-react';
import { apiFetch, openJobStream } from '../api';
import { ConfirmModal } from '../components/ConfirmModal';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import { Sub2ApiPanel } from '../components/Sub2ApiPanel';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS } from '../components/ui';
import type { ClusterTelemetry, JobRecord, LLMTemplatePublic, NodePublic, Sub2ApiConfigPublic } from '../types';

interface LLMHubPageProps {
  nodes: NodePublic[];
  templates: LLMTemplatePublic[];
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

const EMPTY_TPL = {
  name: '',
  format: 'anthropic' as LLMTemplatePublic['format'],
  base_url: '',
  proxy: '',
  model: 'claude-sonnet-4-5',
  api_key: '',
  is_default: true,
  priority: 10,
  streaming: true,
  context_window_k: 200,
  max_tokens: 0,
};

export const LLMHubPage: React.FC<LLMHubPageProps> = ({
  nodes,
  templates,
  onRefresh,
  notify,
}) => {
  const [hubTab, setHubTab] = useState<'templates' | 'sub2api'>('templates');
  const [sub2apiConfigured, setSub2apiConfigured] = useState(false);
  const [selectedTplIds, setSelectedTplIds] = useState<string[]>([]);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [syncJob, setSyncJob] = useState<JobRecord | null>(null);

  const [telemetry, setTelemetry] = useState<ClusterTelemetry | null>(null);
  const [loadingTelemetry, setLoadingTelemetry] = useState(false);

  // Create / Edit modal
  const [tplOpen, setTplOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [tplForm, setTplForm] = useState(EMPTY_TPL);
  const [saving, setSaving] = useState(false);

  // Delete confirm
  const [confirmDelete, setConfirmDelete] = useState<LLMTemplatePublic | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadTelemetry = useCallback(async () => {
    setLoadingTelemetry(true);
    try {
      const res = await apiFetch<ClusterTelemetry>('/api/cluster/telemetry');
      setTelemetry(res);
    } catch {
      // ignore
    } finally {
      setLoadingTelemetry(false);
    }
  }, []);

  useEffect(() => {
    void loadTelemetry();
    void apiFetch<{ config: Sub2ApiConfigPublic }>('/api/sub2api/config')
      .then((res) => setSub2apiConfigured(Boolean(res.config?.base_url)))
      .catch(() => {});
  }, [loadTelemetry]);

  useEffect(() => {
    if (!syncJob?.id || syncJob.status !== 'running') return;
    return openJobStream(syncJob.id, (ev) => {
      if (ev.type === 'snapshot' || ev.type === 'job') {
        setSyncJob(ev.job);
        if (ev.type === 'job' && ev.job.status !== 'running') {
          void onRefresh();
          void loadTelemetry();
        }
      } else if (ev.type === 'node') {
        setSyncJob((prev) =>
          prev && prev.id === ev.jobId
            ? { ...prev, nodes: (prev.nodes || []).map((n) => (n.node_id === ev.node.node_id ? ev.node : n)) }
            : prev,
        );
      } else if (ev.type === 'log') {
        setSyncJob((prev) =>
          prev && prev.id === ev.jobId
            ? {
                ...prev,
                nodes: (prev.nodes || []).map((n) =>
                  n.node_id === ev.nodeId ? { ...n, log_text: n.log_text + ev.chunk } : n,
                ),
              }
            : prev,
        );
      }
    });
  }, [syncJob?.id, syncJob?.status, onRefresh, loadTelemetry]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      if (editingId) {
        await apiFetch(`/api/llm-templates/${editingId}`, {
          method: 'PUT',
          body: JSON.stringify(tplForm),
        });
        notify('success', `已更新模型模板「${tplForm.name}」`);
      } else {
        await apiFetch('/api/llm-templates', {
          method: 'POST',
          body: JSON.stringify(tplForm),
        });
        notify('success', `已创建模型模板「${tplForm.name}」`);
      }
      setTplOpen(false);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!confirmDelete) return;
    setDeleting(true);
    try {
      await apiFetch(`/api/llm-templates/${confirmDelete.id}`, { method: 'DELETE' });
      setSelectedTplIds((prev) => prev.filter((id) => id !== confirmDelete.id));
      notify('success', `已删除模板「${confirmDelete.name}」`);
      setConfirmDelete(null);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  const handleBatchSync = async () => {
    const tpls = selectedTplIds.length > 0 ? selectedTplIds : templates.map((t) => t.id);
    if (tpls.length === 0) {
      notify('error', '请先创建一个 LLM 模型模板');
      return;
    }
    if (selectedNodeIds.length === 0) {
      notify('error', '请至少选择一台目标服务器');
      return;
    }
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/sync-llm', {
        method: 'POST',
        body: JSON.stringify({ node_ids: selectedNodeIds, template_ids: tpls }),
      });
      setSyncJob(res.job);
      notify('success', `已向 ${res.job.total_nodes} 台服务器并发下发 ${tpls.length} 套 LLM 配置`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetPool = async (nodeIds: string[]) => {
    if (nodeIds.length === 0) return;
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/llm-pool/reset', {
        method: 'POST',
        body: JSON.stringify({ node_ids: nodeIds }),
      });
      setSyncJob(res.job);
      notify('success', `已向 ${nodeIds.length} 台节点下发 LLM 熔断重置指令`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const readyNodes = nodes.filter(
    (n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt,
  );
  const trippedCount = (telemetry?.totals.tripped_providers ?? 0) + (telemetry?.totals.degraded_providers ?? 0);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-base font-semibold text-ink">LLM 模型与 Failover 中心</h2>
          <div className="inline-flex rounded-lg bg-surface border border-line p-1 text-xs">
            <button
              type="button"
              onClick={() => setHubTab('templates')}
              className={`px-3 py-1 rounded-md font-medium inline-flex items-center gap-1.5 transition-colors ${
                hubTab === 'templates' ? 'bg-primary text-primary-ink' : 'text-ink-muted hover:text-ink'
              }`}
            >
              <Cpu className="w-3.5 h-3.5" /> 模型模板与下发
            </button>
            <button
              type="button"
              onClick={() => setHubTab('sub2api')}
              className={`px-3 py-1 rounded-md font-medium inline-flex items-center gap-1.5 transition-colors ${
                hubTab === 'sub2api' ? 'bg-primary text-primary-ink' : 'text-ink-muted hover:text-ink'
              }`}
            >
              <Link2 className="w-3.5 h-3.5" />
              中转网关同步 (Sub2API / New API)
              {sub2apiConfigured && (
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" title="已配置中转网关" />
              )}
            </button>
          </div>
        </div>
        {hubTab === 'templates' && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadTelemetry()}
              className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingTelemetry ? 'animate-spin' : ''}`} /> 刷新集群池状态
            </button>
            <button
              type="button"
              onClick={() => {
                setEditingId(null);
                setTplForm(EMPTY_TPL);
                setTplOpen(true);
              }}
              className={`px-3.5 py-2 text-xs flex items-center gap-1.5 ${BTN_PRIMARY}`}
            >
              <Plus className="w-3.5 h-3.5" /> 新建 LLM 模板
            </button>
          </div>
        )}
      </div>

      {hubTab === 'sub2api' ? (
        <div className="space-y-6">
          <Sub2ApiPanel
            nodes={nodes}
            onImported={async () => {
              setSub2apiConfigured(true);
              await onRefresh();
            }}
            onSyncJobStarted={(job) => {
              setSyncJob(job);
            }}
            notify={notify}
          />
          {syncJob && (
            <div className="bg-surface border border-line rounded-xl p-4 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-ink">
                  同步任务进度 ({syncJob.succeeded_nodes}/{syncJob.total_nodes})
                </span>
                <StatusBadge status={syncJob.status} />
              </div>
              <div className="space-y-1.5 max-h-48 overflow-y-auto">
                {(syncJob.nodes || []).map((n) => (
                  <div key={n.node_id} className="bg-subtle border border-line rounded-lg p-2.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-ink">{n.node_name}</span>
                      <StatusBadge status={n.status} />
                    </div>
                    {n.error && <div className="text-rose-500 mt-1">{n.error}</div>}
                    {n.log_text && (
                      <pre className="text-[11px] font-mono text-ink-secondary whitespace-pre-wrap mt-1">{n.log_text}</pre>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-surface border border-line rounded-xl p-4">
          <div className="text-xs text-ink-muted">总控 LLM 模板库</div>
          <div className="text-2xl font-bold text-ink mt-1 tabular-nums">{templates.length}</div>
        </div>
        <div className="bg-surface border border-line rounded-xl p-4">
          <div className="text-xs text-ink-muted">30日集群 Tokens</div>
          <div className="text-2xl font-bold text-brand-fg mt-1 tabular-nums">
            {(telemetry?.totals.total_tokens ?? 0).toLocaleString()}
          </div>
        </div>
        <div className="bg-surface border border-line rounded-xl p-4">
          <div className="text-xs text-ink-muted">估算消耗 (EUR)</div>
          <div className="text-2xl font-bold text-emerald-500 mt-1 tabular-nums">
            €{(telemetry?.totals.cost_eur ?? 0).toFixed(4)}
          </div>
        </div>
        <div className="bg-surface border border-line rounded-xl p-4 flex items-center justify-between">
          <div>
            <div className="text-xs text-ink-muted">熔断 / 降级 Provider</div>
            <div className={`text-2xl font-bold mt-1 tabular-nums ${trippedCount > 0 ? 'text-amber-500' : 'text-emerald-500'}`}>
              {telemetry?.totals.tripped_providers ?? 0} / {telemetry?.totals.degraded_providers ?? 0}
            </div>
          </div>
          {trippedCount > 0 && (
            <button
              type="button"
              onClick={() => void handleResetPool(readyNodes.map((n) => n.id))}
              className={`px-2.5 py-1.5 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
            >
              <RotateCcw className="w-3.5 h-3.5" /> 一键重置
            </button>
          )}
        </div>
      </div>

      {/* Target Node Picker + Batch Push */}
      <div className="bg-surface border border-line rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-semibold text-ink">
            批量同步目标节点 (已选 {selectedNodeIds.length}/{nodes.length})
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <button type="button" onClick={() => setSelectedNodeIds(readyNodes.map((n) => n.id))} className="text-brand-fg hover:underline">
              全选就绪 ({readyNodes.length})
            </button>
            <button type="button" onClick={() => setSelectedNodeIds(nodes.map((n) => n.id))} className="text-ink-secondary hover:underline">
              全部节点
            </button>
            <button type="button" onClick={() => setSelectedNodeIds([])} className="text-ink-muted hover:text-ink">
              清空
            </button>
            <button
              type="button"
              disabled={templates.length === 0 || selectedNodeIds.length === 0}
              onClick={() => void handleBatchSync()}
              className={`px-3.5 py-1.5 text-xs flex items-center gap-1.5 ${BTN_PRIMARY}`}
            >
              <Send className="w-3.5 h-3.5" />
              {selectedTplIds.length > 0 ? `同步勾选的 ${selectedTplIds.length} 套模型` : `同步全部 ${templates.length} 套模型`}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          {nodes.map((n) => {
            const active = selectedNodeIds.includes(n.id);
            return (
              <button
                type="button"
                key={n.id}
                onClick={() =>
                  setSelectedNodeIds((prev) => (prev.includes(n.id) ? prev.filter((x) => x !== n.id) : [...prev, n.id]))
                }
                className={`px-2.5 py-1 rounded-lg text-xs border flex items-center gap-2 transition-colors ${
                  active
                    ? 'bg-primary text-primary-ink border-primary'
                    : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                }`}
              >
                <span>{n.name}</span>
                <StatusBadge status={n.status} />
              </button>
            );
          })}
          {nodes.length === 0 && <span className="text-xs text-ink-muted">暂无纳管节点</span>}
        </div>
      </div>

      {/* Templates Multi-Select Table */}
      <div className="bg-surface border border-line rounded-xl overflow-hidden">
        <table className="w-full text-sm text-left">
          <thead className="bg-subtle text-xs text-ink-muted border-b border-line">
            <tr>
              <th className="p-3 w-10">
                <input
                  type="checkbox"
                  checked={templates.length > 0 && selectedTplIds.length === templates.length}
                  onChange={(e) => setSelectedTplIds(e.target.checked ? templates.map((t) => t.id) : [])}
                />
              </th>
              <th className="p-3">模型模板名</th>
              <th className="p-3">Format / Model</th>
              <th className="p-3">Base URL</th>
              <th className="p-3">优先级 / 上下文</th>
              <th className="p-3">API Key</th>
              <th className="p-3 text-right">操作</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {templates.map((t) => (
              <tr key={t.id} className="hover:bg-subtle/50">
                <td className="p-3">
                  <input
                    type="checkbox"
                    checked={selectedTplIds.includes(t.id)}
                    onChange={(e) =>
                      setSelectedTplIds((prev) =>
                        e.target.checked ? [...prev, t.id] : prev.filter((x) => x !== t.id),
                      )
                    }
                  />
                </td>
                <td className="p-3 font-medium text-ink whitespace-nowrap">
                  <span>{t.name}</span>{' '}
                  {t.is_default && (
                    <span className="ml-1 inline-block whitespace-nowrap px-1.5 py-0.5 text-[10px] rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400">
                      默认
                    </span>
                  )}
                </td>
                <td className="p-3 text-xs font-mono text-ink-secondary">
                  {t.format} · {t.model}
                </td>
                <td className="p-3 text-xs font-mono text-ink-muted">{t.base_url || '(官方默认)'}</td>
                <td className="p-3 text-xs text-ink-secondary tabular-nums">
                  P{t.priority} · {t.context_window_k}K
                </td>
                <td className="p-3 text-xs font-mono text-ink-muted">{t.api_key_hint || '(空)'}</td>
                <td className="p-3 text-right space-x-2 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => {
                      setEditingId(t.id);
                      setTplForm({
                        name: t.name,
                        format: t.format,
                        base_url: t.base_url,
                        proxy: t.proxy,
                        model: t.model,
                        api_key: '',
                        is_default: t.is_default,
                        priority: t.priority,
                        streaming: t.streaming,
                        context_window_k: t.context_window_k,
                        max_tokens: t.max_tokens,
                      });
                      setTplOpen(true);
                    }}
                    className="p-1 text-ink-secondary hover:text-brand-fg inline-flex"
                    title="编辑"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(t)}
                    className="p-1 text-ink-muted hover:text-rose-500 inline-flex"
                    title="删除"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </td>
              </tr>
            ))}
            {templates.length === 0 && (
              <tr>
                <td colSpan={7} className="p-12 text-center text-xs text-ink-muted">
                  <Cpu className="w-7 h-7 mx-auto mb-2 opacity-50" />
                  尚未配置 LLM 模型模板，点击右上角「新建 LLM 模板」添加 DeepSeek / Claude / OpenAI 等模型。
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* Live Sync Job */}
      {syncJob && (
        <div className="bg-surface border border-line rounded-xl p-4 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-ink">
              同步任务进度 ({syncJob.succeeded_nodes}/{syncJob.total_nodes})
            </span>
            <StatusBadge status={syncJob.status} />
          </div>
          <div className="space-y-1.5 max-h-48 overflow-y-auto">
            {(syncJob.nodes || []).map((n) => (
              <div key={n.node_id} className="bg-subtle border border-line rounded-lg p-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-ink">{n.node_name}</span>
                  <StatusBadge status={n.status} />
                </div>
                {n.error && <div className="text-rose-500 mt-1">{n.error}</div>}
                {n.log_text && (
                  <pre className="text-[11px] font-mono text-ink-secondary whitespace-pre-wrap mt-1">{n.log_text}</pre>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Cluster Failover Pool Health */}
      <div className="bg-surface border border-line rounded-xl p-5 space-y-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-ink">
          <Activity className="w-4 h-4 text-emerald-500" /> 各节点远端 LLM Failover Pool 实时链状态
        </div>
        {!telemetry || telemetry.pools.length === 0 ? (
          <div className="py-8 text-center text-xs text-ink-muted border border-dashed border-line rounded-lg">
            暂无集群 LLM Pool 遥测快照（可在「集群总览」或「漏洞与任务」同步集群快照）。
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {telemetry.pools.map((p) => (
              <div key={p.node_id} className="bg-subtle border border-line rounded-lg p-3.5 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-ink">{p.node_name}</span>
                  <div className="flex items-center gap-2">
                    <span className="text-ink-muted">Pool: {p.enabled ? '启用' : '关闭'}</span>
                    <button
                      type="button"
                      onClick={() => void handleResetPool([p.node_id])}
                      className="text-brand-fg hover:underline"
                    >
                      重置熔断
                    </button>
                  </div>
                </div>
                <div className="space-y-1">
                  {p.chain.map((m) => (
                    <div key={m.profile_id} className="flex items-center justify-between text-xs bg-surface border border-line rounded px-2.5 py-1.5">
                      <span className="font-mono text-ink truncate">
                        #{m.priority} {m.name} ({m.model})
                      </span>
                      <StatusBadge
                        status={m.state === 'ok' ? 'running' : m.state === 'tripped' ? 'error' : 'partial'}
                        label={m.state}
                      />
                    </div>
                  ))}
                  {p.chain.length === 0 && <div className="text-xs text-ink-muted">该节点暂未配置远端 LLM Profile</div>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
        </>
      )}

      {/* LLM Template Modal */}
      <Modal
        open={tplOpen}
        onClose={() => setTplOpen(false)}
        title={editingId ? '编辑 LLM 模型模板' : '新建 LLM 模型模板'}
      >
        <form onSubmit={handleSave} className="space-y-3 text-sm">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-ink-muted mb-1">模板名称 *</label>
              <input
                required
                value={tplForm.name}
                onChange={(e) => setTplForm({ ...tplForm, name: e.target.value })}
                placeholder="例如: claude-primary"
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">接口格式 Format *</label>
              <select
                value={tplForm.format}
                onChange={(e) => setTplForm({ ...tplForm, format: e.target.value as LLMTemplatePublic['format'] })}
                className={SELECT_CLS}
              >
                <option value="anthropic">anthropic</option>
                <option value="openai">openai</option>
                <option value="openai-responses">openai-responses</option>
                <option value="bedrock-gateway">bedrock-gateway</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">模型 Model *</label>
              <input
                required
                value={tplForm.model}
                onChange={(e) => setTplForm({ ...tplForm, model: e.target.value })}
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">Base URL (可选)</label>
              <input
                value={tplForm.base_url}
                onChange={(e) => setTplForm({ ...tplForm, base_url: e.target.value })}
                placeholder="https://api.openai.com/v1"
                className={INPUT_CLS}
              />
            </div>
          </div>
          <div>
            <label className="block text-xs text-ink-muted mb-1">
              API Key {editingId ? '(留空保持原 Key)' : ''}
            </label>
            <input
              type="password"
              value={tplForm.api_key}
              onChange={(e) => setTplForm({ ...tplForm, api_key: e.target.value })}
              className={INPUT_CLS}
            />
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block text-xs text-ink-muted mb-1">Context Window (K)</label>
              <input
                type="number"
                value={tplForm.context_window_k}
                onChange={(e) => setTplForm({ ...tplForm, context_window_k: Number(e.target.value) })}
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">优先级 (越小越靠前)</label>
              <input
                type="number"
                value={tplForm.priority}
                onChange={(e) => setTplForm({ ...tplForm, priority: Number(e.target.value) })}
                className={INPUT_CLS}
              />
            </div>
            <div className="flex items-end pb-2">
              <label className="flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
                <input
                  type="checkbox"
                  checked={tplForm.is_default}
                  onChange={(e) => setTplForm({ ...tplForm, is_default: e.target.checked })}
                />
                设为默认激活
              </label>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-line">
            <button type="button" onClick={() => setTplOpen(false)} className={`px-4 py-2 ${BTN_SECONDARY}`}>
              取消
            </button>
            <button type="submit" disabled={saving} className={`px-4 py-2 ${BTN_PRIMARY}`}>
              {saving ? '保存中...' : '保存模板'}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmModal
        open={Boolean(confirmDelete)}
        onClose={() => setConfirmDelete(null)}
        onConfirm={() => void handleDelete()}
        title="确认删除 LLM 模板"
        message={`确定删除 LLM 模板 "${confirmDelete?.name ?? ''}"？删除后不可恢复。`}
        confirmLabel="确认删除"
        busy={deleting}
        danger
      />
    </div>
  );
};
