import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Crosshair,
  Download,
  FileSpreadsheet,
  Filter,
  Globe,
  KeyRound,
  Layers,
  Loader2,
  Paperclip,
  Play,
  RefreshCw,
  Scissors,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Zap,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile, withTokenQuery } from '../api';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from '../components/ui';
import { formatBytes } from '../taskTemplates';
import type {
  ReconConfigPublic,
  ReconPresetDefinition,
  ReconPresetId,
  ReconRunRecord,
  ScopeKindMode,
  SplitXlsxResponse,
  TemplateAttachmentRecord,
  XlsxSheetSummary,
} from '../types';

interface ReconForgePageProps {
  onLoadBulletsToDispatch: (attachments: TemplateAttachmentRecord[]) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type ForgeTab = 'shodan' | 'split';

export const ReconForgePage: React.FC<ReconForgePageProps> = ({
  onLoadBulletsToDispatch,
  notify,
}) => {
  const [activeTab, setActiveTab] = useState<ForgeTab>('shodan');

  // ── Shodan Config State ───────────────────────────────────────────────────
  const [config, setConfig] = useState<ReconConfigPublic | null>(null);
  const [configOpen, setConfigOpen] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [shodanBaseUrl, setShodanBaseUrl] = useState('https://api.shodan.io');
  const [proxyUrl, setProxyUrl] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);
  const [testingShodan, setTestingShodan] = useState(false);
  const [shodanStatus, setShodanStatus] = useState<{
    ok: boolean;
    plan?: string;
    query_credits?: number;
    scan_credits?: number;
    error?: string;
  } | null>(null);

  // ── Presets & Launch Form State ───────────────────────────────────────────
  const [presets, setPresets] = useState<ReconPresetDefinition[]>([]);
  const [selectedPreset, setSelectedPreset] = useState<ReconPresetId>('n8n');
  const [runTitle, setRunTitle] = useState('n8n 资产测绘批');
  const [queriesText, setQueriesText] = useState('');
  const [seedDomainsText, setSeedDomainsText] = useState('');
  const [prefixesText, setPrefixesText] = useState('');
  const [probePortsText, setProbePortsText] = useState('443, 80, 5678');
  const [probePath, setProbePath] = useState('/rest/settings');
  const [matchKeywordsText, setMatchKeywordsText] = useState('n8n, n8n-editor-ui, workflow automation');
  const [excludeTldsText, setExcludeTldsText] = useState('');
  const [excludeCnRegion, setExcludeCnRegion] = useState(true);
  const [excludeCnEntities, setExcludeCnEntities] = useState(true);
  const [excludeDdns, setExcludeDdns] = useState(true);
  const [dedupPool, setDedupPool] = useState(true);
  const [maxCandidates, setMaxCandidates] = useState(300);
  const [shodanPages, setShodanPages] = useState(1);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [startingRun, setStartingRun] = useState(false);

  // ── Runs & Previews ───────────────────────────────────────────────────────
  const [runs, setRuns] = useState<ReconRunRecord[]>([]);
  const [expandedRunId, setExpandedRunId] = useState<string>('');
  const [runChunkSize, setRunChunkSize] = useState(30);
  const [splittingRunId, setSplittingRunId] = useState('');

  // ── Big-XLSX Smart Splitter State ─────────────────────────────────────────
  const splitFileInputRef = useRef<HTMLInputElement>(null);
  const [splitDragging, setSplitDragging] = useState(false);
  const [uploadingSplit, setUploadingSplit] = useState(false);
  const [splitAttachment, setSplitAttachment] = useState<TemplateAttachmentRecord | null>(null);
  const [splitSheets, setSplitSheets] = useState<XlsxSheetSummary[]>([]);
  const [selectedSheetNames, setSelectedSheetNames] = useState<string[]>([]);
  const [chunkSize, setChunkSize] = useState(30);
  const [maxFiles, setMaxFiles] = useState(10);
  const [splitDedup, setSplitDedup] = useState(true);
  const [splitScopeMode, setSplitScopeMode] = useState<ScopeKindMode>('auto');
  const [splitting, setSplitting] = useState(false);
  const [splitResult, setSplitResult] = useState<SplitXlsxResponse | null>(null);

  const applyPresetFields = useCallback((preset: ReconPresetDefinition) => {
    setSelectedPreset(preset.id);
    setRunTitle(`${preset.label.split('（')[0]} 资产测绘 ${new Date().toISOString().slice(0, 10)}`);
    setQueriesText(preset.queries.map((q) => `${q.tag}|${q.query}`).join('\n'));
    setPrefixesText(preset.subdomain_prefixes.join(', '));
    setProbePortsText(preset.probe_ports.join(', '));
    setProbePath(preset.probe_path || '/');
    setMatchKeywordsText(preset.match_keywords.join(', '));
    setExcludeTldsText((preset.default_exclude_tlds || []).join(', '));
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const [pRes, cRes, rRes] = await Promise.all([
        apiFetch<{ presets: ReconPresetDefinition[] }>('/api/recon/presets'),
        apiFetch<{ config: ReconConfigPublic }>('/api/recon/config'),
        apiFetch<{ runs: ReconRunRecord[] }>('/api/recon/runs?limit=20'),
      ]);
      const pList = pRes.presets || [];
      setPresets((prev) => {
        if (prev.length === 0 && pList.length > 0) {
          const def = pList.find((x) => x.id === 'n8n') || pList[0];
          applyPresetFields(def);
        }
        return pList;
      });
      if (cRes.config) {
        setConfig(cRes.config);
        setShodanBaseUrl((cur) => cur || cRes.config.shodan_base_url || 'https://api.shodan.io');
        setProxyUrl((cur) => cur || cRes.config.proxy_url || '');
        setExcludeCnRegion(cRes.config.default_exclude_cn);
        setExcludeCnEntities(cRes.config.default_exclude_cn_entities);
        setExcludeDdns(cRes.config.default_exclude_ddns);
        setDedupPool(cRes.config.default_dedup_pool);
        if (!cRes.config.has_shodan_api_key) {
          setConfigOpen(true);
        }
      }
      setRuns(rRes.runs || []);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  }, [applyPresetFields, notify]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const hasRunning = runs.some((r) => r.status === 'running');
  useEffect(() => {
    if (!hasRunning) return;
    const timer = window.setInterval(() => {
      void apiFetch<{ runs: ReconRunRecord[] }>('/api/recon/runs?limit=20')
        .then((res) => setRuns(res.runs || []))
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  const handleSaveConfig = async () => {
    setSavingConfig(true);
    try {
      const payload: Record<string, unknown> = {
        shodan_base_url: shodanBaseUrl.trim() || 'https://api.shodan.io',
        proxy_url: proxyUrl.trim(),
        default_exclude_cn: excludeCnRegion,
        default_exclude_ddns: excludeDdns,
        default_exclude_cn_entities: excludeCnEntities,
        default_dedup_pool: dedupPool,
      };
      if (apiKeyInput.trim()) {
        payload.shodan_api_key = apiKeyInput.trim();
      }
      const res = await apiFetch<{ config: ReconConfigPublic }>('/api/recon/config', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setConfig(res.config);
      setApiKeyInput('');
      notify('success', 'Shodan 配置已加密保存到控制面 Vault');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleTestShodan = async () => {
    setTestingShodan(true);
    setShodanStatus(null);
    try {
      const res = await apiFetch<{
        ok: boolean;
        plan?: string;
        query_credits?: number;
        scan_credits?: number;
        error?: string;
      }>('/api/recon/test-shodan', {
        method: 'POST',
        body: JSON.stringify({
          shodan_api_key: apiKeyInput.trim() || undefined,
          shodan_base_url: shodanBaseUrl.trim() || undefined,
          proxy_url: proxyUrl.trim(),
        }),
      });
      setShodanStatus(res);
      if (res.ok) {
        notify('success', `Shodan 连通正常 · 套餐 ${res.plan || 'ok'} · 剩余查询额度 ${res.query_credits ?? 0}`);
      } else {
        notify('error', res.error || 'Shodan 测试失败');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setShodanStatus({ ok: false, error: msg });
      notify('error', msg);
    } finally {
      setTestingShodan(false);
    }
  };

  const handleStartRun = async () => {
    const queries = queriesText
      .split(/\r?\n/)
      .map((line, idx) => {
        const clean = line.trim();
        if (!clean || clean.startsWith('#')) return null;
        const barIdx = clean.indexOf('|');
        if (barIdx > 0) {
          return {
            tag: clean.slice(0, barIdx).trim() || `q${idx + 1}`,
            query: clean.slice(barIdx + 1).trim(),
          };
        }
        return { tag: `q${idx + 1}`, query: clean };
      })
      .filter((x): x is { tag: string; query: string } => Boolean(x && x.query));

    if (queries.length === 0 && !seedDomainsText.trim()) {
      notify('error', '请至少保留 1 条测绘指纹，或在下方填入种子域名清单');
      return;
    }

    setStartingRun(true);
    try {
      const prefixes = prefixesText
        .split(/[\s,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const probePorts = probePortsText
        .split(/[\s,，]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n >= 1 && n <= 65535);
      const matchKeywords = matchKeywordsText
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const excludeTlds = excludeTldsText
        .split(/[\s,，]+/)
        .map((s) => s.trim())
        .filter(Boolean);

      const res = await apiFetch<{ run: ReconRunRecord }>('/api/recon/runs', {
        method: 'POST',
        body: JSON.stringify({
          title: runTitle.trim() || '资产测绘批',
          preset: selectedPreset,
          queries,
          seed_domains_text: seedDomainsText,
          subdomain_prefixes: prefixes,
          probe_ports: probePorts,
          probe_path: probePath.trim() || '/',
          match_keywords: matchKeywords,
          exclude_cn_region: excludeCnRegion,
          exclude_cn_entities: excludeCnEntities,
          exclude_ddns: excludeDdns,
          exclude_tlds: excludeTlds,
          dedup_with_pool: dedupPool,
          max_candidates: maxCandidates,
          shodan_pages: shodanPages,
        }),
      });
      setRuns((prev) => [res.run, ...prev.filter((x) => x.id !== res.run.id)]);
      setExpandedRunId(res.run.id);
      notify('success', '造弹测绘任务已启动，正在后台收集候选域名与实机探活');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setStartingRun(false);
    }
  };

  const handleCancelRun = async (runId: string) => {
    try {
      const res = await apiFetch<{ run: ReconRunRecord }>(`/api/recon/runs/${encodeURIComponent(runId)}/cancel`, {
        method: 'POST',
        body: '{}',
      });
      setRuns((prev) => prev.map((r) => (r.id === runId ? res.run : r)));
      notify('success', '已发送中止信号');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteRun = async (runId: string) => {
    try {
      await apiFetch(`/api/recon/runs/${encodeURIComponent(runId)}`, { method: 'DELETE' });
      setRuns((prev) => prev.filter((r) => r.id !== runId));
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSplitRunAndLoad = async (run: ReconRunRecord) => {
    if (!run.attachment_id) return;
    if (run.funnel.verified_instances === 0 && run.funnel.verified_domains === 0) {
      notify('error', '该测绘批次未探测到在线实例，无法拆分装弹');
      return;
    }
    setSplittingRunId(run.id);
    try {
      const res = await apiFetch<SplitXlsxResponse>('/api/recon/split-xlsx', {
        method: 'POST',
        body: JSON.stringify({
          attachment_id: run.attachment_id,
          selected_sheets: ['实例明细_新批', '域名汇总_新批'],
          chunk_size: runChunkSize,
          max_files: 10,
          dedup_targets: true,
          scope_mode: 'auto',
          base_name: run.title || 'recon',
        }),
      });
      if (res.parts.length === 0) {
        notify('error', `未生成可用分片（已去重跳过 ${res.skipped_duplicates} 条）`);
        return;
      }
      onLoadBulletsToDispatch(res.parts.map((p) => p.attachment));
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSplittingRunId('');
    }
  };

  // ── Big-XLSX Smart Splitter Handlers ──────────────────────────────────────
  const handleUploadSplitFile = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setUploadingSplit(true);
    setSplitResult(null);
    try {
      const up = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>('/api/attachments/upload', file);
      const inspect = await apiFetch<{ attachment: TemplateAttachmentRecord; sheets: XlsxSheetSummary[] }>(
        '/api/recon/inspect-sheets',
        {
          method: 'POST',
          body: JSON.stringify({ attachment_id: up.attachment.id, scope_mode: splitScopeMode }),
        },
      );
      setSplitAttachment(inspect.attachment);
      setSplitSheets(inspect.sheets || []);
      const defaultSelected = (inspect.sheets || [])
        .filter((s) => !s.excluded_by_default)
        .map((s) => s.name);
      setSelectedSheetNames(defaultSelected);
      notify(
        'success',
        `已识别工作表 ${(inspect.sheets || []).length} 个，默认勾选 ${defaultSelected.length} 个有效目标表`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingSplit(false);
      if (splitFileInputRef.current) splitFileInputRef.current.value = '';
    }
  };

  const toggleSplitSheet = (name: string) => {
    setSelectedSheetNames((prev) =>
      prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name],
    );
  };

  const handleRunSplit = async (autoSendToDispatch: boolean) => {
    if (!splitAttachment) return;
    if (selectedSheetNames.length === 0) {
      notify('error', '请至少勾选 1 个包含有效目标的工作表');
      return;
    }
    setSplitting(true);
    try {
      const res = await apiFetch<SplitXlsxResponse>('/api/recon/split-xlsx', {
        method: 'POST',
        body: JSON.stringify({
          attachment_id: splitAttachment.id,
          selected_sheets: selectedSheetNames,
          chunk_size: chunkSize,
          max_files: maxFiles,
          dedup_targets: splitDedup,
          scope_mode: splitScopeMode,
        }),
      });
      setSplitResult(res);
      if (res.parts.length === 0) {
        notify('error', `所有 ${res.total_targets} 条目标均已在历史去重池中（跳过 ${res.skipped_duplicates} 条）`);
        return;
      }
      if (autoSendToDispatch) {
        onLoadBulletsToDispatch(res.parts.map((p) => p.attachment));
      } else {
        notify(
          'success',
          `已按每份 ${chunkSize} 条拆出 ${res.parts.length} 份清洁 .xlsx（共 ${res.fresh_targets} 条新目标）`,
        );
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSplitting(false);
    }
  };

  const selectedSheetEstimatedTargets = useMemo(() => {
    const set = new Set(selectedSheetNames);
    return splitSheets.filter((s) => set.has(s.name)).reduce((acc, s) => acc + s.target_count, 0);
  }, [splitSheets, selectedSheetNames]);

  return (
    <div className="space-y-5">
      {/* Header & Mode Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-base font-semibold text-ink flex items-center gap-2">
            <Crosshair className="w-4 h-4 text-brand-fg" />
            <span>造弹工坊 · 资产测绘与大表拆弹</span>
          </h2>
          <div className="inline-flex rounded-lg bg-surface border border-line p-1 text-xs">
            <button
              type="button"
              onClick={() => setActiveTab('shodan')}
              className={`px-3 py-1 rounded-md font-medium inline-flex items-center gap-1.5 transition-colors ${
                activeTab === 'shodan' ? 'bg-primary text-primary-ink' : 'text-ink-muted hover:text-ink'
              }`}
            >
              <Globe className="w-3.5 h-3.5" /> Shodan 测绘造弹 (6-Sheet)
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('split')}
              className={`px-3 py-1 rounded-md font-medium inline-flex items-center gap-1.5 transition-colors ${
                activeTab === 'split' ? 'bg-primary text-primary-ink' : 'text-ink-muted hover:text-ink'
              }`}
            >
              <Scissors className="w-3.5 h-3.5" /> 大表智能拆弹
            </button>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void loadAll()}
          className={`px-3 py-1.5 text-xs inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
        >
          <RefreshCw className="w-3.5 h-3.5" /> 刷新
        </button>
      </div>

      {activeTab === 'shodan' ? (
        <div className="space-y-5">
          {/* Shodan Credentials & Proxy Card */}
          <div className="bg-surface border border-line rounded-xl p-4 text-xs space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <KeyRound className="w-4 h-4 text-brand-fg" />
                <span className="font-semibold text-sm text-ink">Shodan 数据源凭据</span>
                {config?.has_shodan_api_key ? (
                  <span className="px-2 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-600 dark:text-emerald-300 font-mono">
                    已配置 ({config.shodan_api_key_hint})
                  </span>
                ) : (
                  <span className="px-2 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-300">
                    未配置 Key（也可使用下方无 Key 种子域名模式）
                  </span>
                )}
                {shodanStatus?.ok && (
                  <span className="px-2 py-0.5 rounded-full bg-sky-500/10 border border-sky-500/30 text-sky-600 dark:text-sky-300 font-mono">
                    {shodanStatus.plan} · Query Credits: {shodanStatus.query_credits ?? 0}
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={() => setConfigOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-ink-secondary hover:text-ink font-medium"
              >
                {configOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                {configOpen ? '收起配置' : '配置 API Key / 代理'}
              </button>
            </div>

            {configOpen && (
              <div className="pt-3 border-t border-line grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="block font-medium text-ink-secondary mb-1">
                    Shodan API Key {config?.has_shodan_api_key ? '（留空保留原密钥）' : ''}
                  </label>
                  <input
                    type="password"
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                    placeholder={config?.shodan_api_key_hint || '粘贴 Shodan API Key'}
                    className={`${INPUT_CLS} font-mono text-xs`}
                  />
                </div>
                <div>
                  <label className="block font-medium text-ink-secondary mb-1">HTTP 代理（可选）</label>
                  <input
                    value={proxyUrl}
                    onChange={(e) => setProxyUrl(e.target.value)}
                    placeholder="http://127.0.0.1:7892（直连留空）"
                    className={`${INPUT_CLS} font-mono text-xs`}
                  />
                </div>
                <div>
                  <label className="block font-medium text-ink-secondary mb-1">Shodan Base URL</label>
                  <input
                    value={shodanBaseUrl}
                    onChange={(e) => setShodanBaseUrl(e.target.value)}
                    placeholder="https://api.shodan.io"
                    className={`${INPUT_CLS} font-mono text-xs`}
                  />
                </div>
                <div className="md:col-span-3 flex flex-wrap items-center justify-between gap-2">
                  {shodanStatus && !shodanStatus.ok && (
                    <span className="text-rose-500 flex items-center gap-1">
                      <AlertCircle className="w-3.5 h-3.5" /> {shodanStatus.error}
                    </span>
                  )}
                  <div className="flex items-center gap-2 ml-auto">
                    <button
                      type="button"
                      disabled={testingShodan}
                      onClick={() => void handleTestShodan()}
                      className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
                    >
                      {testingShodan ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Zap className="w-3.5 h-3.5" />}
                      测试并查额度
                    </button>
                    <button
                      type="button"
                      disabled={savingConfig}
                      onClick={() => void handleSaveConfig()}
                      className={`px-3.5 py-1.5 inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
                    >
                      {savingConfig ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                      保存凭据
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Preset & Pipeline Builder */}
          <div className="bg-surface border border-line rounded-xl p-5 space-y-4 text-xs">
            <div className="space-y-2">
              <label className="block font-semibold text-sm text-ink">1. 选择指纹模板（内置 n8n 同款 6-Sheet 报表模板）</label>
              <div className="flex flex-wrap gap-2">
                {presets.map((p) => {
                  const active = selectedPreset === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => applyPresetFields(p)}
                      className={`px-3 py-1.5 rounded-lg border transition-colors text-xs font-medium ${
                        active
                          ? 'bg-primary text-primary-ink border-primary'
                          : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                      }`}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
              {presets.find((p) => p.id === selectedPreset)?.description && (
                <p className="text-[11px] text-ink-muted">
                  {presets.find((p) => p.id === selectedPreset)?.description}
                </p>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block font-medium text-ink mb-1">批次标题（同步写入「概览」表与文件名）</label>
                <input
                  value={runTitle}
                  onChange={(e) => setRunTitle(e.target.value)}
                  placeholder="例如：n8n 资产测绘 · 第三批（非 .ai 国外）"
                  className={INPUT_CLS}
                />
              </div>
              <div>
                <label className="block font-medium text-ink mb-1">排除后缀 TLD（可选，多个空格/逗号分隔）</label>
                <input
                  value={excludeTldsText}
                  onChange={(e) => setExcludeTldsText(e.target.value)}
                  placeholder="如 .ai（做非 .ai 空间批时填 ai）"
                  className={`${INPUT_CLS} font-mono`}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div>
                <label className="block font-medium text-ink mb-1">
                  Shodan 检索指纹组（每行 `标签|Shodan语句`，可配多组自动去重合并）
                </label>
                <textarea
                  rows={5}
                  value={queriesText}
                  onChange={(e) => setQueriesText(e.target.value)}
                  placeholder={'favicon|http.favicon.hash:-831756631\neditor_marker|http.html:"n8n-editor-ui"'}
                  className={`${TEXTAREA_CLS} font-mono text-xs`}
                />
              </div>
              <div>
                <label className="block font-medium text-ink mb-1">
                  追加 / 无 Key 种子域名列表（可选，支持域名、主机名或 URL）
                </label>
                <textarea
                  rows={5}
                  value={seedDomainsText}
                  onChange={(e) => setSeedDomainsText(e.target.value)}
                  placeholder="每行一个域名或 URL；未填 Shodan Key 时可直接基于此清单运行 15 子域枚举 + 实机探活生成同款 6-Sheet .xlsx"
                  className={`${TEXTAREA_CLS} font-mono text-xs`}
                />
              </div>
            </div>

            {/* Filter switches */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              <label className="flex items-start gap-2 rounded-lg border border-line bg-subtle/40 p-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5 shrink-0"
                  checked={excludeCnRegion}
                  onChange={(e) => setExcludeCnRegion(e.target.checked)}
                />
                <span>
                  <span className="font-medium text-ink block">排除 CN/HK/MO/TW</span>
                  <span className="text-[11px] text-ink-muted">自动追加 -country:CN/HK/MO/TW</span>
                </span>
              </label>
              <label className="flex items-start gap-2 rounded-lg border border-line bg-subtle/40 p-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5 shrink-0"
                  checked={excludeCnEntities}
                  onChange={(e) => setExcludeCnEntities(e.target.checked)}
                />
                <span>
                  <span className="font-medium text-ink block">排除中文站点主体</span>
                  <span className="text-[11px] text-ink-muted">检测主站中文/ICP 记入排除表</span>
                </span>
              </label>
              <label className="flex items-start gap-2 rounded-lg border border-line bg-subtle/40 p-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5 shrink-0"
                  checked={excludeDdns}
                  onChange={(e) => setExcludeDdns(e.target.checked)}
                />
                <span>
                  <span className="font-medium text-ink block">排除免费 DDNS</span>
                  <span className="text-[11px] text-ink-muted">过滤 duckdns / ngrok / nip.io</span>
                </span>
              </label>
              <label className="flex items-start gap-2 rounded-lg border border-line bg-subtle/40 p-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5 shrink-0"
                  checked={dedupPool}
                  onChange={(e) => setDedupPool(e.target.checked)}
                />
                <span>
                  <span className="font-medium text-ink block">跳过历史已测去重池</span>
                  <span className="text-[11px] text-ink-muted">保证跨批次零重叠</span>
                </span>
              </label>
            </div>

            {/* Collapsible Subdomain / Probe Params */}
            <div className="border-t border-line pt-2.5">
              <button
                type="button"
                onClick={() => setAdvancedOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 text-ink-secondary hover:text-ink font-medium"
              >
                {advancedOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                <SlidersHorizontal className="w-3.5 h-3.5 text-ink-muted" />
                <span>子域枚举词表 · 端口与探活指纹 · 最大探测规模</span>
              </button>

              {advancedOpen && (
                <div className="mt-3 grid grid-cols-1 md:grid-cols-3 gap-3 rounded-xl border border-line bg-subtle/20 p-4">
                  <div className="md:col-span-2">
                    <label className="block font-medium text-ink-secondary mb-1">子域枚举前缀词表（逗号/空格分隔）</label>
                    <input
                      value={prefixesText}
                      onChange={(e) => setPrefixesText(e.target.value)}
                      className={`${INPUT_CLS} font-mono text-xs`}
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-ink-secondary mb-1">探测端口</label>
                    <input
                      value={probePortsText}
                      onChange={(e) => setProbePortsText(e.target.value)}
                      className={`${INPUT_CLS} font-mono text-xs`}
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-ink-secondary mb-1">应用特征验证路径</label>
                    <input
                      value={probePath}
                      onChange={(e) => setProbePath(e.target.value)}
                      placeholder="/rest/settings"
                      className={`${INPUT_CLS} font-mono text-xs`}
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-ink-secondary mb-1">响应匹配关键字（逗号分隔）</label>
                    <input
                      value={matchKeywordsText}
                      onChange={(e) => setMatchKeywordsText(e.target.value)}
                      className={`${INPUT_CLS} font-mono text-xs`}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block font-medium text-ink-secondary mb-1">最大候选域名</label>
                      <input
                        type="number"
                        min={10}
                        max={2000}
                        value={maxCandidates}
                        onChange={(e) => setMaxCandidates(Number(e.target.value) || 300)}
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-ink-secondary mb-1">Shodan 翻页数</label>
                      <input
                        type="number"
                        min={0}
                        max={5}
                        value={shodanPages}
                        onChange={(e) => setShodanPages(Number(e.target.value) || 0)}
                        className={INPUT_CLS}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-line">
              <span className="text-ink-muted">
                产物包含 6 个标准工作表：`概览`、`Top20新资产`、`域名汇总_新批`、`实例明细_新批`、`排除清单`、`全量候选域名`
              </span>
              <button
                type="button"
                disabled={startingRun}
                onClick={() => void handleStartRun()}
                className={`px-5 py-2.5 text-sm inline-flex items-center gap-2 ${BTN_PRIMARY}`}
              >
                {startingRun ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                开始测绘造弹
              </button>
            </div>
          </div>

          {/* Recon Runs History & Top20 Preview */}
          <div className="bg-surface border border-line rounded-xl p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-sm text-ink flex items-center gap-1.5">
                <Layers className="w-4 h-4 text-brand-fg" /> 测绘造弹记录 ({runs.length})
              </span>
              <div className="flex items-center gap-2">
                <span className="text-ink-muted">一键拆弹每份条数:</span>
                <select
                  value={runChunkSize}
                  onChange={(e) => setRunChunkSize(Number(e.target.value) || 30)}
                  className={`${SELECT_CLS} h-7 w-24 text-xs`}
                >
                  <option value={20}>20 条</option>
                  <option value={30}>30 条</option>
                  <option value={50}>50 条</option>
                  <option value={100}>100 条</option>
                </select>
              </div>
            </div>

            {runs.length === 0 ? (
              <div className="py-8 text-center text-ink-muted border border-dashed border-line rounded-xl">
                暂无造弹任务记录；上方配置好 Shodan API Key 或填入种子域名即可立即生成 6-Sheet 资产报表。
              </div>
            ) : (
              <div className="space-y-3">
                {runs.map((run) => {
                  const isExpanded = expandedRunId === run.id;
                  return (
                    <div key={run.id} className="border border-line rounded-xl overflow-hidden bg-subtle/20">
                      <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 bg-subtle/50">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <StatusBadge
                            status={
                              run.status === 'completed'
                                ? 'success'
                                : run.status === 'running'
                                  ? 'running'
                                  : run.status === 'cancelled'
                                    ? 'stopped'
                                    : 'error'
                            }
                            label={
                              run.status === 'completed'
                                ? '已完成'
                                : run.status === 'running'
                                  ? '测绘中'
                                  : run.status === 'cancelled'
                                    ? '已中止'
                                    : '失败'
                            }
                          />
                          <span className="font-semibold text-ink truncate">{run.title}</span>
                          <span className="text-ink-muted">{run.progress_note}</span>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {run.status === 'running' && (
                            <button
                              type="button"
                              onClick={() => void handleCancelRun(run.id)}
                              className={`px-2.5 py-1 inline-flex items-center gap-1 text-rose-500 ${BTN_SECONDARY}`}
                            >
                              <Square className="w-3 h-3" /> 中止
                            </button>
                          )}
                          {run.status === 'completed' && run.attachment_id && (
                            <>
                              <a
                                href={withTokenQuery(`/api/attachments/${encodeURIComponent(run.attachment_id)}/download`)}
                                className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                              >
                                <Download className="w-3.5 h-3.5 text-emerald-500" /> 下载 6-Sheet .xlsx
                              </a>
                              <button
                                type="button"
                                disabled={splittingRunId === run.id}
                                onClick={() => void handleSplitRunAndLoad(run)}
                                className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                              >
                                {splittingRunId === run.id ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <Sparkles className="w-3.5 h-3.5" />
                                )}
                                一键拆弹装入弹药库 →
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => setExpandedRunId(isExpanded ? '' : run.id)}
                            className={`px-2 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                          >
                            {isExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                            详情
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteRun(run.id)}
                            className="p-1 text-ink-muted hover:text-rose-500"
                            title="删除记录"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {isExpanded && (
                        <div className="p-4 space-y-3 border-t border-line text-xs">
                          <div className="flex flex-wrap gap-2">
                            <span className="px-2 py-0.5 rounded bg-surface border border-line">
                              候选域名：{run.funnel.candidate_domains_total}
                            </span>
                            <span className="px-2 py-0.5 rounded bg-surface border border-line">
                              子域解析：{run.funnel.subdomain_queries} 次 → 存活 {run.funnel.resolved_hosts}
                            </span>
                            <span className="px-2 py-0.5 rounded bg-surface border border-line text-emerald-600 dark:text-emerald-300">
                              验证实例：{run.funnel.verified_instances}（{run.funnel.verified_domains} 域名）
                            </span>
                            <span className="px-2 py-0.5 rounded bg-surface border border-line text-amber-600 dark:text-amber-300">
                              排除：中国区 {run.funnel.excluded_cn_region_count} · 中文主体 {run.funnel.excluded_cn_entities_count} · DDNS {run.funnel.excluded_ddns_count} · 去重跳过 {run.funnel.dedup_skipped_count}
                            </span>
                          </div>

                          {run.summary?.warnings?.length > 0 && (
                            <div className="px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-300">
                              提示：{run.summary.warnings.join('；')}
                            </div>
                          )}

                          {run.summary?.top20?.length > 0 && (
                            <div className="overflow-x-auto border border-line rounded-lg">
                              <table className="w-full text-left border-collapse text-[11px]">
                                <thead className="bg-subtle border-b border-line text-ink-muted">
                                  <tr>
                                    <th className="py-1.5 px-2.5">#</th>
                                    <th className="py-1.5 px-2.5">域名</th>
                                    <th className="py-1.5 px-2.5">国家</th>
                                    <th className="py-1.5 px-2.5">主实例</th>
                                    <th className="py-1.5 px-2.5">版本</th>
                                    <th className="py-1.5 px-2.5">认证</th>
                                    <th className="py-1.5 px-2.5">独立IP</th>
                                    <th className="py-1.5 px-2.5">量化分</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-line">
                                  {run.summary.top20.map((row) => (
                                    <tr key={row.domain} className="hover:bg-subtle/40">
                                      <td className="py-1.5 px-2.5 font-mono text-ink-muted">{row.rank}</td>
                                      <td className="py-1.5 px-2.5 font-medium text-ink">{row.domain}</td>
                                      <td className="py-1.5 px-2.5">{row.country}</td>
                                      <td className="py-1.5 px-2.5 font-mono text-brand-fg">{row.primary_host}</td>
                                      <td className="py-1.5 px-2.5 font-mono">{row.version}</td>
                                      <td className="py-1.5 px-2.5">{row.auth_summary}</td>
                                      <td className="py-1.5 px-2.5 font-mono">{row.unique_ips}</td>
                                      <td className="py-1.5 px-2.5 font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                                        {row.score}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      ) : (
        /* Tab 2: Big-XLSX Smart Sheet Splitter */
        <div className="space-y-5 text-xs">
          <input
            ref={splitFileInputRef}
            type="file"
            accept=".xlsx,.xlsm,.csv,.tsv"
            className="hidden"
            onChange={(e) => void handleUploadSplitFile(e.target.files)}
          />

          <div className="bg-surface border border-line rounded-xl p-5 space-y-4">
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setSplitDragging(true);
              }}
              onDragLeave={() => setSplitDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setSplitDragging(false);
                void handleUploadSplitFile(e.dataTransfer.files);
              }}
              className={`rounded-xl border-2 border-dashed p-5 transition-colors ${
                splitDragging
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
                    <div className="text-sm font-semibold text-ink">
                      上传大型多 Sheet `.xlsx`（如 `n8n_assets_batch2_foreign_*.xlsx`）
                    </div>
                    <p className="text-ink-muted">
                      自动透视所有工作表 · 默认剔除「排除清单」「概览」「全量候选域名」· 按每份 N 条切分为清洁子弹装入「一键开火」
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={uploadingSplit}
                  onClick={() => splitFileInputRef.current?.click()}
                  className={`px-4 py-2 inline-flex items-center gap-1.5 shrink-0 ${BTN_SECONDARY}`}
                >
                  {uploadingSplit ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Paperclip className="w-3.5 h-3.5" />
                  )}
                  选择大表文件
                </button>
              </div>
            </div>

            {splitAttachment && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-line">
                  <div className="flex items-center gap-2 font-medium text-ink">
                    <FileSpreadsheet className="w-4 h-4 text-emerald-500" />
                    <span>{splitAttachment.original_name}</span>
                    <span className="text-ink-muted font-mono">({formatBytes(splitAttachment.size_bytes)})</span>
                  </div>
                  <span className="text-ink-secondary">
                    当前勾选预计提取 <strong className="text-brand-fg">{selectedSheetEstimatedTargets}</strong> 条目标（去重合并后切分）
                  </span>
                </div>

                {/* Sheet Selector Grid */}
                <div className="space-y-2">
                  <div className="flex items-center gap-1.5 font-medium text-ink">
                    <Filter className="w-3.5 h-3.5 text-brand-fg" />
                    <span>工作表筛选（可手动微调）</span>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    {splitSheets.map((s) => {
                      const checked = selectedSheetNames.includes(s.name);
                      return (
                        <label
                          key={s.name}
                          className={`flex items-start gap-2.5 p-3 rounded-lg border cursor-pointer transition-colors ${
                            checked
                              ? 'border-brand bg-brand-soft/20'
                              : s.excluded_by_default
                                ? 'border-amber-500/30 bg-amber-500/5 opacity-85'
                                : 'border-line bg-subtle/40'
                          }`}
                        >
                          <input
                            type="checkbox"
                            className="mt-0.5 shrink-0"
                            checked={checked}
                            onChange={() => toggleSplitSheet(s.name)}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-1">
                              <span className="font-semibold text-ink truncate">{s.name}</span>
                              <span className="font-mono text-[11px] text-ink-muted shrink-0">
                                {s.target_count} 目标 / {s.row_count} 行
                              </span>
                            </div>
                            {s.excluded_by_default ? (
                              <span className="inline-block mt-1 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-600 dark:text-amber-300 text-[10px]">
                                已默认忽略：{s.exclude_reason}
                              </span>
                            ) : (
                              <div className="text-[11px] text-ink-muted truncate mt-1">
                                表头：{s.sample_headers.slice(0, 4).join(' · ') || '—'}
                              </div>
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>

                {/* Split Parameters */}
                <div className="grid grid-cols-1 md:grid-cols-4 gap-3 pt-2 border-t border-line">
                  <div>
                    <label className="block font-medium text-ink-secondary mb-1">每份子弹目标数</label>
                    <div className="flex items-center gap-1.5">
                      {[20, 30, 50, 100].map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => setChunkSize(n)}
                          className={`px-2 py-1 rounded border text-[11px] font-mono ${
                            chunkSize === n
                              ? 'bg-primary text-primary-ink border-primary'
                              : 'bg-subtle border-line text-ink-secondary'
                          }`}
                        >
                          {n}
                        </button>
                      ))}
                      <input
                        type="number"
                        min={1}
                        max={500}
                        value={chunkSize}
                        onChange={(e) => setChunkSize(Math.max(1, Number(e.target.value) || 30))}
                        className={`${INPUT_CLS} w-16 h-7 text-xs text-center`}
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block font-medium text-ink-secondary mb-1">最多切出份数（弹夹上限 10）</label>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      value={maxFiles}
                      onChange={(e) => setMaxFiles(Math.max(1, Math.min(50, Number(e.target.value) || 10)))}
                      className={INPUT_CLS}
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-ink-secondary mb-1">目标边界识别模式</label>
                    <select
                      value={splitScopeMode}
                      onChange={(e) => setSplitScopeMode(e.target.value as ScopeKindMode)}
                      className={SELECT_CLS}
                    >
                      <option value="auto">自动识别（域名/子域/IP/网段）</option>
                      <option value="subdomain">按精确子域</option>
                      <option value="root_domain">归并主域</option>
                    </select>
                  </div>
                  <label className="flex items-center gap-2 pt-5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={splitDedup}
                      onChange={(e) => setSplitDedup(e.target.checked)}
                    />
                    <span className="font-medium text-ink">过滤历史去重池目标</span>
                  </label>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2">
                  <button
                    type="button"
                    disabled={splitting || selectedSheetNames.length === 0}
                    onClick={() => void handleRunSplit(false)}
                    className={`px-4 py-2 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
                  >
                    <Scissors className="w-3.5 h-3.5" /> 仅切分生成下载包
                  </button>
                  <button
                    type="button"
                    disabled={splitting || selectedSheetNames.length === 0}
                    onClick={() => void handleRunSplit(true)}
                    className={`px-5 py-2 inline-flex items-center gap-2 text-sm ${BTN_PRIMARY}`}
                  >
                    {splitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                    一键切分并装填入「一键开火」 →
                  </button>
                </div>
              </div>
            )}

            {splitResult && splitResult.parts.length > 0 && (
              <div className="pt-4 border-t border-line space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold text-ink">
                    已生成 {splitResult.parts.length} 份清洁子弹（共 {splitResult.fresh_targets} 条新目标
                    {splitResult.skipped_duplicates > 0 ? `，已去重 ${splitResult.skipped_duplicates} 条` : ''}
                    {splitResult.truncated_targets > 0 ? `，超出上限保留后续 ${splitResult.truncated_targets} 条` : ''}）
                  </div>
                  <button
                    type="button"
                    onClick={() => onLoadBulletsToDispatch(splitResult.parts.map((p) => p.attachment))}
                    className={`px-3.5 py-1.5 inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
                  >
                    <span>带这些子弹去一键开火</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
                  {splitResult.parts.map((p) => (
                    <div
                      key={p.attachment.id}
                      className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-line bg-subtle/40"
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-ink truncate">{p.attachment.original_name}</div>
                        <div className="text-[11px] text-ink-muted">
                          {p.targets_count} 条目标 · {formatBytes(p.attachment.size_bytes)}
                        </div>
                      </div>
                      <a
                        href={withTokenQuery(`/api/attachments/${encodeURIComponent(p.attachment.id)}/download`)}
                        className={`px-2 py-1 inline-flex items-center gap-1 shrink-0 ${BTN_SECONDARY}`}
                      >
                        <Download className="w-3 h-3 text-emerald-500" /> 下载
                      </a>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
