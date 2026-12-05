import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Download,
  FileSpreadsheet,
  KeyRound,
  Loader2,
  MessageSquare,
  Paperclip,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile, withTokenQuery } from '../api';
import { formatBytes, validateGoalGate } from '../taskTemplates';
import { ConfirmModal } from './ConfirmModal';
import { StatusBadge } from './StatusBadge';
import {
  draftToTemplatePayload,
  emptyTemplateDraft,
  SCOPE_MODE_OPTIONS,
  TaskTemplateEditor,
  templateToDraft,
  type TaskTemplateDraft,
} from './TaskTemplateEditor';
import { BTN_ACCENT, BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from './ui';
import type {
  AssetPoolSummary,
  AttachmentScopeParseResult,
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

interface SimpleDispatchPanelProps {
  nodes: NodePublic[];
  taskTemplates: TaskTemplateRecord[];
  llmTemplates?: LLMTemplatePublic[];
  clusterCategories?: ClusterTaskCategoryItem[];
  onRefreshCategories?: () => void;
  loadingCategories?: boolean;
  preselectedTemplateId?: string | null;
  onClearPreselectedTemplate?: () => void;
  onNavigate?: (tab: NavTab) => void;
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

function createInitialSimpleDraft(): TaskTemplateDraft {
  return {
    ...emptyTemplateDraft(),
    name_template: '{filename}',
    description: DEFAULT_SIMPLE_DESCRIPTION,
    goal: DEFAULT_SIMPLE_GOAL,
    llm_rotate: true,
    coverage_enabled: true,
  };
}

export const SimpleDispatchPanel: React.FC<SimpleDispatchPanelProps> = ({
  nodes,
  taskTemplates,
  llmTemplates = [],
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

  const defaultLlmId = useMemo(
    () => llmTemplates.find((l) => l.is_default)?.id || llmTemplates[0]?.id || '',
    [llmTemplates],
  );

  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [selectedTemplateName, setSelectedTemplateName] = useState('');
  const [draft, setDraft] = useState<TaskTemplateDraft>(() => createInitialSimpleDraft());
  const userTouchedLlmRef = useRef(false);

  // Ammo-depot queue controls (sane defaults on, advanced controls collapsed)
  const [dedupTargets, setDedupTargets] = useState(true);
  const [autoWatch, setAutoWatch] = useState(true);
  const [pausedAsIdle, setPausedAsIdle] = useState(false);
  const [parseScopeFromFile, setParseScopeFromFile] = useState(true);
  const [extractCredsFromFile, setExtractCredsFromFile] = useState(true);
  const [advancedOpen, setAdvancedOpen] = useState(false);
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

  const existingCategories = useMemo(() => {
    const s = new Set<string>();
    for (const t of taskTemplates) {
      if (t.category.trim()) s.add(t.category.trim());
    }
    return Array.from(s).sort();
  }, [taskTemplates]);

  // Auto-select synced default LLM unless operator already chose explicitly
  useEffect(() => {
    if (userTouchedLlmRef.current || selectedTemplateId) return;
    if (defaultLlmId && draft.llm_template_ids.length === 0) {
      setDraft((prev) =>
        prev.llm_template_ids.length === 0 ? { ...prev, llm_template_ids: [defaultLlmId] } : prev,
      );
    }
  }, [defaultLlmId, selectedTemplateId, draft.llm_template_ids.length]);

  const applySavedTemplate = useCallback(
    (tplId: string) => {
      setSelectedTemplateId(tplId);
      if (!tplId) {
        setSelectedTemplateName('');
        setDraft((prev) => ({
          ...createInitialSimpleDraft(),
          llm_template_ids:
            !userTouchedLlmRef.current && defaultLlmId ? [defaultLlmId] : prev.llm_template_ids,
        }));
        return;
      }
      const tpl = taskTemplates.find((t) => t.id === tplId);
      if (!tpl) return;
      const nextDraft = templateToDraft(tpl);
      if (!nextDraft.name_template || nextDraft.name_template === '{target}') {
        nextDraft.name_template = '{filename}';
      }
      if (nextDraft.llm_template_ids.length === 0 && defaultLlmId && !userTouchedLlmRef.current) {
        nextDraft.llm_template_ids = [defaultLlmId];
      }
      setSelectedTemplateName(tpl.name);
      setDraft(nextDraft);
    },
    [taskTemplates, defaultLlmId],
  );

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

  const probeIdleNodes = useCallback(
    async (usePausedAsIdle = pausedAsIdle) => {
      if (readyNodes.length === 0) {
        setNodeStatuses([]);
        return;
      }
      setProbingIdle(true);
      try {
        const res = await apiFetch<{ nodes: NodeIdleStatus[] }>(
          `/api/dispatch/idle-nodes?paused_as_idle=${usePausedAsIdle ? '1' : '0'}`,
        );
        setNodeStatuses(res.nodes || []);
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err));
      } finally {
        setProbingIdle(false);
      }
    },
    [readyNodes.length, pausedAsIdle, notify],
  );

  useEffect(() => {
    void loadQueueAndPool();
  }, [loadQueueAndPool]);

  useEffect(() => {
    if (!preselectedTemplateId) return;
    applySavedTemplate(preselectedTemplateId);
    onClearPreselectedTemplate?.();
  }, [preselectedTemplateId, applySavedTemplate, onClearPreselectedTemplate]);

  useEffect(() => {
    void probeIdleNodes(pausedAsIdle);
  }, [probeIdleNodes, pausedAsIdle]);

  const hasActiveBatches = batches.some((b) => b.status === 'active');
  useEffect(() => {
    if (!hasActiveBatches) return;
    const t = window.setInterval(() => {
      void loadQueueAndPool();
    }, 5000);
    return () => window.clearInterval(t);
  }, [hasActiveBatches, loadQueueAndPool]);

  const inspectUploaded = useCallback(
    async (ids: string[], scopeMode: ScopeKindMode, checkDedup: boolean) => {
      if (ids.length === 0) return {};
      try {
        const res = await apiFetch<{ results: Record<string, AttachmentScopeParseResult> }>(
          '/api/dispatch/attachments/inspect',
          {
            method: 'POST',
            body: JSON.stringify({
              attachment_ids: ids,
              scope_mode: scopeMode,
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
        draft.scope_mode,
        dedupTargets,
      );
      setStagedFiles((prev) => [
        ...prev,
        ...uploadedAtts.map((att) => ({ attachment: att, inspect: inspectMap[att.id] })),
      ]);
      const credsTotal = uploadedAtts.reduce(
        (acc, a) => acc + (inspectMap[a.id]?.extracted_credentials_count ?? 0),
        0,
      );
      notify(
        'success',
        `已装填 ${uploadedAtts.length} 份子弹${credsTotal > 0 ? `（含自动识别凭据 ${credsTotal} 组）` : ''}`,
      );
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
        `已追加弹夹：立即派发 ${res.dispatched_now} 份，队列待发 ${res.skipped_pending} 份${dupMsg}`,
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
      draft.scope_mode,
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
    const expanded = draft.goal
      .replace(/\{file_path\}/g, '/work/uploads/assets.xlsx')
      .replace(/\{target\}/g, sampleAnchor);
    return validateGoalGate(expanded);
  }, [draft.goal, stagedFiles]);

  const activeRulesCount = useMemo(
    () => draft.intercept_rules.filter((r) => r.enabled !== false && r.pattern.trim() !== '').length,
    [draft.intercept_rules],
  );
  const activeCredsCount = useMemo(
    () => draft.credentials.filter((c) => c.domain.trim() && c.username.trim()).length,
    [draft.credentials],
  );

  const handleOneClickDispatch = async () => {
    if (!draft.goal.trim()) {
      notify('error', '请填写任务目标');
      return;
    }

    const payloadBase = draftToTemplatePayload(draft);
    const sourceTaskIds = payloadBase.linked_task_hint
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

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
            label: `${selectedTemplateName || '弹药库'} (${stagedFiles.length} 份)`,
            template_id: selectedTemplateId || undefined,
            template_name: selectedTemplateName || undefined,
            attachment_ids: stagedFiles.map((s) => s.attachment.id),
            paused_as_idle: pausedAsIdle,
            auto_watch: autoWatch,
            dedup_targets: dedupTargets,
            max_pending_queue: queueCap,
            dispatch_immediately: true,
            config: {
              name_template: payloadBase.name_template || '{filename}',
              category: payloadBase.category,
              description_template: payloadBase.description.trim() || DEFAULT_SIMPLE_DESCRIPTION,
              goal_template: payloadBase.goal,
              intercept_rules: payloadBase.intercept_rules,
              credentials: payloadBase.credentials,
              source_task_ids: sourceTaskIds,
              template_attachment_ids: payloadBase.attachment_ids,
              llm_template_ids: payloadBase.llm_template_ids,
              auto_sync_missing_llm: true,
              scope_mode: payloadBase.scope_mode,
              parse_scope_from_file: parseScopeFromFile,
              extract_credentials_from_file: extractCredsFromFile,
              timeout_seconds: payloadBase.timeout_seconds,
              plan_heartbeat_seconds: payloadBase.plan_heartbeat_seconds,
              target_gate: payloadBase.target_gate,
              target_gate_mode: payloadBase.target_gate_mode,
              seed_first_intent: payloadBase.seed_first_intent,
              llm_rotate: payloadBase.llm_rotate,
              coverage_enabled: payloadBase.coverage_enabled,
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
            res.skipped_pending > 0 ? `，剩余 ${res.skipped_pending} 份已进入等待弹夹` : ''
          }${dupNote}${res.batch.counts.failed ? `，失败 ${res.batch.counts.failed} 份，请查看下方队列` : ''}`,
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
      notify('error', '当前无空闲 ARTEX 节点，可先上传 .xlsx 清单加入弹药库等待队列');
      return;
    }
    const target = extractFirstTargetFromText(`${draft.goal}\n${draft.description}`);
    if (!target) {
      notify('error', '请上传 .xlsx/.csv 目标文件，或在描述/目标中填入域名、IP 或 URL');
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
          name_template: payloadBase.name_template === '{filename}' ? '{target}' : payloadBase.name_template,
          category: payloadBase.category,
          description_template: payloadBase.description.trim() || `对 ${target} 开展授权安全评估`,
          goal_template: payloadBase.goal.replace(/\{file_path\}/g, target).trim(),
          intercept_rules: payloadBase.intercept_rules,
          credentials: payloadBase.credentials,
          source_task_ids: sourceTaskIds,
          template_attachment_ids: payloadBase.attachment_ids,
          scope_mode: payloadBase.scope_mode,
          llm_template_ids: payloadBase.llm_template_ids.length > 0 ? payloadBase.llm_template_ids : undefined,
          auto_sync_missing_llm: true,
          timeout_seconds: payloadBase.timeout_seconds,
          plan_heartbeat_seconds: payloadBase.plan_heartbeat_seconds,
          target_gate: payloadBase.target_gate,
          target_gate_mode: payloadBase.target_gate_mode,
          seed_first_intent: payloadBase.seed_first_intent,
          llm_rotate: payloadBase.llm_rotate,
          coverage_enabled: payloadBase.coverage_enabled,
        }),
      });
      await Promise.all([probeIdleNodes(pausedAsIdle), onRefresh()]);
      notify('success', `已向空闲节点「${targetNode.node_name}」下发任务：${target}`);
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
          ? `已向空闲节点续发 ${res.dispatched_now} 份，弹夹剩余 ${res.skipped_pending} 份`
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
          draft.scope_mode,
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

      {/* Primary Ammo-Depot Dispatch Composer */}
      <div className="bg-surface border border-line rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-line text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 font-semibold text-sm text-ink">
              <Sparkles className="w-4 h-4 text-brand-fg" /> 一键分发 · 弹药库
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
              onClick={() => void probeIdleNodes(pausedAsIdle)}
              className="inline-flex items-center gap-1 text-ink-muted hover:text-ink"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${probingIdle ? 'animate-spin' : ''}`} /> 刷新空闲
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {taskTemplates.length > 0 && (
              <select
                value={selectedTemplateId}
                onChange={(e) => applySavedTemplate(e.target.value)}
                className={`${SELECT_CLS} h-7 text-xs w-52`}
              >
                <option value="">载入模板（可选，继承规则与凭据）</option>
                {taskTemplates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                    {t.category ? ` [${t.category}]` : ''}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {/* Inherited template rule/credential summary strip */}
        {(selectedTemplateName || activeRulesCount > 0 || activeCredsCount > 0 || draft.category.trim()) && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-subtle/50 border border-line text-xs">
            <div className="flex flex-wrap items-center gap-2 text-ink-secondary">
              {selectedTemplateName && (
                <span className="font-medium text-ink">模板：{selectedTemplateName}</span>
              )}
              {draft.category.trim() && (
                <span className="px-2 py-0.5 rounded bg-surface border border-line">
                  分类：{draft.category.trim()}
                </span>
              )}
              {activeRulesCount > 0 && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface border border-line">
                  <Shield className="w-3 h-3 text-emerald-500" /> 规则 {activeRulesCount} 条
                </span>
              )}
              {activeCredsCount > 0 && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface border border-line">
                  <KeyRound className="w-3 h-3 text-sky-500" /> 预设凭据 {activeCredsCount} 组
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setAdvancedOpen(true)}
              className="text-brand-fg hover:underline text-[11px]"
            >
              微调规则/凭据 →
            </button>
          </div>
        )}

        {/* Field 1: Description */}
        <div>
          <label className="block text-xs font-medium text-ink mb-1.5">描述</label>
          <textarea
            rows={4}
            value={draft.description}
            onChange={(e) => setDraft((prev) => ({ ...prev, description: e.target.value }))}
            placeholder="填写任务执行要求与检查要点；上传 .xlsx 后会自动附带给对应节点 Worker 读取"
            className={`${TEXTAREA_CLS} text-sm leading-relaxed`}
          />
        </div>

        {/* Primary Bullet Dropzone (.xlsx / .csv) */}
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
          className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-3 text-xs transition-colors ${
            dragging
              ? 'border-brand bg-brand-soft/40'
              : 'border-dashed border-line bg-subtle/40 hover:border-line-strong'
          }`}
        >
          <div className="flex flex-wrap items-center gap-3">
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
              上传 .xlsx 子弹
            </button>
            <span className="text-ink-muted">
              支持多选或拖拽 .xlsx / .csv（自动解析 Scope 与账号凭据列 · 跨批去重 · 最多缓冲 {queueCap} 份 1:1 派发给空闲节点）
            </span>
          </div>
          <span className="text-[11px] font-mono text-ink-muted shrink-0">
            队列 {pendingQueueFiles}/{queueCap}
          </span>
        </div>

        {stagedFiles.length > 0 && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-xs">
            {stagedFiles.map((item, idx) => {
              const dup = item.inspect?.duplicate_targets_count ?? 0;
              const fresh = item.inspect?.new_targets_count;
              const credCount = item.inspect?.extracted_credentials_count ?? 0;
              return (
                <div
                  key={item.attachment.id}
                  className="flex items-start justify-between gap-2 px-3 py-2 rounded-lg border border-line bg-subtle/50"
                >
                  <div className="min-w-0 flex items-start gap-2">
                    <span className="font-mono text-ink-muted shrink-0 mt-0.5">#{idx + 1}</span>
                    <FileSpreadsheet className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <div className="font-medium text-ink truncate">{item.attachment.original_name}</div>
                      <div className="text-[11px] text-ink-muted flex flex-wrap gap-x-2 gap-y-0.5">
                        <span>{formatBytes(item.attachment.size_bytes)}</span>
                        {item.inspect && item.inspect.scopes.length > 0 && (
                          <span className="text-emerald-600 dark:text-emerald-400">
                            {item.inspect.note}
                          </span>
                        )}
                        {dedupTargets && fresh !== undefined && (
                          <span className={dup > 0 ? 'text-amber-500' : 'text-sky-500'}>
                            新增 {fresh} 条{dup > 0 ? ` / 过滤 ${dup} 条重复` : ''}
                          </span>
                        )}
                        {extractCredsFromFile && credCount > 0 && (
                          <span
                            className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400"
                            title={(item.inspect?.sample_credentials || [])
                              .map((c) => `${c.username}@${c.domain}`)
                              .join(', ')}
                          >
                            <KeyRound className="w-3 h-3" /> 识别凭据 {credCount} 组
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
            value={draft.goal}
            onChange={(e) => setDraft((prev) => ({ ...prev, goal: e.target.value }))}
            placeholder="明确预期达成的安全测试目标、输出产物与验证标准"
            className={`${TEXTAREA_CLS} text-sm leading-relaxed`}
          />
        </div>

        {/* Field 3: Always-Visible Active LLM Indicator & Switcher */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-subtle/40 border border-line text-xs">
          {llmTemplates.length === 0 ? (
            <>
              <span className="inline-flex items-center gap-1.5 text-ink-secondary">
                <Cpu className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                <span>使用模型：跟随目标节点当前默认 LLM 池</span>
                <span className="text-ink-muted">（本控制面暂未同步中转网关模型模板）</span>
              </span>
              {onNavigate && (
                <button
                  type="button"
                  onClick={() => onNavigate('llm')}
                  className="text-brand-fg hover:underline font-medium shrink-0"
                >
                  去一键同步 New API →
                </button>
              )}
            </>
          ) : (
            <div className="flex flex-wrap items-center gap-2 w-full">
              <span className="inline-flex items-center gap-1.5 text-ink-muted shrink-0">
                <Cpu className="w-3.5 h-3.5 text-emerald-500" />
                使用模型：
              </span>
              {llmTemplates.map((lt) => {
                const idx = draft.llm_template_ids.indexOf(lt.id);
                const active = idx >= 0;
                return (
                  <button
                    key={lt.id}
                    type="button"
                    onClick={() => {
                      userTouchedLlmRef.current = true;
                      setDraft((prev) => ({
                        ...prev,
                        llm_template_ids: prev.llm_template_ids.includes(lt.id)
                          ? prev.llm_template_ids.filter((id) => id !== lt.id)
                          : [...prev.llm_template_ids, lt.id],
                      }));
                    }}
                    className={`px-2 py-0.5 rounded-md border transition-colors ${
                      active
                        ? 'bg-primary text-primary-ink border-primary'
                        : 'bg-surface border-line text-ink-secondary hover:border-line-strong'
                    }`}
                  >
                    {active && <span className="mr-1 font-mono opacity-80">#{idx + 1}</span>}
                    {lt.name} ({lt.model})
                    {lt.is_default ? ' · 默认' : ''}
                  </button>
                );
              })}
              {draft.llm_template_ids.length > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    userTouchedLlmRef.current = true;
                    setDraft((prev) => ({ ...prev, llm_template_ids: [] }));
                  }}
                  className="text-ink-muted hover:text-ink underline ml-auto"
                >
                  改走节点默认池
                </button>
              ) : (
                <span className="text-ink-muted ml-auto">当前：跟随节点默认 LLM 池</span>
              )}
            </div>
          )}
        </div>

        {/* Collapsible Advanced Strategy, Rules, Credentials & Template Tuning */}
        <div className="border-t border-line pt-2.5 text-xs">
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 text-ink-secondary hover:text-ink font-medium"
          >
            {advancedOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            <SlidersHorizontal className="w-3.5 h-3.5 text-ink-muted" />
            <span>高级选项与模板微调（去重/补发开关 · 规则与凭据 · Scope 模式）</span>
          </button>

          {advancedOpen && (
            <div className="mt-3 space-y-4 rounded-xl border border-line bg-subtle/20 p-4">
              <div className="grid grid-cols-1 md:grid-cols-3 lg:grid-cols-5 gap-2.5">
                <label className="flex items-start gap-2 rounded-lg border border-line bg-surface p-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5 shrink-0"
                    checked={dedupTargets}
                    onChange={(e) => void handleToggleDedup(e.target.checked)}
                  />
                  <span>
                    <span className="font-medium text-ink block">跨批次目标去重</span>
                    <span className="text-[11px] text-ink-muted">跳过已跑过目标</span>
                  </span>
                </label>
                <label className="flex items-start gap-2 rounded-lg border border-line bg-surface p-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5 shrink-0"
                    checked={autoWatch}
                    onChange={(e) => setAutoWatch(e.target.checked)}
                  />
                  <span>
                    <span className="font-medium text-ink block">空闲自动补发</span>
                    <span className="text-[11px] text-ink-muted">每 20s 巡检空闲机</span>
                  </span>
                </label>
                <label className="flex items-start gap-2 rounded-lg border border-line bg-surface p-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5 shrink-0"
                    checked={pausedAsIdle}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setPausedAsIdle(next);
                      void probeIdleNodes(next);
                    }}
                  />
                  <span>
                    <span className="font-medium text-ink block">暂停视为空闲</span>
                    <span className="text-[11px] text-ink-muted">含 paused 也接单</span>
                  </span>
                </label>
                <label className="flex items-start gap-2 rounded-lg border border-line bg-surface p-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5 shrink-0"
                    checked={parseScopeFromFile}
                    onChange={(e) => setParseScopeFromFile(e.target.checked)}
                  />
                  <span>
                    <span className="font-medium text-ink block">自动写入 Scope</span>
                    <span className="text-[11px] text-ink-muted">解析 .xlsx 目标进边界</span>
                  </span>
                </label>
                <label className="flex items-start gap-2 rounded-lg border border-line bg-surface p-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5 shrink-0"
                    checked={extractCredsFromFile}
                    onChange={(e) => setExtractCredsFromFile(e.target.checked)}
                  />
                  <span>
                    <span className="font-medium text-ink block">读取表格凭据列</span>
                    <span className="text-[11px] text-ink-muted">自动注入账号密码列</span>
                  </span>
                </label>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-ink-secondary font-medium mb-1">
                    任务命名模板（支持 {'{filename}'} / {'{target}'}）
                  </label>
                  <input
                    value={draft.name_template}
                    onChange={(e) => setDraft((prev) => ({ ...prev, name_template: e.target.value }))}
                    placeholder="{filename}"
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
                <div>
                  <label className="block text-ink-secondary font-medium mb-1">Scope 写入模式</label>
                  <select
                    value={draft.scope_mode}
                    onChange={(e) => {
                      const nextMode = e.target.value as ScopeKindMode;
                      setDraft((prev) => ({ ...prev, scope_mode: nextMode }));
                      if (stagedFiles.length > 0) {
                        void inspectUploaded(
                          stagedFiles.map((s) => s.attachment.id),
                          nextMode,
                          dedupTargets,
                        ).then((inspectMap) => {
                          setStagedFiles((prev) =>
                            prev.map((it) => ({ ...it, inspect: inspectMap[it.attachment.id] ?? it.inspect })),
                          );
                        });
                      }
                    }}
                    className={SELECT_CLS}
                  >
                    {SCOPE_MODE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <TaskTemplateEditor
                draft={draft}
                onChange={(next) => {
                  if (next.llm_template_ids.length !== draft.llm_template_ids.length) {
                    userTouchedLlmRef.current = true;
                  }
                  setDraft(next);
                }}
                existingCategories={existingCategories}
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

        {/* Submit */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="text-xs text-ink-muted">
            {stagedFiles.length > 0
              ? `已装填 ${stagedFiles.length} 份子弹 · 将立即向 ${Math.min(stagedFiles.length, idleNodes.length)} 台空闲 ARTEX 开火，其余自动进入待发弹夹`
              : idleNodes.length > 0
                ? `未上传 .xlsx 时，将直接向空闲节点「${idleNodes[0].node_name}」派发目标文本`
                : '暂无空闲 ARTEX 节点，建议先上传 .xlsx 子弹入弹夹等待'}
          </div>
          <button
            type="button"
            disabled={submitting || !draft.goal.trim()}
            onClick={() => void handleOneClickDispatch()}
            className={`px-5 py-2.5 text-sm inline-flex items-center gap-2 ${
              stagedFiles.length > 0 && idleNodes.length === 0 ? BTN_ACCENT : BTN_PRIMARY
            }`}
          >
            {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
            {stagedFiles.length > 0 && idleNodes.length === 0
              ? `装入待发弹夹 (${stagedFiles.length} 份)`
              : stagedFiles.length > 0
                ? `装弹并立即分发空闲节点 (${Math.min(stagedFiles.length, idleNodes.length)}/${stagedFiles.length})`
                : '一键下发给空闲节点'}
          </button>
        </div>
      </div>

      {/* Authorized Asset Magazine & Deduplication Pool */}
      <div className="bg-surface border border-line rounded-xl p-5 space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 font-semibold text-sm text-ink">
              <Clock className="w-4 h-4 text-brand-fg" /> 弹药库弹夹 & 去重池
            </span>
            <span className="px-2.5 py-0.5 rounded-full bg-subtle border border-line font-mono text-ink-secondary">
              待发弹夹 {pendingQueueFiles} / {queueCap} 份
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
              <Download className="w-3.5 h-3.5 text-emerald-500" /> 导出已去重 .xlsx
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

        {/* Magazine Capacity Bar */}
        <div className="w-full h-2 rounded-full bg-subtle overflow-hidden border border-line">
          <div
            className="h-full bg-brand transition-all"
            style={{ width: `${Math.min(100, Math.round((pendingQueueFiles / queueCap) * 100))}%` }}
          />
        </div>

        {batches.length === 0 ? (
          <div className="py-8 text-center text-ink-muted border border-dashed border-line rounded-xl">
            当前弹夹为空；在上方拖入多份授权 .xlsx/.csv 并点击分发按钮，系统将 1:1 匹配空闲节点并在有机器空闲时自动补发。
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
                        <Plus className="w-3 h-3" /> 追加 .xlsx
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
