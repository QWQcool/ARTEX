import React, { useRef, useState } from 'react';
import { CheckCircle2, Cpu, FileUp, Paperclip, Plus, ShieldAlert, Trash2, UserCheck, X } from 'lucide-react';
import { apiFetch, apiUploadRawFile } from '../api';
import { formatBytes, validateGoalGate } from '../taskTemplates';
import type {
  AssetInterceptAction,
  AssetInterceptKind,
  AssetInterceptRuleInput,
  LLMTemplatePublic,
  NavTab,
  ScopeKindMode,
  TaskCredentialInput,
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
  target_gate: boolean;
  seed_first_intent: boolean;
  llm_rotate: boolean;
  coverage_enabled: boolean;
  llm_template_ids: string[];
  attachments: TemplateAttachmentRecord[];
}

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
    timeout_seconds: 3600,
    target_gate: true,
    seed_first_intent: false,
    llm_rotate: false,
    coverage_enabled: true,
    llm_template_ids: [],
    attachments: [],
  };
}

interface TaskTemplateEditorProps {
  draft: TaskTemplateDraft;
  onChange: (next: TaskTemplateDraft) => void;
  existingCategories?: string[];
  llmTemplates?: LLMTemplatePublic[];
  onNavigate?: (tab: NavTab) => void;
  templateId?: string;
  notify: (type: 'success' | 'error', msg: string) => void;
  hideTemplateName?: boolean;
}

const INTERCEPT_KINDS: Array<{ value: AssetInterceptKind; label: string }> = [
  { value: 'domain_suffix', label: '域名后缀' },
  { value: 'exact_domain', label: '精确域名' },
  { value: 'fuzzy_domain', label: '模糊域名' },
  { value: 'exact_ip', label: '精确 IP' },
  { value: 'cidr', label: 'CIDR 网段' },
  { value: 'exact_url', label: '精确 URL' },
  { value: 'fuzzy_url', label: 'URL 前缀/正则' },
];

export const TaskTemplateEditor: React.FC<TaskTemplateEditorProps> = ({
  draft,
  onChange,
  existingCategories = [],
  llmTemplates = [],
  onNavigate,
  templateId,
  notify,
  hideTemplateName = false,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  const goalCheck = validateGoalGate(draft.goal);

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
      notify('success', `已上传 ${uploaded.length} 个模板附件`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRemoveAttachment = async (att: TemplateAttachmentRecord) => {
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

  const addRule = () => {
    onChange({
      ...draft,
      intercept_rules: [
        ...draft.intercept_rules,
        { action: 'block', kind: 'domain_suffix', pattern: '', note: '', enabled: true },
      ],
    });
  };

  const updateRule = (idx: number, patch: Partial<AssetInterceptRuleInput>) => {
    const next = draft.intercept_rules.map((r, i) => (i === idx ? { ...r, ...patch } : r));
    onChange({ ...draft, intercept_rules: next });
  };

  const removeRule = (idx: number) => {
    onChange({ ...draft, intercept_rules: draft.intercept_rules.filter((_, i) => i !== idx) });
  };

  const addCredential = () => {
    onChange({
      ...draft,
      credentials: [...draft.credentials, { domain: '', username: '', password: '', note: '' }],
    });
  };

  const updateCredential = (idx: number, patch: Partial<TaskCredentialInput>) => {
    const next = draft.credentials.map((c, i) => (i === idx ? { ...c, ...patch } : c));
    onChange({ ...draft, credentials: next });
  };

  const removeCredential = (idx: number) => {
    onChange({ ...draft, credentials: draft.credentials.filter((_, i) => i !== idx) });
  };

  return (
    <div className="space-y-4 text-xs">
      {!hideTemplateName && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className="block text-ink-secondary font-medium mb-1">模板名称 *</label>
            <input
              value={draft.name}
              onChange={(e) => onChange({ ...draft, name: e.target.value })}
              placeholder="例如：Web 综合渗透 / API 越权专项"
              className={INPUT_CLS}
            />
          </div>
          <div>
            <label className="block text-ink-secondary font-medium mb-1">任务分类（可选）</label>
            <input
              list="fleet-template-categories"
              value={draft.category}
              onChange={(e) => onChange({ ...draft, category: e.target.value })}
              placeholder="输入或选择分类，如 Web 安全 / API 安全"
              className={INPUT_CLS}
            />
            <datalist id="fleet-template-categories">
              {existingCategories.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
            <p className="text-[11px] text-ink-muted mt-1">
              分发时会在目标节点自动匹配或创建同名任务分类。
            </p>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div>
          <label className="block text-ink-secondary font-medium mb-1">
            任务名称模板（可用 {'{target}'} / {'{filename}'}）
          </label>
          <input
            value={draft.name_template}
            onChange={(e) => onChange({ ...draft, name_template: e.target.value })}
            placeholder="例如：{filename} 或 {target} · Web 渗透"
            className={`${INPUT_CLS} font-mono`}
          />
        </div>
        <div>
          <label className="block text-ink-secondary font-medium mb-1">自动写入 Scope 模式</label>
          <select
            value={draft.scope_mode}
            onChange={(e) => onChange({ ...draft, scope_mode: e.target.value as ScopeKindMode })}
            className={SELECT_CLS}
          >
            <option value="auto">智能推断 (自动识别)</option>
            <option value="subdomain">强制 Subdomain</option>
            <option value="root_domain">提升至 Root Domain</option>
            <option value="ip">精确 IP</option>
            <option value="cidr">CIDR 网段</option>
            <option value="none">不自动写入 Scope</option>
          </select>
        </div>
        <div>
          <label className="block text-ink-secondary font-medium mb-1">任务超时（秒，0=不限）</label>
          <input
            type="number"
            min={0}
            value={draft.timeout_seconds}
            onChange={(e) => onChange({ ...draft, timeout_seconds: Math.max(0, Number(e.target.value) || 0) })}
            className={INPUT_CLS}
          />
        </div>
      </div>

      {/* 描述 + 附件上传 */}
      <div className="space-y-2">
        <label className="block text-ink-secondary font-medium">
          描述（支持 {'{target}'} / {'{file}'} / {'{filename}'} / {'{file_path}'}）
        </label>
        <textarea
          rows={3}
          value={draft.description}
          onChange={(e) => onChange({ ...draft, description: e.target.value })}
          placeholder="测试对象与背景，例如：对 {target} 进行全面 Web 安全评估..."
          className={TEXTAREA_CLS}
        />

        <div className="flex flex-wrap items-center gap-2.5">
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
            className={`px-3 py-1.5 text-xs inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            {uploading ? <FileUp className="w-3.5 h-3.5 animate-pulse" /> : <Paperclip className="w-3.5 h-3.5" />}
            {uploading ? '正在上传...' : '上传文件'}
          </button>
          <span className="text-[11px] text-ink-muted">
            可多选；下发时自动上传至目标节点并将容器绝对路径追加到描述，供 Worker 用 Read/Bash 打开
          </span>
        </div>

        {draft.attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 pt-1">
            {draft.attachments.map((att) => (
              <div
                key={att.id}
                className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md bg-subtle border border-line text-[11px] text-ink"
              >
                <Paperclip className="w-3 h-3 text-brand-fg shrink-0" />
                <span className="font-medium truncate max-w-[180px]" title={att.original_name}>
                  {att.original_name}
                </span>
                <span className="text-ink-muted font-mono">{formatBytes(att.size_bytes)}</span>
                <button
                  type="button"
                  onClick={() => void handleRemoveAttachment(att)}
                  title="移除附件"
                  className="text-ink-muted hover:text-rose-500"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 目标 Goal + goal_gate 实时校验 */}
      <div className="space-y-1.5">
        <label className="block text-ink-secondary font-medium">
          目标 Goal *（支持 {'{target}'} / {'{file_path}'} 占位符）
        </label>
        <textarea
          rows={3}
          value={draft.goal}
          onChange={(e) => onChange({ ...draft, goal: e.target.value })}
          placeholder="要达成什么，例如：对 {target} 进行授权渗透测试，或读取 {file_path} 中的目标清单完成安全评估..."
          className={TEXTAREA_CLS}
        />
        <div
          className={`flex items-center gap-2 text-[11px] ${
            goalCheck.pass ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'
          }`}
        >
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          {goalCheck.pass ? (
            <span>符合 ARTEX goal_gate 校验（{goalCheck.bytes} UTF-8 字节，含有效目标锚点）</span>
          ) : (
            <span>
              当前 {goalCheck.bytes} UTF-8 字节（ARTEX 要求 &gt;= 80 字节；使用附件分发时下发器会自动补充容器路径锚点）
            </span>
          )}
        </div>
      </div>

      {/* 关联任务 */}
      <div>
        <label className="block text-ink-secondary font-medium mb-1">关联任务 Source Task IDs（可选）</label>
        <input
          value={draft.linked_task_hint}
          onChange={(e) => onChange({ ...draft, linked_task_hint: e.target.value })}
          placeholder="逗号分隔上游任务 ID（同节点复用已有探索图谱，如 12, 15）"
          className={`${INPUT_CLS} font-mono`}
        />
      </div>

      {/* 任务级拦截/放行规则 */}
      <div className="border border-line rounded-lg p-3 bg-subtle/40 space-y-2">
        <div className="flex items-center justify-between">
          <span className="font-medium text-ink flex items-center gap-1.5">
            <ShieldAlert className="w-3.5 h-3.5 text-brand-fg" />
            任务级资产拦截 / 放行规则 ({draft.intercept_rules.length})
          </span>
          <button type="button" onClick={addRule} className={`px-2.5 py-1 text-[11px] flex items-center gap-1 ${BTN_SECONDARY}`}>
            <Plus className="w-3 h-3" /> 添加规则
          </button>
        </div>
        {draft.intercept_rules.length > 0 && (
          <div className="space-y-2">
            {draft.intercept_rules.map((r, idx) => (
              <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                <select
                  value={r.action}
                  onChange={(e) => updateRule(idx, { action: e.target.value as AssetInterceptAction })}
                  className={`${SELECT_CLS} col-span-2 text-xs`}
                >
                  <option value="block">拦截</option>
                  <option value="allow">放行</option>
                </select>
                <select
                  value={r.kind}
                  onChange={(e) => updateRule(idx, { kind: e.target.value as AssetInterceptKind })}
                  className={`${SELECT_CLS} col-span-3 text-xs`}
                >
                  {INTERCEPT_KINDS.map((k) => (
                    <option key={k.value} value={k.value}>
                      {k.label}
                    </option>
                  ))}
                </select>
                <input
                  value={r.pattern}
                  onChange={(e) => updateRule(idx, { pattern: e.target.value })}
                  placeholder="规则表达式，如 .gov.cn / 10.0.0.0/8"
                  className={`${INPUT_CLS} col-span-4 font-mono text-xs`}
                />
                <input
                  value={r.note}
                  onChange={(e) => updateRule(idx, { note: e.target.value })}
                  placeholder="备注"
                  className={`${INPUT_CLS} col-span-2 text-xs`}
                />
                <button
                  type="button"
                  onClick={() => removeRule(idx)}
                  className="col-span-1 flex justify-center text-ink-muted hover:text-rose-500"
                  title="删除规则"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 测试账号凭证 */}
      <div className="border border-line rounded-lg p-3 bg-subtle/40 space-y-2">
        <div className="flex items-center justify-between">
          <span className="font-medium text-ink flex items-center gap-1.5">
            <UserCheck className="w-3.5 h-3.5 text-brand-fg" />
            预置测试账号凭证 ({draft.credentials.length})
          </span>
          <button type="button" onClick={addCredential} className={`px-2.5 py-1 text-[11px] flex items-center gap-1 ${BTN_SECONDARY}`}>
            <Plus className="w-3 h-3" /> 添加凭证
          </button>
        </div>
        {draft.credentials.length > 0 && (
          <div className="space-y-2">
            {draft.credentials.map((c, idx) => (
              <div key={idx} className="grid grid-cols-12 gap-2 items-center">
                <input
                  value={c.domain}
                  onChange={(e) => updateCredential(idx, { domain: e.target.value })}
                  placeholder="域名 (如 app.example.com)"
                  className={`${INPUT_CLS} col-span-3 font-mono text-xs`}
                />
                <input
                  value={c.username}
                  onChange={(e) => updateCredential(idx, { username: e.target.value })}
                  placeholder="账号名"
                  className={`${INPUT_CLS} col-span-3 text-xs`}
                />
                <input
                  value={c.password}
                  onChange={(e) => updateCredential(idx, { password: e.target.value })}
                  placeholder="密码 (留空则由 Agent 注册)"
                  className={`${INPUT_CLS} col-span-3 text-xs`}
                />
                <input
                  value={c.note || ''}
                  onChange={(e) => updateCredential(idx, { note: e.target.value })}
                  placeholder="角色说明"
                  className={`${INPUT_CLS} col-span-2 text-xs`}
                />
                <button
                  type="button"
                  onClick={() => removeCredential(idx)}
                  className="col-span-1 flex justify-center text-ink-muted hover:text-rose-500"
                  title="删除凭证"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 可选绑定 LLM 模型链 */}
      <div className="border border-line rounded-lg p-3 bg-subtle/40 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-ink flex items-center gap-1.5">
            <Cpu className="w-3.5 h-3.5 text-brand-fg" />
            可选指定任务 LLM 模型链 ({draft.llm_template_ids.length === 0 ? '未指定 · 沿用节点默认模型' : `已选 ${draft.llm_template_ids.length} 套`})
          </span>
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
        {llmTemplates.length === 0 ? (
          <div className="text-[11px] text-ink-muted">
            暂无总控 LLM 模板（将使用目标机默认模型；可前往「LLM 模型中心」添加 DeepSeek / Claude / OpenAI 等模型）。
          </div>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {llmTemplates.map((lt) => {
              const idx = draft.llm_template_ids.indexOf(lt.id);
              const active = idx >= 0;
              return (
                <button
                  type="button"
                  key={lt.id}
                  onClick={() =>
                    onChange({
                      ...draft,
                      llm_template_ids: active
                        ? draft.llm_template_ids.filter((id) => id !== lt.id)
                        : [...draft.llm_template_ids, lt.id],
                    })
                  }
                  className={`px-2.5 py-1 rounded-md border text-[11px] transition-colors ${
                    active
                      ? 'bg-primary text-primary-ink border-primary'
                      : 'bg-surface border-line text-ink-secondary hover:border-line-strong'
                  }`}
                >
                  {active && <span className="mr-1 font-mono opacity-80">#{idx + 1}</span>}
                  {lt.name} ({lt.model})
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 执行策略开关 */}
      <div className="flex flex-wrap gap-5 pt-1 text-xs text-ink-secondary">
        <label className="inline-flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={draft.target_gate}
            onChange={(e) => onChange({ ...draft, target_gate: e.target.checked })}
          />
          开启 Target Gate 目标审批护栏
        </label>
        <label className="inline-flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={draft.seed_first_intent}
            onChange={(e) => onChange({ ...draft, seed_first_intent: e.target.checked })}
          />
          Seed First Intent（跳过首轮规划直跑）
        </label>
        <label className="inline-flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={draft.llm_rotate}
            onChange={(e) => onChange({ ...draft, llm_rotate: e.target.checked })}
          />
          启用 Multi-LLM Worker 轮换
        </label>
        <label className="inline-flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={draft.coverage_enabled}
            onChange={(e) => onChange({ ...draft, coverage_enabled: e.target.checked })}
          />
          启用资产覆盖追踪 (Coverage)
        </label>
      </div>
    </div>
  );
};
