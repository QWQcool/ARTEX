import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Download,
  FileSpreadsheet,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile, withTokenQuery } from '../api';
import { formatBytes, STARTER_TASK_TEMPLATES } from '../taskTemplates';
import { ConfirmModal } from './ConfirmModal';
import { StatusBadge } from './StatusBadge';
import {
  emptyTemplateDraft,
  SCOPE_MODE_OPTIONS,
  TaskTemplateEditor,
  templateToDraft,
  type TaskTemplateDraft,
} from './TaskTemplateEditor';
import { BTN_ACCENT, BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS } from './ui';
import type {
  AssetPoolSummary,
  AttachmentScopeParseResult,
  AutoSyncStatus,
  ClusterTaskCategoryItem,
  FileBatchDedupSummary,
  FileDispatchBatchRecord,
  LLMTemplatePublic,
  NavTab,
  NodeIdleStatus,
  NodePublic,
  ScopeKindMode,
  TaskTemplateRecord,
  TemplateAttachmentRecord,
} from '../types';

interface FileDispatchPanelProps {
  nodes: NodePublic[];
  taskTemplates: TaskTemplateRecord[];
  llmTemplates: LLMTemplatePublic[];
  clusterCategories?: ClusterTaskCategoryItem[];
  onRefreshCategories?: () => void;
  loadingCategories?: boolean;
  preselectedTemplateId: string | null;
  onClearPreselectedTemplate: () => void;
  onNavigate: (tab: NavTab) => void;
  onOpenSession: (nodeId: string, taskId?: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

interface StagedFileItem {
  attachment: TemplateAttachmentRecord;
  inspect?: AttachmentScopeParseResult;
}

function buildInitialDraft(taskTemplates: TaskTemplateRecord[]): { tplId: string; tplName: string; draft: TaskTemplateDraft } {
  const xlsxStarter = STARTER_TASK_TEMPLATES.find((s) => s.name.includes('.xlsx')) || STARTER_TASK_TEMPLATES[0];
  const preferredTpl =
    taskTemplates.find((t) => /xlsx|清单/i.test(`${t.name} ${t.category}`)) || null;
  if (preferredTpl) {
    const d = templateToDraft(preferredTpl);
    return {
      tplId: preferredTpl.id,
      tplName: preferredTpl.name,
      draft: {
        ...d,
        name_template: d.name_template && d.name_template !== '{target}' ? d.name_template : '{filename}',
      },
    };
  }
  return {
    tplId: '',
    tplName: '',
    draft: {
      ...emptyTemplateDraft(),
      category: xlsxStarter.category,
      name_template: xlsxStarter.name_template || '{filename}',
      description: xlsxStarter.description,
      goal: xlsxStarter.goal,
      scope_mode: xlsxStarter.scope_mode,
      timeout_seconds: xlsxStarter.timeout_seconds,
      llm_rotate: xlsxStarter.llm_rotate,
    },
  };
}

export const FileDispatchPanel: React.FC<FileDispatchPanelProps> = ({
  nodes,
  taskTemplates,
  llmTemplates,
  clusterCategories = [],
  onRefreshCategories,
  loadingCategories = false,
  preselectedTemplateId,
  onClearPreselectedTemplate,
  onNavigate,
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

  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(() => buildInitialDraft(taskTemplates).tplId);
  const [selectedTemplateName, setSelectedTemplateName] = useState<string>(() => buildInitialDraft(taskTemplates).tplName);
  const [draft, setDraft] = useState<TaskTemplateDraft>(() => buildInitialDraft(taskTemplates).draft);
  const [editorOpen, setEditorOpen] = useState(false);

  // Dispatch rule switches
  const [parseScopeFromFile, setParseScopeFromFile] = useState(true);
  const [pausedAsIdle, setPausedAsIdle] = useState(false);
  const [autoWatch, setAutoWatch] = useState(true);
  const [dedupTargets, setDedupTargets] = useState(true);
  const queueCap = 10;
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);

  // Uploaded files staged for 1:1 file -> node dispatch
  const [stagedFiles, setStagedFiles] = useState<StagedFileItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const appendFileInputRef = useRef<HTMLInputElement>(null);
  const [appendTargetBatchId, setAppendTargetBatchId] = useState('');

  // Real-time node idle status
  const [nodeStatuses, setNodeStatuses] = useState<NodeIdleStatus[]>([]);
  const [probingIdle, setProbingIdle] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Persistent queue batches & Asset Pool dedup summary
  const [batches, setBatches] = useState<FileDispatchBatchRecord[]>([]);
  const [schedulerStatus, setSchedulerStatus] = useState<AutoSyncStatus | null>(null);
  const [poolSummary, setPoolSummary] = useState<AssetPoolSummary | null>(null);
  const [busyBatchId, setBusyBatchId] = useState('');
  const [clearPoolOpen, setClearPoolOpen] = useState(false);
  const [clearingPool, setClearingPool] = useState(false);

  const categories = useMemo(() => {
    const s = new Set<string>();
    for (const t of taskTemplates) {
      if (t.category.trim()) s.add(t.category.trim());
    }
    return Array.from(s).sort();
  }, [taskTemplates]);

  const applyTemplate = useCallback(
    (tplId: string) => {
      setSelectedTemplateId(tplId);
      const tpl = taskTemplates.find((t) => t.id === tplId);
      if (!tpl) {
        setSelectedTemplateName('');
        return;
      }
      setSelectedTemplateName(tpl.name);
      const d = templateToDraft(tpl);
      setDraft({
        ...d,
        name_template: d.name_template && d.name_template !== '{target}' ? d.name_template : '{filename}',
      });
    },
    [taskTemplates],
  );

  useEffect(() => {
    if (!preselectedTemplateId) return;
    applyTemplate(preselectedTemplateId);
    onClearPreselectedTemplate();
  }, [preselectedTemplateId, applyTemplate, onClearPreselectedTemplate]);

  const loadBatches = useCallback(async () => {
    try {
      const [res, poolRes] = await Promise.all([
        apiFetch<{ batches: FileDispatchBatchRecord[]; scheduler: AutoSyncStatus | null }>(
          '/api/dispatch/file-batches?limit=30',
        ),
        apiFetch<AssetPoolSummary>('/api/dispatch/asset-pool?limit=30'),
      ]);
      setBatches(res.batches || []);
      setSchedulerStatus(res.scheduler || null);
      setPoolSummary(poolRes);
    } catch {
      // ignore initial load errors
    }
  }, []);

  const probeIdleNodes = useCallback(
    async (opts?: { nodeIds?: string[]; pausedIdle?: boolean }) => {
      const nIds = opts?.nodeIds ?? selectedNodeIds;
      const pIdle = opts?.pausedIdle ?? pausedAsIdle;
      setProbingIdle(true);
      try {
        const qs = new URLSearchParams();
        if (nIds.length > 0) qs.set('node_ids', nIds.join(','));
        qs.set('paused_as_idle', pIdle ? '1' : '0');
        const res = await apiFetch<{ nodes: NodeIdleStatus[] }>(`/api/dispatch/idle-nodes?${qs.toString()}`);
        setNodeStatuses(res.nodes || []);
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err));
      } finally {
        setProbingIdle(false);
      }
    },
    [selectedNodeIds, pausedAsIdle, notify],
  );

  useEffect(() => {
    void loadBatches();
  }, [loadBatches]);

  useEffect(() => {
    if (readyNodes.length === 0) {
      setNodeStatuses([]);
      return;
    }
    void probeIdleNodes();
  }, [readyNodes.length, probeIdleNodes]);

  // Auto-poll active batches every 5s so background auto-watch updates live
  const hasActiveBatches = batches.some((b) => b.status === 'active');
  useEffect(() => {
    if (!hasActiveBatches) return;
    const t = window.setInterval(() => {
      void loadBatches();
    }, 5000);
    return () => window.clearInterval(t);
  }, [hasActiveBatches, loadBatches]);

  const handleUploadStagedFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    try {
      const uploadedAtts: TemplateAttachmentRecord[] = [];
      for (const f of Array.from(fileList)) {
        const res = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>('/api/attachments/upload', f);
        uploadedAtts.push(res.attachment);
      }
      let inspectMap: Record<string, AttachmentScopeParseResult> = {};
      if (parseScopeFromFile && uploadedAtts.length > 0) {
        try {
          const insRes = await apiFetch<{ results: Record<string, AttachmentScopeParseResult> }>(
            '/api/dispatch/attachments/inspect',
            {
              method: 'POST',
              body: JSON.stringify({
                attachment_ids: uploadedAtts.map((a) => a.id),
                scope_mode: draft.scope_mode,
                check_dedup: dedupTargets,
              }),
            },
          );
          inspectMap = insRes.results || {};
        } catch {
          // non-fatal; server also parses at dispatch time
        }
      }
      setStagedFiles((prev) => [
        ...prev,
        ...uploadedAtts.map((att) => ({ attachment: att, inspect: inspectMap[att.id] })),
      ]);
      notify('success', `已添加 ${uploadedAtts.length} 个分发附件`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  // Re-inspect staged files when parseScopeFromFile, scope_mode, or dedupTargets changes
  const reinspectStaged = async (
    mode = draft.scope_mode,
    enabled = parseScopeFromFile,
    dedup = dedupTargets,
  ) => {
    if ((!enabled && !dedup) || stagedFiles.length === 0) return;
    try {
      const res = await apiFetch<{ results: Record<string, AttachmentScopeParseResult> }>(
        '/api/dispatch/attachments/inspect',
        {
          method: 'POST',
          body: JSON.stringify({
            attachment_ids: stagedFiles.map((s) => s.attachment.id),
            scope_mode: mode,
            check_dedup: dedup,
          }),
        },
      );
      setStagedFiles((prev) =>
        prev.map((item) => ({
          ...item,
          inspect: res.results?.[item.attachment.id] ?? item.inspect,
        })),
      );
    } catch {
      // ignore
    }
  };

  const handleAppendBatchFiles = async (fileList: FileList | null) => {
    const batchId = appendTargetBatchId;
    if (!batchId || !fileList || fileList.length === 0) return;
    setBusyBatchId(batchId);
    try {
      const uploadedIds: string[] = [];
      for (const f of Array.from(fileList)) {
        const res = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>('/api/attachments/upload', f);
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
      await Promise.all([loadBatches(), onRefresh()]);
      const dupMsg =
        res.dedup_summary && res.dedup_summary.skipped_targets > 0
          ? `（已去重 ${res.dedup_summary.skipped_targets} 条重复目标）`
          : '';
      notify(
        'success',
        `已追加到队列：立即分发 ${res.dispatched_now} 个，剩余待发 ${res.skipped_pending} 个${dupMsg}`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyBatchId('');
      setAppendTargetBatchId('');
      if (appendFileInputRef.current) appendFileInputRef.current.value = '';
    }
  };

  const handleClearAssetPool = async () => {
    setClearingPool(true);
    try {
      const res = await apiFetch<{ deleted: number }>('/api/dispatch/asset-pool', { method: 'DELETE' });
      setClearPoolOpen(false);
      await loadBatches();
      await reinspectStaged(draft.scope_mode, parseScopeFromFile, dedupTargets);
      notify('success', `已清空 ${res.deleted} 条历史去重记录`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setClearingPool(false);
    }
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
  const immediateCount = Math.min(stagedFiles.length, idleNodes.length);
  const queuedOverflowCount = Math.max(0, stagedFiles.length - idleNodes.length);

  const handleCreateFileBatch = async () => {
    if (stagedFiles.length === 0) {
      notify('error', '请先上传至少一个 .xlsx 或清单附件');
      return;
    }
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
          label: `${selectedTemplateName || '附件清单'} (${stagedFiles.length} 个文件)`,
          template_id: selectedTemplateId || '',
          template_name: selectedTemplateName || '',
          attachment_ids: stagedFiles.map((s) => s.attachment.id),
          paused_as_idle: pausedAsIdle,
          auto_watch: autoWatch,
          dedup_targets: dedupTargets,
          max_pending_queue: queueCap,
          dispatch_immediately: true,
          config: {
            name_template: draft.name_template || '{filename}',
            category: draft.category,
            description_template: draft.description,
            goal_template: draft.goal,
            intercept_rules: draft.intercept_rules.filter((r) => r.pattern.trim() !== ''),
            credentials: draft.credentials.filter((c) => c.domain.trim() && c.username.trim()),
            source_task_ids: draft.linked_task_hint
              .split(/[,\s]+/)
              .map((s) => s.trim())
              .filter(Boolean),
            template_attachment_ids: draft.attachments.map((a) => a.id),
            llm_template_ids: draft.llm_template_ids,
            auto_sync_missing_llm: true,
            scope_mode: draft.scope_mode,
            parse_scope_from_file: parseScopeFromFile,
            timeout_seconds: Number(draft.timeout_seconds) || 0,
            plan_heartbeat_seconds: Math.max(600, Number(draft.plan_heartbeat_seconds) || 600),
            target_gate: (draft.target_gate_mode || 'auto') !== 'off',
            target_gate_mode: draft.target_gate_mode || 'auto',
            seed_first_intent: draft.seed_first_intent,
            llm_rotate: draft.llm_rotate,
            coverage_enabled: draft.coverage_enabled,
            node_ids: selectedNodeIds,
            tag_filter: '',
          },
        }),
      });

      if (res.node_statuses?.length > 0) setNodeStatuses(res.node_statuses);
      setStagedFiles([]);
      await loadBatches();
      await onRefresh();
      const dupNote =
        res.dedup_summary && res.dedup_summary.skipped_targets > 0
          ? `（已去重 ${res.dedup_summary.skipped_targets} 条历史重复目标）`
          : '';
      notify(
        'success',
        `已向空闲节点分发 ${res.dispatched_now} 个文件${
          res.skipped_pending > 0
            ? `，剩余 ${res.skipped_pending} 个因无空闲节点已保留在待发队列`
            : '，全部文件已分发完成'
        }${dupNote}`,
      );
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
        batch: FileDispatchBatchRecord;
        dispatched_now: number;
        skipped_pending: number;
        node_statuses: NodeIdleStatus[];
      }>(`/api/dispatch/file-batches/${encodeURIComponent(batchId)}/dispatch-now`, {
        method: 'POST',
        body: '{}',
      });
      if (res.node_statuses?.length > 0) setNodeStatuses(res.node_statuses);
      await loadBatches();
      await onRefresh();
      notify(
        'success',
        res.dispatched_now > 0
          ? `本轮续发 ${res.dispatched_now} 个文件，剩余待发 ${res.skipped_pending} 个`
          : `当前无空闲 ARTEX 节点，剩余 ${res.skipped_pending} 个文件等待中`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyBatchId('');
    }
  };

  const handlePatchBatch = async (
    batchId: string,
    patch: { auto_watch?: boolean; paused_as_idle?: boolean },
  ) => {
    setBusyBatchId(batchId);
    try {
      await apiFetch(`/api/dispatch/file-batches/${encodeURIComponent(batchId)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      await loadBatches();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyBatchId('');
    }
  };

  const handleRetryFailed = async (batchId: string) => {
    setBusyBatchId(batchId);
    try {
      const res = await apiFetch<{ dispatched_now: number }>(
        `/api/dispatch/file-batches/${encodeURIComponent(batchId)}/retry-failed`,
        { method: 'POST', body: '{}' },
      );
      await loadBatches();
      notify('success', `已触发失败文件重发（本轮下发 ${res.dispatched_now} 个）`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyBatchId('');
    }
  };

  const handleCancelPending = async (batchId: string) => {
    setBusyBatchId(batchId);
    try {
      await apiFetch(`/api/dispatch/file-batches/${encodeURIComponent(batchId)}/cancel-pending`, {
        method: 'POST',
        body: '{}',
      });
      await loadBatches();
      notify('success', '已取消剩余待发文件');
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
      await loadBatches();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyBatchId('');
    }
  };

  const renderPreviewName = (fileName: string) => {
    const base = fileName.replace(/\.[^.]+$/, '') || fileName;
    const tpl = draft.name_template || '{filename}';
    return tpl.replace(/\{filename\}/g, base).replace(/\{file\}/g, fileName).replace(/\{target\}/g, base);
  };

  return (
    <div className="space-y-5">
      {/* Step 1 + Step 2: Template & Multi-file Upload */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        <div className="xl:col-span-8 space-y-5">
          {/* Card 1: Template + Dispatch Options */}
          <div className="bg-surface border border-line rounded-xl p-5 space-y-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-sm text-ink">1. 选择任务模板与调度开关</div>
              <button
                type="button"
                onClick={() => onNavigate('templates')}
                className="text-brand-fg hover:underline inline-flex items-center gap-1"
              >
                <Settings2 className="w-3.5 h-3.5" /> 去模板库管理 / 从 ARTEX 导入
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="md:col-span-2">
                <label className="block text-ink-secondary font-medium mb-1">任务模板（变量作用于每份附件）</label>
                <select
                  value={selectedTemplateId}
                  onChange={(e) => applyTemplate(e.target.value)}
                  className={SELECT_CLS}
                >
                  <option value="">预置附件清单默认模板（自定义）</option>
                  {taskTemplates.map((tpl) => (
                    <option key={tpl.id} value={tpl.id}>
                      {tpl.name}
                      {tpl.category ? ` [${tpl.category}]` : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-ink-secondary font-medium mb-1">
                  任务命名模板（可用 {'{filename}'}）
                </label>
                <input
                  value={draft.name_template}
                  onChange={(e) => setDraft({ ...draft, name_template: e.target.value })}
                  placeholder="{filename}"
                  className={`${INPUT_CLS} font-mono`}
                />
              </div>
            </div>

            {/* Rule toggles requested by user */}
            <div className="grid grid-cols-1 md:grid-cols-4 gap-2.5 pt-1">
              <label className="flex items-start gap-2 rounded-lg border border-line bg-subtle/40 p-2.5 cursor-pointer hover:border-line-strong">
                <input
                  type="checkbox"
                  className="mt-0.5 shrink-0"
                  checked={parseScopeFromFile}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setParseScopeFromFile(checked);
                    void reinspectStaged(draft.scope_mode, checked, dedupTargets);
                  }}
                />
                <span>
                  <span className="font-medium text-ink block">自动解析 .xlsx 写入 Scope</span>
                  <span className="text-[11px] text-ink-muted">无法解析时自动上传原文件由 Agent 读取</span>
                </span>
              </label>

              <label className="flex items-start gap-2 rounded-lg border border-line bg-subtle/40 p-2.5 cursor-pointer hover:border-line-strong">
                <input
                  type="checkbox"
                  className="mt-0.5 shrink-0"
                  checked={dedupTargets}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setDedupTargets(checked);
                    void reinspectStaged(draft.scope_mode, parseScopeFromFile, checked);
                  }}
                />
                <span>
                  <span className="font-medium text-ink block">跨批次目标全局去重</span>
                  <span className="text-[11px] text-ink-muted">队列保持 ≤{queueCap} 份并自动过滤重复目标</span>
                </span>
              </label>

              <label className="flex items-start gap-2 rounded-lg border border-line bg-subtle/40 p-2.5 cursor-pointer hover:border-line-strong">
                <input
                  type="checkbox"
                  className="mt-0.5 shrink-0"
                  checked={pausedAsIdle}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setPausedAsIdle(checked);
                    void probeIdleNodes({ pausedIdle: checked });
                  }}
                />
                <span>
                  <span className="font-medium text-ink block">暂停 (paused) 视为空闲</span>
                  <span className="text-[11px] text-ink-muted">默认仅 0 运行且 0 暂停任务算空闲</span>
                </span>
              </label>

              <label className="flex items-start gap-2 rounded-lg border border-line bg-subtle/40 p-2.5 cursor-pointer hover:border-line-strong">
                <input
                  type="checkbox"
                  className="mt-0.5 shrink-0"
                  checked={autoWatch}
                  onChange={(e) => setAutoWatch(e.target.checked)}
                />
                <span>
                  <span className="font-medium text-ink block">后台定时自动补发剩余</span>
                  <span className="text-[11px] text-ink-muted">每 20s 探测节点空闲并自动续发未发文件</span>
                </span>
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
              <div>
                <label className="block text-ink-secondary font-medium mb-1">Scope 写入模式</label>
                <select
                  value={draft.scope_mode}
                  onChange={(e) => {
                    const nextMode = e.target.value as ScopeKindMode;
                    setDraft({ ...draft, scope_mode: nextMode });
                    void reinspectStaged(nextMode, parseScopeFromFile);
                  }}
                  className={SELECT_CLS}
                >
                  {SCOPE_MODE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-ink-secondary font-medium mb-1">
                  关联任务 Source Task IDs（可选）
                </label>
                <input
                  value={draft.linked_task_hint}
                  onChange={(e) => setDraft({ ...draft, linked_task_hint: e.target.value })}
                  placeholder="逗号分隔上游任务 ID，如 12, 15"
                  className={`${INPUT_CLS} font-mono`}
                />
              </div>
            </div>

            {draft.attachments.length > 0 && (
              <div className="text-[11px] text-brand-fg bg-brand-soft/60 border border-brand-fg/20 rounded-lg px-3 py-1.5">
                + {draft.attachments.length} 个模板公共附件将随每份 .xlsx 一起下发至目标节点
              </div>
            )}

            <div className="border-t border-line pt-2.5">
              <button
                type="button"
                onClick={() => setEditorOpen((v) => !v)}
                className="flex items-center gap-1.5 text-ink-secondary hover:text-ink font-medium"
              >
                {editorOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                <span>展开微调模板正文 / LLM 配置链 / 规则与凭据 / 高级设置</span>
              </button>
              {editorOpen && (
                <div className="pt-3">
                  <TaskTemplateEditor
                    draft={draft}
                    onChange={(next) => {
                      const modeChanged = next.scope_mode !== draft.scope_mode;
                      setDraft(next);
                      if (modeChanged) void reinspectStaged(next.scope_mode, parseScopeFromFile);
                    }}
                    existingCategories={categories}
                    clusterCategories={clusterCategories}
                    onRefreshCategories={onRefreshCategories}
                    loadingCategories={loadingCategories}
                    llmTemplates={llmTemplates}
                    onNavigate={onNavigate}
                    notify={notify}
                    hideTemplateName
                  />
                </div>
              )}
            </div>
          </div>

          {/* Card 2: Multi-.xlsx Upload & Scope Parse Preview */}
          <div className="bg-surface border border-line rounded-xl p-5 space-y-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-sm text-ink">
                2. 上传多份 .xlsx 附件变量（每份文件 1:1 分配给 1 台空闲 ARTEX）
              </div>
              {stagedFiles.length > 0 && (
                <button
                  type="button"
                  onClick={() => setStagedFiles([])}
                  className="text-ink-muted hover:text-rose-500"
                >
                  清空已选 ({stagedFiles.length})
                </button>
              )}
            </div>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".xlsx,.xlsm,.xls,.csv,.tsv,.txt,*"
              className="hidden"
              onChange={(e) => void handleUploadStagedFiles(e.target.files)}
            />

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                void handleUploadStagedFiles(e.dataTransfer.files);
              }}
              onClick={() => !uploading && fileInputRef.current?.click()}
              className={`border-2 border-dashed rounded-xl py-8 px-4 text-center cursor-pointer transition-colors space-y-2 ${
                dragging
                  ? 'border-brand bg-brand-soft/40'
                  : 'border-line hover:border-line-strong bg-subtle/30'
              }`}
            >
              {uploading ? (
                <Loader2 className="w-7 h-7 mx-auto text-brand-fg animate-spin" />
              ) : (
                <Upload className="w-7 h-7 mx-auto text-brand-fg" />
              )}
              <div className="font-medium text-ink">
                {uploading ? '正在上传并解析 .xlsx Scope...' : '点击或拖拽上传多份 .xlsx / .csv 附件'}
              </div>
              <div className="text-[11px] text-ink-muted">
                按当前顺序 1:1 分配给实时空闲节点；每台空闲 ARTEX 仅收到对应的那 1 份文件，无空闲机器的保留在待发队列
              </div>
            </div>

            {stagedFiles.length > 0 && (
              <div className="border border-line rounded-xl overflow-hidden">
                <table className="w-full text-left border-collapse text-xs">
                  <thead className="bg-subtle text-ink-muted border-b border-line">
                    <tr>
                      <th className="p-2.5 w-10">#</th>
                      <th className="p-2.5 whitespace-nowrap">文件名 / 大小</th>
                      <th className="p-2.5 whitespace-nowrap">任务名预览</th>
                      <th className="p-2.5 whitespace-nowrap">Scope 自动解析结果</th>
                      <th className="p-2.5 whitespace-nowrap">本次分配预测</th>
                      <th className="p-2.5 w-10 text-right">移除</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {stagedFiles.map((item, idx) => {
                      const assignedNode = idleNodes[idx];
                      return (
                        <tr key={item.attachment.id} className="hover:bg-subtle/50">
                          <td className="p-2.5 font-mono text-ink-muted">{idx + 1}</td>
                          <td className="p-2.5">
                            <div className="flex items-center gap-1.5 font-medium text-ink">
                              <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                              <span className="truncate max-w-[180px]" title={item.attachment.original_name}>
                                {item.attachment.original_name}
                              </span>
                            </div>
                            <div className="text-[11px] font-mono text-ink-muted">
                              {formatBytes(item.attachment.size_bytes)}
                            </div>
                          </td>
                          <td className="p-2.5 font-mono text-ink-secondary truncate max-w-[160px]">
                            {renderPreviewName(item.attachment.original_name)}
                          </td>
                          <td className="p-2.5">
                            {!parseScopeFromFile ? (
                              <span className="text-ink-muted">关闭解析 · 由 Agent 读取原文件</span>
                            ) : item.inspect && item.inspect.scopes.length > 0 ? (
                              <div className="space-y-0.5">
                                <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                                  <CheckCircle2 className="w-3 h-3" /> {item.inspect.note}
                                </span>
                                {item.inspect.sample_targets.length > 0 && (
                                  <div className="text-[10px] font-mono text-ink-muted truncate max-w-[200px]">
                                    {item.inspect.sample_targets.slice(0, 3).join(', ')}
                                  </div>
                                )}
                                {dedupTargets && item.inspect.new_targets_count !== undefined && (
                                  <div
                                    className={`text-[10px] ${
                                      (item.inspect.duplicate_targets_count ?? 0) > 0 ? 'text-amber-500' : 'text-sky-500'
                                    }`}
                                  >
                                    新目标 {item.inspect.new_targets_count}
                                    {(item.inspect.duplicate_targets_count ?? 0) > 0
                                      ? ` / 跳过重复 ${item.inspect.duplicate_targets_count}`
                                      : ''}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <span className="text-amber-600 dark:text-amber-400">
                                {item.inspect?.note || '未识别到 Scope · 将由 Agent 读取原文件'}
                              </span>
                            )}
                          </td>
                          <td className="p-2.5 whitespace-nowrap">
                            {assignedNode ? (
                              <span className="px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400 font-medium">
                                → {assignedNode.node_name}
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-400">
                                无空闲节点 · 入队列
                              </span>
                            )}
                          </td>
                          <td className="p-2.5 text-right">
                            <button
                              type="button"
                              onClick={() => void handleRemoveStaged(item.attachment.id)}
                              className="text-ink-muted hover:text-rose-500 p-1"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {/* Right Panel: Real-time Node Idle Status & Launch */}
        <div className="xl:col-span-4 xl:sticky xl:top-6 space-y-4 text-xs">
          <div className="bg-surface border border-line rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-sm text-ink">3. 实时空闲节点检测</span>
              <button
                type="button"
                disabled={probingIdle}
                onClick={() => void probeIdleNodes()}
                className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
              >
                <RefreshCw className={`w-3 h-3 ${probingIdle ? 'animate-spin' : ''}`} /> 刷新空闲状态
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="bg-subtle border border-line rounded-lg py-2 px-1">
                <div className="text-[11px] text-ink-muted">实时空闲</div>
                <div className="text-lg font-bold text-emerald-500 tabular-nums">{idleNodes.length}</div>
              </div>
              <div className="bg-subtle border border-line rounded-lg py-2 px-1">
                <div className="text-[11px] text-ink-muted">立即分发</div>
                <div className="text-lg font-bold text-brand-fg tabular-nums">{immediateCount}</div>
              </div>
              <div className="bg-subtle border border-line rounded-lg py-2 px-1">
                <div className="text-[11px] text-ink-muted">暂入队列</div>
                <div className="text-lg font-bold text-amber-500 tabular-nums">{queuedOverflowCount}</div>
              </div>
            </div>

            {/* Optional Candidate Filter */}
            {readyNodes.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-ink-muted">
                  <span>
                    候选节点池（{selectedNodeIds.length === 0 ? `全部 ${readyNodes.length} 台` : `限定 ${selectedNodeIds.length} 台`}）
                  </span>
                  {selectedNodeIds.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedNodeIds([]);
                        void probeIdleNodes({ nodeIds: [] });
                      }}
                      className="text-brand-fg hover:underline"
                    >
                      重置全选
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {readyNodes.map((n) => {
                    const active = selectedNodeIds.includes(n.id);
                    return (
                      <button
                        key={n.id}
                        type="button"
                        onClick={() => {
                          const next = active
                            ? selectedNodeIds.filter((id) => id !== n.id)
                            : [...selectedNodeIds, n.id];
                          setSelectedNodeIds(next);
                          void probeIdleNodes({ nodeIds: next });
                        }}
                        className={`px-2 py-1 rounded border text-[11px] transition-colors ${
                          active
                            ? 'bg-primary text-primary-ink border-primary'
                            : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                        }`}
                      >
                        {n.name}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Live Idle Status List */}
            <div className="max-h-56 overflow-y-auto border border-line rounded-lg divide-y divide-line">
              {nodeStatuses.length === 0 ? (
                <div className="p-4 text-center text-ink-muted">暂无就绪 ARTEX 节点</div>
              ) : (
                nodeStatuses.map((ns) => (
                  <div key={ns.node_id} className="px-3 py-2 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-medium text-ink truncate">{ns.node_name}</div>
                      <div className="text-[11px] text-ink-muted truncate">{ns.reason}</div>
                    </div>
                    <StatusBadge
                      status={ns.is_idle ? 'running' : ns.reachable ? 'partial' : 'error'}
                      label={ns.is_idle ? '空闲' : ns.reachable ? '忙碌' : '离线'}
                    />
                  </div>
                ))
              )}
            </div>

            <button
              type="button"
              disabled={submitting || stagedFiles.length === 0}
              onClick={() => void handleCreateFileBatch()}
              className={`w-full py-2.5 text-sm flex items-center justify-center gap-1.5 ${
                immediateCount > 0 ? BTN_PRIMARY : BTN_ACCENT
              }`}
            >
              {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              {immediateCount > 0
                ? `立即分发 ${immediateCount} 个${queuedOverflowCount > 0 ? `（其余 ${queuedOverflowCount} 入队）` : ''}`
                : stagedFiles.length > 0
                  ? `暂无空闲节点 · 全部加入待发队列 (${stagedFiles.length})`
                  : '请先上传 .xlsx 附件'}
            </button>
          </div>
        </div>
      </div>

      <input
        ref={appendFileInputRef}
        type="file"
        multiple
        accept=".xlsx,.xlsm,.xls,.csv,.tsv,.txt,*"
        className="hidden"
        onChange={(e) => void handleAppendBatchFiles(e.target.files)}
      />

      {/* Persistent File Dispatch Queue Board */}
      <div className="bg-surface border border-line rounded-xl p-5 space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Clock className="w-4 h-4 text-brand-fg" />
            <span className="font-semibold text-sm text-ink">附件分发批次与自动补发队列 ({batches.length})</span>
            <span className="px-2 py-0.5 rounded-full bg-subtle border border-line font-mono text-ink-secondary">
              队列缓冲 {poolSummary?.pending_queue_files ?? 0} / {queueCap} 份
            </span>
            <span className="px-2 py-0.5 rounded-full bg-sky-500/10 border border-sky-500/30 font-mono text-sky-600 dark:text-sky-300">
              去重库 {poolSummary?.total_targets ?? 0} 条
            </span>
            {schedulerStatus && (schedulerStatus.auto_watch_batches ?? 0) > 0 && (
              <span className="px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400 text-[11px]">
                后台每 20s 自动巡检空闲节点 ({schedulerStatus.auto_watch_batches} 批次监听中)
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={withTokenQuery('/api/dispatch/asset-pool/export?format=xlsx')}
              className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
            >
              <Download className="w-3.5 h-3.5 text-emerald-500" /> 导出已去重 .xlsx
            </a>
            <button
              type="button"
              onClick={() => setClearPoolOpen(true)}
              disabled={(poolSummary?.total_targets ?? 0) === 0}
              className={`px-2.5 py-1 inline-flex items-center gap-1 text-rose-500 ${BTN_SECONDARY}`}
            >
              <Trash2 className="w-3.5 h-3.5" /> 清空去重库
            </button>
            <button
              type="button"
              onClick={() => void loadBatches()}
              className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
            >
              <RefreshCw className="w-3.5 h-3.5" /> 刷新队列
            </button>
          </div>
        </div>

        {batches.length === 0 ? (
          <div className="py-10 text-center text-ink-muted border border-dashed border-line rounded-xl">
            暂无附件分发队列记录。上传多份 .xlsx 并点击右侧分发按钮后，将在此实时跟踪已分发与待发文件。
          </div>
        ) : (
          <div className="space-y-4">
            {batches.map((b) => {
              const busy = busyBatchId === b.id;
              return (
                <div key={b.id} className="border border-line rounded-xl overflow-hidden bg-subtle/20">
                  <div className="px-4 py-3 border-b border-line bg-subtle/50 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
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
                              ? '进行中'
                              : b.status === 'cancelled'
                                ? '已取消'
                                : '已暂停'
                        }
                      />
                      <span className="font-mono text-ink-muted">
                        已发 {b.counts.dispatched}/{b.counts.total}
                        {b.counts.pending > 0 ? ` · 待发 ${b.counts.pending}` : ''}
                        {b.counts.failed > 0 ? ` · 失败 ${b.counts.failed}` : ''}
                      </span>
                      {b.last_note && <span className="text-ink-secondary">— {b.last_note}</span>}
                    </div>

                    <div className="flex flex-wrap items-center gap-3 shrink-0">
                      <button
                        type="button"
                        disabled={busy || (poolSummary?.pending_queue_files ?? 0) >= queueCap}
                        onClick={() => {
                          setAppendTargetBatchId(b.id);
                          appendFileInputRef.current?.click();
                        }}
                        className={`px-2.5 py-1 inline-flex items-center gap-1 whitespace-nowrap ${BTN_SECONDARY}`}
                      >
                        <Plus className="w-3 h-3" /> 追加文件
                      </button>
                      {b.counts.pending > 0 && (
                        <>
                          <label className="inline-flex items-center gap-1 cursor-pointer text-ink-secondary">
                            <input
                              type="checkbox"
                              disabled={busy}
                              checked={b.auto_watch}
                              onChange={(e) => void handlePatchBatch(b.id, { auto_watch: e.target.checked })}
                            />
                            后台自动补发
                          </label>
                          <label className="inline-flex items-center gap-1 cursor-pointer text-ink-secondary">
                            <input
                              type="checkbox"
                              disabled={busy}
                              checked={b.paused_as_idle}
                              onChange={(e) => void handlePatchBatch(b.id, { paused_as_idle: e.target.checked })}
                            />
                            暂停视为空闲
                          </label>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleDispatchBatchNow(b.id)}
                            className={`px-3 py-1 inline-flex items-center gap-1 whitespace-nowrap ${BTN_PRIMARY}`}
                          >
                            {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                            检测空闲并续发 ({b.counts.pending})
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleCancelPending(b.id)}
                            className={`px-2.5 py-1 whitespace-nowrap ${BTN_SECONDARY}`}
                          >
                            取消剩余
                          </button>
                        </>
                      )}
                      {b.counts.failed > 0 && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRetryFailed(b.id)}
                          className={`px-2.5 py-1 inline-flex items-center gap-1 whitespace-nowrap ${BTN_SECONDARY}`}
                        >
                          <RotateCcw className="w-3 h-3" /> 重试失败 ({b.counts.failed})
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleDeleteBatch(b.id)}
                        title="删除批次记录"
                        className="p-1 text-ink-muted hover:text-rose-500"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="text-ink-muted border-b border-line bg-surface/60">
                        <tr>
                          <th className="py-2 px-3 w-10">#</th>
                          <th className="py-2 px-3 whitespace-nowrap">附件名</th>
                          <th className="py-2 px-3 whitespace-nowrap">Scope 处理</th>
                          <th className="py-2 px-3 whitespace-nowrap">状态</th>
                          <th className="py-2 px-3 whitespace-nowrap">目标节点 / 任务</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {b.items.map((it) => (
                          <tr key={it.id} className="hover:bg-subtle/40">
                            <td className="py-2 px-3 font-mono text-ink-muted">{it.seq}</td>
                            <td className="py-2 px-3 font-medium text-ink whitespace-nowrap">
                              {it.file_name}
                              <span className="ml-1.5 text-[10px] font-mono text-ink-muted">
                                {formatBytes(it.size_bytes)}
                              </span>
                            </td>
                            <td className="py-2 px-3 text-ink-secondary">{it.parsed_scope_note || '-'}</td>
                            <td className="py-2 px-3 whitespace-nowrap">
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
                                    ? '已分发'
                                    : it.status === 'failed'
                                      ? '失败'
                                      : it.status === 'dispatching'
                                        ? '下发中'
                                        : it.status === 'cancelled'
                                          ? '已取消'
                                          : '待空闲'
                                }
                              />
                            </td>
                            <td className="py-2 px-3 whitespace-nowrap">
                              {it.assigned_node_name ? (
                                <div className="inline-flex items-center gap-2">
                                  <span className="font-medium text-brand-fg">{it.assigned_node_name}</span>
                                  {it.remote_task_id && (
                                    <button
                                      type="button"
                                      onClick={() => onOpenSession(it.assigned_node_id, it.remote_task_id)}
                                      className="font-mono text-brand-fg hover:underline inline-flex items-center gap-1"
                                    >
                                      #{it.remote_task_id} <MessageSquare className="w-3 h-3" />
                                    </button>
                                  )}
                                  {it.error && <span className="text-rose-500">{it.error}</span>}
                                </div>
                              ) : it.error ? (
                                <span className="text-rose-500">{it.error}</span>
                              ) : (
                                <span className="text-ink-muted">等待空闲 ARTEX</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <ConfirmModal
        open={clearPoolOpen}
        onClose={() => setClearPoolOpen(false)}
        onConfirm={() => void handleClearAssetPool()}
        busy={clearingPool}
        title="清空全局资产去重记录"
        message={`确认清空已记录的 ${poolSummary?.total_targets ?? 0} 条历史资产指纹吗？清空后再次上传相同目标文件将不再被自动跳过。`}
        confirmLabel="确认清空"
      />
    </div>
  );
};
