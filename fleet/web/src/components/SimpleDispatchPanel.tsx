import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Download,
  FileSpreadsheet,
  Loader2,
  MessageSquare,
  Paperclip,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile, withTokenQuery } from '../api';
import { formatBytes, validateGoalGate } from '../taskTemplates';
import { ConfirmModal } from './ConfirmModal';
import { StatusBadge } from './StatusBadge';
import { BTN_ACCENT, BTN_PRIMARY, BTN_SECONDARY, SELECT_CLS, TEXTAREA_CLS } from './ui';
import type {
  AssetPoolSummary,
  AttachmentScopeParseResult,
  FileBatchDedupSummary,
  FileDispatchBatchRecord,
  LLMTemplatePublic,
  NodeIdleStatus,
  NodePublic,
  TaskTemplateRecord,
  TemplateAttachmentRecord,
} from '../types';

interface SimpleDispatchPanelProps {
  nodes: NodePublic[];
  taskTemplates: TaskTemplateRecord[];
  llmTemplates?: LLMTemplatePublic[];
  preselectedTemplateId?: string | null;
  onClearPreselectedTemplate?: () => void;
  onOpenSession: (nodeId: string, taskId?: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

interface StagedFileItem {
  attachment: TemplateAttachmentRecord;
  inspect?: AttachmentScopeParseResult;
}

const DEFAULT_SIMPLE_DESCRIPTION =
  '对上传的授权资产清单或指定目标开展全面安全评估，重点核查配置暴露、身份认证与常见 Web/API 漏洞，并将可复现的验证证据归档。';

const DEFAULT_SIMPLE_GOAL =
  '对附件清单 {file_path} 中的授权目标开展全面安全测试：梳理开放端点、鉴权机制与高危漏洞，输出可复现的请求/响应验证证据与修复建议。';

function extractFirstTargetFromText(text: string): string {
  const urlMatch = /\bhttps?:\/\/[^\s"'<>()[\]，；。！？]+/i.exec(text);
  if (urlMatch) return urlMatch[0];
  const cidrMatch = /\b\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}\b/.exec(text);
  if (cidrMatch) return cidrMatch[0];
  const ipMatch = /\b\d{1,3}(?:\.\d{1,3}){3}\b/.exec(text);
  if (ipMatch) return ipMatch[0];
  const domainMatch = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,15}\b/i.exec(text);
  if (domainMatch) return domainMatch[0];
  return '';
}

export const SimpleDispatchPanel: React.FC<SimpleDispatchPanelProps> = ({
  nodes,
  taskTemplates,
  llmTemplates = [],
  preselectedTemplateId,
  onClearPreselectedTemplate,
  onOpenSession,
  onRefresh,
  notify,
}) => {
  const readyNodes = useMemo(
    () =>
      nodes.filter(
        (n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt,
      ),
    [nodes],
  );

  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [selectedLlmIds, setSelectedLlmIds] = useState<string[]>([]);
  const [description, setDescription] = useState(DEFAULT_SIMPLE_DESCRIPTION);
  const [goal, setGoal] = useState(DEFAULT_SIMPLE_GOAL);
  const [dedupTargets, setDedupTargets] = useState(true);
  const [autoWatch, setAutoWatch] = useState(true);
  const queueCap = 10;

  const [stagedFiles, setStagedFiles] = useState<StagedFileItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const appendInputRef = useRef<HTMLInputElement>(null);
  const [appendTargetBatchId, setAppendTargetBatchId] = useState('');

  const [nodeStatuses, setNodeStatuses] = useState<NodeIdleStatus[]>([]);
  const [probingIdle, setProbingIdle] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [batches, setBatches] = useState<FileDispatchBatchRecord[]>([]);
  const [poolSummary, setPoolSummary] = useState<AssetPoolSummary | null>(null);
  const [busyBatchId, setBusyBatchId] = useState('');
  const [clearPoolConfirmOpen, setClearPoolConfirmOpen] = useState(false);
  const [clearingPool, setClearingPool] = useState(false);

  const loadQueueAndPool = useCallback(async () => {
    try {
      const [batchRes, poolRes] = await Promise.all([
        apiFetch<{ batches: FileDispatchBatchRecord[] }>('/api/dispatch/file-batches?limit=20'),
        apiFetch<AssetPoolSummary>('/api/dispatch/asset-pool?limit=30'),
      ]);
      setBatches(batchRes.batches || []);
      setPoolSummary(poolRes);
    } catch {
      // ignore background poll errors
    }
  }, []);

  const probeIdleNodes = useCallback(async () => {
    if (readyNodes.length === 0) {
      setNodeStatuses([]);
      return;
    }
    setProbingIdle(true);
    try {
      const res = await apiFetch<{ nodes: NodeIdleStatus[] }>(
        '/api/dispatch/idle-nodes?paused_as_idle=0',
      );
      setNodeStatuses(res.nodes || []);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setProbingIdle(false);
    }
  }, [readyNodes.length, notify]);

  useEffect(() => {
    void loadQueueAndPool();
  }, [loadQueueAndPool]);

  useEffect(() => {
    if (!preselectedTemplateId) return;
    const tpl = taskTemplates.find((t) => t.id === preselectedTemplateId);
    if (tpl) {
      setSelectedTemplateId(tpl.id);
      setDescription(tpl.description);
      setGoal(tpl.goal);
      setSelectedLlmIds(Array.isArray(tpl.llm_template_ids) ? tpl.llm_template_ids : []);
    }
    onClearPreselectedTemplate?.();
  }, [preselectedTemplateId, taskTemplates, onClearPreselectedTemplate]);

  useEffect(() => {
    void probeIdleNodes();
  }, [probeIdleNodes]);

  const hasActiveBatches = batches.some((b) => b.status === 'active');
  useEffect(() => {
    if (!hasActiveBatches) return;
    const t = window.setInterval(() => {
      void loadQueueAndPool();
    }, 5000);
    return () => window.clearInterval(t);
  }, [hasActiveBatches, loadQueueAndPool]);

  const inspectUploaded = useCallback(
    async (ids: string[], checkDedup: boolean) => {
      if (ids.length === 0) return {};
      try {
        const res = await apiFetch<{ results: Record<string, AttachmentScopeParseResult> }>(
          '/api/dispatch/attachments/inspect',
          {
            method: 'POST',
            body: JSON.stringify({
              attachment_ids: ids,
              scope_mode: 'auto',
              check_dedup: checkDedup,
            }),
          },
        );
        return res.results || {};
      } catch {
        return {};
      }
    },
    [],
  );

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    try {
      const uploadedAtts: TemplateAttachmentRecord[] = [];
      for (const f of Array.from(fileList)) {
        const res = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>(
          '/api/attachments/upload',
          f,
        );
        uploadedAtts.push(res.attachment);
      }
      const inspectMap = await inspectUploaded(
        uploadedAtts.map((a) => a.id),
        dedupTargets,
      );
      setStagedFiles((prev) => [
        ...prev,
        ...uploadedAtts.map((att) => ({ attachment: att, inspect: inspectMap[att.id] })),
      ]);
      notify('success', `已添加 ${uploadedAtts.length} 个文件`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleAppendUpload = async (fileList: FileList | null) => {
    const batchId = appendTargetBatchId;
    if (!batchId || !fileList || fileList.length === 0) return;
    setBusyBatchId(batchId);
    try {
      const uploadedIds: string[] = [];
      for (const f of Array.from(fileList)) {
        const res = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>(
          '/api/attachments/upload',
          f,
        );
        uploadedIds.push(res.attachment.id);
      }
      const res = await apiFetch<{
        dispatched_now: number;
        skipped_pending: number;
        dedup_summary?: FileBatchDedupSummary;
      }>(`/api/dispatch/file-batches/${encodeURIComponent(batchId)}/append`, {
        method: 'POST',
        body: JSON.stringify({
          attachment_ids: uploadedIds,
          dedup_targets: dedupTargets,
          max_pending_queue: queueCap,
          dispatch_immediately: true,
        }),
      });
      await Promise.all([loadQueueAndPool(), onRefresh()]);
      const dupMsg =
        res.dedup_summary && res.dedup_summary.skipped_targets > 0
          ? `（已去重 ${res.dedup_summary.skipped_targets} 条重复目标）`
          : '';
      notify(
        'success',
        `已追加入队：立即派发 ${res.dispatched_now} 个，队列待发 ${res.skipped_pending} 个${dupMsg}`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyBatchId('');
      setAppendTargetBatchId('');
      if (appendInputRef.current) appendInputRef.current.value = '';
    }
  };

  const handleToggleDedup = async (nextVal: boolean) => {
    setDedupTargets(nextVal);
    if (stagedFiles.length === 0) return;
    const inspectMap = await inspectUploaded(
      stagedFiles.map((s) => s.attachment.id),
      nextVal,
    );
    setStagedFiles((prev) =>
      prev.map((item) => ({
        ...item,
        inspect: inspectMap[item.attachment.id] ?? item.inspect,
      })),
    );
  };

  const handleRemoveStaged = async (id: string) => {
    setStagedFiles((prev) => prev.filter((s) => s.attachment.id !== id));
    try {
      await apiFetch(`/api/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch {
      // ignore cleanup error
    }
  };

  const idleNodes = useMemo(() => nodeStatuses.filter((n) => n.is_idle), [nodeStatuses]);
  const goalGatePreview = useMemo(() => {
    const sampleAnchor =
      stagedFiles[0]?.inspect?.sample_targets?.[0] || '/work/uploads/assets.xlsx';
    const expanded = goal
      .replace(/\{file_path\}/g, '/work/uploads/assets.xlsx')
      .replace(/\{target\}/g, sampleAnchor);
    return validateGoalGate(expanded);
  }, [goal, stagedFiles]);

  const handleOneClickDispatch = async () => {
    if (!goal.trim()) {
      notify('error', '请填写任务目标');
      return;
    }

    if (stagedFiles.length > 0) {
      setSubmitting(true);
      try {
        const res = await apiFetch<{
          batch: FileDispatchBatchRecord;
          dispatched_now: number;
          skipped_pending: number;
          node_statuses: NodeIdleStatus[];
          dedup_summary?: FileBatchDedupSummary;
        }>('/api/dispatch/file-batches', {
          method: 'POST',
          body: JSON.stringify({
            label: `极简队列 (${stagedFiles.length} 份)`,
            template_id: selectedTemplateId || undefined,
            attachment_ids: stagedFiles.map((s) => s.attachment.id),
            paused_as_idle: false,
            auto_watch: autoWatch,
            dedup_targets: dedupTargets,
            max_pending_queue: queueCap,
            dispatch_immediately: true,
            config: {
              name_template: '{filename}',
              category: '',
              description_template: description.trim() || DEFAULT_SIMPLE_DESCRIPTION,
              goal_template: goal.trim(),
              scope_mode: 'auto',
              parse_scope_from_file: true,
              llm_template_ids: selectedLlmIds,
              auto_sync_missing_llm: true,
              llm_rotate: true,
              coverage_enabled: true,
              node_ids: [],
              tag_filter: '',
            },
          }),
        });
        if (res.node_statuses?.length > 0) setNodeStatuses(res.node_statuses);
        setStagedFiles([]);
        await Promise.all([loadQueueAndPool(), onRefresh()]);
        const dupNote =
          res.dedup_summary && res.dedup_summary.skipped_targets > 0
            ? `，已自动去重 ${res.dedup_summary.skipped_targets} 条重复目标`
            : '';
        notify(
          res.batch.counts.failed ? 'error' : 'success',
          `已向空闲节点下发 ${res.dispatched_now} 份${
            res.skipped_pending > 0 ? `，剩余 ${res.skipped_pending} 份已进入等待队列` : ''
          }${dupNote}${res.batch.counts.failed ? `，失败 ${res.batch.counts.failed} 份，请查看队列详情` : ''}`,
        );
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    // Text-only quick dispatch to 1 idle node
    if (idleNodes.length === 0) {
      notify('error', '当前无空闲 ARTEX 节点，可上传清单附件加入等待队列');
      return;
    }
    const target = extractFirstTargetFromText(`${goal}\n${description}`);
    if (!target) {
      notify('error', '请上传目标清单文件，或在描述/目标中包含至少一个域名、IP 或 URL');
      return;
    }
    setSubmitting(true);
    try {
      const targetNode = idleNodes[0];
      await apiFetch('/api/jobs/dispatch', {
        method: 'POST',
        body: JSON.stringify({
          targets_text: target,
          node_ids: [targetNode.node_id],
          strategy: 'least_busy',
          name_template: '{target}',
          description_template: description.trim() || `对 ${target} 开展授权安全评估`,
          goal_template: goal.replace(/\{file_path\}/g, target).trim(),
          scope_mode: 'auto',
          llm_template_ids: selectedLlmIds.length > 0 ? selectedLlmIds : undefined,
          auto_sync_missing_llm: true,
          target_gate_mode: 'auto',
          llm_rotate: true,
        }),
      });
      await Promise.all([probeIdleNodes(), onRefresh()]);
      notify('success', `已提交分发任务至「${targetNode.node_name}」：${target}`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDispatchBatchNow = async (batchId: string) => {
    setBusyBatchId(batchId);
    try {
      const res = await apiFetch<{
        dispatched_now: number;
        skipped_pending: number;
        node_statuses: NodeIdleStatus[];
      }>(`/api/dispatch/file-batches/${encodeURIComponent(batchId)}/dispatch-now`, {
        method: 'POST',
        body: '{}',
      });
      if (res.node_statuses?.length > 0) setNodeStatuses(res.node_statuses);
      await Promise.all([loadQueueAndPool(), onRefresh()]);
      notify(
        'success',
        res.dispatched_now > 0
          ? `已向空闲节点续发 ${res.dispatched_now} 份，队列剩余 ${res.skipped_pending} 份`
          : `当前无空闲 ARTEX 节点，剩余 ${res.skipped_pending} 份等待中`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyBatchId('');
    }
  };

  const handleDeleteBatch = async (batchId: string) => {
    setBusyBatchId(batchId);
    try {
      await apiFetch(`/api/dispatch/file-batches/${encodeURIComponent(batchId)}`, { method: 'DELETE' });
      await loadQueueAndPool();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyBatchId('');
    }
  };

  const handleClearAssetPool = async () => {
    setClearingPool(true);
    try {
      const res = await apiFetch<{ deleted: number }>('/api/dispatch/asset-pool', { method: 'DELETE' });
      setClearPoolConfirmOpen(false);
      await loadQueueAndPool();
      if (stagedFiles.length > 0) {
        const inspectMap = await inspectUploaded(
          stagedFiles.map((s) => s.attachment.id),
          dedupTargets,
        );
        setStagedFiles((prev) =>
          prev.map((item) => ({ ...item, inspect: inspectMap[item.attachment.id] ?? item.inspect })),
        );
      }
      notify('success', `已清空 ${res.deleted} 条历史去重目标记录`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setClearingPool(false);
    }
  };

  const pendingQueueFiles = poolSummary?.pending_queue_files ?? 0;

  return (
    <div className="space-y-5">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".xlsx,.xlsm,.xls,.csv,.tsv,.txt,.md,*"
        className="hidden"
        onChange={(e) => void handleUploadFiles(e.target.files)}
      />
      <input
        ref={appendInputRef}
        type="file"
        multiple
        accept=".xlsx,.xlsm,.xls,.csv,.tsv,.txt,.md,*"
        className="hidden"
        onChange={(e) => void handleAppendUpload(e.target.files)}
      />

      {/* Top Simple Dispatch Composer (Modelled directly after Description + Upload + Goal) */}
      <div className="bg-surface border border-line rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-line text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 font-semibold text-sm text-ink">
              <Sparkles className="w-4 h-4 text-brand-fg" /> 一键极简分发
            </span>
            <span
              className={`px-2 py-0.5 rounded-full border font-medium ${
                idleNodes.length > 0
                  ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30'
                  : 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30'
              }`}
            >
              仅派发空闲节点：{idleNodes.length} / {readyNodes.length} 空闲
            </span>
            <button
              type="button"
              disabled={probingIdle}
              onClick={() => void probeIdleNodes()}
              className="inline-flex items-center gap-1 text-ink-muted hover:text-ink"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${probingIdle ? 'animate-spin' : ''}`} /> 检测空闲
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {taskTemplates.length > 0 && (
              <select
                value={selectedTemplateId}
                onChange={(e) => {
                  const id = e.target.value;
                  setSelectedTemplateId(id);
                  const tpl = taskTemplates.find((t) => t.id === id);
                  if (tpl) {
                    setDescription(tpl.description);
                    setGoal(tpl.goal);
                    setSelectedLlmIds(Array.isArray(tpl.llm_template_ids) ? tpl.llm_template_ids : []);
                  }
                }}
                className={`${SELECT_CLS} h-7 text-xs w-48`}
              >
                <option value="">快速填充模板（可选）</option>
                {taskTemplates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            )}
            <label className="inline-flex items-center gap-1.5 cursor-pointer text-ink-secondary">
              <input
                type="checkbox"
                checked={dedupTargets}
                onChange={(e) => void handleToggleDedup(e.target.checked)}
              />
              <span>跨批次目标去重</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer text-ink-secondary">
              <input
                type="checkbox"
                checked={autoWatch}
                onChange={(e) => setAutoWatch(e.target.checked)}
              />
              <span>空闲自动补发</span>
            </label>
          </div>
        </div>

        {/* Field 1: Description */}
        <div>
          <label className="block text-xs font-medium text-ink mb-1.5">描述</label>
          <textarea
            rows={4}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="填写任务执行要求与检查要点；上传附件后会自动把文件路径附带给对应节点 Worker 读取"
            className={`${TEXTAREA_CLS} text-sm leading-relaxed`}
          />
        </div>

        {/* Attachment Upload Strip directly beneath Description */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            void handleUploadFiles(e.dataTransfer.files);
          }}
          className={`flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2.5 text-xs transition-colors ${
            dragging
              ? 'border-brand bg-brand-soft/40'
              : 'border-dashed border-line bg-subtle/40 hover:border-line-strong'
          }`}
        >
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className={`px-3 py-1.5 inline-flex items-center gap-1.5 text-xs ${BTN_SECONDARY}`}
          >
            {uploading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Paperclip className="w-3.5 h-3.5" />
            )}
            上传文件
          </button>
          <span className="text-ink-muted">
            可多选或拖拽 .xlsx / .csv 授权资产清单（最多保留 {queueCap} 份排队，按 1 文件 → 1 空闲节点自动去重分发）
          </span>
        </div>

        {stagedFiles.length > 0 && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-xs">
            {stagedFiles.map((item, idx) => {
              const dup = item.inspect?.duplicate_targets_count ?? 0;
              const fresh = item.inspect?.new_targets_count;
              return (
                <div
                  key={item.attachment.id}
                  className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-line bg-subtle/50"
                >
                  <div className="min-w-0 flex items-center gap-2">
                    <span className="font-mono text-ink-muted shrink-0">#{idx + 1}</span>
                    <FileSpreadsheet className="w-4 h-4 text-emerald-500 shrink-0" />
                    <div className="min-w-0">
                      <div className="font-medium text-ink truncate">{item.attachment.original_name}</div>
                      <div className="text-[11px] text-ink-muted flex flex-wrap gap-2">
                        <span>{formatBytes(item.attachment.size_bytes)}</span>
                        {item.inspect && item.inspect.scopes.length > 0 && (
                          <span className="text-emerald-600 dark:text-emerald-400">
                            {item.inspect.note}
                          </span>
                        )}
                        {dedupTargets && fresh !== undefined && (
                          <span className={dup > 0 ? 'text-amber-500' : 'text-sky-500'}>
                            新增 {fresh} 条{dup > 0 ? ` / 自动过滤 ${dup} 条重复` : ''}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRemoveStaged(item.attachment.id)}
                    className="p-1 text-ink-muted hover:text-rose-500 shrink-0"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* Field 2: Goal */}
        <div>
          <div className="flex items-center justify-between mb-1.5">
            <label className="text-xs font-medium text-ink">目标</label>
            <span
              className={`inline-flex items-center gap-1 text-[11px] font-mono ${
                goalGatePreview.pass ? 'text-emerald-500' : 'text-amber-500'
              }`}
            >
              {goalGatePreview.pass ? (
                <CheckCircle2 className="w-3 h-3" />
              ) : (
                <AlertCircle className="w-3 h-3" />
              )}
              goal_gate ({goalGatePreview.bytes}B / 建议 ≥80B)
            </span>
          </div>
          <textarea
            rows={3}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="明确预期达成的安全测试目标、输出产物与验证标准"
            className={`${TEXTAREA_CLS} text-sm leading-relaxed`}
          />
        </div>

        {/* Optional Per-Task LLM Override */}
        {llmTemplates.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
            <span className="text-ink-muted shrink-0">
              指定本批任务模型（可选，留空走节点默认）：
            </span>
            {llmTemplates.map((lt) => {
              const idx = selectedLlmIds.indexOf(lt.id);
              const active = idx >= 0;
              return (
                <button
                  key={lt.id}
                  type="button"
                  onClick={() =>
                    setSelectedLlmIds((prev) =>
                      prev.includes(lt.id) ? prev.filter((id) => id !== lt.id) : [...prev, lt.id],
                    )
                  }
                  className={`px-2 py-0.5 rounded-md border transition-colors ${
                    active
                      ? 'bg-primary text-primary-ink border-primary'
                      : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                  }`}
                >
                  {active && <span className="mr-1 font-mono opacity-80">#{idx + 1}</span>}
                  {lt.name} ({lt.model})
                </button>
              );
            })}
            {selectedLlmIds.length > 0 && (
              <button
                type="button"
                onClick={() => setSelectedLlmIds([])}
                className="text-ink-muted hover:text-ink underline"
              >
                清除模型指定
              </button>
            )}
          </div>
        )}

        {/* Submit */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="text-xs text-ink-muted">
            {stagedFiles.length > 0
              ? `已上传 ${stagedFiles.length} 份文件 · 将立即分发给 ${Math.min(stagedFiles.length, idleNodes.length)} 台空闲 ARTEX，其余自动入队等待`
              : idleNodes.length > 0
                ? `未上传文件时，将直接下发到空闲节点「${idleNodes[0].node_name}」`
                : '暂无空闲 ARTEX 节点，建议先上传清单文件进入待发缓冲队列'}
          </div>
          <button
            type="button"
            disabled={submitting || !goal.trim()}
            onClick={() => void handleOneClickDispatch()}
            className={`px-5 py-2.5 text-sm inline-flex items-center gap-2 ${
              stagedFiles.length > 0 && idleNodes.length === 0 ? BTN_ACCENT : BTN_PRIMARY
            }`}
          >
            {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
            {stagedFiles.length > 0 && idleNodes.length === 0
              ? `加入待发队列 (${stagedFiles.length} 份)`
              : '一键下发给空闲节点'}
          </button>
        </div>
      </div>

      {/* Authorized Asset Buffer Queue (Cap 10) & Cross-Batch Deduplication Pool */}
      <div className="bg-surface border border-line rounded-xl p-5 space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 font-semibold text-sm text-ink">
              <Clock className="w-4 h-4 text-brand-fg" /> 授权资产缓冲队列 & 去重库
            </span>
            <span className="px-2.5 py-0.5 rounded-full bg-subtle border border-line font-mono text-ink-secondary">
              队列缓冲 {pendingQueueFiles} / {queueCap} 份
            </span>
            <span className="px-2.5 py-0.5 rounded-full bg-sky-500/10 border border-sky-500/30 font-mono text-sky-600 dark:text-sky-300">
              历史已去重目标 {poolSummary?.total_targets ?? 0} 条
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <a
              href={withTokenQuery('/api/dispatch/asset-pool/export?format=xlsx')}
              className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
            >
              <Download className="w-3.5 h-3.5 text-emerald-500" /> 导出已去重资产表 (.xlsx)
            </a>
            <button
              type="button"
              onClick={() => setClearPoolConfirmOpen(true)}
              disabled={(poolSummary?.total_targets ?? 0) === 0}
              className={`px-3 py-1.5 inline-flex items-center gap-1.5 text-rose-500 ${BTN_SECONDARY}`}
            >
              <Trash2 className="w-3.5 h-3.5" /> 清空去重库
            </button>
            <button
              type="button"
              onClick={() => void loadQueueAndPool()}
              className={`px-2.5 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
            >
              <RefreshCw className="w-3.5 h-3.5" /> 刷新
            </button>
          </div>
        </div>

        {/* Queue Capacity Bar */}
        <div className="w-full h-2 rounded-full bg-subtle overflow-hidden border border-line">
          <div
            className="h-full bg-brand transition-all"
            style={{ width: `${Math.min(100, Math.round((pendingQueueFiles / queueCap) * 100))}%` }}
          />
        </div>

        {batches.length === 0 ? (
          <div className="py-8 text-center text-ink-muted border border-dashed border-line rounded-xl">
            当前暂无待发文件队列；在上方上传多份授权 .xlsx/.csv 并点击「一键下发给空闲节点」即可自动入队并持续去重补发。
          </div>
        ) : (
          <div className="space-y-3">
            {batches.slice(0, 6).map((b) => {
              const busy = busyBatchId === b.id;
              return (
                <div key={b.id} className="border border-line rounded-xl overflow-hidden bg-subtle/20">
                  <div className="px-4 py-2.5 bg-subtle/50 border-b border-line flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-ink">{b.label}</span>
                      <StatusBadge
                        status={
                          b.status === 'completed'
                            ? 'success'
                            : b.status === 'active'
                              ? 'running'
                              : b.status === 'cancelled'
                                ? 'stopped'
                                : 'partial'
                        }
                        label={
                          b.status === 'completed'
                            ? '已完成'
                            : b.status === 'active'
                              ? '监听补发中'
                              : b.status === 'cancelled'
                                ? '已取消'
                                : '已暂停'
                        }
                      />
                      <span className="font-mono text-ink-muted">
                        已发 {b.counts.dispatched}/{b.counts.total}
                        {b.counts.pending > 0 ? ` · 排队 ${b.counts.pending}` : ''}
                        {b.counts.failed > 0 ? ` · 失败 ${b.counts.failed}` : ''}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={busy || pendingQueueFiles >= queueCap}
                        onClick={() => {
                          setAppendTargetBatchId(b.id);
                          appendInputRef.current?.click();
                        }}
                        className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                      >
                        <Plus className="w-3 h-3" /> 追加文件
                      </button>
                      {b.counts.pending > 0 && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDispatchBatchNow(b.id)}
                          className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                        >
                          {busy ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Upload className="w-3 h-3" />
                          )}
                          立即派发空闲 ({b.counts.pending})
                        </button>
                      )}
                      {b.counts.failed > 0 && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void apiFetch(`/api/dispatch/file-batches/${encodeURIComponent(b.id)}/retry-failed`, {
                              method: 'POST',
                              body: '{}',
                            }).then(() => loadQueueAndPool())
                          }
                          className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                        >
                          <RotateCcw className="w-3 h-3" /> 重试
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDeleteBatch(b.id)}
                        className="p-1 text-ink-muted hover:text-rose-500"
                        title="删除队列记录"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="divide-y divide-line">
                    {b.items.map((it) => (
                      <div
                        key={it.id}
                        className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 hover:bg-subtle/40"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono text-ink-muted">#{it.seq}</span>
                          <span className="font-medium text-ink truncate">{it.file_name}</span>
                          {it.parsed_scope_note && (
                            <span className="text-ink-muted truncate max-w-[280px]">
                              {it.parsed_scope_note}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <StatusBadge
                            status={
                              it.status === 'dispatched'
                                ? 'success'
                                : it.status === 'failed'
                                  ? 'error'
                                  : it.status === 'dispatching'
                                    ? 'running'
                                    : it.status === 'cancelled'
                                      ? 'stopped'
                                      : 'partial'
                            }
                            label={
                              it.status === 'dispatched'
                                ? '已派发'
                                : it.status === 'failed'
                                  ? '失败'
                                  : it.status === 'dispatching'
                                    ? '下发中'
                                    : it.status === 'cancelled'
                                      ? '已取消'
                                      : '等待空闲'
                            }
                          />
                          {it.assigned_node_name && (
                            <span className="font-medium text-brand-fg">{it.assigned_node_name}</span>
                          )}
                          {it.remote_task_id && it.assigned_node_id && (
                            <button
                              type="button"
                              onClick={() => onOpenSession(it.assigned_node_id, it.remote_task_id)}
                              className="font-mono text-brand-fg hover:underline inline-flex items-center gap-1"
                            >
                              #{it.remote_task_id} <MessageSquare className="w-3 h-3" />
                            </button>
                          )}
                          {it.error && (
                            <span className="text-rose-500 max-w-[200px] truncate" title={it.error}>
                              {it.error}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <ConfirmModal
        open={clearPoolConfirmOpen}
        onClose={() => setClearPoolConfirmOpen(false)}
        onConfirm={() => void handleClearAssetPool()}
        busy={clearingPool}
        title="清空全局资产去重记录"
        message={`确认清空已记录的 ${poolSummary?.total_targets ?? 0} 条历史资产指纹吗？清空后再次上传相同目标文件将不再被自动跳过。`}
        confirmLabel="确认清空"
      />
    </div>
  );
};
