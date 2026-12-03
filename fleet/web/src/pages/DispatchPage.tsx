import React, { useEffect, useMemo, useState } from 'react';
import { Eye, History, Play, Send, Target } from 'lucide-react';
import { apiFetch, openJobStream } from '../api';
import { StatusBadge } from '../components/StatusBadge';
import type {
  DispatchPreview,
  DispatchRecord,
  DispatchStrategy,
  JobRecord,
  NodePublic,
  ScopeKindMode,
} from '../types';

interface DispatchPageProps {
  nodes: NodePublic[];
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

export const DispatchPage: React.FC<DispatchPageProps> = ({ nodes, onRefresh, notify }) => {
  const readyNodes = useMemo(
    () =>
      nodes.filter(
        (n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt,
      ),
    [nodes],
  );

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [targetsText, setTargetsText] = useState('');
  const [strategy, setStrategy] = useState<DispatchStrategy>('least_busy');
  const [tagFilter, setTagFilter] = useState('');
  const [scopeMode, setScopeMode] = useState<ScopeKindMode>('auto');
  const [nameTemplate, setNameTemplate] = useState('{target}');
  const [descriptionTemplate, setDescriptionTemplate] = useState('对 {target} 进行全面安全评估');
  const [goalTemplate, setGoalTemplate] = useState(
    '对目标 {target} 进行授权渗透测试，发现可验证漏洞并留存完整请求响应证据。',
  );
  const [timeoutSeconds, setTimeoutSeconds] = useState(3600);
  const [targetGate, setTargetGate] = useState(true);
  const [seedFirstIntent, setSeedFirstIntent] = useState(false);
  const [llmRotate, setLlmRotate] = useState(false);

  const [preview, setPreview] = useState<DispatchPreview | null>(null);
  const [dispatchJob, setDispatchJob] = useState<JobRecord | null>(null);
  const [history, setHistory] = useState<DispatchRecord[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const allTags = useMemo(() => {
    const s = new Set<string>();
    for (const n of readyNodes) for (const t of n.tags) s.add(t);
    return Array.from(s).sort();
  }, [readyNodes]);

  const loadHistory = async () => {
    try {
      const res = await apiFetch<{ records: DispatchRecord[] }>('/api/dispatch/history?limit=50');
      setHistory(res.records || []);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadHistory();
  }, []);

  useEffect(() => {
    if (!dispatchJob?.id || dispatchJob.status !== 'running') return;
    return openJobStream(dispatchJob.id, (ev) => {
      if (ev.type === 'snapshot' || ev.type === 'job') {
        setDispatchJob(ev.job);
        if (ev.type === 'job' && ev.job.status !== 'running') {
          void loadHistory();
          void onRefresh();
        }
      } else if (ev.type === 'node') {
        setDispatchJob((prev) =>
          prev && prev.id === ev.jobId
            ? {
                ...prev,
                nodes: (prev.nodes || []).map((n) => (n.node_id === ev.node.node_id ? ev.node : n)),
              }
            : prev,
        );
      } else if (ev.type === 'log') {
        setDispatchJob((prev) =>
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
  }, [dispatchJob?.id, dispatchJob?.status, onRefresh]);

  const payload = () => ({
    targets_text: targetsText,
    node_ids: selectedIds.length > 0 ? selectedIds : undefined,
    tag_filter: tagFilter || undefined,
    strategy,
    name_template: nameTemplate,
    description_template: descriptionTemplate,
    goal_template: goalTemplate,
    scope_mode: scopeMode,
    timeout_seconds: Number(timeoutSeconds) || 0,
    target_gate: targetGate,
    seed_first_intent: seedFirstIntent,
    llm_rotate: llmRotate,
  });

  const handlePreview = async () => {
    try {
      const res = await apiFetch<DispatchPreview>('/api/dispatch/preview', {
        method: 'POST',
        body: JSON.stringify(payload()),
      });
      setPreview(res);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDispatch = async () => {
    if (!targetsText.trim()) {
      notify('error', '请输入至少一个渗透目标');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/dispatch', {
        method: 'POST',
        body: JSON.stringify(payload()),
      });
      setDispatchJob(res.job);
      notify('success', `已启动批量任务分发（涉及 ${res.job.total_nodes} 个节点）`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const toggleNode = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        {/* Targets & Strategy */}
        <div className="xl:col-span-5 bg-slate-900/80 border border-slate-800 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Target className="w-4 h-4 text-violet-400" /> 1. 渗透目标清单
            </h3>
            <span className="text-xs text-slate-400">支持 域名 / URL / IP / CIDR</span>
          </div>

          <textarea
            rows={7}
            value={targetsText}
            onChange={(e) => setTargetsText(e.target.value)}
            placeholder={`每行一个目标，也可用 | 指定任务名与专属 Goal：\nhttps://app.example.com\napi.example.org | API专项\n10.10.0.0/24 | 内网C段 | 探测内网服务与弱口令`}
            className="w-full px-3 py-2.5 bg-slate-950 border border-slate-800 rounded-lg text-xs font-mono text-slate-100"
          />

          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>执行节点池 ({selectedIds.length === 0 ? `自动全部就绪 ${readyNodes.length} 台` : `已选 ${selectedIds.length} 台`})</span>
              {selectedIds.length > 0 && (
                <button type="button" onClick={() => setSelectedIds([])} className="text-violet-400">
                  恢复全部自动
                </button>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
              {readyNodes.map((n) => {
                const active = selectedIds.includes(n.id);
                return (
                  <button
                    type="button"
                    key={n.id}
                    onClick={() => toggleNode(n.id)}
                    className={`px-2.5 py-1 rounded-md text-xs border ${
                      active
                        ? 'bg-violet-600/20 border-violet-500 text-violet-200'
                        : 'bg-slate-950 border-slate-800 text-slate-300'
                    }`}
                  >
                    {n.name}
                  </button>
                );
              })}
              {readyNodes.length === 0 && (
                <span className="text-xs text-slate-500">暂无已初始化且就绪的 ARTEX 节点</span>
              )}
            </div>
          </div>
        </div>

        {/* Task Template & Options */}
        <div className="xl:col-span-7 bg-slate-900/80 border border-slate-800 rounded-xl p-5 space-y-4">
          <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
            <Send className="w-4 h-4 text-sky-400" /> 2. 调度策略与任务模板
          </h3>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-sm">
            <div>
              <label className="block text-xs text-slate-400 mb-1">调度策略</label>
              <select
                value={strategy}
                onChange={(e) => setStrategy(e.target.value as DispatchStrategy)}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-100"
              >
                <option value="least_busy">负载均衡 (最少运行任务优先)</option>
                <option value="round_robin">均匀轮询 (Round-Robin)</option>
                <option value="by_tag">按节点标签路由</option>
                <option value="broadcast">全量广播 (每台都扫全部目标)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">标签过滤 (by_tag)</label>
              <select
                value={tagFilter}
                onChange={(e) => setTagFilter(e.target.value)}
                disabled={strategy !== 'by_tag'}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-100 disabled:opacity-40"
              >
                <option value="">不限标签</option>
                {allTags.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">自动写入 Task Scope</label>
              <select
                value={scopeMode}
                onChange={(e) => setScopeMode(e.target.value as ScopeKindMode)}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-100"
              >
                <option value="auto">智能推断 (IP/CIDR/子域/根域)</option>
                <option value="subdomain">强制精确子域名 (subdomain)</option>
                <option value="root_domain">强制根域名 (root_domain)</option>
                <option value="ip">强制单 IP (ip)</option>
                <option value="cidr">强制网段 (cidr)</option>
                <option value="none">不自动写 Scope</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
            <div>
              <label className="block text-xs text-slate-400 mb-1">任务名称模板（可用 {'{target}'}）</label>
              <input
                value={nameTemplate}
                onChange={(e) => setNameTemplate(e.target.value)}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">任务超时 (秒，0=不限)</label>
              <input
                type="number"
                value={timeoutSeconds}
                onChange={(e) => setTimeoutSeconds(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-100"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">任务描述 Description</label>
            <input
              value={descriptionTemplate}
              onChange={(e) => setDescriptionTemplate(e.target.value)}
              className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-100"
            />
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">测试目标 Goal 模板</label>
            <textarea
              rows={2}
              value={goalTemplate}
              onChange={(e) => setGoalTemplate(e.target.value)}
              className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-100"
            />
          </div>

          <div className="flex flex-wrap gap-5 text-xs text-slate-300">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={targetGate}
                onChange={(e) => setTargetGate(e.target.checked)}
                className="rounded border-slate-700 bg-slate-950"
              />
              开启 Target Gate 目标审批护栏
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={seedFirstIntent}
                onChange={(e) => setSeedFirstIntent(e.target.checked)}
                className="rounded border-slate-700 bg-slate-950"
              />
              Seed First Intent (跳过首轮规划直接开跑)
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={llmRotate}
                onChange={(e) => setLlmRotate(e.target.checked)}
                className="rounded border-slate-700 bg-slate-950"
              />
              启用 Multi-LLM Worker 轮换
            </label>
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
            <button
              type="button"
              onClick={handlePreview}
              disabled={!targetsText.trim()}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-100 text-sm rounded-lg border border-slate-700 flex items-center gap-1.5"
            >
              <Eye className="w-4 h-4 text-sky-400" /> 预览分配方案
            </button>
            <button
              type="button"
              onClick={handleDispatch}
              disabled={submitting || !targetsText.trim()}
              className="px-5 py-2 bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white text-sm font-medium rounded-lg flex items-center gap-1.5"
            >
              <Play className="w-4 h-4" /> {submitting ? '下发中...' : '立即批量分发'}
            </button>
          </div>
        </div>
      </div>

      {/* Preview Table */}
      {preview && (
        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-4 space-y-3">
          <div className="text-xs text-slate-300">
            分配预览：共 <span className="font-semibold text-violet-300">{preview.assignments.length}</span> 条任务 →{' '}
            {preview.nodes_count} 台可用节点
          </div>
          <div className="max-h-56 overflow-y-auto border border-slate-800 rounded-lg">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-950 text-slate-400">
                <tr>
                  <th className="p-2.5">目标节点</th>
                  <th className="p-2.5">渗透目标</th>
                  <th className="p-2.5">任务名称</th>
                  <th className="p-2.5">自动 Scope</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {preview.assignments.map((a, idx) => (
                  <tr key={idx}>
                    <td className="p-2.5 text-violet-300 font-medium">{a.node_name}</td>
                    <td className="p-2.5 font-mono text-slate-200">{a.target}</td>
                    <td className="p-2.5 text-slate-300">{a.name}</td>
                    <td className="p-2.5 font-mono text-emerald-300">{a.scope_preview}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Live Dispatch Job */}
      {dispatchJob && (
        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold text-slate-200">
              分发执行状态 ({dispatchJob.succeeded_nodes}/{dispatchJob.total_nodes})
            </span>
            <StatusBadge status={dispatchJob.status} />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {(dispatchJob.nodes || []).map((jn) => (
              <div key={jn.node_id} className="bg-slate-950 border border-slate-800 rounded-lg p-3">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs font-medium text-slate-200">{jn.node_name}</span>
                  <StatusBadge status={jn.status} />
                </div>
                <pre className="text-[11px] font-mono text-slate-400 max-h-36 overflow-y-auto whitespace-pre-wrap">
                  {jn.log_text || '正在下发...'}
                </pre>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Recent Dispatch History */}
      <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-200 flex items-center gap-2">
            <History className="w-4 h-4 text-slate-400" /> 最近分发记录
          </h3>
          <button type="button" onClick={loadHistory} className="text-xs text-violet-400 hover:underline">
            刷新
          </button>
        </div>
        <div className="overflow-x-auto border border-slate-800 rounded-lg">
          <table className="w-full text-xs text-left">
            <thead className="bg-slate-950 text-slate-400">
              <tr>
                <th className="p-2.5">时间</th>
                <th className="p-2.5">节点</th>
                <th className="p-2.5">目标</th>
                <th className="p-2.5">远端 Task ID</th>
                <th className="p-2.5">结果</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {history.map((r) => (
                <tr key={r.id}>
                  <td className="p-2.5 text-slate-400">{new Date(r.created_at).toLocaleString()}</td>
                  <td className="p-2.5 text-violet-300">{r.node_name}</td>
                  <td className="p-2.5 font-mono text-slate-200">{r.target}</td>
                  <td className="p-2.5 font-mono text-slate-400">{r.remote_task_id || '-'}</td>
                  <td className="p-2.5">
                    <StatusBadge status={r.status} label={r.status === 'success' ? '已下发' : r.error || '失败'} />
                  </td>
                </tr>
              ))}
              {history.length === 0 && (
                <tr>
                  <td colSpan={5} className="p-6 text-center text-slate-500">
                    暂无分发历史
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
