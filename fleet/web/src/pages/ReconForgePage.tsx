import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Database,
  Download,
  Eye,
  FileSpreadsheet,
  Layers,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile, withTokenQuery } from '../api';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_ACCENT, BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from '../components/ui';
import { formatBytes } from '../taskTemplates';
import type {
  AmmoStackItem,
  DispatchedAssetTargetRecord,
  LLMTemplatePublic,
  NavTab,
  ReconAssetTemplateRecord,
  ReconConfigPublic,
  ReconPromptRecord,
  ReconQueryItem,
  ReconRunRecord,
  TemplateAttachmentRecord,
  XlsxSheetSummary,
} from '../types';

interface ReconForgePageProps {
  llmTemplates?: LLMTemplatePublic[];
  onNavigate?: (tab: NavTab) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

interface WorkbookPreview {
  attachment: TemplateAttachmentRecord;
  sheets: XlsxSheetSummary[];
}

export const ReconForgePage: React.FC<ReconForgePageProps> = ({
  llmTemplates = [],
  onNavigate,
  notify,
}) => {
  const [config, setConfig] = useState<ReconConfigPublic | null>(null);
  const [prompts, setPrompts] = useState<ReconPromptRecord[]>([]);
  const [assetTemplates, setAssetTemplates] = useState<ReconAssetTemplateRecord[]>([]);
  const [stackItems, setStackItems] = useState<AmmoStackItem[]>([]);
  const [stackReadyCount, setStackReadyCount] = useState(0);
  const [stackCapacity, setStackCapacity] = useState(10);
  const [stackView, setStackView] = useState<'ready' | 'dispatched'>('ready');
  const [runs, setRuns] = useState<ReconRunRecord[]>([]);
  const [registryTotal, setRegistryTotal] = useState(0);
  const [registryItems, setRegistryItems] = useState<DispatchedAssetTargetRecord[]>([]);
  const [registryQuery, setRegistryQuery] = useState('');

  // Form states
  const [shodanKeyInput, setShodanKeyInput] = useState('');
  const [shodanTestNote, setShodanTestNote] = useState('');
  const [testingShodan, setTestingShodan] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);

  const [selectedModel, setSelectedModel] = useState('');
  const [useLlmScoring, setUseLlmScoring] = useState(true);
  const [selectedPromptId, setSelectedPromptId] = useState('');
  const [promptNameEdit, setPromptNameEdit] = useState('');
  const [promptTextEdit, setPromptTextEdit] = useState('');
  const [queriesEdit, setQueriesEdit] = useState<ReconQueryItem[]>([]);
  const [savingPrompt, setSavingPrompt] = useState(false);

  const [selectedAssetTplId, setSelectedAssetTplId] = useState('');
  const [runTitle, setRunTitle] = useState('');
  const [seedDomainsText, setSeedDomainsText] = useState('');
  const [startingRun, setStartingRun] = useState(false);

  // Expandable parameter drawer (defaults strictly match n8n_assets_batch2_foreign_2026-12-01.xlsx)
  const [paramsOpen, setParamsOpen] = useState(false);
  const [topN, setTopN] = useState(20);
  const [targetDomainsCap, setTargetDomainsCap] = useState(573);
  const [maxCandidates, setMaxCandidates] = useState(2231);
  const [shodanPages, setShodanPages] = useState(2);
  const [probeConcurrency, setProbeConcurrency] = useState(16);
  const [proxyUrl, setProxyUrl] = useState('');
  const [excludeCn, setExcludeCn] = useState(true);
  const [excludeCnEntities, setExcludeCnEntities] = useState(true);
  const [excludeDdns, setExcludeDdns] = useState(true);
  const [dedupPool, setDedupPool] = useState(true);

  // Uploads & Preview modal
  const stackFileRef = useRef<HTMLInputElement>(null);
  const tplFileRef = useRef<HTMLInputElement>(null);
  const regFileRef = useRef<HTMLInputElement>(null);
  const [uploadingAction, setUploadingAction] = useState<'stack' | 'tpl' | 'registry' | null>(null);
  const [previewModal, setPreviewModal] = useState<WorkbookPreview | null>(null);

  const defaultLlmModel = useMemo(
    () => llmTemplates.find((t) => t.is_default)?.model || llmTemplates[0]?.model || 'deepseek-v4.1-flash',
    [llmTemplates],
  );

  const applyPromptSelection = useCallback((p: ReconPromptRecord | undefined) => {
    if (!p) return;
    setSelectedPromptId(p.id);
    setPromptNameEdit(p.name);
    setPromptTextEdit(p.prompt_text);
    setQueriesEdit(p.queries.length > 0 ? p.queries : [{ tag: 'q1', query: '' }]);
  }, []);

  const loadAll = useCallback(async (qOverride?: string) => {
    const q = (qOverride ?? registryQuery).trim();
    const [cfgRes, prmRes, tplRes, stkRes, runRes, regRes] = await Promise.allSettled([
      apiFetch<{ config: ReconConfigPublic }>('/api/recon/config'),
      apiFetch<{ prompts: ReconPromptRecord[] }>('/api/recon/prompts'),
      apiFetch<{ templates: ReconAssetTemplateRecord[] }>('/api/recon/asset-templates'),
      apiFetch<{ items: AmmoStackItem[]; ready_count: number; capacity: number }>(
        `/api/recon/stack?status=${stackView}`,
      ),
      apiFetch<{ runs: ReconRunRecord[] }>('/api/recon/runs?limit=20'),
      apiFetch<{ total_unique_targets: number; items: DispatchedAssetTargetRecord[] }>(
        `/api/recon/asset-registry?limit=80${q ? `&q=${encodeURIComponent(q)}` : ''}`,
      ),
    ]);

    if (cfgRes.status === 'fulfilled') {
      const c = cfgRes.value.config;
      setConfig(c);
      setSelectedModel((prev) => prev || c.llm_model || defaultLlmModel);
      setUseLlmScoring(c.use_llm_scoring !== false);
      setTopN(c.top_n || 20);
      setTargetDomainsCap(c.target_domains_per_bullet || 573);
      setMaxCandidates(c.max_candidates || 2231);
      setShodanPages(c.shodan_pages ?? 2);
      setProbeConcurrency(c.probe_concurrency || 16);
      setStackCapacity(c.stack_capacity || 10);
      setProxyUrl(c.proxy_url || '');
      setExcludeCn(c.default_exclude_cn !== false);
      setExcludeCnEntities(c.default_exclude_cn_entities !== false);
      setExcludeDdns(c.default_exclude_ddns !== false);
      setDedupPool(c.default_dedup_pool !== false);
    }

    if (prmRes.status === 'fulfilled') {
      const list = prmRes.value.prompts || [];
      setPrompts(list);
      setSelectedPromptId((cur) => {
        if (cur && list.some((x) => x.id === cur)) return cur;
        const pick = list.find((x) => x.is_default) || list[0];
        if (pick) {
          setPromptNameEdit(pick.name);
          setPromptTextEdit(pick.prompt_text);
          setQueriesEdit(pick.queries.length > 0 ? pick.queries : [{ tag: 'q1', query: '' }]);
          return pick.id;
        }
        return '';
      });
    }

    if (tplRes.status === 'fulfilled') {
      const list = tplRes.value.templates || [];
      setAssetTemplates(list);
      setSelectedAssetTplId((cur) => {
        if (cur && list.some((x) => x.id === cur)) return cur;
        return (list.find((x) => x.is_default) || list[0])?.id || '';
      });
    }

    if (stkRes.status === 'fulfilled') {
      setStackItems(stkRes.value.items || []);
      setStackReadyCount(stkRes.value.ready_count || 0);
      setStackCapacity(stkRes.value.capacity || 10);
    }

    if (runRes.status === 'fulfilled') {
      setRuns(runRes.value.runs || []);
    }

    if (regRes.status === 'fulfilled') {
      setRegistryTotal(regRes.value.total_unique_targets || 0);
      setRegistryItems(regRes.value.items || []);
    }
  }, [defaultLlmModel, registryQuery, stackView]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const activeRun = useMemo(() => runs.find((r) => r.status === 'running') || null, [runs]);

  useEffect(() => {
    if (!activeRun && !config?.auto_forge_enabled) return;
    const t = window.setInterval(() => {
      void loadAll();
    }, 3500);
    return () => window.clearInterval(t);
  }, [activeRun, config?.auto_forge_enabled, loadAll]);

  const handleSaveConfig = async (patchOverride?: Record<string, unknown>) => {
    setSavingConfig(true);
    try {
      const payload: Record<string, unknown> = {
        llm_model: selectedModel,
        use_llm_scoring: useLlmScoring,
        default_prompt_id: selectedPromptId,
        default_asset_template_id: selectedAssetTplId,
        top_n: topN,
        target_domains_per_bullet: targetDomainsCap,
        max_candidates: maxCandidates,
        shodan_pages: shodanPages,
        probe_concurrency: probeConcurrency,
        stack_capacity: stackCapacity,
        proxy_url: proxyUrl,
        default_exclude_cn: excludeCn,
        default_exclude_cn_entities: excludeCnEntities,
        default_exclude_ddns: excludeDdns,
        default_dedup_pool: dedupPool,
        ...(shodanKeyInput.trim() ? { shodan_api_key: shodanKeyInput.trim() } : {}),
        ...(patchOverride || {}),
      };
      const res = await apiFetch<{ config: ReconConfigPublic }>('/api/recon/config', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setConfig(res.config);
      if (shodanKeyInput.trim()) setShodanKeyInput('');
      notify('success', '已保存工坊与堆栈配置');
      await loadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleToggleAutoForge = async (enabled: boolean) => {
    await handleSaveConfig({ auto_forge_enabled: enabled });
  };

  const handleTestShodan = async () => {
    setTestingShodan(true);
    setShodanTestNote('');
    try {
      const res = await apiFetch<{ ok: boolean; plan?: string; query_credits?: number; scan_credits?: number }>(
        '/api/recon/test-shodan',
        {
          method: 'POST',
          body: JSON.stringify({
            shodan_api_key: shodanKeyInput.trim() || undefined,
            proxy_url: proxyUrl || undefined,
          }),
        },
      );
      setShodanTestNote(`连通正常 · 套餐 ${res.plan || 'unknown'} · 剩余查询额度 ${res.query_credits ?? 0}`);
      notify('success', 'Shodan API 连通性验证通过');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setShodanTestNote(`连通失败：${msg}`);
      notify('error', msg);
    } finally {
      setTestingShodan(false);
    }
  };

  const handleSavePrompt = async (asNew = false) => {
    if (!promptNameEdit.trim() || !promptTextEdit.trim()) {
      notify('error', '请填写提示词名称与正文');
      return;
    }
    setSavingPrompt(true);
    try {
      const res = await apiFetch<{ prompt: ReconPromptRecord }>('/api/recon/prompts', {
        method: 'POST',
        body: JSON.stringify({
          id: asNew ? undefined : selectedPromptId || undefined,
          name: asNew ? `${promptNameEdit.trim()} (副本)` : promptNameEdit.trim(),
          prompt_text: promptTextEdit.trim(),
          queries: queriesEdit.filter((q) => q.query.trim() !== ''),
        }),
      });
      notify('success', `已保存提示词模板「${res.prompt.name}」`);
      await loadAll();
      applyPromptSelection(res.prompt);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPrompt(false);
    }
  };

  const handleDeletePrompt = async () => {
    if (!selectedPromptId) return;
    try {
      await apiFetch(`/api/recon/prompts/${encodeURIComponent(selectedPromptId)}`, { method: 'DELETE' });
      notify('success', '已删除提示词模板');
      setSelectedPromptId('');
      await loadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleStartRun = async () => {
    setStartingRun(true);
    try {
      const res = await apiFetch<{ run: ReconRunRecord }>('/api/recon/runs', {
        method: 'POST',
        body: JSON.stringify({
          title: runTitle.trim() || undefined,
          preset: 'n8n',
          prompt_id: selectedPromptId || undefined,
          prompt_text: promptTextEdit.trim(),
          queries: queriesEdit.filter((q) => q.query.trim() !== ''),
          seed_domains_text: seedDomainsText.trim() || undefined,
          asset_template_id: selectedAssetTplId || undefined,
          llm_model: selectedModel || defaultLlmModel,
          use_llm_scoring: useLlmScoring,
          top_n: topN,
          target_domains_per_bullet: targetDomainsCap,
          max_candidates: maxCandidates,
          shodan_pages: shodanPages,
          probe_concurrency: probeConcurrency,
          exclude_cn_region: excludeCn,
          exclude_cn_entities: excludeCnEntities,
          exclude_ddns: excludeDdns,
          dedup_with_pool: dedupPool,
          push_to_stack: true,
        }),
      });
      notify('success', `已启动生产任务「${res.run.title}」，完成后将自动去重并压入栈顶`);
      setRunTitle('');
      await loadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setStartingRun(false);
    }
  };

  const handleCancelRun = async (runId: string) => {
    try {
      await apiFetch(`/api/recon/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
      notify('success', '已中止当前生产任务');
      await loadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleUploadToEndpoint = async (file: File | undefined, mode: 'stack' | 'tpl' | 'registry') => {
    if (!file) return;
    setUploadingAction(mode);
    try {
      const { attachment } = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>(
        '/api/attachments/upload',
        file,
      );
      if (mode === 'stack') {
        await apiFetch('/api/recon/stack/upload', {
          method: 'POST',
          body: JSON.stringify({ attachment_id: attachment.id, register_dedup: true }),
        });
        notify('success', `已将「${attachment.original_name}」压入工作表栈顶并登记去重`);
      } else if (mode === 'tpl') {
        const res = await apiFetch<{ template: ReconAssetTemplateRecord }>(
          '/api/recon/asset-templates/import-xlsx',
          {
            method: 'POST',
            body: JSON.stringify({ attachment_id: attachment.id }),
          },
        );
        setSelectedAssetTplId(res.template.id);
        setTopN(res.template.default_top_n);
        setTargetDomainsCap(res.template.default_target_domains);
        setMaxCandidates(res.template.default_max_candidates);
        notify('success', `已导入资产表模板「${res.template.name}」(${res.template.sheets.length} 个工作表)`);
      } else {
        const res = await apiFetch<{ parsed_targets: number; added_unique_targets: number; total_unique_targets: number }>(
          '/api/recon/asset-registry/import-xlsx',
          {
            method: 'POST',
            body: JSON.stringify({ attachment_id: attachment.id }),
          },
        );
        notify(
          'success',
          `历史表导入完成：解析 ${res.parsed_targets} 条，新增入库 ${res.added_unique_targets} 个去重域名（总库 ${res.total_unique_targets}）`,
        );
      }
      await loadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingAction(null);
    }
  };

  const handleInspectAttachment = async (attachmentId: string) => {
    try {
      const res = await apiFetch<WorkbookPreview>('/api/recon/inspect-sheets', {
        method: 'POST',
        body: JSON.stringify({ attachment_id: attachmentId }),
      });
      setPreviewModal(res);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleMoveTop = async (id: string) => {
    try {
      await apiFetch(`/api/recon/stack/${encodeURIComponent(id)}/top`, { method: 'POST' });
      notify('success', '已置顶到栈顶待用位置');
      await loadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveStackItem = async (id: string) => {
    try {
      await apiFetch(`/api/recon/stack/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await loadAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const activeAssetTemplate = useMemo(
    () => assetTemplates.find((t) => t.id === selectedAssetTplId) || assetTemplates[0] || null,
    [assetTemplates, selectedAssetTplId],
  );

  const stackFull = stackReadyCount >= stackCapacity;

  return (
    <div className="space-y-4 text-xs">
      {/* Top Status Bar */}
      <div className="bg-surface border border-line rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-brand-fg" />
            <span className="text-sm font-semibold text-ink">弹药与资产工坊</span>
          </div>
          <span
            className={`px-2.5 py-1 rounded-full font-semibold border tabular-nums ${
              stackFull
                ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                : 'bg-brand-soft border-brand/30 text-brand-fg'
            }`}
          >
            待发堆栈 {stackReadyCount} / {stackCapacity}
            {stackFull ? ' · 满仓暂停中' : ''}
          </span>
          <span className="px-2.5 py-1 rounded-full bg-subtle border border-line text-ink-secondary tabular-nums">
            全局去重库 {registryTotal} 域名
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <label className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-subtle border border-line cursor-pointer">
            <input
              type="checkbox"
              checked={Boolean(config?.auto_forge_enabled)}
              onChange={(e) => void handleToggleAutoForge(e.target.checked)}
            />
            <span className="font-medium text-ink">自动生产维持 {stackCapacity} 份满仓</span>
          </label>
          {onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('dispatch')}
              className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
            >
              <Send className="w-3.5 h-3.5" /> 前往新建任务上膛
            </button>
          )}
        </div>
      </div>

      {/* Main 2-Column Layout */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        {/* Left Column: New API + Shodan + Prompt + 6-Sheet Template + Collapsible Params */}
        <div className="xl:col-span-7 bg-surface border border-line rounded-xl p-4 space-y-4">
          <div className="flex items-center justify-between gap-2 border-b border-line pb-3">
            <div>
              <h3 className="text-sm font-semibold text-ink">New API + Shodan 工作表生产线</h3>
              <p className="text-[11px] text-ink-muted mt-0.5">
                仅调用 New API 预设模型与 Shodan 服务，自动跳过已在全局资产库中的历史域名，满 {stackCapacity} 份自动暂停。
              </p>
            </div>
            <button
              type="button"
              disabled={savingConfig}
              onClick={() => void handleSaveConfig()}
              className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
            >
              {savingConfig ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
              保存配置
            </button>
          </div>

          {/* 1. New API Model & Shodan API Key */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="font-medium text-ink inline-flex items-center gap-1">
                  <Cpu className="w-3.5 h-3.5 text-brand-fg" /> New API 预设模型
                </label>
                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('llm')}
                    className="text-[11px] text-brand-fg hover:underline"
                  >
                    模型中心 →
                  </button>
                )}
              </div>
              <select
                value={selectedModel}
                onChange={(e) => setSelectedModel(e.target.value)}
                className={`${SELECT_CLS} text-xs`}
              >
                {llmTemplates.length === 0 ? (
                  <option value={defaultLlmModel}>{defaultLlmModel}（默认 New API 模型）</option>
                ) : (
                  llmTemplates.map((lt) => (
                    <option key={lt.id} value={lt.model}>
                      {lt.name} · {lt.model}{lt.is_default ? ' [默认]' : ''}
                    </option>
                  ))
                )}
              </select>
              <label className="inline-flex items-center gap-1.5 text-[11px] text-ink-secondary cursor-pointer">
                <input
                  type="checkbox"
                  checked={useLlmScoring}
                  onChange={(e) => setUseLlmScoring(e.target.checked)}
                />
                启用该模型根据提示词自动规划 Shodan 检索式
              </label>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="font-medium text-ink">Shodan API Key</label>
                <span className="text-[11px] text-ink-muted">
                  {config?.has_shodan_api_key ? `已保存 (${config.shodan_api_key_hint})` : '尚未保存'}
                </span>
              </div>
              <div className="flex gap-1.5">
                <input
                  type="password"
                  value={shodanKeyInput}
                  onChange={(e) => setShodanKeyInput(e.target.value)}
                  placeholder={config?.has_shodan_api_key ? '留空沿用已存 Key，输入可替换...' : '粘贴 Shodan API Key...'}
                  className={`${INPUT_CLS} text-xs flex-1 font-mono`}
                />
                <button
                  type="button"
                  disabled={testingShodan}
                  onClick={() => void handleTestShodan()}
                  className={`px-2.5 shrink-0 ${BTN_SECONDARY}`}
                >
                  {testingShodan ? '检测中…' : '测连通'}
                </button>
              </div>
              {shodanTestNote && <div className="text-[11px] text-ink-secondary">{shodanTestNote}</div>}
            </div>
          </div>

          {/* 2. Prompt Selector & Editor */}
          <div className="space-y-2 pt-2 border-t border-line/70">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="font-medium text-ink">可选生成提示词模板</label>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={savingPrompt}
                  onClick={() => void handleSavePrompt(false)}
                  className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY}`}
                >
                  保存修改
                </button>
                <button
                  type="button"
                  disabled={savingPrompt}
                  onClick={() => void handleSavePrompt(true)}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <Plus className="w-3 h-3" /> 另存新模板
                </button>
                {selectedPromptId && !selectedPromptId.startsWith('builtin-') && (
                  <button
                    type="button"
                    onClick={() => void handleDeletePrompt()}
                    className="p-1 text-ink-muted hover:text-rose-500"
                    title="删除提示词模板"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              <select
                value={selectedPromptId}
                onChange={(e) => {
                  const hit = prompts.find((p) => p.id === e.target.value);
                  applyPromptSelection(hit);
                }}
                className={`${SELECT_CLS} text-xs`}
              >
                {prompts.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <input
                value={promptNameEdit}
                onChange={(e) => setPromptNameEdit(e.target.value)}
                placeholder="提示词模板名称..."
                className={`${INPUT_CLS} text-xs`}
              />
            </div>

            <textarea
              rows={3}
              value={promptTextEdit}
              onChange={(e) => setPromptTextEdit(e.target.value)}
              placeholder="输入给 New API 模型的资产筛选要求与目标特征描述..."
              className={`${TEXTAREA_CLS} text-xs`}
            />

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-ink-secondary">
                <span>基础 Shodan 检索指纹组（模型可在此基础上扩展或回退）</span>
                <button
                  type="button"
                  onClick={() => setQueriesEdit((prev) => [...prev, { tag: `q${prev.length + 1}`, query: '' }])}
                  className="text-brand-fg hover:underline inline-flex items-center gap-0.5"
                >
                  <Plus className="w-3 h-3" /> 添加指纹
                </button>
              </div>
              {queriesEdit.map((q, idx) => (
                <div key={idx} className="flex items-center gap-1.5">
                  <input
                    value={q.tag}
                    onChange={(e) =>
                      setQueriesEdit((prev) => prev.map((it, i) => (i === idx ? { ...it, tag: e.target.value } : it)))
                    }
                    placeholder="标签"
                    className={`${INPUT_CLS} text-xs w-28 font-mono`}
                  />
                  <input
                    value={q.query}
                    onChange={(e) =>
                      setQueriesEdit((prev) => prev.map((it, i) => (i === idx ? { ...it, query: e.target.value } : it)))
                    }
                    placeholder='例如 http.favicon.hash:-831756631 或 http.title:"LiteLLM"'
                    className={`${INPUT_CLS} text-xs flex-1 font-mono`}
                  />
                  {queriesEdit.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setQueriesEdit((prev) => prev.filter((_, i) => i !== idx))}
                      className="p-1 text-ink-muted hover:text-rose-500"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* 3. Asset Sheet Template Selector */}
          <div className="space-y-2 pt-2 border-t border-line/70">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="font-medium text-ink">输出资产表结构模板</label>
              <div>
                <input
                  ref={tplFileRef}
                  type="file"
                  accept=".xlsx,.xlsm"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.currentTarget.files?.[0];
                    e.currentTarget.value = '';
                    void handleUploadToEndpoint(f, 'tpl');
                  }}
                />
                <button
                  type="button"
                  disabled={uploadingAction === 'tpl'}
                  onClick={() => tplFileRef.current?.click()}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <Upload className="w-3 h-3" />
                  {uploadingAction === 'tpl' ? '导入中…' : '导入 .xlsx 作为模板'}
                </button>
              </div>
            </div>
            <select
              value={selectedAssetTplId}
              onChange={(e) => {
                const id = e.target.value;
                setSelectedAssetTplId(id);
                const hit = assetTemplates.find((t) => t.id === id);
                if (hit) {
                  setTopN(hit.default_top_n);
                  setTargetDomainsCap(hit.default_target_domains);
                  setMaxCandidates(hit.default_max_candidates);
                }
              }}
              className={`${SELECT_CLS} text-xs`}
            >
              {assetTemplates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}（来源：{t.source_file_name} · {t.sheets.length} 工作表）
                </option>
              ))}
            </select>
            {activeAssetTemplate && (
              <div className="flex flex-wrap gap-1.5">
                {activeAssetTemplate.sheets.map((s) => (
                  <span
                    key={s.name}
                    className="px-2 py-0.5 rounded bg-subtle border border-line text-[11px] text-ink-secondary"
                  >
                    {s.name}
                    {s.sample_row_count !== undefined ? ` (${s.sample_row_count})` : ''}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* 4. Collapsible Parameter Tuning Drawer */}
          <div className="pt-2 border-t border-line/70">
            <button
              type="button"
              onClick={() => setParamsOpen((v) => !v)}
              className="w-full flex flex-wrap items-center justify-between gap-2 text-left font-medium text-ink-secondary hover:text-ink"
            >
              <span className="inline-flex items-center gap-1.5">
                {paramsOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                <Settings className="w-3.5 h-3.5 text-brand-fg" />
                <span>扩展参数调节面板（初期默认对齐标准模板配比）</span>
              </span>
              {!paramsOpen && (
                <span className="text-[11px] text-ink-muted tabular-nums">
                  Top {topN} · 单表上限 {targetDomainsCap} 域名 · 候选 {maxCandidates} · 栈容量 {stackCapacity}
                </span>
              )}
            </button>

            {paramsOpen && (
              <div className="mt-3 rounded-lg border border-line bg-subtle/40 p-3.5 space-y-3">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                  <label className="space-y-1">
                    <span className="text-[11px] text-ink-secondary">单表有效域名上限</span>
                    <input
                      type="number"
                      min={10}
                      max={2000}
                      value={targetDomainsCap}
                      onChange={(e) => setTargetDomainsCap(Number(e.target.value) || 573)}
                      className={`${INPUT_CLS} text-xs font-mono`}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] text-ink-secondary">Top 精选表行数</span>
                    <input
                      type="number"
                      min={5}
                      max={100}
                      value={topN}
                      onChange={(e) => setTopN(Number(e.target.value) || 20)}
                      className={`${INPUT_CLS} text-xs font-mono`}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] text-ink-secondary">候选池扫描上限</span>
                    <input
                      type="number"
                      min={50}
                      max={5000}
                      value={maxCandidates}
                      onChange={(e) => setMaxCandidates(Number(e.target.value) || 2231)}
                      className={`${INPUT_CLS} text-xs font-mono`}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] text-ink-secondary">每条指纹翻页数</span>
                    <input
                      type="number"
                      min={1}
                      max={10}
                      value={shodanPages}
                      onChange={(e) => setShodanPages(Number(e.target.value) || 2)}
                      className={`${INPUT_CLS} text-xs font-mono`}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] text-ink-secondary">在线探活并发数</span>
                    <input
                      type="number"
                      min={4}
                      max={64}
                      value={probeConcurrency}
                      onChange={(e) => setProbeConcurrency(Number(e.target.value) || 16)}
                      className={`${INPUT_CLS} text-xs font-mono`}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] text-ink-secondary">定额堆栈容量</span>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      value={stackCapacity}
                      onChange={(e) => setStackCapacity(Number(e.target.value) || 10)}
                      className={`${INPUT_CLS} text-xs font-mono`}
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={dedupPool} onChange={(e) => setDedupPool(e.target.checked)} />
                    <span>自动跳过全局资产去重库中已有域名</span>
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={excludeCn} onChange={(e) => setExcludeCn(e.target.checked)} />
                    <span>排除 CN/HK/MO/TW 地区托管</span>
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={excludeCnEntities}
                      onChange={(e) => setExcludeCnEntities(e.target.checked)}
                    />
                    <span>排除中文标题主体站点</span>
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={excludeDdns} onChange={(e) => setExcludeDdns(e.target.checked)} />
                    <span>排除免费动态域名 (DDNS)</span>
                  </label>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    value={proxyUrl}
                    onChange={(e) => setProxyUrl(e.target.value)}
                    placeholder="出站 HTTP 代理（可选，如 http://127.0.0.1:7890）"
                    className={`${INPUT_CLS} text-xs font-mono`}
                  />
                  <input
                    value={seedDomainsText}
                    onChange={(e) => setSeedDomainsText(e.target.value)}
                    placeholder="额外补充种子域名（可选，逗号或空格分隔）"
                    className={`${INPUT_CLS} text-xs font-mono`}
                  />
                </div>
              </div>
            )}
          </div>

          {/* 5. Launch Bar & Active Run Progress */}
          <div className="pt-2 border-t border-line flex flex-wrap items-center gap-2">
            <input
              value={runTitle}
              onChange={(e) => setRunTitle(e.target.value)}
              placeholder="可选批次文件名标识（留空自动按日期生成）..."
              className={`${INPUT_CLS} text-xs flex-1 min-w-[200px]`}
            />
            <button
              type="button"
              disabled={startingRun || Boolean(activeRun)}
              onClick={() => void handleStartRun()}
              className={`px-4 py-2 inline-flex items-center gap-1.5 font-medium ${BTN_ACCENT}`}
            >
              {startingRun || activeRun ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
              {activeRun ? '正在生产工作表…' : '立即生产 1 份压入栈顶'}
            </button>
          </div>

          {activeRun && (
            <div className="rounded-xl border border-brand/40 bg-brand-soft/30 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-ink">{activeRun.title}</span>
                <button
                  type="button"
                  onClick={() => void handleCancelRun(activeRun.id)}
                  className="px-2.5 py-1 rounded border border-rose-500/40 text-rose-500 hover:bg-rose-500/10 inline-flex items-center gap-1"
                >
                  <Square className="w-3 h-3" /> 中止
                </button>
              </div>
              <div className="text-ink-secondary">{activeRun.progress_note}</div>
              <div className="text-[11px] font-mono text-ink-muted tabular-nums">
                候选 {activeRun.funnel.candidate_domains_total} · 去重跳过 {activeRun.funnel.dedup_skipped_count} · 解析主机 {activeRun.funnel.resolved_hosts} · 在线验证域名 {activeRun.funnel.verified_domains}
              </div>
            </div>
          )}

          {runs.length > 0 && (
            <details className="pt-1">
              <summary className="cursor-pointer font-medium text-ink-secondary hover:text-ink">
                最近生产记录 ({runs.length})
              </summary>
              <div className="mt-2 divide-y divide-line border border-line rounded-lg max-h-56 overflow-y-auto">
                {runs.map((r) => (
                  <div key={r.id} className="p-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-ink truncate">{r.title}</span>
                        <StatusBadge status={r.status} />
                      </div>
                      <div className="text-[11px] text-ink-muted truncate">
                        验证 {r.funnel.verified_domains} 域名 / {r.funnel.verified_instances} 实例 · 去重跳过 {r.funnel.dedup_skipped_count}
                      </div>
                    </div>
                    {r.attachment_id && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleInspectAttachment(r.attachment_id)}
                          className={`px-2 py-1 text-[11px] ${BTN_SECONDARY}`}
                        >
                          预览表
                        </button>
                        <a
                          href={withTokenQuery(`/api/attachments/${encodeURIComponent(r.attachment_id)}/download`)}
                          className={`px-2 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                        >
                          <Download className="w-3 h-3" /> 下载
                        </a>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>

        {/* Right Column: 10-Slot LIFO Stack + Global Asset Dedup Registry */}
        <div className="xl:col-span-5 space-y-4">
          {/* Top Card: 10-Slot Stack */}
          <div className="bg-surface border border-line rounded-xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-ink">
                  工作表弹夹堆栈 ({stackReadyCount}/{stackCapacity})
                </h3>
                <div className="inline-flex rounded-md bg-subtle border border-line p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setStackView('ready')}
                    className={`px-2 py-0.5 rounded ${stackView === 'ready' ? 'bg-surface font-semibold text-ink shadow-2xs' : 'text-ink-muted'}`}
                  >
                    待用栈
                  </button>
                  <button
                    type="button"
                    onClick={() => setStackView('dispatched')}
                    className={`px-2 py-0.5 rounded ${stackView === 'dispatched' ? 'bg-surface font-semibold text-ink shadow-2xs' : 'text-ink-muted'}`}
                  >
                    已派发
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <input
                  ref={stackFileRef}
                  type="file"
                  accept=".xlsx,.xlsm,.csv,.tsv"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.currentTarget.files?.[0];
                    e.currentTarget.value = '';
                    void handleUploadToEndpoint(f, 'stack');
                  }}
                />
                <button
                  type="button"
                  disabled={uploadingAction === 'stack'}
                  onClick={() => stackFileRef.current?.click()}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  {uploadingAction === 'stack' ? '上传中…' : '上传 .xlsx 压栈顶'}
                </button>
                <button
                  type="button"
                  onClick={() => void loadAll()}
                  className={`p-1.5 ${BTN_SECONDARY}`}
                  title="刷新堆栈"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            <p className="text-[11px] text-ink-muted">
              按后进先出（LIFO）堆栈存储：最上方第 1 项默认自动挂载到「新建任务」的附件栏供空闲节点使用。
            </p>

            {stackItems.length === 0 ? (
              <div className="rounded-lg border border-dashed border-line py-10 px-4 text-center text-ink-muted space-y-1">
                <div>{stackView === 'ready' ? '当前待用堆栈为空' : '暂无已派发记录'}</div>
                {stackView === 'ready' && (
                  <div className="text-[11px]">可在左侧点击「立即生产 1 份压入栈顶」，或直接上传现成 .xlsx 入栈</div>
                )}
              </div>
            ) : (
              <div className="space-y-2 max-h-[380px] overflow-y-auto pr-0.5">
                {stackItems.map((item, idx) => {
                  const isTop = stackView === 'ready' && idx === 0;
                  return (
                    <div
                      key={item.id}
                      className={`rounded-lg border p-3 space-y-1.5 ${
                        isTop ? 'border-brand bg-brand-soft/30' : 'border-line bg-subtle/30'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {isTop && (
                              <span className="px-1.5 py-0.5 rounded bg-brand text-white text-[10px] font-semibold">
                                栈顶待上膛 NEXT
                              </span>
                            )}
                            <span className="font-mono font-semibold text-ink break-all">{item.file_name}</span>
                          </div>
                          <div className="text-[11px] text-ink-secondary tabular-nums mt-0.5">
                            {item.domain_count} 个域名 · {item.prompt_name || '默认策略'}
                            {item.status === 'dispatched' && item.dispatched_node_name && (
                              <span className="ml-2 text-brand-fg">
                                → {item.dispatched_node_name} ({item.dispatched_task_name})
                              </span>
                            )}
                          </div>
                          {item.top_preview.length > 0 && (
                            <div className="text-[11px] font-mono text-ink-muted truncate mt-0.5">
                              示例：{item.top_preview.join(', ')}
                            </div>
                          )}
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          {stackView === 'ready' && idx > 0 && (
                            <button
                              type="button"
                              onClick={() => void handleMoveTop(item.id)}
                              className={`p-1 ${BTN_SECONDARY}`}
                              title="移至栈顶"
                            >
                              <ArrowUp className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleInspectAttachment(item.attachment_id)}
                            className={`p-1 ${BTN_SECONDARY}`}
                            title="预览工作表结构"
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>
                          <a
                            href={withTokenQuery(`/api/attachments/${encodeURIComponent(item.attachment_id)}/download`)}
                            className={`p-1 ${BTN_SECONDARY}`}
                            title="下载 .xlsx"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </a>
                          {stackView === 'ready' && (
                            <button
                              type="button"
                              onClick={() => void handleRemoveStackItem(item.id)}
                              className="p-1 text-ink-muted hover:text-rose-500"
                              title="从堆栈移除"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Bottom Card: Global Asset Deduplication Registry */}
          <div className="bg-surface border border-line rounded-xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Database className="w-4 h-4 text-brand-fg" />
                <h3 className="text-sm font-semibold text-ink">全局资产去重库 ({registryTotal})</h3>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-subtle border border-line text-ink-muted">
                  仅主域名 / 纯 IP
                </span>
              </div>
              <div>
                <input
                  ref={regFileRef}
                  type="file"
                  accept=".xlsx,.xlsm,.csv,.tsv"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.currentTarget.files?.[0];
                    e.currentTarget.value = '';
                    void handleUploadToEndpoint(f, 'registry');
                  }}
                />
                <button
                  type="button"
                  disabled={uploadingAction === 'registry'}
                  onClick={() => regFileRef.current?.click()}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  title="将已有历史 .xlsx 资产表导入总库，后续生产时自动排除这些域名"
                >
                  <Upload className="w-3 h-3" />
                  {uploadingAction === 'registry' ? '导入中…' : '导入历史 .xlsx 登记防重'}
                </button>
              </div>
            </div>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                value={registryQuery}
                onChange={(e) => setRegistryQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void loadAll(registryQuery);
                }}
                placeholder="检索已登记主域名、纯 IP 或来源表格回车查询..."
                className={`${INPUT_CLS} h-8 pl-8 text-xs`}
              />
            </div>

            <div className="border border-line rounded-lg max-h-52 overflow-y-auto divide-y divide-line">
              {registryItems.length === 0 ? (
                <div className="py-8 text-center text-ink-muted">
                  暂无去重记录（可点击右上角导入历史 .xlsx 资产表建立初始防重基线）
                </div>
              ) : (
                registryItems.map((it) => (
                  <div key={it.target_key} className="px-3 py-1.5 flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-mono text-ink truncate">{it.display_value}</span>
                    <span className="text-ink-muted truncate max-w-[160px]" title={it.source_file}>
                      {it.source_file || '-'}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Workbook Sheet Preview Modal */}
      <Modal
        open={Boolean(previewModal)}
        onClose={() => setPreviewModal(null)}
        maxWidth="max-w-3xl"
        title="工作表结构预览"
        subtitle={
          previewModal
            ? `${previewModal.attachment.original_name} · ${formatBytes(previewModal.attachment.size_bytes)}`
            : ''
        }
      >
        {previewModal && (
          <div className="p-4 overflow-x-auto text-xs">
            <table className="w-full text-left">
              <thead className="bg-subtle text-ink-secondary border-b border-line">
                <tr>
                  <th className="p-2.5">工作表名称</th>
                  <th className="p-2.5">总行数</th>
                  <th className="p-2.5">识别目标数</th>
                  <th className="p-2.5">派发策略</th>
                  <th className="p-2.5">表头列</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {previewModal.sheets.map((s) => (
                  <tr key={s.index}>
                    <td className="p-2.5 font-medium text-ink">{s.name}</td>
                    <td className="p-2.5 tabular-nums">{s.row_count}</td>
                    <td className="p-2.5 tabular-nums">{s.target_count}</td>
                    <td className="p-2.5">
                      {s.excluded_by_default ? (
                        <span className="text-ink-muted">自动跳过 ({s.exclude_reason})</span>
                      ) : (
                        <span className="text-emerald-600 dark:text-emerald-400">提取目标范围</span>
                      )}
                    </td>
                    <td className="p-2.5 text-ink-secondary">{s.sample_headers.join(' · ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Modal>
    </div>
  );
};
