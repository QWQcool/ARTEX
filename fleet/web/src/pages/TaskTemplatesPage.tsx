import React, { useMemo, useRef, useState } from 'react';
import {
  Copy,
  Download,
  FileText,
  FolderDown,
  Loader2,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Trash2,
  Upload,
  UserCheck,
} from 'lucide-react';
import { apiFetch } from '../api';
import { ConfirmModal } from '../components/ConfirmModal';
import { Drawer } from '../components/Drawer';
import { Modal } from '../components/Modal';
import { emptyTemplateDraft, TaskTemplateEditor, type TaskTemplateDraft } from '../components/TaskTemplateEditor';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS } from '../components/ui';
import { STARTER_TASK_TEMPLATES, validateGoalGate } from '../taskTemplates';
import type {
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

function toDraft(t: TaskTemplateRecord): TaskTemplateDraft {
  return {
    name: t.name,
    category: t.category,
    name_template: t.name_template || '{target}',
    description: t.description,
    goal: t.goal,
    intercept_rules: t.intercept_rules || [],
    credentials: t.credentials || [],
    linked_task_hint: t.linked_task_hint || '',
    scope_mode: t.scope_mode || 'auto',
    timeout_seconds: t.timeout_seconds ?? 3600,
    target_gate: t.target_gate,
    seed_first_intent: t.seed_first_intent,
    llm_rotate: t.llm_rotate,
    coverage_enabled: t.coverage_enabled,
    llm_template_ids: t.llm_template_ids || [],
    attachments: t.attachments || [],
  };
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

  // Create / Edit drawer
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<TaskTemplateDraft>(emptyTemplateDraft);
  const [saving, setSaving] = useState(false);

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

  const readyNodes = useMemo(
    () =>
      nodes.filter(
        (n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt,
      ),
    [nodes],
  );

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const t of templates) {
      if (t.category.trim()) set.add(t.category.trim());
    }
    return Array.from(set).sort();
  }, [templates]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return templates.filter((t) => {
      if (catFilter && t.category.trim() !== catFilter) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.category.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.goal.toLowerCase().includes(q)
      );
    });
  }, [templates, search, catFilter]);

  const openCreate = () => {
    setEditingId(null);
    setDraft(emptyTemplateDraft());
    setDrawerOpen(true);
  };

  const openEdit = (t: TaskTemplateRecord) => {
    setEditingId(t.id);
    setDraft(toDraft(t));
    setDrawerOpen(true);
  };

  const handleClone = (t: TaskTemplateRecord) => {
    setEditingId(null);
    setDraft({
      ...toDraft(t),
      name: `${t.name} (副本)`,
      attachments: [],
    });
    setDrawerOpen(true);
  };

  const handleSave = async () => {
    if (!draft.name.trim() || !draft.goal.trim()) {
      notify('error', '请填写模板名称与测试目标 Goal');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: draft.name.trim(),
        category: draft.category.trim(),
        name_template: draft.name_template.trim() || '{target}',
        description: draft.description,
        goal: draft.goal.trim(),
        intercept_rules: draft.intercept_rules.filter((r) => r.pattern.trim() !== ''),
        credentials: draft.credentials.filter((c) => c.domain.trim() && c.username.trim()),
        linked_task_hint: draft.linked_task_hint.trim(),
        scope_mode: draft.scope_mode,
        timeout_seconds: draft.timeout_seconds,
        target_gate: draft.target_gate,
        seed_first_intent: draft.seed_first_intent,
        llm_rotate: draft.llm_rotate,
        coverage_enabled: draft.coverage_enabled,
        llm_template_ids: draft.llm_template_ids,
        attachment_ids: draft.attachments.map((a) => a.id),
      };
      if (editingId) {
        await apiFetch(`/api/task-templates/${editingId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        notify('success', `已更新任务模板「${payload.name}」`);
      } else {
        await apiFetch('/api/task-templates', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        notify('success', `已创建任务模板「${payload.name}」`);
      }
      setDrawerOpen(false);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return;
    try {
      await apiFetch(`/api/task-templates/${deleteTarget.id}`, { method: 'DELETE' });
      notify('success', `已删除模板「${deleteTarget.name}」`);
      setDeleteTarget(null);
      await onRefresh();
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
      target_gate: t.target_gate,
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
    <div className="space-y-5">
      {/* Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-ink">集群任务模板库</h2>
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
            className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <FolderDown className="w-3.5 h-3.5 text-brand-fg" /> 从 ARTEX 节点导入
          </button>
          <button
            type="button"
            onClick={handleImportStarters}
            className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <FileText className="w-3.5 h-3.5 text-brand-fg" /> 载入预置模板
          </button>
          <button
            type="button"
            onClick={() => importInputRef.current?.click()}
            className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Upload className="w-3.5 h-3.5" /> 导入 JSON
          </button>
          <button
            type="button"
            disabled={templates.length === 0}
            onClick={handleExportJson}
            className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Download className="w-3.5 h-3.5" /> 导出 JSON
          </button>
          <button
            type="button"
            disabled={templates.length === 0 || readyNodes.length === 0}
            onClick={() => openSyncModal()}
            className={`px-3 py-2 text-xs flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Send className="w-3.5 h-3.5" /> 同步至子节点
          </button>
          <button type="button" onClick={openCreate} className={`px-3.5 py-2 text-xs flex items-center gap-1.5 ${BTN_PRIMARY}`}>
            <Plus className="w-3.5 h-3.5" /> 新建任务模板
          </button>
        </div>
      </div>

      {/* Filter Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-surface border border-line rounded-xl p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setCatFilter('')}
            className={`px-2.5 py-1 rounded-md text-xs border transition-colors ${
              catFilter === ''
                ? 'bg-primary text-primary-ink border-primary'
                : 'bg-subtle text-ink-secondary border-line hover:bg-muted-bg'
            }`}
          >
            全部分类 ({templates.length})
          </button>
          {categories.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setCatFilter(cat)}
              className={`px-2.5 py-1 rounded-md text-xs border transition-colors ${
                catFilter === cat
                  ? 'bg-primary text-primary-ink border-primary'
                  : 'bg-subtle text-ink-secondary border-line hover:bg-muted-bg'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64">
          <Search className="w-3.5 h-3.5 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索模板名、分类或 Goal..."
            className={`${INPUT_CLS} pl-8 text-xs`}
          />
        </div>
      </div>

      {/* Empty or Card Grid */}
      {templates.length === 0 ? (
        <div className="bg-surface border border-dashed border-line rounded-xl py-16 px-6 text-center space-y-3">
          <FileText className="w-8 h-8 text-ink-muted mx-auto" />
          <div className="text-sm font-medium text-ink">暂无任务模板</div>
          <div className="flex flex-wrap justify-center gap-2 pt-1">
            {readyNodes.length > 0 && (
              <button type="button" onClick={openPullModal} className={`px-4 py-2 text-xs ${BTN_SECONDARY}`}>
                从 ARTEX 节点导入
              </button>
            )}
            <button type="button" onClick={handleImportStarters} className={`px-4 py-2 text-xs ${BTN_SECONDARY}`}>
              载入预置模板
            </button>
            <button type="button" onClick={openCreate} className={`px-4 py-2 text-xs ${BTN_PRIMARY}`}>
              新建模板
            </button>
          </div>
        </div>
      ) : filtered.length === 0 ? (
        <div className="bg-surface border border-dashed border-line rounded-xl py-12 text-center text-xs text-ink-muted">
          当前筛选条件下没有匹配的模板。
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {filtered.map((tpl) => {
            const gate = validateGoalGate(tpl.goal);
            return (
              <div
                key={tpl.id}
                className="bg-surface border border-line rounded-xl p-4 flex flex-col justify-between gap-3 hover:border-line-strong transition-colors"
              >
                <div className="space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-ink truncate">{tpl.name}</div>
                      <div className="text-[11px] font-mono text-ink-muted truncate mt-0.5">
                        命名规则: {tpl.name_template || '{target}'}
                      </div>
                    </div>
                    {tpl.category && (
                      <span className="px-2 py-0.5 rounded bg-subtle border border-line text-[11px] text-ink-secondary shrink-0">
                        {tpl.category}
                      </span>
                    )}
                  </div>

                  {tpl.description && (
                    <p className="text-xs text-ink-secondary line-clamp-2 leading-relaxed">{tpl.description}</p>
                  )}

                  <div className="bg-subtle/70 border border-line rounded-lg p-2.5 text-[11px] text-ink-secondary line-clamp-3 leading-relaxed">
                    <span className="text-ink-muted font-medium">Goal：</span>
                    {tpl.goal}
                  </div>

                  <div className="flex flex-wrap gap-1.5 text-[11px]">
                    <span
                      className={`px-2 py-0.5 rounded border ${
                        gate.pass
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/30'
                          : 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-500/10 dark:text-amber-300 dark:border-amber-500/30'
                      }`}
                    >
                      goal_gate {gate.pass ? '就绪' : `${gate.bytes}B`}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-subtle border border-line text-ink-muted">
                      Scope: {tpl.scope_mode}
                    </span>
                    {(tpl.llm_template_ids || []).length > 0 && (
                      <span className="px-2 py-0.5 rounded bg-brand-soft border border-brand/30 text-brand-fg">
                        LLM ×{tpl.llm_template_ids.length}
                      </span>
                    )}
                    {tpl.attachments.length > 0 && (
                      <span className="px-2 py-0.5 rounded bg-brand-soft border border-brand/30 text-brand-fg inline-flex items-center gap-1">
                        <Paperclip className="w-3 h-3" /> {tpl.attachments.length} 附件
                      </span>
                    )}
                    {tpl.intercept_rules.length > 0 && (
                      <span className="px-2 py-0.5 rounded bg-subtle border border-line text-ink-secondary inline-flex items-center gap-1">
                        <ShieldAlert className="w-3 h-3" /> {tpl.intercept_rules.length} 规则
                      </span>
                    )}
                    {tpl.credentials.length > 0 && (
                      <span className="px-2 py-0.5 rounded bg-subtle border border-line text-ink-secondary inline-flex items-center gap-1">
                        <UserCheck className="w-3 h-3" /> {tpl.credentials.length} 账号
                      </span>
                    )}
                  </div>
                </div>

                <div className="pt-3 border-t border-line flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onDispatchWithTemplate(tpl.id)}
                    className={`px-3 py-1.5 text-xs flex items-center gap-1.5 ${BTN_PRIMARY}`}
                  >
                    <Send className="w-3.5 h-3.5" /> 用于分发
                  </button>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => openEdit(tpl)}
                      title="编辑模板"
                      className={`p-1.5 text-xs ${BTN_SECONDARY}`}
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleClone(tpl)}
                      title="复制为新模板"
                      className={`p-1.5 text-xs ${BTN_SECONDARY}`}
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={readyNodes.length === 0}
                      onClick={() => openSyncModal(tpl.id)}
                      title="同步到远端节点 ARTEX"
                      className={`p-1.5 text-xs ${BTN_SECONDARY}`}
                    >
                      <Upload className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(tpl)}
                      title="删除模板"
                      className="p-1.5 rounded-lg border border-line bg-subtle hover:bg-rose-500/10 hover:text-rose-500 hover:border-rose-500/30 text-ink-muted transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create / Edit Drawer */}
      <Drawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={editingId ? `编辑任务模板 · ${draft.name}` : '新建任务模板'}
        subtitle="模板字段完全兼容 ARTEX 任务规范，支持预设分类、测试账号、资产拦截规则与公共附件"
        maxWidth="max-w-3xl"
      >
        <div className="space-y-5">
          <TaskTemplateEditor
            draft={draft}
            onChange={setDraft}
            existingCategories={categories}
            llmTemplates={llmTemplates}
            onNavigate={onNavigate}
            templateId={editingId || undefined}
            notify={notify}
          />
          <div className="flex justify-end gap-2 pt-3 border-t border-line">
            <button type="button" onClick={() => setDrawerOpen(false)} className={`px-4 py-2 text-xs ${BTN_SECONDARY}`}>
              取消
            </button>
            <button type="button" disabled={saving} onClick={() => void handleSave()} className={`px-5 py-2 text-xs ${BTN_PRIMARY}`}>
              {saving ? '保存中...' : editingId ? '保存修改' : '创建模板'}
            </button>
          </div>
        </div>
      </Drawer>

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
                className={`${SELECT_CLS} h-8 text-xs w-48 px-2`}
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
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleDeleteConfirm()}
        title="删除任务模板"
        message={`确定永久删除模板「${deleteTarget?.name ?? ''}」及其关联附件吗？该操作不可恢复。`}
        confirmLabel="确认删除"
        danger
      />
    </div>
  );
};
