import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Crosshair,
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
  Target,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile, openJobStream, withTokenQuery } from '../api';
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
import { BTN_ACCENT, BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS } from './ui';
import type {
  AssetPoolSummary,
  AttachmentScopeParseResult,
  ClusterTaskCategoryItem,
  DispatchRecord,
  FileBatchDedupSummary,
  FileDispatchBatchRecord,
  JobRecord,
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
  preloadedAttachments?: TemplateAttachmentRecord[];
  onClearPreloadedAttachments?: () => void;
  onNavigate?: (tab: NavTab) => void;
  onOpenSession: (nodeId: string, taskId?: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

interface StagedFileItem {
  attachment: TemplateAttachmentRecord;
  inspect?: AttachmentScopeParseResult;
}

interface LastDispatchItem {
  key: string;
  label: string;
  nodeId: string;
  nodeName: string;
  taskId?: string;
  status: 'dispatched' | 'pending' | 'failed';
  error?: string;
}

interface LastDispatchSummary {
  at: string;
  summary: string;
  items: LastDispatchItem[];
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
  preloadedAttachments,
  onClearPreloadedAttachments,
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
  const [directTarget, setDirectTarget] = useState('');
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const appendInputRef = useRef<HTMLInputElement>(null);
  const [appendTargetBatchId, setAppendTargetBatchId] = useState('');

  const [nodeStatuses, setNodeStatuses] = useState<NodeIdleStatus[]>([]);
  const [probingIdle, setProbingIdle] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lastDispatchResult, setLastDispatchResult] = useState<LastDispatchSummary | null>(null);
  const jobStreamCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    jobStreamCleanupRef.current?.();
  }, []);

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

  useEffect(() => {
    if (!preloadedAttachments || preloadedAttachments.length === 0) return;
    const atts = [...preloadedAttachments];
    onClearPreloadedAttachments?.();
    void (async () => {
      const inspectMap = await inspectUploaded(
        atts.map((a) => a.id),
        draft.scope_mode,
        dedupTargets,
      );
      setStagedFiles((prev) => {
        const existingIds = new Set(prev.map((s) => s.attachment.id));
        const additions = atts
          .filter((a) => !existingIds.has(a.id))
          .map((att) => ({ attachment: att, inspect: inspectMap[att.id] }));
        return [...prev, ...additions];
      });
      notify('success', `已从造弹工坊装填 ${atts.length} 份 .xlsx 子弹到弹药库`);
    })();
  }, [preloadedAttachments, onClearPreloadedAttachments, inspectUploaded, draft.scope_mode, dedupTargets, notify]);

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
  const pausedOnlyNodes = useMemo(
    () =>
      nodeStatuses.filter(
        (n) => n.reachable && !n.is_idle && n.running_count === 0 && n.queued_count === 0 && n.paused_count > 0,
      ),
    [nodeStatuses],
  );
  const fallbackTextTarget = useMemo(
    () => extractFirstTargetFromText(`${draft.goal}\n${draft.description}`),
    [draft.goal, draft.description],
  );
  const effectiveDirectTarget = directTarget.trim() || fallbackTextTarget;
  const canDispatch = stagedFiles.length > 0 || (Boolean(effectiveDirectTarget) && idleNodes.length > 0);
  const goalGatePreview = useMemo(() => {
    const sampleAnchor =
      stagedFiles[0]?.inspect?.sample_targets?.[0] || effectiveDirectTarget || '/work/uploads/assets.xlsx';
    const expanded = draft.goal
      .replace(/\{file_path\}/g, '/work/uploads/assets.xlsx')
      .replace(/\{target\}/g, sampleAnchor);
    return validateGoalGate(expanded);
  }, [draft.goal, stagedFiles, effectiveDirectTarget]);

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
        const dupNote =
          res.dedup_summary && res.dedup_summary.skipped_targets > 0
            ? `，已自动去重 ${res.dedup_summary.skipped_targets} 条重复目标`
            : '';
        const summaryMsg = `已向空闲节点下发 ${res.dispatched_now} 份${
          res.skipped_pending > 0 ? `，剩余 ${res.skipped_pending} 份已进入等待弹夹` : ''
        }${dupNote}${res.batch.counts.failed ? `，失败 ${res.batch.counts.failed} 份` : ''}`;
        setLastDispatchResult({
          at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          summary: summaryMsg,
          items: (res.batch.items || []).map((it) => ({
            key: it.id,
            label: it.file_name,
            nodeId: it.assigned_node_id,
            nodeName: it.assigned_node_name,
            taskId: it.remote_task_id || undefined,
            status: it.status === 'dispatched' ? 'dispatched' : it.status === 'failed' ? 'failed' : 'pending',
            error: it.error || undefined,
          })),
        });
        await Promise.all([loadQueueAndPool(), onRefresh()]);
        notify(
          res.batch.counts.failed ? 'error' : 'success',
          `${summaryMsg}${res.batch.counts.failed ? '，请查看下方队列' : ''}`,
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
    const target = effectiveDirectTarget;
    if (!target) {
      notify('error', '请先拖入 .xlsx/.csv 目标表格，或在输入框填入目标 URL / 域名 / IP');
      return;
    }
    setSubmitting(true);
    try {
      const targetNode = idleNodes[0];
      const dispatchRes = await apiFetch<{ job: JobRecord }>('/api/jobs/dispatch', {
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
      setDirectTarget('');
      setLastDispatchResult({
        at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        summary: `正在向空闲节点「${targetNode.node_name}」开火目标：${target}`,
        items: [
          {
            key: dispatchRes.job.id,
            label: target,
            nodeId: targetNode.node_id,
            nodeName: targetNode.node_name,
            status: 'pending',
          },
        ],
      });
      jobStreamCleanupRef.current?.();
      jobStreamCleanupRef.current = openJobStream(dispatchRes.job.id, (ev) => {
        if ((ev.type === 'snapshot' || ev.type === 'job') && ev.job.status !== 'running') {
          jobStreamCleanupRef.current?.();
          jobStreamCleanupRef.current = null;
          void (async () => {
            try {
              const hist = await apiFetch<{ records: DispatchRecord[] }>('/api/dispatch/history?limit=15');
              const rec = (hist.records || []).find((r) => r.job_id === dispatchRes.job.id);
              if (rec) {
                setLastDispatchResult({
                  at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
                  summary:
                    rec.status === 'success'
                      ? `已向「${rec.node_name}」下发任务 #${rec.remote_task_id}`
                      : `节点「${rec.node_name}」开火失败`,
                  items: [
                    {
                      key: rec.id,
                      label: rec.target || target,
                      nodeId: rec.node_id,
                      nodeName: rec.node_name,
                      taskId: rec.remote_task_id || undefined,
                      status: rec.status === 'success' ? 'dispatched' : 'failed',
                      error: rec.error || undefined,
                    },
                  ],
                });
              }
            } catch {
              // ignore feedback lookup failure
            }
            await Promise.all([probeIdleNodes(pausedAsIdle), onRefresh()]);
          })();
        }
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
        {/* Top Row: Idle Node Breakdown & Quick Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-line text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`px-2.5 py-1 rounded-full border font-medium ${
                idleNodes.length > 0
                  ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30'
                  : 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30'
              }`}
            >
              仅派发空闲节点：{idleNodes.length} / {readyNodes.length} 空闲
            </span>

            {nodeStatuses.map((n) => {
              const isPausedOnly = n.reachable && !n.is_idle && n.running_count === 0 && n.queued_count === 0 && n.paused_count > 0;
              const dotCls = n.is_idle
                ? 'bg-emerald-500'
                : !n.reachable
                  ? 'bg-rose-500'
                  : isPausedOnly
                    ? 'bg-amber-500'
                    : 'bg-sky-500';
              const statusText = n.is_idle
                ? '空闲'
                : !n.reachable
                  ? '离线'
                  : isPausedOnly
                    ? `暂停中(${n.paused_count})`
                    : `运行中(${n.running_count + n.queued_count})`;
              return (
                <span
                  key={n.node_id}
                  title={n.reason || n.error || statusText}
                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-subtle border border-line text-[11px] text-ink-secondary"
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${dotCls}`} />
                  <span className="font-medium text-ink">{n.node_name}</span>
                  <span className="text-ink-muted">{statusText}</span>
                </span>
              );
            })}

            {pausedOnlyNodes.length > 0 && !pausedAsIdle && (
              <button
                type="button"
                onClick={() => setPausedAsIdle(true)}
                className="px-2 py-0.5 rounded-md border border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-300 hover:bg-amber-500/20 text-[11px] font-medium"
              >
                将 {pausedOnlyNodes.length} 台暂停节点也视为空闲
              </button>
            )}
            {pausedAsIdle && (
              <button
                type="button"
                onClick={() => setPausedAsIdle(false)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-brand/40 bg-brand-soft text-brand-fg text-[11px]"
                title="点击恢复严格仅派发 0 运行且 0 暂停节点"
              >
                已含暂停节点 <X className="w-3 h-3" />
              </button>
            )}

            <button
              type="button"
              disabled={probingIdle}
              onClick={() => void probeIdleNodes(pausedAsIdle)}
              className="inline-flex items-center gap-1 text-ink-muted hover:text-ink px-1"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${probingIdle ? 'animate-spin' : ''}`} /> 刷新
            </button>
          </div>
        </div>

        {/* Step 1: Hero Bullet Dropzone (.xlsx / .csv) */}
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
          className={`rounded-xl border-2 border-dashed p-5 transition-colors ${
            dragging
              ? 'border-brand bg-brand-soft/35'
              : 'border-line bg-subtle/35 hover:border-line-strong'
          }`}
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-brand-soft text-brand-fg flex items-center justify-center shrink-0">
                <FileSpreadsheet className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <div className="text-sm font-semibold text-ink">拖入或选择 .xlsx / .csv 目标表格（推荐）</div>
                <p className="text-xs text-ink-muted">
                  自动提取目标清单与账号密码 · 跨批去重 · 最多缓冲 {queueCap} 份 1:1 派发给空闲节点
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <span className="text-[11px] font-mono px-2 py-1 rounded bg-surface border border-line text-ink-muted">
                队列 {pendingQueueFiles}/{queueCap}
              </span>
              {onNavigate && (
                <button
                  type="button"
                  onClick={() => onNavigate('recon')}
                  className={`px-3 py-2 inline-flex items-center gap-1.5 text-xs ${BTN_SECONDARY}`}
                  title="打开造弹工坊：从 Shodan 生成 6-Sheet .xlsx 或把大表拆成多份小子弹"
                >
                  <Crosshair className="w-3.5 h-3.5 text-brand-fg" />
                  造弹 / 拆大表
                </button>
              )}
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className={`px-3.5 py-2 inline-flex items-center gap-1.5 text-xs ${BTN_SECONDARY}`}
              >
                {uploading ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Paperclip className="w-3.5 h-3.5" />
                )}
                选择表格文件
              </button>
            </div>
          </div>

          {stagedFiles.length > 0 && (
            <div className="mt-4 pt-3 border-t border-line/70 grid grid-cols-1 md:grid-cols-2 gap-2 text-xs">
              {stagedFiles.map((item, idx) => {
                const dup = item.inspect?.duplicate_targets_count ?? 0;
                const fresh = item.inspect?.new_targets_count;
                const credCount = item.inspect?.extracted_credentials_count ?? 0;
                return (
                  <div
                    key={item.attachment.id}
                    className="flex items-start justify-between gap-2 px-3 py-2 rounded-lg border border-line bg-surface"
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
        </div>

        {/* Step 1b: Optional Single-Target Quick Input (when no staged files) */}
        {stagedFiles.length === 0 && (
          <div className="flex flex-col sm:flex-row sm:items-center gap-2 text-xs">
            <label className="inline-flex items-center gap-1.5 text-ink-secondary font-medium shrink-0">
              <Target className="w-3.5 h-3.5 text-brand-fg" />
              或直接输入单个目标：
            </label>
            <div className="relative flex-1">
              <input
                value={directTarget}
                onChange={(e) => setDirectTarget(e.target.value)}
                placeholder="输入 URL、域名或 IP/网段（如 https://example.com 或 10.0.0.1/24），不传表格时使用"
                className={`${INPUT_CLS} text-xs pr-8`}
              />
              {directTarget && (
                <button
                  type="button"
                  onClick={() => setDirectTarget('')}
                  title="清空输入"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Step 2: Intuitive Single-Select Model Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-subtle/40 border border-line text-xs">
          {llmTemplates.length === 0 ? (
            <>
              <span className="inline-flex items-center gap-1.5 text-ink-secondary">
                <Cpu className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                <span>使用模型：跟随目标节点当前默认 LLM 池</span>
                <span className="text-ink-muted">（暂未同步中转网关模型）</span>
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
          ) : draft.llm_template_ids.length > 1 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 w-full">
              <div className="flex flex-wrap items-center gap-1.5 text-ink-secondary">
                <Cpu className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                <span>多模型故障转移链：</span>
                {draft.llm_template_ids.map((id, idx) => {
                  const lt = llmTemplates.find((x) => x.id === id);
                  return (
                    <span
                      key={id}
                      className="px-2 py-0.5 rounded bg-surface border border-line font-medium text-ink"
                    >
                      #{idx + 1} {lt ? `${lt.name} (${lt.model})` : id}
                    </span>
                  );
                })}
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    userTouchedLlmRef.current = true;
                    setDraft((prev) => ({
                      ...prev,
                      llm_template_ids: prev.llm_template_ids.slice(0, 1),
                    }));
                  }}
                  className="text-ink-muted hover:text-ink underline"
                >
                  切回单选
                </button>
                <button
                  type="button"
                  onClick={() => setAdvancedOpen(true)}
                  className="text-brand-fg hover:underline font-medium"
                >
                  调整链路 →
                </button>
              </div>
            </div>
          ) : llmTemplates.length > 6 ? (
            <div className="flex flex-wrap items-center gap-2 w-full">
              <span className="inline-flex items-center gap-1.5 text-ink-muted shrink-0">
                <Cpu className="w-3.5 h-3.5 text-emerald-500" />
                使用模型：
              </span>
              <select
                value={draft.llm_template_ids[0] || ''}
                onChange={(e) => {
                  userTouchedLlmRef.current = true;
                  const val = e.target.value;
                  setDraft((prev) => ({
                    ...prev,
                    llm_template_ids: val ? [val] : [],
                  }));
                }}
                className={`${SELECT_CLS} h-7 text-xs max-w-xs`}
              >
                <option value="">跟随目标节点默认 LLM 池</option>
                {llmTemplates.map((lt) => (
                  <option key={lt.id} value={lt.id}>
                    {lt.name} ({lt.model}){lt.is_default ? ' · 默认' : ''}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 w-full">
              <span className="inline-flex items-center gap-1.5 text-ink-muted shrink-0">
                <Cpu className="w-3.5 h-3.5 text-emerald-500" />
                使用模型：
              </span>
              {llmTemplates.map((lt) => {
                const active = draft.llm_template_ids[0] === lt.id;
                return (
                  <button
                    key={lt.id}
                    type="button"
                    onClick={() => {
                      userTouchedLlmRef.current = true;
                      setDraft((prev) => ({
                        ...prev,
                        llm_template_ids: [lt.id],
                      }));
                    }}
                    className={`px-2.5 py-0.5 rounded-md border transition-colors ${
                      active
                        ? 'bg-primary text-primary-ink border-primary'
                        : 'bg-surface border-line text-ink-secondary hover:border-line-strong'
                    }`}
                  >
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

        {/* Step 3: Compact Template & Strategy Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs pt-0.5">
          <div className="flex flex-wrap items-center gap-2">
            {taskTemplates.length > 0 && (
              <select
                value={selectedTemplateId}
                onChange={(e) => applySavedTemplate(e.target.value)}
                className={`${SELECT_CLS} h-7 text-xs w-52`}
              >
                <option value="">预设：默认全面安全评估</option>
                {taskTemplates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                    {t.category ? ` [${t.category}]` : ''}
                  </option>
                ))}
              </select>
            )}
            {selectedTemplateName && (
              <span className="px-2 py-0.5 rounded bg-subtle border border-line text-ink">
                模板：{selectedTemplateName}
              </span>
            )}
            {draft.category.trim() && (
              <span className="px-2 py-0.5 rounded bg-subtle border border-line text-ink-secondary">
                分类：{draft.category.trim()}
              </span>
            )}
            {activeRulesCount > 0 && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-subtle border border-line text-ink-secondary">
                <Shield className="w-3 h-3 text-emerald-500" /> 规则 {activeRulesCount} 条
              </span>
            )}
            {activeCredsCount > 0 && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-subtle border border-line text-ink-secondary">
                <KeyRound className="w-3 h-3 text-sky-500" /> 预设凭据 {activeCredsCount} 组
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 text-ink-secondary hover:text-ink font-medium"
          >
            {advancedOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            <SlidersHorizontal className="w-3.5 h-3.5 text-ink-muted" />
            <span>编辑测试指令与高级选项（描述 · 目标 · 多模型链 · 去重与凭据）</span>
          </button>
        </div>

        {/* Collapsible Advanced Strategy, Rules, Credentials & Instructions */}
        {advancedOpen && (
          <div className="space-y-4 rounded-xl border border-line bg-subtle/20 p-4 text-xs">
            {!goalGatePreview.pass && (
              <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-300">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>当前任务目标偏短（建议 ≥80 字节），可在下方目标框补充评估范围与预期产出。</span>
              </div>
            )}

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
                  onChange={(e) => setPausedAsIdle(e.target.checked)}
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
                  <span className="font-medium text-ink block">自动写入目标边界</span>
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
                <label className="block text-ink-secondary font-medium mb-1">目标匹配模式</label>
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

        {/* Submit */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-line">
          <div className="text-xs text-ink-muted">
            {stagedFiles.length > 0
              ? idleNodes.length === 0
                ? `已装填 ${stagedFiles.length} 份子弹 · 当前暂无空闲节点，点击后将先存入待发弹夹`
                : `已装填 ${stagedFiles.length} 份子弹 · 将立即向 ${Math.min(stagedFiles.length, idleNodes.length)} 台空闲 ARTEX 开火${
                    stagedFiles.length > idleNodes.length ? '，其余自动进入待发弹夹' : ''
                  }`
              : !effectiveDirectTarget
                ? '请先拖入 .xlsx / .csv 目标表格，或在上方输入框填入单个目标'
                : idleNodes.length > 0
                  ? `将直接向空闲节点「${idleNodes[0].node_name}」派发目标：${effectiveDirectTarget}`
                  : '暂无空闲 ARTEX 节点，建议先拖入 .xlsx 子弹入弹夹等待'}
          </div>
          <button
            type="button"
            disabled={submitting || !draft.goal.trim() || !canDispatch}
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
                : '一键开火'}
          </button>
        </div>

        {/* Immediate Post-Fire Feedback Card */}
        {lastDispatchResult && (
          <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/5 p-3.5 space-y-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-ink">
                <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                <span>刚刚已开火 · {lastDispatchResult.summary}</span>
                <span className="text-[11px] font-mono font-normal text-ink-muted">
                  ({lastDispatchResult.at})
                </span>
              </div>
              <button
                type="button"
                onClick={() => setLastDispatchResult(null)}
                className="p-1 text-ink-muted hover:text-ink"
                title="收起提示"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="space-y-1.5">
              {lastDispatchResult.items.map((item) => (
                <div
                  key={item.key}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-surface border border-line"
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <Sparkles className="w-3.5 h-3.5 text-brand-fg shrink-0" />
                    <span className="font-medium text-ink truncate max-w-[260px]">{item.label}</span>
                    {item.nodeName && (
                      <span className="px-2 py-0.5 rounded bg-subtle border border-line text-ink-secondary">
                        节点：{item.nodeName}
                      </span>
                    )}
                    {item.taskId && (
                      <span className="font-mono text-brand-fg">#{item.taskId}</span>
                    )}
                    {item.error && (
                      <span className="text-rose-500 truncate max-w-[240px]" title={item.error}>
                        {item.error}
                      </span>
                    )}
                  </div>
                  {item.nodeId && item.status !== 'failed' ? (
                    <button
                      type="button"
                      onClick={() => onOpenSession(item.nodeId, item.taskId)}
                      className="px-2.5 py-1 rounded-md bg-brand-soft text-brand-fg hover:bg-brand/20 font-medium inline-flex items-center gap-1 shrink-0"
                    >
                      <span>直达 Agent 实时会话</span>
                      <ArrowRight className="w-3 h-3" />
                    </button>
                  ) : (
                    <span className="text-ink-muted">
                      {item.status === 'failed' ? '派发失败' : '待机队列中'}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Authorized Asset Magazine & Deduplication Pool */}
      {batches.length === 0 && pendingQueueFiles === 0 ? (
        <div className="bg-surface border border-line rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="inline-flex items-center gap-1.5 font-medium text-ink">
              <Clock className="w-3.5 h-3.5 text-brand-fg" /> 弹药库弹夹
            </span>
            <span className="px-2 py-0.5 rounded-full bg-subtle border border-line font-mono text-ink-secondary">
              待发 {pendingQueueFiles} / {queueCap} 份
            </span>
            <span className="px-2 py-0.5 rounded-full bg-sky-500/10 border border-sky-500/30 font-mono text-sky-600 dark:text-sky-300">
              历史已去重目标 {poolSummary?.total_targets ?? 0} 条
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {(poolSummary?.total_targets ?? 0) > 0 && (
              <>
                <a
                  href={withTokenQuery('/api/dispatch/asset-pool/export?format=xlsx')}
                  className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <Download className="w-3 h-3 text-emerald-500" /> 导出已去重 .xlsx
                </a>
                <button
                  type="button"
                  onClick={() => setClearPoolConfirmOpen(true)}
                  className={`px-2.5 py-1 inline-flex items-center gap-1 text-rose-500 ${BTN_SECONDARY}`}
                >
                  <Trash2 className="w-3 h-3" /> 清空去重库
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => void loadQueueAndPool()}
              className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
            >
              <RefreshCw className="w-3 h-3" /> 刷新
            </button>
          </div>
        </div>
      ) : (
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
        </div>
      )}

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
