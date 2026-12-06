import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookmarkPlus,
  CheckCircle2,
  FileSpreadsheet,
  Layers,
  Loader2,
  MessageSquare,
  Paperclip,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Upload,
  X,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile } from '../api';
import { Modal } from './Modal';
import { BTN_ACCENT, BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from './ui';
import type {
  AmmoStackItem,
  AutoFeederConfig,
  ClusterTaskCategoryItem,
  LLMTemplatePublic,
  NavTab,
  NodeIdleStatus,
  NodePublic,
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

interface DispatchedItemResult {
  node_id: string;
  node_name: string;
  remote_task_id: string;
  task_name: string;
  file_name: string;
  stack_item_id?: string;
  scopes_count: number;
}

function stripExt(fileName: string): string {
  return (fileName || '').replace(/\.[^.]+$/, '') || fileName;
}

export const SimpleDispatchPanel: React.FC<SimpleDispatchPanelProps> = ({
  nodes,
  taskTemplates,
  preselectedTemplateId,
  onClearPreselectedTemplate,
  onNavigate,
  onOpenSession,
  onRefresh,
  notify,
}) => {
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [taskName, setTaskName] = useState('');
  const [nameManuallyEdited, setNameManuallyEdited] = useState(false);
  const [category, setCategory] = useState('');
  const [description, setDescription] = useState(
    '基于挂载的工作表附件开展安全评估与资产核查，输出结构化复现记录与总结。',
  );
  const [goal, setGoal] = useState(
    '对附件清单 {file_path} 中的目标执行全面安全评估，梳理开放端点与验证证据并生成汇总报告。',
  );

  // Stack & Attachment mounting state
  const [stackItems, setStackItems] = useState<AmmoStackItem[]>([]);
  const [stackCapacity, setStackCapacity] = useState(10);
  const [selectedStackId, setSelectedStackId] = useState('');
  const [localAttachment, setLocalAttachment] = useState<TemplateAttachmentRecord | null>(null);
  const [uploadingLocal, setUploadingLocal] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Per-node S{N}-<title> naming rule switch (persisted locally, default ON)
  const [useSeqRule, setUseSeqRule] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('artex_dispatch_use_seq_rule') !== '0';
    } catch {
      return true;
    }
  });

  const updateUseSeqRule = (next: boolean) => {
    setUseSeqRule(next);
    try {
      window.localStorage.setItem('artex_dispatch_use_seq_rule', next ? '1' : '0');
    } catch {
      // ignore storage errors
    }
  };

  // Idle nodes & Auto-feeder state
  const [nodeStatuses, setNodeStatuses] = useState<NodeIdleStatus[]>([]);
  const [probingIdle, setProbingIdle] = useState(false);
  const [targetNodeId, setTargetNodeId] = useState('');
  const [fillAllIdle, setFillAllIdle] = useState(false);
  const [autoFeeder, setAutoFeeder] = useState<AutoFeederConfig>({
    enabled: false,
    template_id: '',
    interval_sec: 30,
    last_run_at: '',
    last_note: '',
  });

  // Save-as-template modal
  const [saveTplModalOpen, setSaveTplModalOpen] = useState(false);
  const [newTplName, setNewTplName] = useState('');
  const [savingTpl, setSavingTpl] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [lastResults, setLastResults] = useState<DispatchedItemResult[]>([]);

  const applyTemplate = useCallback(
    (tpl: TaskTemplateRecord | undefined) => {
      if (!tpl) {
        setSelectedTemplateId('');
        return;
      }
      setSelectedTemplateId(tpl.id);
      setDescription(tpl.description || '');
      setGoal(tpl.goal || '');
      setCategory(tpl.category || '');
      // Re-mount top ready bullet from stack if local file wasn't explicitly locked
      setLocalAttachment(null);
      setNameManuallyEdited(false);
    },
    [],
  );

  const loadDispatchContext = useCallback(async () => {
    setProbingIdle(true);
    const [stkRes, idleRes, feederRes] = await Promise.allSettled([
      apiFetch<{ items: AmmoStackItem[]; ready_count: number; capacity: number; top_item: AmmoStackItem | null }>(
        '/api/recon/stack?status=ready',
      ),
      apiFetch<{ nodes: NodeIdleStatus[] }>('/api/dispatch/idle-status', {
        method: 'POST',
        body: JSON.stringify({ paused_as_idle: true }),
      }),
      apiFetch<{ config: AutoFeederConfig }>('/api/dispatch/auto-feeder'),
    ]);

    if (stkRes.status === 'fulfilled') {
      const items = stkRes.value.items || [];
      setStackItems(items);
      setStackCapacity(stkRes.value.capacity || 10);
      setSelectedStackId((cur) => {
        if (cur && items.some((x) => x.id === cur)) return cur;
        return items[0]?.id || '';
      });
    }

    if (idleRes.status === 'fulfilled') {
      setNodeStatuses(idleRes.value.nodes || []);
    }

    if (feederRes.status === 'fulfilled') {
      setAutoFeeder(feederRes.value.config);
    }
    setProbingIdle(false);
  }, []);

  useEffect(() => {
    void loadDispatchContext();
  }, [loadDispatchContext]);

  const didAutoSelectTplRef = useRef(false);

  // Apply initial or preselected template
  useEffect(() => {
    if (preselectedTemplateId) {
      const hit = taskTemplates.find((t) => t.id === preselectedTemplateId);
      if (hit) {
        didAutoSelectTplRef.current = true;
        applyTemplate(hit);
      }
      onClearPreselectedTemplate?.();
      return;
    }
    if (!didAutoSelectTplRef.current && !selectedTemplateId && taskTemplates.length > 0) {
      didAutoSelectTplRef.current = true;
      applyTemplate(taskTemplates[0]);
    }
  }, [preselectedTemplateId, onClearPreselectedTemplate, taskTemplates, selectedTemplateId, applyTemplate]);

  const activeStackItem = useMemo(
    () => stackItems.find((s) => s.id === selectedStackId) || stackItems[0] || null,
    [stackItems, selectedStackId],
  );

  const activeFileName = localAttachment?.original_name || activeStackItem?.file_name || '';

  // Default input box to clean attachment filename (without S1- prefix or extension)
  useEffect(() => {
    if (nameManuallyEdited) return;
    if (activeFileName) {
      setTaskName(stripExt(activeFileName));
    } else {
      setTaskName('');
    }
  }, [activeFileName, nameManuallyEdited]);

  const idleNodes = useMemo(
    () => nodeStatuses.filter((s) => s.is_idle && s.running_count === 0),
    [nodeStatuses],
  );

  const previewNode = useMemo(() => {
    if (targetNodeId) return idleNodes.find((n) => n.node_id === targetNodeId) || null;
    return idleNodes[0] || null;
  }, [idleNodes, targetNodeId]);

  const previewFinalTitle = useMemo(() => {
    const base = (taskName.trim() || (activeFileName ? stripExt(activeFileName) : '任务名称')).trim();
    if (!useSeqRule) return base;
    if (/^[sS]\d+(?:[-_\s:：.·]|$)/.test(base)) return base;
    const seq = previewNode?.next_seq || 1;
    return `S${seq}-${base}`;
  }, [taskName, activeFileName, useSeqRule, previewNode]);

  const handleUploadLocal = async (file: File | undefined) => {
    if (!file) return;
    setUploadingLocal(true);
    try {
      const res = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>(
        '/api/attachments/upload',
        file,
      );
      setLocalAttachment(res.attachment);
      setNameManuallyEdited(false);
      notify('success', `已挂载本地文件「${res.attachment.original_name}」`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingLocal(false);
    }
  };

  const handleFire = async () => {
    if (!localAttachment && !activeStackItem) {
      notify('error', '当前弹夹堆栈为空且未上传本地文件，请先前往「弹药与资产库」生产或上传 .xlsx');
      return;
    }
    if (idleNodes.length === 0) {
      notify('error', '当前没有空闲（无运行中任务）的在线子 ARTEX 节点');
      return;
    }
    setSubmitting(true);
    try {
      const maxCount = !localAttachment && fillAllIdle ? Math.min(idleNodes.length, stackItems.length) : 1;
      const res = await apiFetch<{
        dispatched: DispatchedItemResult[];
      }>('/api/dispatch/fire-stack', {
        method: 'POST',
        body: JSON.stringify({
          attachment_id: localAttachment?.id || undefined,
          stack_item_id: !localAttachment && maxCount === 1 ? activeStackItem?.id : undefined,
          template_id: selectedTemplateId || undefined,
          name: maxCount === 1 ? taskName.trim() || undefined : undefined,
          description: description.trim(),
          goal: goal.trim(),
          category: category.trim() || undefined,
          node_ids: targetNodeId ? [targetNodeId] : undefined,
          max_count: maxCount,
          use_seq_rule: useSeqRule,
        }),
      });
      setLastResults(res.dispatched || []);
      setLocalAttachment(null);
      setNameManuallyEdited(false);
      notify(
        'success',
        `已向空闲节点下发 ${res.dispatched.length} 个任务：${res.dispatched.map((d) => `${d.task_name} → ${d.node_name}`).join('，')}`,
      );
      await Promise.all([loadDispatchContext(), onRefresh()]);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleAutoFeeder = async (enabled: boolean, tplOverride?: string) => {
    try {
      const tplId = tplOverride !== undefined ? tplOverride : autoFeeder.template_id || selectedTemplateId;
      const res = await apiFetch<{ config: AutoFeederConfig }>('/api/dispatch/auto-feeder', {
        method: 'PUT',
        body: JSON.stringify({
          enabled,
          template_id: tplId,
        }),
      });
      setAutoFeeder(res.config);
      notify('success', enabled ? '已开启空闲机器自动取栈顶工作表派发' : '已暂停自动派发守护');
      await loadDispatchContext();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveAsTemplate = async () => {
    if (!newTplName.trim() || !goal.trim()) {
      notify('error', '请填写模板名称与目标');
      return;
    }
    setSavingTpl(true);
    try {
      const res = await apiFetch<{ template: TaskTemplateRecord }>('/api/task-templates', {
        method: 'POST',
        body: JSON.stringify({
          name: newTplName.trim(),
          category: category.trim(),
          description: description.trim(),
          goal: goal.trim(),
        }),
      });
      notify('success', `已另存为任务模板「${res.template.name}」`);
      setSaveTplModalOpen(false);
      setNewTplName('');
      await onRefresh();
      setSelectedTemplateId(res.template.id);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingTpl(false);
    }
  };

  return (
    <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start text-xs">
      {/* Left Main Card: Native ARTEX Screenshot-2 Clean Task Creation Form */}
      <div className="xl:col-span-8 bg-surface border border-line rounded-xl p-5 space-y-4">
        <div className="border-b border-line pb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-ink">新建开火任务</h3>
            <p className="text-[11px] text-ink-muted mt-0.5">
              选择任务模板后默认自动挂载弹夹栈顶工作表，派发给空闲机器时可按目标机器现有最大 S 编号自动接续命名。
            </p>
          </div>
          <span className="px-2.5 py-1 rounded-full bg-brand-soft border border-brand/30 text-brand-fg font-mono font-semibold">
            弹夹栈余 {stackItems.length}/{stackCapacity}
          </span>
        </div>

        {/* 1. 任务模板 + 管理模板 / 另存为模板 */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="font-medium text-ink">任务模板</label>
            <div className="flex items-center gap-3 text-[11px]">
              {onNavigate && (
                <button
                  type="button"
                  onClick={() => onNavigate('templates')}
                  className="inline-flex items-center gap-1 text-ink-secondary hover:text-ink"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" /> 管理模板
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setNewTplName('');
                  setSaveTplModalOpen(true);
                }}
                className="inline-flex items-center gap-1 text-ink-secondary hover:text-ink"
              >
                <BookmarkPlus className="w-3.5 h-3.5" /> 另存为模板
              </button>
            </div>
          </div>

          <select
            value={selectedTemplateId}
            onChange={(e) => {
              const id = e.target.value;
              if (!id) {
                didAutoSelectTplRef.current = true;
                setSelectedTemplateId('');
                setDescription('');
                setGoal('');
                setCategory('');
                return;
              }
              applyTemplate(taskTemplates.find((t) => t.id === id));
            }}
            className={`${SELECT_CLS} text-xs`}
          >
            <option value="">— 不使用模板（手动填写描述与目标）—</option>
            {taskTemplates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}{t.category ? ` · [${t.category}]` : ''}
              </option>
            ))}
          </select>
          <p className="text-[11px] text-ink-muted">
            选择后会复制模板的描述与目标，同时默认将弹夹栈最上面一发工作表挂入附件栏。
          </p>
        </div>

        {/* 2. 名称（纯附件文件名 / 自定义名称 + 按规则生成会话标题开关） */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="font-medium text-ink">名称（默认填充任务附件名，可自由修改）</label>
            <label
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer select-none transition-colors ${
                useSeqRule
                  ? 'bg-brand-soft/60 border-brand-fg/30 text-brand-fg'
                  : 'bg-subtle border-line text-ink-secondary hover:text-ink'
              }`}
              title="勾选后，任务下发到目标空闲机器时，自动读取该机器已有任务的最大 S 编号 + 1 作为前缀（如已有 S2、S4 则自动命名为 S5-任务名称）"
            >
              <input
                type="checkbox"
                checked={useSeqRule}
                onChange={(e) => updateUseSeqRule(e.target.checked)}
              />
              <span>按规则生成会话标题 (S&#123;N&#125;-名称)</span>
            </label>
          </div>
          <input
            value={taskName}
            onChange={(e) => {
              setTaskName(e.target.value);
              setNameManuallyEdited(true);
            }}
            placeholder={activeFileName ? stripExt(activeFileName) : '输入任务名称，或挂载任务附件后自动带入附件名称'}
            className={`${INPUT_CLS} text-xs font-medium`}
          />
          {useSeqRule && (
            <p className="text-[11px] text-ink-muted">
              {previewNode ? (
                <>
                  下发会话标题预览：<span className="font-medium text-ink">{previewNode.node_name}</span> →{' '}
                  <span className="font-mono font-semibold text-brand-fg">{previewFinalTitle}</span>
                  <span className="ml-1.5 text-ink-muted">（自动按目标机器已有最高 S 编号递增，忽略旧乱序或非 S 标题）</span>
                </>
              ) : (
                <>
                  下发后将自动扫描目标空闲机器已有最高 S 编号 + 1 生成标题（如已有 S1~S4 则命名为 S5-任务名，旧数据无需调整）。
                </>
              )}
            </p>
          )}
        </div>

        {/* 3. 任务分类（可选轻量框） */}
        <div className="space-y-1.5">
          <label className="font-medium text-ink">任务分类（可选）</label>
          <input
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            placeholder="可选，用于任务列表归档筛选"
            className={`${INPUT_CLS} text-xs`}
          />
        </div>

        {/* 4. 描述 + 上传文件（默认挂载弹夹栈顶第 1 发子弹） */}
        <div className="space-y-2">
          <label className="font-medium text-ink block">描述</label>
          <textarea
            rows={4}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="测试对象与背景说明..."
            className={`${TEXTAREA_CLS} text-xs`}
          />

          {/* Mounted Bullet / File Box (Screenshot 2 Red Box Upgrade) */}
          <div className="rounded-xl border border-brand/35 bg-brand-soft/20 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Paperclip className="w-4 h-4 text-brand-fg shrink-0" />
                <span className="font-semibold text-ink">任务附件（默认从弹夹栈顶自动取弹）</span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {stackItems.length > 1 && !localAttachment && (
                  <select
                    value={activeStackItem?.id || ''}
                    onChange={(e) => {
                      setSelectedStackId(e.target.value);
                      setNameManuallyEdited(false);
                    }}
                    className={`${SELECT_CLS} h-7 text-[11px] w-auto px-2`}
                  >
                    {stackItems.map((st, idx) => (
                      <option key={st.id} value={st.id}>
                        {idx === 0 ? '[栈顶] ' : `#${idx + 1} `}
                        {st.file_name} ({st.domain_count} 域)
                      </option>
                    ))}
                  </select>
                )}

                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".xlsx,.xlsm,.csv,.tsv,.txt"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.currentTarget.files?.[0];
                    e.currentTarget.value = '';
                    void handleUploadLocal(f);
                  }}
                />
                <button
                  type="button"
                  disabled={uploadingLocal}
                  onClick={() => fileInputRef.current?.click()}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <Upload className="w-3 h-3" />
                  {uploadingLocal ? '上传中…' : '改传本地文件'}
                </button>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('recon')}
                    className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  >
                    <Layers className="w-3 h-3" /> 弹药库 ({stackItems.length}/{stackCapacity})
                  </button>
                )}
              </div>
            </div>

            {localAttachment ? (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-surface border border-line px-3 py-2">
                <div className="flex items-center gap-2 min-w-0">
                  <FileSpreadsheet className="w-4 h-4 text-emerald-500 shrink-0" />
                  <span className="font-mono font-semibold text-ink truncate">{localAttachment.original_name}</span>
                  <span className="px-1.5 py-0.5 rounded bg-subtle text-[10px] text-ink-muted">本地上传</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setLocalAttachment(null);
                    setNameManuallyEdited(false);
                  }}
                  className="text-[11px] text-ink-muted hover:text-ink inline-flex items-center gap-1"
                >
                  <X className="w-3.5 h-3.5" /> 切回弹夹栈顶
                </button>
              </div>
            ) : activeStackItem ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface border border-brand/40 px-3 py-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="px-1.5 py-0.5 rounded bg-brand text-white text-[10px] font-semibold shrink-0">
                    已上膛栈顶
                  </span>
                  <span className="font-mono font-semibold text-ink break-all">{activeStackItem.file_name}</span>
                  <span className="text-[11px] text-ink-secondary tabular-nums">
                    ({activeStackItem.domain_count} 个去重域名)
                  </span>
                </div>
                {activeStackItem.top_preview.length > 0 && (
                  <span className="text-[11px] font-mono text-ink-muted truncate max-w-xs">
                    {activeStackItem.top_preview.slice(0, 3).join(', ')}
                  </span>
                )}
              </div>
            ) : (
              <div className="rounded-lg bg-surface/70 border border-dashed border-line px-3 py-2.5 text-ink-muted flex items-center justify-between gap-2">
                <span>当前弹夹堆栈暂无可用工作表，请前往「弹药与资产库」生产或点击右侧上传本地 .xlsx。</span>
              </div>
            )}
          </div>
        </div>

        {/* 5. 目标 */}
        <div className="space-y-1.5">
          <label className="font-medium text-ink block">目标</label>
          <textarea
            rows={4}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="要达成的具体评估目标..."
            className={`${TEXTAREA_CLS} text-xs`}
          />
        </div>

        {/* 6. Target Idle Machine & Submit Button */}
        <div className="pt-3 border-t border-line flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={targetNodeId}
              onChange={(e) => setTargetNodeId(e.target.value)}
              className={`${SELECT_CLS} h-9 text-xs w-56`}
            >
              <option value="">自动挑选空闲无任务机器 ({idleNodes.length} 台可用)</option>
              {idleNodes.map((n) => (
                <option key={n.node_id} value={n.node_id}>
                  仅发给：{n.node_name}（空闲{useSeqRule ? ` · 下一发 S${n.next_seq || 1}` : ''}）
                </option>
              ))}
            </select>

            {!localAttachment && idleNodes.length > 1 && stackItems.length > 1 && !targetNodeId && (
              <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                <input
                  type="checkbox"
                  checked={fillAllIdle}
                  onChange={(e) => setFillAllIdle(e.target.checked)}
                />
                <span>
                  一次性填满 {Math.min(idleNodes.length, stackItems.length)} 台空闲机（各机按自身序号递增）
                </span>
              </label>
            )}
          </div>

          <button
            type="button"
            disabled={submitting || idleNodes.length === 0 || (!localAttachment && !activeStackItem)}
            onClick={() => void handleFire()}
            className={`px-5 h-9 inline-flex items-center gap-1.5 font-semibold ${BTN_PRIMARY}`}
          >
            {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            {submitting ? '正在创建并上传工作表…' : '创建并下发给空闲机器'}
          </button>
        </div>
      </div>

      {/* Right Column: Auto-Feeder Daemon + Idle Machine Matrix + Last Dispatched */}
      <div className="xl:col-span-4 space-y-4">
        {/* Auto-Feeder Card */}
        <div className="bg-surface border border-line rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-ink">空闲机器全自动补弹下发</h3>
              <p className="text-[11px] text-ink-muted mt-0.5">
                开启后自动检测无运行任务的空闲 ARTEX 节点，自动取栈顶子弹并按各节点下一 S 编号命名创建任务。
              </p>
            </div>
            <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-subtle border border-line cursor-pointer shrink-0">
              <input
                type="checkbox"
                checked={autoFeeder.enabled}
                onChange={(e) => void handleToggleAutoFeeder(e.target.checked)}
              />
              <span className="font-semibold text-ink">{autoFeeder.enabled ? '已开启' : '已关闭'}</span>
            </label>
          </div>

          <div className="space-y-1.5">
            <label className="text-[11px] text-ink-secondary">自动下发绑定的任务模板</label>
            <select
              value={autoFeeder.template_id || selectedTemplateId}
              onChange={(e) => void handleToggleAutoFeeder(autoFeeder.enabled, e.target.value)}
              className={`${SELECT_CLS} text-xs`}
            >
              {taskTemplates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>

          {autoFeeder.last_note && (
            <div className="text-[11px] text-ink-muted bg-subtle/60 rounded-lg px-3 py-2 border border-line">
              最近调度：{autoFeeder.last_note}
            </div>
          )}
        </div>

        {/* Live Idle Nodes Card */}
        <div className="bg-surface border border-line rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-ink">
              子 ARTEX 机器空闲状态 ({idleNodes.length}/{nodes.length} 空闲)
            </h3>
            <button
              type="button"
              disabled={probingIdle}
              onClick={() => void loadDispatchContext()}
              className={`p-1.5 ${BTN_SECONDARY}`}
              title="实时探测机器状态"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${probingIdle ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="divide-y divide-line border border-line rounded-lg">
            {nodeStatuses.length === 0 ? (
              <div className="p-4 text-center text-ink-muted">暂无在线节点数据</div>
            ) : (
              nodeStatuses.map((ns) => {
                const trulyIdle = ns.is_idle && ns.running_count === 0;
                return (
                  <div key={ns.node_id} className="px-3 py-2 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-medium text-ink truncate">{ns.node_name}</div>
                      <div className="text-[11px] text-ink-muted">
                        {!ns.reachable
                          ? `离线：${ns.error || '不可达'}`
                          : trulyIdle
                            ? `无运行中任务 · 可立即派发（下一发 S${ns.next_seq || 1}）`
                            : `运行中 ${ns.running_count} · 排队 ${ns.queued_count} · 仅对无任务机器派发`}
                      </div>
                    </div>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${
                        trulyIdle
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'bg-subtle text-ink-muted'
                      }`}
                    >
                      {!ns.reachable ? '不可达' : trulyIdle ? '空闲待命' : '忙碌跳过'}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Last Dispatched Result */}
        {lastResults.length > 0 && (
          <div className="bg-surface border border-emerald-500/30 rounded-xl p-4 space-y-2.5">
            <div className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 font-semibold">
              <CheckCircle2 className="w-4 h-4" /> 本次派发完成
            </div>
            {lastResults.map((r) => (
              <div
                key={`${r.node_id}:${r.remote_task_id}`}
                className="flex items-center justify-between gap-2 rounded-lg bg-subtle/50 px-3 py-2 border border-line"
              >
                <div className="min-w-0">
                  <div className="font-semibold text-ink truncate">{r.task_name}</div>
                  <div className="text-[11px] text-ink-muted truncate">
                    {r.node_name} · {r.file_name} ({r.scopes_count} Scope)
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onOpenSession(r.node_id, r.remote_task_id)}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 shrink-0 ${BTN_ACCENT}`}
                >
                  <MessageSquare className="w-3 h-3" /> 看会话
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Save As Template Modal */}
      <Modal
        open={saveTplModalOpen}
        onClose={() => setSaveTplModalOpen(false)}
        maxWidth="max-w-md"
        title="将当前描述与目标另存为任务模板"
      >
        <div className="p-4 space-y-3 text-xs">
          <div className="space-y-1">
            <label className="font-medium text-ink">新模板名称 *</label>
            <input
              value={newTplName}
              onChange={(e) => setNewTplName(e.target.value)}
              placeholder="例如：标准资产专项核查"
              className={`${INPUT_CLS} text-xs`}
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setSaveTplModalOpen(false)} className={`px-3 py-1.5 ${BTN_SECONDARY}`}>
              取消
            </button>
            <button
              type="button"
              disabled={savingTpl}
              onClick={() => void handleSaveAsTemplate()}
              className={`px-3 py-1.5 ${BTN_PRIMARY}`}
            >
              {savingTpl ? '保存中…' : '保存模板'}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
};
