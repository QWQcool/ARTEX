import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  CloudDownload,
  Copy,
  Download,
  FileText,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Send,
  Trash2,
  Upload,
} from 'lucide-react';
import { apiFetch } from '../api';
import { ConfirmModal } from '../components/ConfirmModal';
import { Modal } from '../components/Modal';
import {
  draftToTemplatePayload,
  emptyTemplateDraft,
  TaskTemplateEditor,
  templateToDraft,
  type TaskTemplateDraft,
} from '../components/TaskTemplateEditor';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS } from '../components/ui';
import { STARTER_TASK_TEMPLATES } from '../taskTemplates';
import type {
  ClusterTaskCategoryItem,
  JobRecord,
  LLMTemplatePublic,
  NavTab,
  NodePublic,
  RemoteNodeTaskTemplate,
  TaskTemplateRecord,
} from '../types';

interface TaskTemplatesPageProps {
  templates: TaskTemplateRecord[];
  llmTemplates: LLMTemplatePublic[];
  nodes: NodePublic[];
  onRefresh: () => Promise<void>;
  onNavigate: (tab: NavTab) => void;
  onDispatchWithTemplate: (templateId: string) => void;
  onJobStarted: (jobId: string) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

export const TaskTemplatesPage: React.FC<TaskTemplatesPageProps> = ({
  templates,
  llmTemplates,
  nodes,
  onRefresh,
  onNavigate,
  onDispatchWithTemplate,
  onJobStarted,
  notify,
}) => {
  const [search, setSearch] = useState('');
  const [catFilter, setCatFilter] = useState('');

  const defaultLlmId = useMemo(
    () => llmTemplates.find((l) => l.is_default)?.id || (llmTemplates.length === 1 ? llmTemplates[0].id : ''),
    [llmTemplates],
  );
  const buildNewTemplateDraft = useCallback((): TaskTemplateDraft => {
    const d = emptyTemplateDraft();
    if (defaultLlmId) d.llm_template_ids = [defaultLlmId];
    return d;
  }, [defaultLlmId]);

  // Split-pane selection state
  const [selectedId, setSelectedId] = useState<string | null>(() => templates[0]?.id ?? null);
  const [isCreatingNew, setIsCreatingNew] = useState<boolean>(false);
  const [draft, setDraft] = useState<TaskTemplateDraft>(() => {
    if (templates[0]) return templateToDraft(templates[0]);
    const d = emptyTemplateDraft();
    const defId = llmTemplates.find((l) => l.is_default)?.id || (llmTemplates.length === 1 ? llmTemplates[0].id : '');
    if (defId) d.llm_template_ids = [defId];
    return d;
  });
  const [saving, setSaving] = useState(false);

  // Unified multi-node categories
  const [clusterCategories, setClusterCategories] = useState<ClusterTaskCategoryItem[]>([]);
  const [loadingCategories, setLoadingCategories] = useState(false);

  // Delete confirm
  const [deleteTarget, setDeleteTarget] = useState<TaskTemplateRecord | null>(null);

  // Sync to remote ARTEX nodes modal
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [syncTemplateIds, setSyncTemplateIds] = useState<string[]>([]);
  const [syncNodeIds, setSyncNodeIds] = useState<string[]>([]);
  const [syncing, setSyncing] = useState(false);

  // Pull from remote ARTEX nodes modal
  const [pullModalOpen, setPullModalOpen] = useState(false);
  const [pullNodeFilter, setPullNodeFilter] = useState('');
  const [pullLoading, setPullLoading] = useState(false);
  const [pullOverwrite, setPullOverwrite] = useState(false);
  const [pullSaving, setPullSaving] = useState(false);
  const [remoteNodes, setRemoteNodes] = useState<
    Array<{ node_id: string; node_name: string; templates: RemoteNodeTaskTemplate[]; error: string }>
  >([]);
  const [selectedRemoteKeys, setSelectedRemoteKeys] = useState<Record<string, boolean>>({});

  // Import JSON
  const importInputRef = useRef<HTMLInputElement>(null);

  const loadClusterCategories = useCallback(async () => {
    setLoadingCategories(true);
    try {
      const res = await apiFetch<{ categories: ClusterTaskCategoryItem[] }>('/api/cluster/task-categories');
      setClusterCategories(res.categories || []);
    } catch {
      // ignore if nodes are offline
    } finally {
      setLoadingCategories(false);
    }
  }, []);

  useEffect(() => {
    void loadClusterCategories();
  }, [loadClusterCategories]);

  // Auto-select first template on initial data arrival if not explicitly creating new
  useEffect(() => {
    if (isCreatingNew) return;
    if (selectedId) {
      const hit = templates.find((t) => t.id === selectedId);
      if (!hit) {
        if (templates.length > 0) {
          setSelectedId(templates[0].id);
          setDraft(templateToDraft(templates[0]));
        } else {
          setSelectedId(null);
          setDraft(buildNewTemplateDraft());
        }
      }
      return;
    }
    if (templates.length > 0) {
      setSelectedId(templates[0].id);
      setDraft(templateToDraft(templates[0]));
    }
  }, [templates, selectedId, isCreatingNew, buildNewTemplateDraft]);

  const readyNodes = useMemo(
    () =>
      nodes.filter(
        (n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt,
      ),
    [nodes],
  );

  const existingCategories = useMemo(() => {
    const s = new Set<string>();
    for (const t of templates) {
      if (t.category.trim()) s.add(t.category.trim());
    }
    return Array.from(s).sort();
  }, [templates]);

  const filterCategoryOptions = useMemo(() => {
    const seen = new Map<string, { name: string; count: number }>();
    for (const c of clusterCategories) {
      const clean = c.name.trim();
      if (clean) seen.set(clean.toLowerCase(), { name: clean, count: 0 });
    }
    for (const t of templates) {
      const clean = t.category.trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      const prev = seen.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        seen.set(key, { name: clean, count: 1 });
      }
    }
    return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [templates, clusterCategories]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return templates.filter((t) => {
      if (catFilter && t.category.trim().toLowerCase() !== catFilter.trim().toLowerCase()) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.category.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.goal.toLowerCase().includes(q)
      );
    });
  }, [templates, search, catFilter]);

  const activeTemplate = useMemo(
    () => (selectedId ? templates.find((t) => t.id === selectedId) ?? null : null),
    [templates, selectedId],
  );

  const handleSelectTemplate = (t: TaskTemplateRecord) => {
    setIsCreatingNew(false);
    setSelectedId(t.id);
    setDraft(templateToDraft(t));
  };

  const handleCreateNew = () => {
    setIsCreatingNew(true);
    setSelectedId(null);
    setDraft(buildNewTemplateDraft());
  };

  const handleClone = (t: TaskTemplateRecord) => {
    setIsCreatingNew(true);
    setSelectedId(null);
    setDraft({
      ...templateToDraft(t),
      name: `${t.name} (副本)`,
      attachments: [],
    });
  };

  const handleSave = async () => {
    if (!draft.name.trim() || !draft.goal.trim()) {
      notify('error', '请填写模板名称与测试目标');
      return;
    }
    setSaving(true);
    try {
      const payload = draftToTemplatePayload(draft);
      if (selectedId) {
        const res = await apiFetch<{ template: TaskTemplateRecord }>(`/api/task-templates/${selectedId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setDraft(templateToDraft(res.template));
        notify('success', `已更新模板「${payload.name}」`);
      } else {
        const res = await apiFetch<{ template: TaskTemplateRecord }>('/api/task-templates', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setIsCreatingNew(false);
        setSelectedId(res.template.id);
        setDraft(templateToDraft(res.template));
        notify('success', `已创建模板「${payload.name}」`);
      }
      await onRefresh();
      void loadClusterCategories();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    const deletedId = deleteTarget.id;
    try {
      await apiFetch(`/api/task-templates/${deletedId}`, { method: 'DELETE' });
      notify('success', `已删除模板「${deleteTarget.name}」`);
      setDeleteTarget(null);
      if (selectedId === deletedId) {
        const remaining = templates.filter((t) => t.id !== deletedId);
        if (remaining.length > 0) {
          setIsCreatingNew(false);
          setSelectedId(remaining[0].id);
          setDraft(templateToDraft(remaining[0]));
        } else {
          setSelectedId(null);
          setDraft(buildNewTemplateDraft());
        }
      }
      await onRefresh();
      void loadClusterCategories();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportStarters = async () => {
    try {
      const res = await apiFetch<{ imported_count: number; skipped: number }>('/api/task-templates/import', {
        method: 'POST',
        body: JSON.stringify({ templates: STARTER_TASK_TEMPLATES, overwrite: false }),
      });
      notify('success', `已导入 ${res.imported_count} 个内置渗透模板（跳过已存在 ${res.skipped} 个）`);
      await onRefresh();
      void loadClusterCategories();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportJson = () => {
    const exported = templates.map((t) => ({
      name: t.name,
      category: t.category,
      name_template: t.name_template,
      description: t.description,
      goal: t.goal,
      intercept_rules: t.intercept_rules,
      credentials: t.credentials,
      linked_task_hint: t.linked_task_hint,
      scope_mode: t.scope_mode,
      timeout_seconds: t.timeout_seconds,
      plan_heartbeat_seconds: t.plan_heartbeat_seconds,
      target_gate: t.target_gate,
      target_gate_mode: t.target_gate_mode,
      seed_first_intent: t.seed_first_intent,
      llm_rotate: t.llm_rotate,
      coverage_enabled: t.coverage_enabled,
      llm_template_ids: t.llm_template_ids || [],
    }));
    const blob = new Blob([JSON.stringify({ templates: exported }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'artex-fleet-task-templates.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw) as { templates?: unknown[] } | unknown[];
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.templates) ? parsed.templates : [];
      if (list.length === 0) throw new Error('JSON 中未包含有效 templates 数组');
      const res = await apiFetch<{ imported_count: number; skipped: number }>('/api/task-templates/import', {
        method: 'POST',
        body: JSON.stringify({ templates: list, overwrite: false }),
      });
      notify('success', `导入完成：新增 ${res.imported_count} 个，跳过 ${res.skipped} 个`);
      await onRefresh();
      void loadClusterCategories();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      e.target.value = '';
    }
  };

  const openSyncModal = (tplId?: string) => {
    setSyncTemplateIds(tplId ? [tplId] : templates.map((t) => t.id));
    setSyncNodeIds(readyNodes.map((n) => n.id));
    setSyncModalOpen(true);
  };

  const fetchRemoteTemplates = async (nodeId = pullNodeFilter) => {
    setPullLoading(true);
    try {
      const qs = nodeId ? `?node_id=${encodeURIComponent(nodeId)}` : '';
      const res = await apiFetch<{
        nodes: Array<{ node_id: string; node_name: string; templates: RemoteNodeTaskTemplate[]; error: string }>;
      }>(`/api/task-templates/remote${qs}`);
      setRemoteNodes(res.nodes || []);
      const existingNames = new Set(templates.map((t) => t.name.trim().toLowerCase()));
      const initialSel: Record<string, boolean> = {};
      for (const n of res.nodes || []) {
        for (const t of n.templates) {
          const k = `${n.node_id}:${t.remote_id}`;
          initialSel[k] = !existingNames.has(t.name.trim().toLowerCase());
        }
      }
      setSelectedRemoteKeys(initialSel);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setPullLoading(false);
    }
  };

  const openPullModal = () => {
    setPullModalOpen(true);
    void fetchRemoteTemplates(pullNodeFilter);
  };

  const handlePullImport = async () => {
    const picked: RemoteNodeTaskTemplate[] = [];
    for (const n of remoteNodes) {
      for (const t of n.templates) {
        if (selectedRemoteKeys[`${n.node_id}:${t.remote_id}`]) {
          picked.push(t);
        }
      }
    }
    if (picked.length === 0) {
      notify('error', '请至少选择一个远端 ARTEX 模板');
      return;
    }
    setPullSaving(true);
    try {
      const res = await apiFetch<{ imported_count: number; skipped: number }>('/api/task-templates/pull-from-nodes', {
        method: 'POST',
        body: JSON.stringify({ templates: picked, overwrite: pullOverwrite }),
      });
      notify('success', `已从节点导入 ${res.imported_count} 个模板（跳过已存在 ${res.skipped} 个）`);
      setPullModalOpen(false);
      await onRefresh();
      void loadClusterCategories();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setPullSaving(false);
    }
  };

  const handleSyncToNodes = async () => {
    if (syncTemplateIds.length === 0 || syncNodeIds.length === 0) {
      notify('error', '请至少选择一个模板和一个就绪节点');
      return;
    }
    setSyncing(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/sync-task-templates', {
        method: 'POST',
        body: JSON.stringify({ node_ids: syncNodeIds, template_ids: syncTemplateIds }),
      });
      notify('success', `已发起同步任务：将 ${syncTemplateIds.length} 个模板推送到 ${res.job.total_nodes} 台服务器`);
      setSyncModalOpen(false);
      onJobStarted(res.job.id);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Top toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <h2 className="text-base font-semibold text-ink">任务模板管理</h2>
          <span className="px-2 py-0.5 rounded-md bg-subtle border border-line text-[11px] font-mono text-ink-secondary">
            {templates.length} 个模板
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={importInputRef}
            type="file"
            accept="application/json"
            className="hidden"
            onChange={(e) => void handleImportFile(e)}
          />
          <button
            type="button"
            disabled={readyNodes.length === 0}
            onClick={openPullModal}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <CloudDownload className="w-3.5 h-3.5 text-brand-fg" /> 从 ARTEX 节点导入
          </button>
          <button
            type="button"
            disabled={templates.length === 0 || readyNodes.length === 0}
            onClick={() => openSyncModal()}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Send className="w-3.5 h-3.5" /> 同步至子节点
          </button>
          <button
            type="button"
            onClick={() => void handleImportStarters()}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <FileText className="w-3.5 h-3.5 text-brand-fg" /> 载入预置模板
          </button>
          <button
            type="button"
            onClick={() => importInputRef.current?.click()}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Upload className="w-3.5 h-3.5" /> 导入 JSON
          </button>
          <button
            type="button"
            disabled={templates.length === 0}
            onClick={handleExportJson}
            className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Download className="w-3.5 h-3.5" /> 导出 JSON
          </button>
        </div>
      </div>

      {/* Native ARTEX Split-Pane Template Manager */}
      <div className="bg-surface border border-line rounded-xl overflow-hidden grid grid-cols-1 lg:grid-cols-[17rem_minmax(0,1fr)] min-h-[640px]">
        {/* Left pane: Create button + Search + Category filter + Template list */}
        <div className="border-b lg:border-b-0 lg:border-r border-line bg-subtle/20 flex flex-col">
          <div className="p-3 border-b border-line space-y-2.5">
            <button
              type="button"
              onClick={handleCreateNew}
              className={`w-full py-2 text-xs flex items-center justify-center gap-1.5 ${BTN_PRIMARY}`}
            >
              <Plus className="w-3.5 h-3.5" /> 创建模板
            </button>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索模板名称或分类..."
                className={`${INPUT_CLS} pl-8 h-8 text-xs`}
              />
            </div>

            <select
              value={catFilter}
              onChange={(e) => setCatFilter(e.target.value)}
              className={`${SELECT_CLS} h-8 text-xs`}
            >
              <option value="">全部分类 ({templates.length})</option>
              {filterCategoryOptions.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name} ({c.count})
                </option>
              ))}
            </select>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1 max-h-[68vh]">
            {selectedId === null && isCreatingNew && (
              <div className="px-3 py-2.5 rounded-lg border border-brand-fg/40 bg-brand-soft/60 text-xs">
                <div className="font-semibold text-ink truncate">
                  {draft.name.trim() || '新建模板（未命名）'}
                </div>
                <div className="text-[11px] text-brand-fg mt-0.5">正在编辑新模板草稿...</div>
              </div>
            )}

            {filtered.length === 0 ? (
              <div className="py-10 px-3 text-center text-xs text-ink-muted space-y-2">
                <div>{templates.length === 0 ? '暂无任务模板' : '没有匹配的模板'}</div>
                {templates.length === 0 && (
                  <button
                    type="button"
                    onClick={() => void handleImportStarters()}
                    className={`px-3 py-1.5 text-[11px] ${BTN_SECONDARY}`}
                  >
                    载入预置模板
                  </button>
                )}
              </div>
            ) : (
              filtered.map((t) => {
                const isActive = !isCreatingNew && selectedId === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => handleSelectTemplate(t)}
                    className={`w-full text-left px-3 py-2.5 rounded-lg border transition-colors ${
                      isActive
                        ? 'bg-surface border-line-strong shadow-sm'
                        : 'border-transparent hover:bg-subtle/70'
                    }`}
                  >
                    <div className="font-medium text-xs text-ink truncate">{t.name}</div>
                    <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px] text-ink-muted">
                      {t.category && (
                        <span className="px-1.5 py-0.5 rounded bg-subtle border border-line text-ink-secondary truncate max-w-[120px]">
                          {t.category}
                        </span>
                      )}
                      {t.llm_template_ids.length > 0 && <span>LLM {t.llm_template_ids.length}</span>}
                      {t.intercept_rules.length > 0 && <span>规则 {t.intercept_rules.length}</span>}
                      {t.credentials.length > 0 && <span>账号 {t.credentials.length}</span>}
                      {t.attachments.length > 0 && <span>附件 {t.attachments.length}</span>}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Right pane: Native single-column template form + sticky footer */}
        <div className="flex flex-col min-w-0 bg-surface">
          <div className="px-5 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="font-semibold text-sm text-ink truncate">
                {selectedId ? `编辑模板 · ${activeTemplate?.name || draft.name}` : '创建模板'}
              </div>
            </div>

            {selectedId && activeTemplate && (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => handleClone(activeTemplate)}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  title="复制为新模板"
                >
                  <Copy className="w-3 h-3" /> 复制
                </button>
                <button
                  type="button"
                  disabled={readyNodes.length === 0}
                  onClick={() => openSyncModal(activeTemplate.id)}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <Send className="w-3 h-3" /> 同步此模板
                </button>
                <button
                  type="button"
                  onClick={() => onDispatchWithTemplate(activeTemplate.id)}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <span>用于分发</span>
                  <ArrowUpRight className="w-3 h-3" />
                </button>
              </div>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-5 max-h-[68vh]">
            <TaskTemplateEditor
              draft={draft}
              onChange={setDraft}
              existingCategories={existingCategories}
              clusterCategories={clusterCategories}
              onRefreshCategories={() => void loadClusterCategories()}
              loadingCategories={loadingCategories}
              llmTemplates={llmTemplates}
              onNavigate={onNavigate}
              templateId={selectedId || undefined}
              notify={notify}
            />
          </div>

          <div className="px-5 py-3 border-t border-line bg-subtle/20 flex flex-wrap items-center justify-between gap-2">
            <div>
              {selectedId && activeTemplate ? (
                <button
                  type="button"
                  onClick={() => setDeleteTarget(activeTemplate)}
                  className="px-3 py-1.5 text-xs rounded-lg border border-rose-500/30 text-rose-600 dark:text-rose-400 hover:bg-rose-500/10 inline-flex items-center gap-1.5"
                >
                  <Trash2 className="w-3.5 h-3.5" /> 删除模板
                </button>
              ) : (
                <span className="text-[11px] text-ink-muted">
                  保存后的模板可直接用于批量任务分发或同步至各子节点
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {selectedId && activeTemplate && (
                <button
                  type="button"
                  onClick={() => setDraft(templateToDraft(activeTemplate))}
                  className={`px-3 py-1.5 text-xs ${BTN_SECONDARY}`}
                >
                  重置
                </button>
              )}
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className={`px-4 py-1.5 text-xs ${BTN_PRIMARY}`}
              >
                {saving ? '保存中...' : selectedId ? '保存修改' : '创建模板'}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Sync to remote nodes modal */}
      <Modal
        open={syncModalOpen}
        onClose={() => setSyncModalOpen(false)}
        title="同步任务模板至子节点 ARTEX"
        subtitle="把总控模板写入各节点原生 /api/task-templates（同名模板自动更新，缺失分类自动创建）"
        maxWidth="max-w-lg"
      >
        <div className="space-y-4 text-xs">
          <div>
            <div className="text-ink-secondary font-medium mb-1.5">选择要同步的模板 ({syncTemplateIds.length})</div>
            <div className="max-h-36 overflow-y-auto border border-line rounded-lg p-2 space-y-1 bg-subtle/40">
              {templates.map((t) => {
                const checked = syncTemplateIds.includes(t.id);
                return (
                  <label key={t.id} className="flex items-center gap-2 px-2 py-1 rounded hover:bg-subtle cursor-pointer">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setSyncTemplateIds((prev) =>
                          e.target.checked ? [...prev, t.id] : prev.filter((x) => x !== t.id),
                        )
                      }
                    />
                    <span className="text-ink font-medium">{t.name}</span>
                    {t.category && <span className="text-ink-muted">({t.category})</span>}
                  </label>
                );
              })}
            </div>
          </div>

          <div>
            <div className="text-ink-secondary font-medium mb-1.5">选择目标就绪服务器 ({syncNodeIds.length})</div>
            <div className="max-h-36 overflow-y-auto border border-line rounded-lg p-2 space-y-1 bg-subtle/40">
              {readyNodes.map((n) => {
                const checked = syncNodeIds.includes(n.id);
                return (
                  <label key={n.id} className="flex items-center gap-2 px-2 py-1 rounded hover:bg-subtle cursor-pointer">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setSyncNodeIds((prev) =>
                          e.target.checked ? [...prev, n.id] : prev.filter((x) => x !== n.id),
                        )
                      }
                    />
                    <span className="text-ink font-medium">{n.name}</span>
                    <span className="text-ink-muted font-mono">{n.host}</span>
                  </label>
                );
              })}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-line">
            <button type="button" onClick={() => setSyncModalOpen(false)} className={`px-4 py-2 text-xs ${BTN_SECONDARY}`}>
              取消
            </button>
            <button type="button" disabled={syncing} onClick={() => void handleSyncToNodes()} className={`px-4 py-2 text-xs ${BTN_PRIMARY}`}>
              {syncing ? '下发中...' : '开始同步'}
            </button>
          </div>
        </div>
      </Modal>

      {/* Pull templates from remote ARTEX nodes modal */}
      <Modal
        open={pullModalOpen}
        onClose={() => setPullModalOpen(false)}
        title="从纳管 ARTEX 节点拉取任务模板"
        subtitle="读取各节点原生 PostgreSQL /api/task-templates 中的已有模板并汇入总控模板库"
        maxWidth="max-w-2xl"
      >
        <div className="space-y-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <select
                value={pullNodeFilter}
                onChange={(e) => {
                  const val = e.target.value;
                  setPullNodeFilter(val);
                  void fetchRemoteTemplates(val);
                }}
                className={`${SELECT_CLS} h-8 text-xs max-w-48 px-2`}
              >
                <option value="">全部就绪节点 ({readyNodes.length})</option>
                {readyNodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={pullLoading}
                onClick={() => void fetchRemoteTemplates()}
                className={`px-3 h-8 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${pullLoading ? 'animate-spin' : ''}`} /> 重新扫描
              </button>
            </div>

            <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={pullOverwrite}
                onChange={(e) => setPullOverwrite(e.target.checked)}
              />
              覆盖总控同名模板
            </label>
          </div>

          <div className="max-h-80 overflow-y-auto border border-line rounded-xl divide-y divide-line bg-subtle/30">
            {pullLoading ? (
              <div className="py-12 text-center text-ink-muted inline-flex w-full items-center justify-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" /> 正在从 ARTEX 节点拉取模板...
              </div>
            ) : remoteNodes.every((n) => n.templates.length === 0) ? (
              <div className="py-10 px-4 text-center text-ink-muted space-y-1">
                <div>当前纳管节点上的 /api/task-templates 均为空</div>
                <div className="text-[11px]">
                  ARTEX 原生镜像默认不自带预置任务模板；你可在节点 WebUI 保存模板后再拉取，或使用「载入预置模板」。
                </div>
                {remoteNodes.some((n) => n.error) && (
                  <div className="text-rose-500 pt-1">
                    {remoteNodes.filter((n) => n.error).map((n) => `${n.node_name}: ${n.error}`).join('；')}
                  </div>
                )}
              </div>
            ) : (
              remoteNodes.map((rn) =>
                rn.templates.map((rt) => {
                  const key = `${rn.node_id}:${rt.remote_id}`;
                  const existsLocal = templates.some(
                    (lt) => lt.name.trim().toLowerCase() === rt.name.trim().toLowerCase(),
                  );
                  return (
                    <label
                      key={key}
                      className="flex items-start gap-2.5 p-3 hover:bg-subtle/60 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5 shrink-0"
                        checked={Boolean(selectedRemoteKeys[key])}
                        onChange={(e) =>
                          setSelectedRemoteKeys((prev) => ({ ...prev, [key]: e.target.checked }))
                        }
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="px-1.5 py-0.5 rounded bg-brand-soft text-brand-fg font-medium">
                            {rn.node_name}
                          </span>
                          <span className="font-semibold text-ink">{rt.name}</span>
                          {rt.category && (
                            <span className="px-1.5 py-0.5 rounded bg-surface border border-line text-ink-secondary">
                              {rt.category}
                            </span>
                          )}
                          {existsLocal && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-400">
                              总控已存在
                            </span>
                          )}
                        </div>
                        <div className="text-ink-muted line-clamp-2">{rt.description || rt.goal}</div>
                      </div>
                    </label>
                  );
                }),
              )
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-line">
            <button type="button" onClick={() => setPullModalOpen(false)} className={`px-4 py-2 text-xs ${BTN_SECONDARY}`}>
              取消
            </button>
            <button
              type="button"
              disabled={pullSaving || pullLoading}
              onClick={() => void handlePullImport()}
              className={`px-4 py-2 text-xs ${BTN_PRIMARY}`}
            >
              {pullSaving
                ? '导入中...'
                : `导入已选 (${Object.values(selectedRemoteKeys).filter(Boolean).length})`}
            </button>
          </div>
        </div>
      </Modal>

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title="删除任务模板"
        message={deleteTarget ? `确认删除模板「${deleteTarget.name}」及其关联公共附件？` : ''}
        confirmLabel="确认删除"
        danger
        onConfirm={() => void handleDelete()}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
};
