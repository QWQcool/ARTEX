import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Paperclip,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile } from '../api';
import { formatBytes } from '../taskTemplates';
import type {
  AssetInterceptAction,
  AssetInterceptKind,
  AssetInterceptRuleInput,
  ClusterTaskCategoryItem,
  LLMTemplatePublic,
  NavTab,
  ScopeKindMode,
  TargetGateMode,
  TaskCredentialInput,
  TaskTemplateRecord,
  TemplateAttachmentRecord,
} from '../types';
import { BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from './ui';

export interface TaskTemplateDraft {
  name: string;
  category: string;
  name_template: string;
  description: string;
  goal: string;
  intercept_rules: AssetInterceptRuleInput[];
  credentials: TaskCredentialInput[];
  linked_task_hint: string;
  scope_mode: ScopeKindMode;
  timeout_seconds: number;
  plan_heartbeat_seconds: number;
  target_gate: boolean;
  target_gate_mode: TargetGateMode;
  seed_first_intent: boolean;
  llm_rotate: boolean;
  coverage_enabled: boolean;
  llm_template_ids: string[];
  attachments: TemplateAttachmentRecord[];
}

export const SCOPE_MODE_OPTIONS: Array<{ value: ScopeKindMode; label: string }> = [
  { value: 'auto', label: '自动识别' },
  { value: 'subdomain', label: '子域名 (subdomain)' },
  { value: 'root_domain', label: '主域名 (root_domain)' },
  { value: 'ip', label: 'IP 地址' },
  { value: 'cidr', label: 'CIDR 网段' },
  { value: 'none', label: '不写入 Scope' },
];

export const INTERCEPT_KIND_OPTIONS: Array<{
  value: AssetInterceptKind;
  label: string;
  placeholder: string;
}> = [
  { value: 'exact_domain', label: '域名（精确）', placeholder: 'example.gov.cn' },
  { value: 'exact_ip', label: 'IP（精确）', placeholder: '203.0.113.10' },
  { value: 'exact_url', label: 'URL（精确）', placeholder: 'https://example.com/login' },
  { value: 'domain_suffix', label: '域名后缀', placeholder: 'example.com' },
  { value: 'fuzzy_domain', label: '域名（模糊）', placeholder: '.gov.cn' },
  { value: 'fuzzy_ip', label: 'IP（模糊）', placeholder: '203.0.113.' },
  { value: 'fuzzy_url', label: 'URL（模糊）', placeholder: '/admin' },
  { value: 'cidr', label: 'CIDR 网段', placeholder: '192.168.0.0/16' },
];

export function emptyTemplateDraft(): TaskTemplateDraft {
  return {
    name: '',
    category: '',
    name_template: '{target}',
    description: '',
    goal: '',
    intercept_rules: [],
    credentials: [],
    linked_task_hint: '',
    scope_mode: 'auto',
    timeout_seconds: 0,
    plan_heartbeat_seconds: 600,
    target_gate: true,
    target_gate_mode: 'auto',
    seed_first_intent: false,
    llm_rotate: false,
    coverage_enabled: true,
    llm_template_ids: [],
    attachments: [],
  };
}

export function templateToDraft(t: TaskTemplateRecord): TaskTemplateDraft {
  const gateMode: TargetGateMode =
    t.target_gate_mode === 'auto' || t.target_gate_mode === 'on' || t.target_gate_mode === 'off'
      ? t.target_gate_mode
      : t.target_gate === false
        ? 'off'
        : 'auto';
  return {
    name: t.name,
    category: t.category || '',
    name_template: t.name_template || '{target}',
    description: t.description || '',
    goal: t.goal || '',
    intercept_rules: Array.isArray(t.intercept_rules) ? t.intercept_rules : [],
    credentials: Array.isArray(t.credentials) ? t.credentials : [],
    linked_task_hint: t.linked_task_hint || '',
    scope_mode: t.scope_mode || 'auto',
    timeout_seconds: Math.max(0, Number(t.timeout_seconds ?? 0) || 0),
    plan_heartbeat_seconds: Math.max(600, Number(t.plan_heartbeat_seconds ?? 600) || 600),
    target_gate: gateMode !== 'off',
    target_gate_mode: gateMode,
    seed_first_intent: Boolean(t.seed_first_intent),
    llm_rotate: Boolean(t.llm_rotate),
    coverage_enabled: t.coverage_enabled !== false,
    llm_template_ids: Array.isArray(t.llm_template_ids) ? t.llm_template_ids : [],
    attachments: Array.isArray(t.attachments) ? t.attachments : [],
  };
}

export function draftToTemplatePayload(d: TaskTemplateDraft) {
  return {
    name: d.name.trim(),
    category: d.category.trim(),
    name_template: d.name_template.trim() || '{target}',
    description: d.description,
    goal: d.goal.trim(),
    intercept_rules: d.intercept_rules.filter((r) => r.pattern.trim() !== ''),
    credentials: d.credentials.filter((c) => c.domain.trim() && c.username.trim()),
    linked_task_hint: d.linked_task_hint.trim(),
    scope_mode: d.scope_mode || 'auto',
    timeout_seconds: Math.max(0, Number(d.timeout_seconds) || 0),
    plan_heartbeat_seconds: Math.max(600, Number(d.plan_heartbeat_seconds) || 600),
    target_gate: d.target_gate_mode !== 'off',
    target_gate_mode: d.target_gate_mode || 'auto',
    seed_first_intent: d.seed_first_intent,
    llm_rotate: d.llm_rotate,
    coverage_enabled: d.coverage_enabled,
    llm_template_ids: d.llm_template_ids,
    attachment_ids: d.attachments.map((a) => a.id),
  };
}

interface TaskTemplateEditorProps {
  draft: TaskTemplateDraft;
  onChange: (next: TaskTemplateDraft) => void;
  existingCategories?: string[];
  clusterCategories?: ClusterTaskCategoryItem[];
  onRefreshCategories?: () => void;
  loadingCategories?: boolean;
  llmTemplates?: LLMTemplatePublic[];
  onNavigate?: (tab: NavTab) => void;
  templateId?: string;
  notify: (type: 'success' | 'error', msg: string) => void;
  hideTemplateName?: boolean;
}

export const TaskTemplateEditor: React.FC<TaskTemplateEditorProps> = ({
  draft,
  onChange,
  existingCategories = [],
  clusterCategories = [],
  onRefreshCategories,
  loadingCategories = false,
  llmTemplates = [],
  onNavigate,
  templateId,
  notify,
  hideTemplateName = false,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [catMenuOpen, setCatMenuOpen] = useState(false);
  const [defaultsOpen, setDefaultsOpen] = useState(false);

  const mergedCategories = useMemo<ClusterTaskCategoryItem[]>(() => {
    const byKey = new Map<string, ClusterTaskCategoryItem>();
    for (const c of clusterCategories) {
      const clean = c.name.trim();
      if (!clean) continue;
      byKey.set(clean.toLowerCase(), {
        name: clean,
        task_count: c.task_count || 0,
        template_count: c.template_count || 0,
        nodes: Array.isArray(c.nodes) ? c.nodes : [],
      });
    }
    for (const raw of existingCategories) {
      const clean = raw.trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (!byKey.has(key)) {
        byKey.set(key, { name: clean, task_count: 0, template_count: 1, nodes: [] });
      }
    }
    return Array.from(byKey.values());
  }, [clusterCategories, existingCategories]);

  const filteredCategories = useMemo(() => {
    const q = draft.category.trim().toLowerCase();
    if (!q) return mergedCategories;
    return mergedCategories.filter((c) => c.name.toLowerCase().includes(q));
  }, [mergedCategories, draft.category]);

  const handleUploadFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    try {
      const uploaded: TemplateAttachmentRecord[] = [];
      const qs = templateId ? `?template_id=${encodeURIComponent(templateId)}` : '';
      for (const f of Array.from(files)) {
        const res = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>(
          `/api/attachments/upload${qs}`,
          f,
        );
        uploaded.push(res.attachment);
      }
      onChange({
        ...draft,
        attachments: [...draft.attachments, ...uploaded],
      });
      notify('success', `已上传 ${uploaded.length} 个附件`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRemoveAttachment = async (att: TemplateAttachmentRecord) => {
    // Only delete from disk if unlinked or owned by this template; protect parent template attachments in #dispatch
    if (!att.template_id || att.template_id === templateId) {
      try {
        await apiFetch(`/api/attachments/${encodeURIComponent(att.id)}`, { method: 'DELETE' });
      } catch {
        // allow removing from local draft even if already cleaned
      }
    }
    onChange({
      ...draft,
      attachments: draft.attachments.filter((a) => a.id !== att.id),
    });
  };

  const addRule = () =>
    onChange({
      ...draft,
      intercept_rules: [
        ...draft.intercept_rules,
        { action: 'block', kind: 'exact_domain', pattern: '', note: '', enabled: true },
      ],
    });

  const updateRule = (idx: number, patch: Partial<AssetInterceptRuleInput>) =>
    onChange({
      ...draft,
      intercept_rules: draft.intercept_rules.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
    });

  const removeRule = (idx: number) =>
    onChange({
      ...draft,
      intercept_rules: draft.intercept_rules.filter((_, i) => i !== idx),
    });

  const addCredential = () =>
    onChange({
      ...draft,
      credentials: [...draft.credentials, { domain: '', username: '', password: '', note: '' }],
    });

  const updateCredential = (idx: number, patch: Partial<TaskCredentialInput>) =>
    onChange({
      ...draft,
      credentials: draft.credentials.map((c, i) => (i === idx ? { ...c, ...patch } : c)),
    });

  const removeCredential = (idx: number) =>
    onChange({
      ...draft,
      credentials: draft.credentials.filter((_, i) => i !== idx),
    });

  const llmMap = useMemo(() => new Map(llmTemplates.map((lt) => [lt.id, lt])), [llmTemplates]);
  const defaultLlm = useMemo(
    () => llmTemplates.find((lt) => lt.is_default) || null,
    [llmTemplates],
  );

  const moveLlm = (index: number, delta: number) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= draft.llm_template_ids.length) return;
    const next = [...draft.llm_template_ids];
    const [moved] = next.splice(index, 1);
    next.splice(targetIdx, 0, moved);
    onChange({ ...draft, llm_template_ids: next });
  };

  const removeLlm = (id: string) =>
    onChange({
      ...draft,
      llm_template_ids: draft.llm_template_ids.filter((x) => x !== id),
    });

  const addLlm = (id: string) => {
    if (draft.llm_template_ids.includes(id)) return;
    onChange({
      ...draft,
      llm_template_ids: [...draft.llm_template_ids, id],
    });
  };

  const unselectedLlms = useMemo(
    () => llmTemplates.filter((lt) => !draft.llm_template_ids.includes(lt.id)),
    [llmTemplates, draft.llm_template_ids],
  );

  const hasEnabledBlockRule = draft.intercept_rules.some(
    (r) => r.enabled !== false && r.action === 'block' && r.pattern.trim() !== '',
  );

  const timeoutMinutesValue = draft.timeout_seconds > 0 ? String(Math.round(draft.timeout_seconds / 60)) : '';
  const heartbeatMinutesValue = String(Math.max(10, Math.round((draft.plan_heartbeat_seconds || 600) / 60)));

  const summaryPills: string[] = [];
  if (draft.category.trim()) summaryPills.push(`分类:${draft.category.trim()}`);
  const activeRuleCount = draft.intercept_rules.filter((r) => r.pattern.trim() !== '').length;
  if (activeRuleCount > 0) summaryPills.push(`规则 ${activeRuleCount}`);
  if (draft.llm_template_ids.length > 0) summaryPills.push(`LLM ${draft.llm_template_ids.length}`);
  if (draft.llm_rotate) summaryPills.push('多LLM轮换');
  if (draft.credentials.length > 0) summaryPills.push(`账号 ${draft.credentials.length}`);
  if (draft.timeout_seconds > 0) summaryPills.push(`超时 ${Math.round(draft.timeout_seconds / 60)}m`);
  if (draft.target_gate_mode !== 'auto') {
    summaryPills.push(`门控:${draft.target_gate_mode === 'on' ? '开启' : '关闭'}`);
  }

  return (
    <div className="space-y-4 text-xs">
      {/* 1. 模板名称 */}
      {!hideTemplateName && (
        <div className="space-y-1.5">
          <label className="block font-medium text-ink">模板名称 *</label>
          <input
            value={draft.name}
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
            placeholder="例如：外部 Web 渗透测试"
            className={`${INPUT_CLS} text-xs`}
          />
        </div>
      )}

      {/* 2. 描述 + 原生上传文件按钮 */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label className="block font-medium text-ink">描述</label>
          <div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => void handleUploadFiles(e.target.files)}
            />
            <button
              type="button"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
              className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
            >
              <Paperclip className="w-3 h-3" />
              {uploading ? '上传中...' : '上传文件'}
            </button>
          </div>
        </div>
        <textarea
          rows={3}
          value={draft.description}
          onChange={(e) => onChange({ ...draft, description: e.target.value })}
          placeholder="测试对象与背景（支持 {target} 占位符）..."
          className={`${TEXTAREA_CLS} text-xs`}
        />
        {draft.attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {draft.attachments.map((att) => (
              <span
                key={att.id}
                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-subtle border border-line text-[11px] text-ink"
              >
                <Paperclip className="w-3 h-3 text-ink-muted shrink-0" />
                <span className="font-mono max-w-[200px] truncate">{att.original_name}</span>
                <span className="text-ink-muted">({formatBytes(att.size_bytes)})</span>
                <button
                  type="button"
                  onClick={() => void handleRemoveAttachment(att)}
                  className="text-ink-muted hover:text-rose-500 ml-0.5"
                  title="移除附件"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 3. 目标 */}
      <div className="space-y-1.5">
        <label className="block font-medium text-ink">目标 *</label>
        <textarea
          rows={4}
          value={draft.goal}
          onChange={(e) => onChange({ ...draft, goal: e.target.value })}
          placeholder="要达成的目标，例如：对目标站点开展授权安全评估，排查高危漏洞..."
          className={`${TEXTAREA_CLS} text-xs`}
        />
      </div>

      {/* 4. 默认折叠：高级选项（任务分类 / 拦截允许规则 / LLM 配置链 / 测试账号 / 高级设置） */}
      <div className="border-t border-line pt-3">
        <button
          type="button"
          onClick={() => setDefaultsOpen((v) => !v)}
          className="w-full flex flex-wrap items-center justify-between gap-2 text-left font-medium text-ink-secondary hover:text-ink"
        >
          <span className="inline-flex items-center gap-1.5">
            {defaultsOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            <span>高级选项（任务分类 / 范围规则 / LLM 链 / 测试账号）</span>
          </span>
          {!defaultsOpen && summaryPills.length > 0 && (
            <span className="flex flex-wrap items-center gap-1.5 text-[11px] font-normal text-ink-muted">
              {summaryPills.map((pill) => (
                <span key={pill} className="px-1.5 py-0.5 rounded bg-subtle border border-line">
                  {pill}
                </span>
              ))}
            </span>
          )}
        </button>

        {defaultsOpen && (
          <div className="mt-3 rounded-lg border border-line bg-subtle/30 p-3.5 space-y-4">
            {/* 任务分类 */}
            <div className="space-y-1.5 relative">
              <div className="flex items-center justify-between gap-2">
                <label className="block font-medium text-ink">任务分类（可选）</label>
                {onRefreshCategories && (
                  <button
                    type="button"
                    onClick={onRefreshCategories}
                    disabled={loadingCategories}
                    className="inline-flex items-center gap-1 text-[11px] text-ink-secondary hover:text-ink disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3 h-3 ${loadingCategories ? 'animate-spin' : ''}`} />
                    拉取多节点分类
                  </button>
                )}
              </div>
              <div className="relative">
                <input
                  value={draft.category}
                  onFocus={() => setCatMenuOpen(true)}
                  onBlur={() => setTimeout(() => setCatMenuOpen(false), 150)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setCatMenuOpen(false);
                  }}
                  onChange={(e) => {
                    onChange({ ...draft, category: e.target.value });
                    setCatMenuOpen(true);
                  }}
                  placeholder="未分类（输入新分类名称或点击选择节点分类）"
                  className={`${INPUT_CLS} text-xs`}
                />
                {catMenuOpen && filteredCategories.length > 0 && (
                  <div className="absolute left-0 right-0 top-full mt-1 z-30 max-h-48 overflow-y-auto rounded-lg border border-line bg-surface shadow-lg py-1">
                    <button
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        onChange({ ...draft, category: '' });
                        setCatMenuOpen(false);
                      }}
                      className="w-full px-3 py-1.5 text-left hover:bg-subtle text-ink-muted flex items-center justify-between gap-2"
                    >
                      <span>未分类</span>
                    </button>
                    {filteredCategories.map((c) => (
                      <button
                        key={c.name}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          onChange({ ...draft, category: c.name });
                          setCatMenuOpen(false);
                        }}
                        className="w-full px-3 py-1.5 text-left hover:bg-subtle flex items-center justify-between gap-2"
                      >
                        <span className="font-medium text-ink truncate">{c.name}</span>
                        <span className="text-[11px] text-ink-muted shrink-0">
                          {c.nodes.length > 0
                            ? `${c.nodes.length} 节点 (${c.nodes.map((n) => n.name).slice(0, 2).join(', ')}${c.nodes.length > 2 ? '…' : ''})`
                            : '本地模板'}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* 任务级资产拦截 / 允许规则 */}
            <div className="space-y-2 pt-1 border-t border-line/60">
              <div className="flex items-center justify-between">
                <span className="font-medium text-ink">任务级资产拦截 / 允许规则（可选）</span>
                <button
                  type="button"
                  onClick={addRule}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <Plus className="w-3 h-3" /> 添加行
                </button>
              </div>
              {draft.intercept_rules.length > 0 && (
                <div className="space-y-2">
                  {draft.intercept_rules.map((r, idx) => {
                    const kindMeta = INTERCEPT_KIND_OPTIONS.find((k) => k.value === r.kind);
                    return (
                      <div
                        key={idx}
                        className="grid grid-cols-1 sm:grid-cols-[5.5rem_8.5rem_minmax(0,1fr)_7.5rem_auto] gap-2 items-center"
                      >
                        <select
                          value={r.action}
                          onChange={(e) => updateRule(idx, { action: e.target.value as AssetInterceptAction })}
                          className={`${SELECT_CLS} text-xs`}
                        >
                          <option value="block">拦截</option>
                          <option value="allow">允许</option>
                        </select>
                        <select
                          value={r.kind}
                          onChange={(e) => updateRule(idx, { kind: e.target.value as AssetInterceptKind })}
                          className={`${SELECT_CLS} text-xs`}
                        >
                          {INTERCEPT_KIND_OPTIONS.map((k) => (
                            <option key={k.value} value={k.value}>
                              {k.label}
                            </option>
                          ))}
                        </select>
                        <input
                          value={r.pattern}
                          onChange={(e) => updateRule(idx, { pattern: e.target.value })}
                          placeholder={kindMeta?.placeholder || '规则匹配内容'}
                          className={`${INPUT_CLS} font-mono text-xs`}
                        />
                        <input
                          value={r.note}
                          onChange={(e) => updateRule(idx, { note: e.target.value })}
                          placeholder="备注（可选）"
                          className={`${INPUT_CLS} text-xs`}
                        />
                        <button
                          type="button"
                          onClick={() => removeRule(idx)}
                          className="p-1.5 text-ink-muted hover:text-rose-500 justify-self-end sm:justify-self-center"
                          title="删除行"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            {/* LLM 配置链 */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3">
                  <span className="font-medium text-ink">LLM 配置链</span>
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-ink-secondary cursor-pointer">
                    <input
                      type="checkbox"
                      checked={draft.llm_rotate}
                      onChange={(e) => onChange({ ...draft, llm_rotate: e.target.checked })}
                    />
                    启用多 LLM 执行器轮换
                  </label>
                </div>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('llm')}
                    className="text-[11px] text-brand-fg hover:underline"
                  >
                    管理 LLM 模型中心 →
                  </button>
                )}
              </div>

              <div className="border border-line rounded-lg p-2.5 bg-surface/70 space-y-2">
                {draft.llm_template_ids.length === 0 ? (
                  llmTemplates.length === 0 ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-amber-600 dark:text-amber-400">
                      <span>尚未同步任何 LLM 模板，请先去「LLM 模型中心」一键接入 New API / Sub2API。</span>
                      {onNavigate && (
                        <button
                          type="button"
                          onClick={() => onNavigate('llm')}
                          className="underline font-medium shrink-0"
                        >
                          立即同步 →
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="text-[11px] text-ink-muted">
                      未单独绑定（默认跟随目标节点激活配置
                      {defaultLlm ? `，或点击下方加入默认模型「${defaultLlm.name} (${defaultLlm.model})」` : ''}
                      ）；可点击下方模型按优先级加入配置链。
                    </div>
                  )
                ) : (
                  <div className="space-y-1.5">
                    {draft.llm_template_ids.map((id, idx) => {
                      const lt = llmMap.get(id);
                      return (
                        <div
                          key={id}
                          className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md bg-surface border border-line"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0 ${
                                idx === 0
                                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30'
                                  : 'bg-subtle text-ink-secondary border border-line'
                              }`}
                            >
                              {idx === 0 ? '当前' : `备用 ${idx}`}
                            </span>
                            <span className="font-medium text-ink truncate">{lt ? lt.name : id}</span>
                            {lt && (
                              <span className="text-[11px] font-mono text-ink-muted truncate">({lt.model})</span>
                            )}
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => moveLlm(idx, -1)}
                              className="p-1 text-ink-muted hover:text-ink disabled:opacity-30"
                              title="上移"
                            >
                              <ArrowUp className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === draft.llm_template_ids.length - 1}
                              onClick={() => moveLlm(idx, 1)}
                              className="p-1 text-ink-muted hover:text-ink disabled:opacity-30"
                              title="下移"
                            >
                              <ArrowDown className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => removeLlm(id)}
                              className="p-1 text-ink-muted hover:text-rose-500"
                              title="移出配置链"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {unselectedLlms.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-line/60">
                    <span className="text-[11px] text-ink-muted mr-1">添加模型：</span>
                    {unselectedLlms.map((lt) => (
                      <button
                        key={lt.id}
                        type="button"
                        onClick={() => addLlm(lt.id)}
                        className="px-2 py-0.5 rounded-md border border-line bg-surface hover:border-line-strong text-[11px] text-ink-secondary inline-flex items-center gap-1"
                      >
                        <Plus className="w-3 h-3" />
                        <span>{lt.name}</span>
                        <span className="font-mono text-ink-muted">({lt.model})</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* 测试账号（可选） */}
            <div className="space-y-2 border-t border-line/60 pt-3">
              <div className="flex items-center justify-between">
                <span className="font-medium text-ink">测试账号（可选）</span>
                <button
                  type="button"
                  onClick={addCredential}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <Plus className="w-3 h-3" /> 添加账号
                </button>
              </div>
              {draft.credentials.length > 0 && (
                <div className="space-y-2">
                  {draft.credentials.map((c, idx) => (
                    <div key={idx} className="border border-line rounded-lg p-2.5 bg-surface/70 space-y-2">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <input
                          value={c.domain}
                          onChange={(e) => updateCredential(idx, { domain: e.target.value })}
                          placeholder="域名（如 app.example.com）"
                          className={`${INPUT_CLS} font-mono text-xs`}
                        />
                        <input
                          value={c.username}
                          onChange={(e) => updateCredential(idx, { username: e.target.value })}
                          placeholder="账号"
                          className={`${INPUT_CLS} text-xs`}
                        />
                        <input
                          value={c.password}
                          onChange={(e) => updateCredential(idx, { password: e.target.value })}
                          placeholder="密码（留空则自注册）"
                          className={`${INPUT_CLS} text-xs`}
                        />
                      </div>
                      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 items-center">
                        <input
                          value={c.note || ''}
                          onChange={(e) => updateCredential(idx, { note: e.target.value })}
                          placeholder="备注（可选，例如角色或权限说明）"
                          className={`${INPUT_CLS} text-xs`}
                        />
                        <button
                          type="button"
                          onClick={() => removeCredential(idx)}
                          className="p-1.5 text-ink-muted hover:text-rose-500"
                          title="删除账号"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 高级执行设置 */}
            <div className="space-y-3 border-t border-line/60 pt-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-ink-secondary font-medium mb-1">任务超时（分钟，可选）</label>
                  <input
                    type="number"
                    min={0}
                    value={timeoutMinutesValue}
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      onChange({
                        ...draft,
                        timeout_seconds: raw === '' ? 0 : Math.max(0, Math.round(Number(raw) || 0)) * 60,
                      });
                    }}
                    placeholder="留空表示不限制"
                    className={`${INPUT_CLS} text-xs`}
                  />
                </div>
                <div>
                  <label className="block text-ink-secondary font-medium mb-1">planner 心跳（分钟）</label>
                  <input
                    type="number"
                    min={10}
                    value={heartbeatMinutesValue}
                    onChange={(e) => {
                      const mins = Math.max(10, Math.round(Number(e.target.value) || 10));
                      onChange({ ...draft, plan_heartbeat_seconds: mins * 60 });
                    }}
                    className={`${INPUT_CLS} text-xs`}
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-5 text-ink-secondary">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={draft.seed_first_intent}
                    onChange={(e) => onChange({ ...draft, seed_first_intent: e.target.checked })}
                  />
                  直接下发首个意图（描述+目标）
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={draft.coverage_enabled}
                    onChange={(e) => onChange({ ...draft, coverage_enabled: e.target.checked })}
                  />
                  资产覆盖度功能
                </label>
              </div>

              <div className="space-y-1.5">
                <label className="block text-ink-secondary font-medium">网络目标门控</label>
                <select
                  value={draft.target_gate_mode || 'auto'}
                  onChange={(e) => {
                    const mode = e.target.value as TargetGateMode;
                    onChange({
                      ...draft,
                      target_gate_mode: mode,
                      target_gate: mode !== 'off',
                    });
                  }}
                  className={`${SELECT_CLS} max-w-xs text-xs`}
                >
                  <option value="auto">自动（跟随全局配置）</option>
                  <option value="on">开启（强门控）</option>
                  <option value="off">关闭（允许自由规划）</option>
                </select>
                {draft.target_gate_mode === 'off' && hasEnabledBlockRule && (
                  <div className="text-[11px] text-amber-600 dark:text-amber-400">
                    当前关闭了网络目标门控，请注意拦截规则仍会生效。
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
