import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  BookmarkPlus,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  History,
  Layers,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  Settings2,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { apiFetch, openJobStream } from '../api';
import { Drawer } from '../components/Drawer';
import { Modal } from '../components/Modal';
import { SimpleDispatchPanel } from '../components/SimpleDispatchPanel';
import { StatusBadge } from '../components/StatusBadge';
import {
  draftToTemplatePayload,
  emptyTemplateDraft,
  SCOPE_MODE_OPTIONS,
  TaskTemplateEditor,
  templateToDraft,
  type TaskTemplateDraft,
} from '../components/TaskTemplateEditor';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from '../components/ui';
import { STARTER_TASK_TEMPLATES, validateGoalGate } from '../taskTemplates';
import type {
  ClusterTaskCategoryItem,
  DispatchGroupInput,
  DispatchPreview,
  DispatchRecord,
  DispatchStrategy,
  FleetUiMode,
  JobRecord,
  LLMTemplatePublic,
  NavTab,
  NodePublic,
  TaskTemplateRecord,
  TemplateAttachmentRecord,
} from '../types';

interface DispatchPageProps {
  nodes: NodePublic[];
  taskTemplates: TaskTemplateRecord[];
  llmTemplates: LLMTemplatePublic[];
  uiMode?: FleetUiMode;
  preselectedTemplateId: string | null;
  onClearPreselectedTemplate: () => void;
  preloadedAttachments?: TemplateAttachmentRecord[];
  onClearPreloadedAttachments?: () => void;
  onNavigate: (tab: NavTab) => void;
  onOpenSession: (nodeId: string, taskId?: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

interface DispatchGroupUI {
  uid: string;
  label: string;
  template_id: string;
  template_name: string;
  targets_text: string;
  node_ids: string[];
  tag_filter: string;
  strategy: DispatchStrategy;
  draft: TaskTemplateDraft;
  advancedOpen: boolean;
  collapsed: boolean;
}

function createUid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function createGroupFromTemplate(
  index: number,
  tpl: TaskTemplateRecord | null,
): DispatchGroupUI {
  const letter = String.fromCharCode(65 + (index % 26));
  if (tpl) {
    return {
      uid: createUid(),
      label: `分发组 ${letter} · ${tpl.name}`,
      template_id: tpl.id,
      template_name: tpl.name,
      targets_text: '',
      node_ids: [],
      tag_filter: '',
      strategy: 'least_busy',
      draft: templateToDraft(tpl),
      advancedOpen: false,
      collapsed: false,
    };
  }
  const starter = STARTER_TASK_TEMPLATES[0];
  return {
    uid: createUid(),
    label: `分发组 ${letter}`,
    template_id: '',
    template_name: '',
    targets_text: '',
    node_ids: [],
    tag_filter: '',
    strategy: 'least_busy',
    draft: {
      ...emptyTemplateDraft(),
      category: starter.category,
      name_template: '{target}',
      description: starter.description,
      goal: starter.goal,
      llm_rotate: true,
    },
    advancedOpen: false,
    collapsed: false,
  };
}

export const DispatchPage: React.FC<DispatchPageProps> = ({
  nodes,
  taskTemplates,
  llmTemplates,
  uiMode = 'simple',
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

  const allTags = useMemo(() => {
    const s = new Set<string>();
    for (const n of readyNodes) for (const t of n.tags) s.add(t);
    return Array.from(s).sort();
  }, [readyNodes]);

  const categories = useMemo(() => {
    const s = new Set<string>();
    for (const t of taskTemplates) {
      if (t.category.trim()) s.add(t.category.trim());
    }
    return Array.from(s).sort();
  }, [taskTemplates]);

  const [dispatchMode, setDispatchMode] = useState<'simple' | 'targets'>('simple');
  const [clusterCategories, setClusterCategories] = useState<ClusterTaskCategoryItem[]>([]);
  const [loadingCategories, setLoadingCategories] = useState(false);

  const loadClusterCategories = useCallback(async () => {
    setLoadingCategories(true);
    try {
      const res = await apiFetch<{ categories: ClusterTaskCategoryItem[] }>('/api/cluster/task-categories');
      setClusterCategories(res.categories || []);
    } catch {
      // ignore offline node errors
    } finally {
      setLoadingCategories(false);
    }
  }, []);

  useEffect(() => {
    void loadClusterCategories();
  }, [loadClusterCategories]);

  const [groups, setGroups] = useState<DispatchGroupUI[]>(() => [createGroupFromTemplate(0, null)]);
  const [preview, setPreview] = useState<DispatchPreview | null>(null);
  const [dispatchJob, setDispatchJob] = useState<JobRecord | null>(null);
  const [history, setHistory] = useState<DispatchRecord[]>([]);
  const [historyDrawerOpen, setHistoryDrawerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Save as template modal
  const [saveAsModal, setSaveAsModal] = useState<{
    groupUid: string;
    name: string;
    category: string;
    saving: boolean;
  } | null>(null);

  const applyTemplateToGroup = useCallback(
    (uid: string, tplId: string) => {
      const tpl = taskTemplates.find((t) => t.id === tplId) || null;
      setGroups((prev) =>
        prev.map((g, idx) => {
          if (g.uid !== uid) return g;
          if (!tpl) {
            return {
              ...g,
              template_id: '',
              template_name: '',
              label: `分发组 ${String.fromCharCode(65 + (idx % 26))}`,
            };
          }
          return {
            ...g,
            template_id: tpl.id,
            template_name: tpl.name,
            label: `分发组 ${String.fromCharCode(65 + (idx % 26))} · ${tpl.name}`,
            draft: templateToDraft(tpl),
          };
        }),
      );
    },
    [taskTemplates],
  );

  // Apply preselectedTemplateId navigated from TaskTemplatesPage or CommandPalette
  useEffect(() => {
    if (!preselectedTemplateId || dispatchMode !== 'targets') return;
    const tpl = taskTemplates.find((t) => t.id === preselectedTemplateId);
    if (tpl) {
      setGroups((prev) => {
        const first = prev[0];
        if (!first) return [createGroupFromTemplate(0, tpl)];
        return [
          {
            ...first,
            template_id: tpl.id,
            template_name: tpl.name,
            label: `分发组 A · ${tpl.name}`,
            draft: createGroupFromTemplate(0, tpl).draft,
          },
          ...prev.slice(1),
        ];
      });
    }
    onClearPreselectedTemplate();
  }, [dispatchMode, preselectedTemplateId, taskTemplates, onClearPreselectedTemplate]);

  const loadHistory = async () => {
    try {
      const res = await apiFetch<{ records: DispatchRecord[] }>('/api/dispatch/history?limit=80');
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

  const countGroupTargets = (text: string): number =>
    text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#')).length;

  const totalParsedTargets = useMemo(
    () => groups.reduce((acc, g) => acc + countGroupTargets(g.targets_text), 0),
    [groups],
  );

  // Detect node IDs shared across multiple explicit groups for a helpful hint
  const nodeUsageCount = useMemo(() => {
    const map = new Map<string, number>();
    for (const g of groups) {
      const ids = g.node_ids.length > 0 ? g.node_ids : readyNodes.map((n) => n.id);
      for (const id of ids) map.set(id, (map.get(id) ?? 0) + 1);
    }
    return map;
  }, [groups, readyNodes]);

  const buildPayload = () => {
    const groupPayloads: DispatchGroupInput[] = groups.map((g) => ({
      id: g.uid,
      label: g.label,
      template_id: g.template_id || undefined,
      template_name: g.template_name || undefined,
      targets_text: g.targets_text,
      node_ids: g.node_ids.length > 0 ? g.node_ids : undefined,
      tag_filter: g.tag_filter || undefined,
      strategy: g.strategy,
      name_template: g.draft.name_template,
      category: g.draft.category,
      description_template: g.draft.description,
      goal_template: g.draft.goal,
      intercept_rules: g.draft.intercept_rules.filter((r) => r.pattern.trim() !== ''),
      credentials: g.draft.credentials.filter((c) => c.domain.trim() && c.username.trim()),
      source_task_ids: g.draft.linked_task_hint
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean),
      attachment_ids: g.draft.attachments.map((a) => a.id),
      llm_template_ids: g.draft.llm_template_ids,
      auto_sync_missing_llm: true,
      scope_mode: g.draft.scope_mode,
      timeout_seconds: Number(g.draft.timeout_seconds) || 0,
      plan_heartbeat_seconds: Math.max(600, Number(g.draft.plan_heartbeat_seconds) || 600),
      target_gate: (g.draft.target_gate_mode || 'auto') !== 'off',
      target_gate_mode: g.draft.target_gate_mode || 'auto',
      seed_first_intent: g.draft.seed_first_intent,
      llm_rotate: g.draft.llm_rotate,
      coverage_enabled: g.draft.coverage_enabled,
    }));

    return {
      targets_text: groups[0]?.targets_text || '',
      strategy: groups[0]?.strategy || 'least_busy',
      description_template: groups[0]?.draft.description || '',
      goal_template: groups[0]?.draft.goal || '',
      scope_mode: groups[0]?.draft.scope_mode || 'auto',
      groups: groupPayloads,
    };
  };

  const handlePreview = async () => {
    if (totalParsedTargets === 0) {
      notify('error', '请至少在一个分发组中输入渗透目标');
      return;
    }
    try {
      const res = await apiFetch<DispatchPreview>('/api/dispatch/preview', {
        method: 'POST',
        body: JSON.stringify(buildPayload()),
      });
      setPreview(res);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDispatch = async () => {
    if (totalParsedTargets === 0) {
      notify('error', '请至少在一个分发组中输入渗透目标');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/dispatch', {
        method: 'POST',
        body: JSON.stringify(buildPayload()),
      });
      setDispatchJob(res.job);
      notify('success', `已启动多组并发下发（${groups.length} 组 · 涉及 ${res.job.total_nodes} 台服务器）`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const updateGroup = (uid: string, patch: Partial<DispatchGroupUI>) => {
    setGroups((prev) => prev.map((g) => (g.uid === uid ? { ...g, ...patch } : g)));
  };

  const addGroup = () => {
    setGroups((prev) => [...prev, createGroupFromTemplate(prev.length, null)]);
  };

  const cloneGroup = (g: DispatchGroupUI) => {
    setGroups((prev) => [
      ...prev,
      {
        ...g,
        uid: createUid(),
        label: `${g.label} (副本)`,
      },
    ]);
  };

  const removeGroup = (uid: string) => {
    if (groups.length <= 1) return;
    setGroups((prev) => prev.filter((g) => g.uid !== uid));
  };

  const handleSaveAsTemplate = async () => {
    if (!saveAsModal || !saveAsModal.name.trim()) {
      notify('error', '请输入新模板名称');
      return;
    }
    const grp = groups.find((g) => g.uid === saveAsModal.groupUid);
    if (!grp) return;
    if (!grp.draft.goal.trim()) {
      notify('error', '目标 Goal 不能为空');
      return;
    }
    setSaveAsModal((prev) => (prev ? { ...prev, saving: true } : null));
    try {
      const res = await apiFetch<{ template: TaskTemplateRecord }>('/api/task-templates', {
        method: 'POST',
        body: JSON.stringify({
          ...draftToTemplatePayload(grp.draft),
          name: saveAsModal.name.trim(),
          category: saveAsModal.category.trim(),
        }),
      });
      notify('success', `已保存为任务模板「${res.template.name}」`);
      updateGroup(grp.uid, {
        template_id: res.template.id,
        template_name: res.template.name,
      });
      setSaveAsModal(null);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
      setSaveAsModal((prev) => (prev ? { ...prev, saving: false } : null));
    }
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          {uiMode === 'pro' ? (
            <>
              <h2 className="text-base font-semibold text-ink">批量任务分发</h2>
              <div className="inline-flex rounded-lg bg-surface border border-line p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setDispatchMode('simple')}
                  className={`px-3 py-1 rounded-md font-medium inline-flex items-center gap-1.5 transition-colors ${
                    dispatchMode === 'simple' ? 'bg-primary text-primary-ink' : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5" /> 一键分发 · 弹药库
                </button>
                <button
                  type="button"
                  onClick={() => setDispatchMode('targets')}
                  className={`px-3 py-1 rounded-md font-medium inline-flex items-center gap-1.5 transition-colors ${
                    dispatchMode === 'targets' ? 'bg-primary text-primary-ink' : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  <Layers className="w-3.5 h-3.5" /> 高级多组编排
                </button>
              </div>
            </>
          ) : dispatchMode === 'simple' ? (
            <h2 className="text-base font-semibold text-ink flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-brand-fg" />
              <span>一键开火 · 弹药库</span>
            </h2>
          ) : (
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => setDispatchMode('simple')}
                className={`px-2.5 py-1.5 text-xs inline-flex items-center gap-1 ${BTN_SECONDARY}`}
              >
                <ArrowLeft className="w-3.5 h-3.5" /> 返回一键开火
              </button>
              <h2 className="text-base font-semibold text-ink">高级多组编排</h2>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {dispatchMode === 'targets' && groups.length > 1 && (
            <button
              type="button"
              onClick={() => {
                const allCollapsed = groups.every((g) => g.collapsed);
                setGroups((prev) => prev.map((g) => ({ ...g, collapsed: !allCollapsed })));
              }}
              className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
            >
              {groups.every((g) => g.collapsed) ? '全部展开' : '全部折叠'}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              void loadHistory();
              setHistoryDrawerOpen(true);
            }}
            className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <History className="w-3.5 h-3.5" />
            分发历史 {history.length > 0 && <span className="font-mono text-brand-fg">({history.length})</span>}
          </button>
          {(uiMode === 'pro' || dispatchMode === 'targets') && (
            <button
              type="button"
              onClick={() => onNavigate('templates')}
              className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
            >
              <Settings2 className="w-3.5 h-3.5" /> 管理模板库 ({taskTemplates.length})
            </button>
          )}
          {uiMode !== 'pro' && dispatchMode === 'simple' && (
            <button
              type="button"
              onClick={() => setDispatchMode('targets')}
              className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
            >
              <Layers className="w-3.5 h-3.5" /> 高级多组编排
            </button>
          )}
          {dispatchMode === 'targets' && (
            <button type="button" onClick={addGroup} className={`px-3.5 py-2 text-xs flex items-center gap-1.5 ${BTN_PRIMARY}`}>
              <Plus className="w-3.5 h-3.5" /> 添加分发组
            </button>
          )}
        </div>
      </div>

      {dispatchMode === 'simple' ? (
        <SimpleDispatchPanel
          nodes={nodes}
          taskTemplates={taskTemplates}
          llmTemplates={llmTemplates}
          clusterCategories={clusterCategories}
          onRefreshCategories={() => void loadClusterCategories()}
          loadingCategories={loadingCategories}
          preselectedTemplateId={preselectedTemplateId}
          onClearPreselectedTemplate={onClearPreselectedTemplate}
          preloadedAttachments={preloadedAttachments}
          onClearPreloadedAttachments={onClearPreloadedAttachments}
          onNavigate={onNavigate}
          onOpenSession={onOpenSession}
          onRefresh={onRefresh}
          notify={notify}
        />
      ) : (
        <>

      {/* Main 2-Column Workbench: Left Groups + Right Sticky Execution Bar */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        {/* Left: Dispatch Group Cards */}
        <div className="xl:col-span-8 space-y-5">
          {groups.map((grp, idx) => {
            const count = countGroupTargets(grp.targets_text);
            const firstTarget =
              grp.targets_text
                .split('\n')
                .map((l) => l.trim())
                .find((l) => l && !l.startsWith('#'))
                ?.split('|')[0]
                ?.trim() || 'https://example.com';
            const expandedGoal = grp.draft.goal.replace(/\{target\}/g, firstTarget);
            const gate = validateGoalGate(expandedGoal);

            return (
              <div key={grp.uid} className="bg-surface border border-line rounded-xl p-5 space-y-4">
                {/* Group Card Top Strip */}
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-line">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="w-6 h-6 rounded-md bg-subtle border border-line text-xs font-mono font-semibold text-ink flex items-center justify-center shrink-0">
                      {idx + 1}
                    </span>
                    <input
                      value={grp.label}
                      onChange={(e) => updateGroup(grp.uid, { label: e.target.value })}
                      className="text-sm font-semibold text-ink bg-transparent border-b border-transparent hover:border-line focus:border-brand focus:outline-none px-1 py-0.5 min-w-[160px]"
                    />
                    {count > 0 && (
                      <span className="px-2 py-0.5 rounded-full bg-brand-soft text-brand-fg text-[11px] font-medium">
                        {count} 目标
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => updateGroup(grp.uid, { collapsed: !grp.collapsed })}
                      className={`px-2 py-1 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
                    >
                      {grp.collapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                      {grp.collapsed ? '展开' : '折叠'}
                    </button>
                    <button
                      type="button"
                      onClick={() => cloneGroup(grp)}
                      title="复制此分组"
                      className={`px-2 py-1 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
                    >
                      <Copy className="w-3 h-3" /> 复制分组
                    </button>
                    {groups.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeGroup(grp.uid)}
                        title="移除此分组"
                        className="px-2 py-1 rounded-lg border border-line bg-subtle hover:bg-rose-500/10 hover:text-rose-500 text-xs text-ink-muted flex items-center gap-1"
                      >
                        <Trash2 className="w-3 h-3" /> 移除
                      </button>
                    )}
                  </div>
                </div>

                {grp.collapsed ? (
                  <div
                    onClick={() => updateGroup(grp.uid, { collapsed: false })}
                    className="cursor-pointer rounded-lg bg-subtle/60 border border-line px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2 hover:border-line-strong"
                  >
                    <div className="flex flex-wrap items-center gap-2 text-ink-secondary">
                      <span>模板: <strong className="text-ink">{grp.template_name || '自定义'}</strong></span>
                      <span>· 节点: {grp.node_ids.length > 0 ? `${grp.node_ids.length} 台` : `全自动(${readyNodes.length})`}</span>
                      <span>· 目标: {count}</span>
                      <span>· LLM: {grp.draft.llm_template_ids.length > 0 ? `${grp.draft.llm_template_ids.length} 套绑定` : '节点默认'}</span>
                      <span>· 附件: {grp.draft.attachments.length}</span>
                    </div>
                    <span className={gate.pass ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-500'}>
                      {gate.pass ? 'goal_gate 就绪' : 'goal_gate 待完善'}
                    </span>
                  </div>
                ) : (
                  <>
                {/* ARTEX Screenshot 3 Template Picker Row */}
                <div className="bg-subtle/50 border border-line rounded-lg p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-ink">任务模板</span>
                    <div className="flex items-center gap-3 text-xs">
                      <button
                        type="button"
                        onClick={() => onNavigate('templates')}
                        className="text-ink-secondary hover:text-ink inline-flex items-center gap-1"
                      >
                        <Settings2 className="w-3.5 h-3.5" /> 管理模板
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setSaveAsModal({
                            groupUid: grp.uid,
                            name: grp.template_name ? `${grp.template_name} (新)` : '',
                            category: grp.draft.category,
                            saving: false,
                          })
                        }
                        className="text-brand-fg hover:underline inline-flex items-center gap-1"
                      >
                        <BookmarkPlus className="w-3.5 h-3.5" /> 另存为模板
                      </button>
                    </div>
                  </div>
                  <select
                    value={grp.template_id}
                    onChange={(e) => applyTemplateToGroup(grp.uid, e.target.value)}
                    className={`${SELECT_CLS} text-xs`}
                  >
                    <option value="">
                      {taskTemplates.length === 0
                        ? '暂无已保存模板（可在下方自定义并点击右上角「另存为模板」）'
                        : '不使用模板（自定义本次任务）'}
                    </option>
                    {taskTemplates.map((tpl) => (
                      <option key={tpl.id} value={tpl.id}>
                        {tpl.name}
                        {tpl.category ? ` [${tpl.category}]` : ''}
                        {tpl.attachments.length > 0 ? ` · 含 ${tpl.attachments.length} 个附件` : ''}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-ink-muted">
                    选择后会复制模板的分类、描述、目标、附件、拦截规则与测试账号，修改仅作用于本次分发。
                  </p>
                </div>

                {/* Server Node Selection + Scheduling Strategy */}
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 text-xs">
                  <div className="lg:col-span-6 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-ink-secondary font-medium">
                        目标服务器池 (
                        {grp.node_ids.length === 0
                          ? `全部就绪 ${readyNodes.length} 台`
                          : `已选 ${grp.node_ids.length} 台`}
                        )
                      </span>
                      <div className="flex items-center gap-2">
                        {readyNodes.length > 0 && grp.node_ids.length !== readyNodes.length && (
                          <button
                            type="button"
                            onClick={() => updateGroup(grp.uid, { node_ids: readyNodes.map((n) => n.id) })}
                            className="text-brand-fg hover:underline"
                          >
                            全选就绪
                          </button>
                        )}
                        {grp.node_ids.length > 0 && (
                          <button
                            type="button"
                            onClick={() => updateGroup(grp.uid, { node_ids: [] })}
                            className="text-ink-muted hover:text-ink hover:underline"
                          >
                            自动池
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto p-2 rounded-lg bg-canvas border border-line">
                      {readyNodes.map((n) => {
                        const explicitSelected = grp.node_ids.includes(n.id);
                        const shared = (nodeUsageCount.get(n.id) ?? 0) > 1 && groups.length > 1;
                        return (
                          <button
                            type="button"
                            key={n.id}
                            onClick={() => {
                              const next = explicitSelected
                                ? grp.node_ids.filter((id) => id !== n.id)
                                : [...grp.node_ids, n.id];
                              updateGroup(grp.uid, { node_ids: next });
                            }}
                            title={shared ? '多个分组同时包含此节点，将并发接收不同任务' : undefined}
                            className={`px-2.5 py-1 rounded-md text-xs border transition-colors ${
                              explicitSelected
                                ? 'bg-primary text-primary-ink border-primary'
                                : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                            }`}
                          >
                            {n.name}
                            {n.tags.length > 0 && (
                              <span className="ml-1 opacity-70 text-[10px]">({n.tags[0]})</span>
                            )}
                          </button>
                        );
                      })}
                      {readyNodes.length === 0 && (
                        <span className="text-xs text-ink-muted">暂无已初始化且就绪的 ARTEX 节点</span>
                      )}
                    </div>
                  </div>

                  <div className="lg:col-span-6 grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-ink-secondary font-medium mb-1">调度策略</label>
                      <select
                        value={grp.strategy}
                        onChange={(e) => updateGroup(grp.uid, { strategy: e.target.value as DispatchStrategy })}
                        className={`${SELECT_CLS} text-xs`}
                      >
                        <option value="least_busy">负载均衡 (最少优先)</option>
                        <option value="round_robin">均匀轮询</option>
                        <option value="by_tag">按标签路由</option>
                        <option value="broadcast">全量广播</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-ink-secondary font-medium mb-1">标签过滤 (by_tag)</label>
                      <select
                        value={grp.tag_filter}
                        onChange={(e) => updateGroup(grp.uid, { tag_filter: e.target.value })}
                        disabled={grp.strategy !== 'by_tag'}
                        className={`${SELECT_CLS} text-xs`}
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
                      <label className="block text-ink-secondary font-medium mb-1">任务分类（可选）</label>
                      <input
                        list="dispatch-categories"
                        value={grp.draft.category}
                        onChange={(e) =>
                          updateGroup(grp.uid, { draft: { ...grp.draft, category: e.target.value } })
                        }
                        placeholder="如 Web 安全"
                        className={`${INPUT_CLS} text-xs`}
                      />
                    </div>
                    <div>
                      <label className="block text-ink-secondary font-medium mb-1">自动写入 Task Scope</label>
                      <select
                        value={grp.draft.scope_mode}
                        onChange={(e) =>
                          updateGroup(grp.uid, {
                            draft: { ...grp.draft, scope_mode: e.target.value as DispatchGroupInput['scope_mode'] },
                          })
                        }
                        className={`${SELECT_CLS} text-xs`}
                      >
                        {SCOPE_MODE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>

                {/* Targets textarea + Name Template */}
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 text-xs">
                  <div className="lg:col-span-8">
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-ink-secondary font-medium">渗透目标清单（域名 / URL / IP / CIDR）*</label>
                      <span className="text-[11px] text-ink-muted">支持 `目标 | 任务名 | 专属Goal`</span>
                    </div>
                    <textarea
                      rows={4}
                      value={grp.targets_text}
                      onChange={(e) => updateGroup(grp.uid, { targets_text: e.target.value })}
                      placeholder={`https://app.example.com\napi.example.org | API专项\n10.10.0.0/24 | 内网C段`}
                      className={`${TEXTAREA_CLS} font-mono text-xs`}
                    />
                  </div>
                  <div className="lg:col-span-4 space-y-2.5">
                    <div>
                      <label className="block text-ink-secondary font-medium mb-1">名称模板（可用 {'{target}'}）</label>
                      <input
                        value={grp.draft.name_template}
                        onChange={(e) =>
                          updateGroup(grp.uid, { draft: { ...grp.draft, name_template: e.target.value } })
                        }
                        className={`${INPUT_CLS} font-mono text-xs`}
                      />
                    </div>
                    <div>
                      <label className="block text-ink-secondary font-medium mb-1">任务超时（分钟，可选）</label>
                      <input
                        type="number"
                        min={0}
                        placeholder="留空表示不限制"
                        value={grp.draft.timeout_seconds > 0 ? String(Math.round(grp.draft.timeout_seconds / 60)) : ''}
                        onChange={(e) => {
                          const raw = e.target.value.trim();
                          updateGroup(grp.uid, {
                            draft: {
                              ...grp.draft,
                              timeout_seconds: raw === '' ? 0 : Math.max(0, Math.round(Number(raw) || 0)) * 60,
                            },
                          });
                        }}
                        className={`${INPUT_CLS} text-xs`}
                      />
                    </div>
                    <div>
                      <label className="block text-ink-secondary font-medium mb-1">关联任务 Source Task IDs</label>
                      <input
                        value={grp.draft.linked_task_hint}
                        onChange={(e) =>
                          updateGroup(grp.uid, { draft: { ...grp.draft, linked_task_hint: e.target.value } })
                        }
                        placeholder="可选，逗号分隔，如 12, 15"
                        className={`${INPUT_CLS} font-mono text-xs`}
                      />
                    </div>
                  </div>
                </div>

                {/* Shared Editor (Description + File Upload + Goal + Advanced toggle) */}
                <div className="pt-2 border-t border-line">
                  <button
                    type="button"
                    onClick={() => updateGroup(grp.uid, { advancedOpen: !grp.advancedOpen })}
                    className="w-full flex items-center justify-between text-xs py-1 text-ink-secondary hover:text-ink"
                  >
                    <span className="font-medium flex items-center gap-1.5 min-w-0">
                      {grp.advancedOpen ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
                      <span className="truncate">展开高级编排 (描述 / 附件 / Goal / 可选 LLM / 规则 / 账号)</span>
                      <span className="text-ink-muted font-normal shrink-0">
                        （LLM {grp.draft.llm_template_ids.length || '默认'} · 附件 {grp.draft.attachments.length} · 规则 {grp.draft.intercept_rules.length} · 账号 {grp.draft.credentials.length}）
                      </span>
                    </span>
                    <span className={gate.pass ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-500'}>
                      {gate.pass ? `goal_gate 就绪 (${gate.bytes}B)` : `goal_gate 待完善 (${gate.bytes}B)`}
                    </span>
                  </button>

                  {grp.advancedOpen ? (
                    <div className="pt-3">
                      <TaskTemplateEditor
                        draft={grp.draft}
                        onChange={(nextDraft) => updateGroup(grp.uid, { draft: nextDraft })}
                        existingCategories={categories}
                        clusterCategories={clusterCategories}
                        onRefreshCategories={() => void loadClusterCategories()}
                        loadingCategories={loadingCategories}
                        llmTemplates={llmTemplates}
                        onNavigate={onNavigate}
                        notify={notify}
                        hideTemplateName
                      />
                    </div>
                  ) : (
                    <div className="mt-2 grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                      <div className="bg-subtle/60 border border-line rounded-lg px-3 py-2">
                        <div className="text-[11px] text-ink-muted mb-0.5">描述摘要</div>
                        <div className="text-ink-secondary line-clamp-2">{grp.draft.description || '-'}</div>
                      </div>
                      <div className="bg-subtle/60 border border-line rounded-lg px-3 py-2">
                        <div className="text-[11px] text-ink-muted mb-0.5 flex items-center justify-between">
                          <span>目标 Goal</span>
                          {!gate.pass && (
                            <span className="text-amber-500 inline-flex items-center gap-1">
                              <AlertCircle className="w-3 h-3" /> {gate.bytes}B
                            </span>
                          )}
                          {gate.pass && (
                            <span className="text-emerald-500 inline-flex items-center gap-1">
                              <CheckCircle2 className="w-3 h-3" /> {gate.bytes}B
                            </span>
                          )}
                        </div>
                        <div className="text-ink-secondary line-clamp-2">{grp.draft.goal || '-'}</div>
                      </div>
                    </div>
                  )}
                </div>
                  </>
                )}
              </div>
            );
          })}

          <datalist id="dispatch-categories">
            {categories.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </div>

        {/* Right Sticky Summary, Allocation Preview & Job Monitor */}
        <div className="xl:col-span-4 xl:sticky xl:top-6 space-y-4">
          <div className="bg-surface border border-line rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-ink flex items-center gap-2">
                <Layers className="w-4 h-4 text-brand-fg" /> 编排执行概览
              </h3>
              <span className="text-xs font-mono text-ink-muted">{groups.length} 个分发组</span>
            </div>

            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="bg-subtle border border-line rounded-lg py-2.5 px-2">
                <div className="text-[11px] text-ink-muted">分发组</div>
                <div className="text-lg font-bold text-ink tabular-nums">{groups.length}</div>
              </div>
              <div className="bg-subtle border border-line rounded-lg py-2.5 px-2">
                <div className="text-[11px] text-ink-muted">总目标数</div>
                <div className="text-lg font-bold text-brand-fg tabular-nums">{totalParsedTargets}</div>
              </div>
              <div className="bg-subtle border border-line rounded-lg py-2.5 px-2">
                <div className="text-[11px] text-ink-muted">就绪节点</div>
                <div className="text-lg font-bold text-ink tabular-nums">{readyNodes.length}</div>
              </div>
            </div>

            {preview?.overlap_nodes && preview.overlap_nodes.length > 0 && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-300">
                提示：{preview.overlap_nodes.map((o) => `${o.node_name} (${o.groups.length} 组)`).join('、')} 将同时接收多个模板的任务。
              </div>
            )}

            <div className="flex flex-col gap-2">
              <button
                type="button"
                disabled={totalParsedTargets === 0 || readyNodes.length === 0}
                onClick={() => void handlePreview()}
                className={`w-full py-2 text-xs flex items-center justify-center gap-1.5 ${BTN_SECONDARY}`}
              >
                <Eye className="w-4 h-4 text-brand-fg" /> 预览分配矩阵
              </button>
              <button
                type="button"
                disabled={submitting || readyNodes.length === 0 || totalParsedTargets === 0}
                onClick={() => void handleDispatch()}
                className={`w-full py-2.5 text-sm flex items-center justify-center gap-1.5 ${BTN_PRIMARY}`}
              >
                <Play className="w-4 h-4" /> {submitting ? '正在并发下发...' : '立即并发下发'}
              </button>
            </div>
          </div>

          {/* Allocation Preview Table */}
          {preview && (
            <div className="bg-surface border border-line rounded-xl p-4 space-y-2.5">
              <div className="text-xs font-semibold text-ink">
                分配矩阵预览：{preview.assignments.length} 条任务 → {preview.nodes_count} 台服务器
              </div>
              <div className="max-h-64 overflow-y-auto border border-line rounded-lg divide-y divide-line">
                {preview.assignments.map((a, idx) => (
                  <div key={idx} className="p-2.5 text-xs space-y-0.5 hover:bg-subtle/60">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-brand-fg">{a.node_name}</span>
                      <span className="text-[11px] text-ink-muted truncate">{a.group_label || '默认组'}</span>
                    </div>
                    <div className="font-mono text-ink truncate">{a.target}</div>
                    <div className="text-[11px] text-ink-muted flex justify-between gap-2">
                      <span className="truncate">{a.name}</span>
                      <span className="font-mono text-emerald-600 dark:text-emerald-400 shrink-0">
                        {a.scope_preview}
                      </span>
                    </div>
                    {a.llm_names && a.llm_names.length > 0 && (
                      <div className="text-[10px] text-brand-fg truncate">LLM: {a.llm_names.join(' → ')}</div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Active Dispatch Job Monitor */}
          {dispatchJob && (
            <div className="bg-surface border border-line rounded-xl p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="text-xs font-semibold text-ink">
                  本次下发进度 ({dispatchJob.succeeded_nodes}/{dispatchJob.total_nodes})
                </div>
                <StatusBadge status={dispatchJob.status} />
              </div>
              <div className="space-y-2 max-h-60 overflow-y-auto">
                {(dispatchJob.nodes || []).map((n) => (
                  <div key={n.node_id} className="bg-subtle border border-line rounded-lg p-2.5 space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-ink">{n.node_name}</span>
                      <StatusBadge status={n.status} />
                    </div>
                    {n.error && <div className="text-[11px] text-rose-500">{n.error}</div>}
                    <pre className="text-[11px] font-mono text-ink-secondary whitespace-pre-wrap max-h-24 overflow-y-auto">
                      {n.log_text || '正在连接节点...'}
                    </pre>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
        </>
      )}

      {/* Save As Template Modal */}
      <Modal
        open={Boolean(saveAsModal)}
        onClose={() => setSaveAsModal(null)}
        title="另存为任务模板"
        subtitle="保存当前分组的名称规则、分类、描述、附件、目标 Goal、规则与测试账号"
        maxWidth="max-w-md"
      >
        {saveAsModal && (
          <div className="space-y-3 text-xs">
            <div>
              <label className="block text-ink-secondary font-medium mb-1">模板名称 *</label>
              <input
                value={saveAsModal.name}
                onChange={(e) => setSaveAsModal({ ...saveAsModal, name: e.target.value })}
                placeholder="例如：内网综合评估标准模板"
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-ink-secondary font-medium mb-1">任务分类（可选）</label>
              <input
                value={saveAsModal.category}
                onChange={(e) => setSaveAsModal({ ...saveAsModal, category: e.target.value })}
                placeholder="例如：内网安全"
                className={INPUT_CLS}
              />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-line">
              <button type="button" onClick={() => setSaveAsModal(null)} className={`px-4 py-2 ${BTN_SECONDARY}`}>
                取消
              </button>
              <button
                type="button"
                disabled={saveAsModal.saving}
                onClick={() => void handleSaveAsTemplate()}
                className={`px-4 py-2 ${BTN_PRIMARY}`}
              >
                {saveAsModal.saving ? '保存中...' : '保存模板'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* Dispatch History Drawer */}
      <Drawer
        open={historyDrawerOpen}
        onClose={() => setHistoryDrawerOpen(false)}
        title="最近批量分发记录"
        subtitle="共保留最近 80 条跨节点任务下发明细，可直接下钻进入对应 Agent 会话"
        maxWidth="max-w-3xl"
        headerExtra={
          <button
            type="button"
            onClick={() => void loadHistory()}
            className={`px-2.5 py-1 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
          >
            <RefreshCw className="w-3.5 h-3.5" /> 刷新
          </button>
        }
      >
        <div className="border border-line rounded-xl overflow-hidden">
          <table className="w-full text-xs text-left">
            <thead className="bg-subtle text-ink-muted border-b border-line">
              <tr>
                <th className="p-2.5">时间</th>
                <th className="p-2.5">分组 / 模板</th>
                <th className="p-2.5">节点</th>
                <th className="p-2.5">目标</th>
                <th className="p-2.5">远端任务</th>
                <th className="p-2.5">结果</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {history.map((h) => (
                <tr key={h.id} className="hover:bg-subtle/50">
                  <td className="p-2.5 text-ink-muted whitespace-nowrap">
                    {new Date(h.created_at).toLocaleString()}
                  </td>
                  <td className="p-2.5 text-ink-secondary">
                    {h.group_label || h.template_name || '-'}
                  </td>
                  <td className="p-2.5 font-medium text-brand-fg">{h.node_name}</td>
                  <td className="p-2.5 font-mono text-ink max-w-[180px] truncate">{h.target}</td>
                  <td className="p-2.5 font-mono text-ink-secondary">
                    {h.remote_task_id ? (
                      <button
                        type="button"
                        onClick={() => {
                          setHistoryDrawerOpen(false);
                          onOpenSession(h.node_id, h.remote_task_id);
                        }}
                        className="text-brand-fg hover:underline inline-flex items-center gap-1"
                      >
                        #{h.remote_task_id} <MessageSquare className="w-3 h-3" />
                      </button>
                    ) : (
                      '-'
                    )}
                  </td>
                  <td className="p-2.5">
                    {h.status === 'success' ? (
                      <StatusBadge status="success" label="成功" />
                    ) : (
                      <span className="text-rose-500" title={h.error}>
                        失败: {h.error}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
              {history.length === 0 && (
                <tr>
                  <td colSpan={6} className="p-10 text-center text-ink-muted">
                    暂无分发历史
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Drawer>
    </div>
  );
};
