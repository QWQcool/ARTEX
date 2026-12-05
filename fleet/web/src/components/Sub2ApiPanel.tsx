import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  KeyRound,
  Layers,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Send,
  Server,
} from 'lucide-react';
import { apiFetch } from '../api';
import { StatusBadge } from './StatusBadge';
import { BTN_ACCENT, BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS } from './ui';
import type {
  GatewayProtocol,
  JobRecord,
  LLMTemplatePublic,
  NodePublic,
  Sub2ApiConfigPublic,
  Sub2ApiDiscoveredModel,
  Sub2ApiOverview,
} from '../types';

interface Sub2ApiPanelProps {
  nodes: NodePublic[];
  onImported: () => Promise<void>;
  onSyncJobStarted: (job: JobRecord) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type InnerTab = 'models' | 'keys' | 'accounts';

interface ModelDraft {
  selected: boolean;
  name: string;
  format: 'anthropic' | 'openai' | 'openai-responses';
  base_url: string;
  priority: number;
  context_window_k: number;
}

function normalizeOriginFrontend(raw: string): string {
  const trimmed = (raw || '').trim().replace(/\/+$/, '');
  return trimmed.replace(/\/api\/v1$/i, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
}

function computeBaseUrl(origin: string, format: 'anthropic' | 'openai' | 'openai-responses'): string {
  const clean = normalizeOriginFrontend(origin);
  if (!clean) return '';
  return format === 'anthropic' ? clean : `${clean}/v1`;
}

function formatModeLabel(mode: Sub2ApiOverview['mode']): string {
  switch (mode) {
    case 'admin_key':
      return 'Admin API Key';
    case 'jwt_admin':
      return '管理员 JWT';
    case 'jwt_user':
      return '用户 JWT';
    case 'client_key':
      return 'Client API Key';
    default:
      return '未认证';
  }
}

export const Sub2ApiPanel: React.FC<Sub2ApiPanelProps> = ({
  nodes,
  onImported,
  onSyncJobStarted,
  notify,
}) => {
  const [config, setConfig] = useState<Sub2ApiConfigPublic | null>(null);
  const [overview, setOverview] = useState<Sub2ApiOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [configOpen, setConfigOpen] = useState(true);
  const [innerTab, setInnerTab] = useState<InnerTab>('models');

  // Config form state (secrets stay blank unless editing/replacing)
  const [gatewayTypeInput, setGatewayTypeInput] = useState<GatewayProtocol>('auto');
  const [userIdInput, setUserIdInput] = useState('');
  const [baseUrlInput, setBaseUrlInput] = useState('');
  const [emailInput, setEmailInput] = useState('');
  const [adminKeyInput, setAdminKeyInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [clientKeyInput, setClientKeyInput] = useState('');
  const [autoImportDefault, setAutoImportDefault] = useState(true);
  const [savingConfig, setSavingConfig] = useState(false);
  const [testing, setTesting] = useState(false);

  // Model discovery & import state
  const [selectedKeyId, setSelectedKeyId] = useState('');
  const [manualApiKey, setManualApiKey] = useState('');
  const [models, setModels] = useState<Sub2ApiDiscoveredModel[]>([]);
  const [probingModels, setProbingModels] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [manualModel, setManualModel] = useState('');
  const [defaultModel, setDefaultModel] = useState('');
  const [drafts, setDrafts] = useState<Record<string, ModelDraft>>({});
  const [syncNodeIds, setSyncNodeIds] = useState<string[]>([]);
  const [importing, setImporting] = useState(false);

  // Create key inline form
  const [newKeyName, setNewKeyName] = useState('');
  const [newKeyGroupId, setNewKeyGroupId] = useState('');
  const [creatingKey, setCreatingKey] = useState(false);

  const syncDraftsFromModels = useCallback(
    (list: Sub2ApiDiscoveredModel[], originHint: string, newApi: boolean) => {
      setModels(list);
      setDrafts((prev) => {
        const next: Record<string, ModelDraft> = Object.create(null);
        list.forEach((m, idx) => {
          const existing = prev[m.id];
          const format = newApi ? 'openai' : m.suggested_format;
          next[m.id] = existing && normalizeOriginFrontend(existing.base_url) === normalizeOriginFrontend(originHint)
            && (!newApi || existing.format === 'openai')
            ? existing
            : {
                selected: false,
                name: newApi ? `new-api/${m.id}` : m.suggested_name,
                format,
                base_url: computeBaseUrl(originHint, format),
                priority: 10 + idx,
                context_window_k: 200,
              };
        });
        return next;
      });
    },
    [],
  );

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{
        config: Sub2ApiConfigPublic;
        overview: Sub2ApiOverview | null;
      }>('/api/sub2api/overview');
      setConfig(res.config);
      setGatewayTypeInput(res.config.gateway_type || 'auto');
      setUserIdInput(res.config.user_id || '');
      setBaseUrlInput(res.config.base_url);
      setEmailInput(res.config.email);
      setOverview(res.overview);
      if (res.overview) {
        if (res.overview.connected) {
          setConfigOpen(false);
        }
        const keys = res.overview.api_keys || [];
        setSelectedKeyId((cur) => {
          if (cur && keys.some((k) => k.id === cur)) return cur;
          const usable =
            keys.find((k) => k.id === '__client__') ||
            keys.find((k) => k.has_key && k.status.toLowerCase() === 'active') ||
            keys.find((k) => k.has_key) ||
            keys[0];
          return usable?.id || '';
        });
        syncDraftsFromModels(res.overview.models || [], res.overview.base_url || res.config.base_url,
          res.config.gateway_type === 'new-api' || res.overview.gateway_type === 'new-api');
      } else {
        setConfigOpen(true);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [notify, syncDraftsFromModels]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const readyNodes = useMemo(
    () =>
      nodes.filter(
        (n) => n.status === 'running' || n.artex_initialized || n.has_artex_password || n.has_artex_jwt,
      ),
    [nodes],
  );

  const handleSaveConfig = async (
    overrides?: { clearAdminKey?: boolean; clearPassword?: boolean; clearClientKey?: boolean },
  ) => {
    setSavingConfig(true);
    try {
      const payload: Record<string, unknown> = {
        gateway_type: gatewayTypeInput,
        user_id: userIdInput.trim(),
        base_url: baseUrlInput.trim(),
        email: emailInput.trim(),
        enabled: true,
      };
      if (overrides?.clearAdminKey) payload.admin_api_key = '';
      else if (adminKeyInput.trim()) payload.admin_api_key = adminKeyInput.trim();

      if (overrides?.clearPassword) payload.password = '';
      else if (passwordInput) payload.password = passwordInput;

      if (overrides?.clearClientKey) payload.client_api_key = '';
      else if (clientKeyInput.trim()) payload.client_api_key = clientKeyInput.trim();

      payload.auto_import_default_llm = autoImportDefault;
      const res = await apiFetch<{
        config: Sub2ApiConfigPublic;
        auto_imported_template?: LLMTemplatePublic | null;
      }>('/api/sub2api/config', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setConfig(res.config);
      setAdminKeyInput('');
      setPasswordInput('');
      setClientKeyInput('');
      await onImported();
      if (res.auto_imported_template) {
        notify(
          'success',
          `配置已保存，并已自动导入默认模型「${res.auto_imported_template.name} (${res.auto_imported_template.model})」`,
        );
      } else {
        notify('success', '中转网关连接配置已保存');
      }
      await loadOverview();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleTestAndSync = async () => {
    setTesting(true);
    try {
      const payload: Record<string, unknown> = {
        gateway_type: gatewayTypeInput,
        user_id: userIdInput.trim(),
        base_url: baseUrlInput.trim(),
        email: emailInput.trim(),
        auto_import_default_llm: autoImportDefault,
      };
      if (adminKeyInput.trim()) payload.admin_api_key = adminKeyInput.trim();
      if (passwordInput) payload.password = passwordInput;
      if (clientKeyInput.trim()) payload.client_api_key = clientKeyInput.trim();

      const res = await apiFetch<{
        ok: boolean;
        overview: Sub2ApiOverview;
        auto_imported_template?: LLMTemplatePublic | null;
      }>('/api/sub2api/test', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setOverview(res.overview);
      syncDraftsFromModels(res.overview.models || [], res.overview.base_url,
        gatewayTypeInput === 'new-api' || res.overview.gateway_type === 'new-api');
      if (res.ok) {
        const gwName = res.overview.system_name || (res.overview.gateway_type === 'new-api' ? 'New API' : 'Sub2API');
        if (res.auto_imported_template) {
          await onImported();
        }
        notify(
          'success',
          `${gwName} 连通成功（模式: ${formatModeLabel(res.overview.mode)}）${
            res.auto_imported_template
              ? ` · 已自动设为默认 LLM「${res.auto_imported_template.name}」`
              : ''
          }`,
        );
      } else {
        notify('error', res.overview.error || '网关连通失败');
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const probeModels = async (overrideKeyId?: string) => {
    const keyId = overrideKeyId ?? selectedKeyId;
    const keyObj = overview?.api_keys.find((k) => k.id === keyId);
    setProbingModels(true);
    try {
      const res = await apiFetch<{ models: Sub2ApiDiscoveredModel[] }>('/api/sub2api/models', {
        method: 'POST',
        body: JSON.stringify({
          base_url: overview?.base_url || baseUrlInput.trim(),
          api_key_id: keyId || undefined,
          api_key: manualApiKey.trim() || undefined,
          platform: keyObj?.platform || undefined,
          group_name: keyObj?.group_name || undefined,
        }),
      });
      syncDraftsFromModels(res.models || [], overview?.base_url || baseUrlInput.trim(), isNewApiMode);
      notify('success', `已从 /v1/models 获取 ${(res.models || []).length} 个可用模型`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setProbingModels(false);
    }
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKeyName.trim()) return;
    setCreatingKey(true);
    try {
      const grp = overview?.groups.find((g) => String(g.id) === newKeyGroupId);
      const res = await apiFetch<{ key: { id: string; name: string } }>('/api/sub2api/keys', {
        method: 'POST',
        body: JSON.stringify({
          name: newKeyName.trim(),
          group_id: newKeyGroupId ? Number(newKeyGroupId) : null,
          group_name: grp?.name,
        }),
      });
      setNewKeyName('');
      notify('success', `已创建 API Key「${res.key.name}」`);
      await loadOverview();
      setSelectedKeyId(res.key.id);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingKey(false);
    }
  };

  const selectedModels = useMemo(
    () => models.filter((m) => drafts[m.id]?.selected),
    [models, drafts],
  );
  const activeDefault = selectedModels.some(model => model.id === defaultModel)
    ? defaultModel : selectedModels[0]?.id || '';

  const addPreset = () => {
    const id = manualModel.trim();
    if (!id) return;
    const base = computeBaseUrl(overview?.base_url || baseUrlInput, 'openai');
    const name = isNewApiMode ? `new-api/${id}` : `sub2api/${id}`;
    if (!models.some(model => model.id === id)) {
      setModels(prev => [...prev, {
        id, owned_by: '', suggested_format: 'openai', suggested_base_url: base, suggested_name: name,
      }]);
    }
    setDrafts(prev => ({
      ...prev,
      [id]: {
        name, format: 'openai', base_url: base, priority: 10, context_window_k: 200,
        ...(Object.hasOwn(prev, id) ? prev[id] : {}),
        selected: true,
      },
    }));
    setManualModel('');
    setModelSearch('');
  };

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.owned_by.toLowerCase().includes(q) ||
        (drafts[m.id]?.name || '').toLowerCase().includes(q),
    );
  }, [models, modelSearch, drafts]);

  const handleImport = async (syncToNodes: boolean) => {
    if (selectedModels.length === 0) {
      notify('error', '请至少勾选一个模型');
      return;
    }
    if (syncToNodes && syncNodeIds.length === 0) {
      notify('error', '请至少选择一台目标服务器');
      return;
    }
    const keyObj = overview?.api_keys.find((k) => k.id === selectedKeyId);
    if (!manualApiKey.trim() && !keyObj?.has_key && !config?.has_client_api_key) {
      notify('error', '当前未持有可用于节点调用的完整 API Key，请在上方填写 Client Key 或选择有完整 Key 的条目');
      return;
    }

    setImporting(true);
    try {
      const items = selectedModels.map((m) => {
        const d = drafts[m.id];
        return {
          model: m.id,
          name: d.name.trim() || m.suggested_name,
          format: d.format,
          base_url: d.base_url.trim() || computeBaseUrl(overview?.base_url || baseUrlInput, d.format),
          platform: keyObj?.platform || m.owned_by,
          group_name: keyObj?.group_name,
          api_key_id: selectedKeyId || undefined,
          api_key: manualApiKey.trim() || undefined,
          priority: d.priority,
          context_window_k: d.context_window_k,
          is_default: m.id === activeDefault,
        };
      });
      const res = await apiFetch<{
        imported: LLMTemplatePublic[];
        created_count: number;
        updated_count: number;
        job: JobRecord | null;
      }>('/api/sub2api/import-templates', {
        method: 'POST',
        body: JSON.stringify({
          items,
          sync_node_ids: syncToNodes ? syncNodeIds : [],
        }),
      });
      notify(
        'success',
        `已导入 ${res.imported.length} 套模型模板（新建 ${res.created_count} / 更新 ${res.updated_count}）${
          res.job ? `，并已向 ${res.job.total_nodes} 台服务器下发` : ''
        }`,
      );
      await onImported();
      if (res.job) {
        onSyncJobStarted(res.job);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  const activeAccountCount = overview?.accounts.filter((a) => a.status.toLowerCase() === 'active').length ?? 0;
  const errorAccountCount =
    overview?.accounts.filter((a) => a.status.toLowerCase() === 'error' || Boolean(a.error_message)).length ?? 0;
  const activeKeyCount = overview?.api_keys.filter((k) => k.status.toLowerCase() === 'active').length ?? 0;
  const selectedKeyObj = overview?.api_keys.find((k) => k.id === selectedKeyId);

  const isNewApiMode =
    gatewayTypeInput === 'new-api' ||
    (gatewayTypeInput === 'auto' && overview?.gateway_type === 'new-api');
  const detectedGwLabel =
    overview?.system_name || (overview?.gateway_type === 'new-api' ? 'New API' : 'Sub2API');

  return (
    <div className="space-y-5">
      {/* Connection Config Card */}
      <div className="bg-surface border border-line rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <Link2 className="w-4 h-4 text-brand-fg shrink-0" />
            <span className="font-semibold text-ink">中转网关连接配置（Sub2API / New API 双协议）</span>
            {overview?.connected ? (
              <span className="px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400 font-medium inline-flex items-center gap-1">
                <CheckCircle2 className="w-3 h-3" /> {detectedGwLabel} · {formatModeLabel(overview.mode)}
                {overview.version ? ` · v${overview.version.replace(/^v/i, '')}` : ''}
              </span>
            ) : config?.base_url ? (
              <span className="px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 text-amber-600 dark:text-amber-400">
                已配置待测试
              </span>
            ) : (
              <span className="text-ink-muted">自动兼容 Wei-Shaw/sub2api 与 QuantumNous/new-api · One API</span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={loading || !config?.base_url}
              onClick={() => void loadOverview()}
              className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> 刷新数据
            </button>
            <button
              type="button"
              onClick={() => setConfigOpen((v) => !v)}
              className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
            >
              {configOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              {configOpen ? '收起配置' : '修改配置'}
            </button>
          </div>
        </div>

        {configOpen && (
          <div className="p-4 space-y-4 text-xs">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              <div>
                <label className="block text-ink-muted mb-1">网关协议类型</label>
                <select
                  value={gatewayTypeInput}
                  onChange={(e) => setGatewayTypeInput(e.target.value as GatewayProtocol)}
                  className={SELECT_CLS}
                >
                  <option value="auto">自动识别 (Sub2API / New API)</option>
                  <option value="new-api">New API / One API</option>
                  <option value="sub2api">Sub2API (Wei-Shaw)</option>
                </select>
              </div>

              <div className="lg:col-span-2">
                <label className="block text-ink-muted mb-1">网关地址 *</label>
                <input
                  value={baseUrlInput}
                  onChange={(e) => setBaseUrlInput(e.target.value)}
                  placeholder="https://sub2api.example.com 或 http://127.0.0.1:3000"
                  className={`${INPUT_CLS} font-mono`}
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-ink-muted">
                    {isNewApiMode ? 'System Access Token (系统访问令牌)' : 'Admin API Key / Access Token'}
                  </label>
                  {config?.has_admin_api_key && (
                    <button
                      type="button"
                      onClick={() => void handleSaveConfig({ clearAdminKey: true })}
                      className="text-[11px] text-rose-500 hover:underline"
                    >
                      清除 ({config.admin_api_key_hint})
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  value={adminKeyInput}
                  onChange={(e) => setAdminKeyInput(e.target.value)}
                  placeholder={config?.has_admin_api_key ? '已保存（留空保持不变）' : isNewApiMode ? 'New API 系统访问令牌（可选）' : '管理员 Key（可选）'}
                  className={`${INPUT_CLS} font-mono`}
                />
              </div>

              <div>
                <label className="block text-ink-muted mb-1">
                  {isNewApiMode ? '用户名 (Username)' : '账户邮箱 / 用户名'}
                </label>
                <input
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder={isNewApiMode ? 'root 或普通用户名（可选）' : 'user@example.com（可选）'}
                  className={INPUT_CLS}
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-ink-muted">登录密码</label>
                  {config?.has_password && (
                    <button
                      type="button"
                      onClick={() => void handleSaveConfig({ clearPassword: true })}
                      className="text-[11px] text-rose-500 hover:underline"
                    >
                      清除已存密码
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder={config?.has_password ? '已加密保存（留空保持不变）' : '登录密码（可选）'}
                  className={INPUT_CLS}
                />
              </div>

              {gatewayTypeInput !== 'sub2api' && (
                <div>
                  <label className="block text-ink-muted mb-1">New-Api-User ID (Access Token 必填)</label>
                  <input
                    value={userIdInput}
                    onChange={(e) => setUserIdInput(e.target.value)}
                    placeholder="默认为 1（系统管理员 ID）"
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
              )}

              <div className={gatewayTypeInput !== 'sub2api' ? 'lg:col-span-2' : 'lg:col-span-3'}>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-ink-muted">默认 Client API Key (sk-...)</label>
                  {config?.has_client_api_key && (
                    <button
                      type="button"
                      onClick={() => void handleSaveConfig({ clearClientKey: true })}
                      className="text-[11px] text-rose-500 hover:underline"
                    >
                      清除 ({config.client_api_key_hint})
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  value={clientKeyInput}
                  onChange={(e) => setClientKeyInput(e.target.value)}
                  placeholder={config?.has_client_api_key ? '已加密保存（留空保持不变）' : '用于探测 /v1/models 与直接下发 ARTEX 节点'}
                  className={`${INPUT_CLS} font-mono`}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-line">
              <div className="space-y-1">
                <label className="inline-flex items-center gap-1.5 cursor-pointer text-ink-secondary">
                  <input
                    type="checkbox"
                    checked={autoImportDefault}
                    onChange={(e) => setAutoImportDefault(e.target.checked)}
                  />
                  <span>当前网关没有模板时，自动导入首个可用对话模型作为默认模型</span>
                </label>
                <div className="text-ink-muted">
                  导入至 ARTEX 时自动匹配端点规则：<code className="font-mono text-ink">anthropic</code> 不带{' '}
                  <code className="font-mono text-ink">/v1</code>，<code className="font-mono text-ink">openai</code> 自动补{' '}
                  <code className="font-mono text-ink">/v1</code>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={testing || !baseUrlInput.trim()}
                  onClick={() => void handleTestAndSync()}
                  className={`px-3.5 py-2 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
                >
                  {testing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                  测试并拉取数据
                </button>
                <button
                  type="button"
                  disabled={savingConfig}
                  onClick={() => void handleSaveConfig()}
                  className={`px-4 py-2 inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
                >
                  {savingConfig && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  保存配置
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Live Overview Metrics */}
      {overview && (
        <>
          {overview.warnings.length > 0 && (
            <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300 space-y-0.5">
              {overview.warnings.map((w, idx) => (
                <div key={idx}>{w}</div>
              ))}
            </div>
          )}

          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
            <div className="bg-surface border border-line rounded-xl p-3.5">
              <div className="text-xs text-ink-muted">账户余额 / 并发</div>
              <div className="text-lg font-bold text-ink mt-1 tabular-nums">
                {overview.profile ? `$${overview.profile.balance.toFixed(4)}` : '-'}
              </div>
              <div className="text-[11px] text-ink-muted mt-0.5">
                {overview.profile
                  ? `${overview.profile.email || overview.profile.username}${overview.profile.concurrency > 0 ? ` · 并发 ${overview.profile.concurrency}` : ` · ${overview.profile.role}`}`
                  : '仅 Admin/Client Key 模式'}
              </div>
            </div>

            <div className="bg-surface border border-line rounded-xl p-3.5">
              <div className="text-xs text-ink-muted">{detectedGwLabel} 分组</div>
              <div className="text-lg font-bold text-brand-fg mt-1 tabular-nums">{overview.groups.length}</div>
              <div className="text-[11px] text-ink-muted mt-0.5">可用调度分组</div>
            </div>

            <div className="bg-surface border border-line rounded-xl p-3.5">
              <div className="text-xs text-ink-muted">API Keys</div>
              <div className="text-lg font-bold text-ink mt-1 tabular-nums">{overview.api_keys.length}</div>
              <div className="text-[11px] text-ink-muted mt-0.5">活跃 {activeKeyCount} 个</div>
            </div>

            <div className="bg-surface border border-line rounded-xl p-3.5">
              <div className="text-xs text-ink-muted">上游账号池</div>
              <div className="text-lg font-bold text-emerald-500 mt-1 tabular-nums">
                {overview.accounts.length > 0 ? `${activeAccountCount}/${overview.accounts.length}` : '-'}
              </div>
              <div className="text-[11px] text-ink-muted mt-0.5">
                {errorAccountCount > 0 ? `异常 ${errorAccountCount} 个` : '正常调度中'}
              </div>
            </div>

            <div className="bg-surface border border-line rounded-xl p-3.5">
              <div className="text-xs text-ink-muted">累计请求 / 消耗</div>
              <div className="text-lg font-bold text-ink mt-1 tabular-nums">
                {overview.dashboard_stats
                  ? overview.dashboard_stats.total_requests.toLocaleString()
                  : models.length}
              </div>
              <div className="text-[11px] text-ink-muted mt-0.5">
                {overview.dashboard_stats
                  ? `今日 ${overview.dashboard_stats.today_requests} · $${overview.dashboard_stats.total_cost.toFixed(4)}`
                  : '已发现模型数'}
              </div>
            </div>
          </div>

          {/* Sub-Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-2 bg-surface border border-line rounded-xl p-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              {[
                { id: 'models' as InnerTab, label: '模型发现与一键导入', count: models.length, icon: Download },
                { id: 'keys' as InnerTab, label: 'API Keys 与分组', count: overview.api_keys.length, icon: KeyRound },
                { id: 'accounts' as InnerTab, label: '上游账号池与用量', count: overview.accounts.length, icon: Server },
              ].map((t) => {
                const Icon = t.icon;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setInnerTab(t.id)}
                    className={`px-3 py-1.5 rounded-lg font-medium inline-flex items-center gap-1.5 transition-colors ${
                      innerTab === t.id
                        ? 'bg-primary text-primary-ink'
                        : 'text-ink-secondary hover:bg-subtle hover:text-ink'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    <span>{t.label}</span>
                    <span
                      className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${
                        innerTab === t.id ? 'bg-white/20' : 'bg-subtle border border-line'
                      }`}
                    >
                      {t.count}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Inner Tab 1: Model Discovery & Import */}
          {innerTab === 'models' && (
            <div className="bg-surface border border-line rounded-xl p-4 space-y-4 text-xs">
              <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                <div className="md:col-span-4">
                  <label className="block text-ink-muted mb-1">选用网关 API Key（探测与下发凭据）</label>
                  <select
                    value={selectedKeyId}
                    onChange={(e) => setSelectedKeyId(e.target.value)}
                    className={SELECT_CLS}
                  >
                    <option value="">-- 使用下方手动 Key / 默认配置 --</option>
                    {overview.api_keys.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.name} ({k.key_hint || '无明文'})
                        {k.group_name ? ` · ${k.group_name}` : ''}
                        {!k.has_key ? ' [脱敏]' : ''}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-4">
                  <label className="block text-ink-muted mb-1">
                    明文 Key 覆盖（{selectedKeyObj?.has_key ? '已选 Key 含完整凭据，留空即可' : '可选覆盖/探测'}）
                  </label>
                  <input
                    type="password"
                    value={manualApiKey}
                    onChange={(e) => setManualApiKey(e.target.value)}
                    placeholder={selectedKeyObj?.has_key ? '使用所选 Key 内置完整凭据' : '粘贴 sk-... 明文 Key'}
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>

                <div className="md:col-span-4 flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      value={modelSearch}
                      onChange={(e) => setModelSearch(e.target.value)}
                      placeholder="过滤模型 ID..."
                      className={`${INPUT_CLS} pl-8`}
                    />
                  </div>
                  <button
                    type="button"
                    disabled={probingModels}
                    onClick={() => void probeModels()}
                    className={`px-3.5 py-2 shrink-0 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
                  >
                    {probingModels ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5" />
                    )}
                    探测 /v1/models
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  aria-label="手动添加预设模型 ID"
                  value={manualModel}
                  onChange={e => setManualModel(e.target.value)}
                  placeholder="手动填写预设模型 ID"
                  className={`${INPUT_CLS} max-w-xs`}
                />
                <button type="button" disabled={!manualModel.trim()} onClick={addPreset} className={`px-3 py-2 ${BTN_SECONDARY}`}>
                  添加并勾选
                </button>
                <label className="flex items-center gap-2 ml-auto">
                  默认激活模型
                  <select value={activeDefault} disabled={!selectedModels.length}
                    onChange={e => setDefaultModel(e.target.value)} className={`${SELECT_CLS} max-w-xs`}>
                    {!selectedModels.length && <option value="">先勾选模型</option>}
                    {selectedModels.map(model => <option key={model.id} value={model.id}>{model.id}</option>)}
                  </select>
                </label>
              </div>

              <div className="border border-line rounded-xl overflow-hidden">
                <div className="overflow-x-auto max-h-96 overflow-y-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-subtle text-ink-muted border-b border-line sticky top-0 z-10">
                      <tr>
                        <th className="p-2.5 w-10">
                          <input
                            type="checkbox"
                            checked={
                              filteredModels.length > 0 &&
                              filteredModels.every((m) => drafts[m.id]?.selected)
                            }
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setDrafts((prev) => {
                                const next = { ...prev };
                                for (const m of filteredModels) {
                                  if (next[m.id]) next[m.id] = { ...next[m.id], selected: checked };
                                }
                                return next;
                              });
                            }}
                          />
                        </th>
                        <th className="p-2.5 whitespace-nowrap">模型 ID</th>
                        <th className="p-2.5 whitespace-nowrap">导入模板名</th>
                        <th className="p-2.5 whitespace-nowrap">ARTEX Format</th>
                        <th className="p-2.5 whitespace-nowrap">ARTEX Base URL（自动规范）</th>
                        <th className="p-2.5 whitespace-nowrap w-20">优先级</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {filteredModels.map((m) => {
                        const d = drafts[m.id];
                        if (!d) return null;
                        return (
                          <tr key={m.id} className="hover:bg-subtle/50">
                            <td className="p-2.5">
                              <input
                                type="checkbox"
                                checked={d.selected}
                                onChange={(e) =>
                                  setDrafts((prev) => ({
                                    ...prev,
                                    [m.id]: { ...prev[m.id], selected: e.target.checked },
                                  }))
                                }
                              />
                            </td>
                            <td className="p-2.5 font-mono font-medium text-ink whitespace-nowrap">
                              {m.id}
                              {m.owned_by && (
                                <span className="ml-1.5 text-[10px] text-ink-muted font-sans">({m.owned_by})</span>
                              )}
                            </td>
                            <td className="p-2.5 min-w-[200px]">
                              <input
                                value={d.name}
                                onChange={(e) =>
                                  setDrafts((prev) => ({
                                    ...prev,
                                    [m.id]: { ...prev[m.id], name: e.target.value },
                                  }))
                                }
                                className={`${INPUT_CLS} h-7 text-xs font-mono`}
                              />
                            </td>
                            <td className="p-2.5 w-40">
                              <select
                                value={d.format}
                                disabled={isNewApiMode}
                                onChange={(e) => {
                                  const nextFmt = e.target.value as ModelDraft['format'];
                                  const nextBase = computeBaseUrl(overview.base_url || baseUrlInput, nextFmt);
                                  setDrafts((prev) => ({
                                    ...prev,
                                    [m.id]: { ...prev[m.id], format: nextFmt, base_url: nextBase },
                                  }));
                                }}
                                className={`${SELECT_CLS} h-7 text-xs px-2`}
                              >
                                <option value="anthropic">anthropic</option>
                                <option value="openai">openai</option>
                                <option value="openai-responses">openai-responses</option>
                              </select>
                            </td>
                            <td className="p-2.5 min-w-[240px]">
                              <input
                                value={d.base_url}
                                readOnly={isNewApiMode}
                                onChange={(e) =>
                                  setDrafts((prev) => ({
                                    ...prev,
                                    [m.id]: { ...prev[m.id], base_url: e.target.value },
                                  }))
                                }
                                className={`${INPUT_CLS} h-7 text-xs font-mono`}
                              />
                            </td>
                            <td className="p-2.5">
                              <input
                                type="number"
                                value={d.priority}
                                onChange={(e) =>
                                  setDrafts((prev) => ({
                                    ...prev,
                                    [m.id]: { ...prev[m.id], priority: Number(e.target.value) },
                                  }))
                                }
                                className={`${INPUT_CLS} h-7 text-xs w-16`}
                              />
                            </td>
                          </tr>
                        );
                      })}
                      {filteredModels.length === 0 && (
                        <tr>
                          <td colSpan={6} className="p-10 text-center text-ink-muted">
                            暂未发现模型，请先选择可用 API Key 并点击「探测 /v1/models」。
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Target node picker + Import / Import & Sync buttons */}
              <div className="pt-2 border-t border-line flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-ink-muted">顺便同步至节点 ({syncNodeIds.length}/{nodes.length}):</span>
                  <button
                    type="button"
                    onClick={() => setSyncNodeIds(readyNodes.map((n) => n.id))}
                    className="text-brand-fg hover:underline"
                  >
                    全选就绪
                  </button>
                  <button
                    type="button"
                    onClick={() => setSyncNodeIds([])}
                    className="text-ink-muted hover:text-ink"
                  >
                    清空
                  </button>
                  {nodes.map((n) => {
                    const active = syncNodeIds.includes(n.id);
                    return (
                      <button
                        key={n.id}
                        type="button"
                        onClick={() =>
                          setSyncNodeIds((prev) =>
                            prev.includes(n.id) ? prev.filter((x) => x !== n.id) : [...prev, n.id],
                          )
                        }
                        className={`px-2 py-0.5 rounded border inline-flex items-center gap-1.5 transition-colors ${
                          active
                            ? 'bg-primary text-primary-ink border-primary'
                            : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                        }`}
                      >
                        <span>{n.name}</span>
                        <StatusBadge status={n.status} />
                      </button>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={importing || selectedModels.length === 0}
                    onClick={() => void handleImport(false)}
                    className={`px-3.5 py-2 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
                  >
                    <Download className="w-3.5 h-3.5" /> 导入到总控模板库 ({selectedModels.length})
                  </button>
                  <button
                    type="button"
                    disabled={importing || selectedModels.length === 0 || syncNodeIds.length === 0}
                    onClick={() => void handleImport(true)}
                    className={`px-4 py-2 inline-flex items-center gap-1.5 ${BTN_ACCENT}`}
                  >
                    {importing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                    导入并下发节点 ({syncNodeIds.length})
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Inner Tab 2: API Keys & Groups */}
          {innerTab === 'keys' && (
            <div className="space-y-4 text-xs">
              {((config?.has_password && config?.email) ||
                (overview.gateway_type === 'new-api' && config?.has_admin_api_key)) && (
                <form
                  onSubmit={handleCreateKey}
                  className="bg-surface border border-line rounded-xl p-3.5 flex flex-wrap items-center gap-3"
                >
                  <span className="font-semibold text-ink inline-flex items-center gap-1.5">
                    <Plus className="w-3.5 h-3.5 text-brand-fg" /> 在 {detectedGwLabel} 新建 Key
                  </span>
                  <input
                    required
                    value={newKeyName}
                    onChange={(e) => setNewKeyName(e.target.value)}
                    placeholder="Key 名称，例如 artex-cluster"
                    className={`${INPUT_CLS} w-56 h-8`}
                  />
                  <select
                    value={newKeyGroupId}
                    onChange={(e) => setNewKeyGroupId(e.target.value)}
                    className={`${SELECT_CLS} w-48 h-8 px-2`}
                  >
                    <option value="">默认分组</option>
                    {overview.groups.map((g) => (
                      <option key={g.id} value={String(g.id)}>
                        {g.name} ({g.platform || 'all'})
                      </option>
                    ))}
                  </select>
                  <button
                    type="submit"
                    disabled={creatingKey}
                    className={`px-3.5 h-8 inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
                  >
                    {creatingKey && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    创建 Key
                  </button>
                </form>
              )}

              <div className="bg-surface border border-line rounded-xl overflow-hidden">
                <div className="px-4 py-2.5 border-b border-line font-semibold text-ink">
                  API Keys ({overview.api_keys.length})
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-subtle text-ink-muted border-b border-line">
                      <tr>
                        <th className="p-2.5 whitespace-nowrap">名称</th>
                        <th className="p-2.5 whitespace-nowrap">Key 提示</th>
                        <th className="p-2.5 whitespace-nowrap">分组 / 平台</th>
                        <th className="p-2.5 whitespace-nowrap">已用 / 总额度 ($)</th>
                        <th className="p-2.5 whitespace-nowrap">并发</th>
                        <th className="p-2.5 whitespace-nowrap">状态</th>
                        <th className="p-2.5 text-right whitespace-nowrap">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {overview.api_keys.map((k) => (
                        <tr key={k.id} className="hover:bg-subtle/50">
                          <td className="p-2.5 font-medium text-ink whitespace-nowrap">{k.name}</td>
                          <td className="p-2.5 font-mono text-ink-secondary whitespace-nowrap">
                            {k.key_hint || '-'}
                            {k.has_key && (
                              <span className="ml-1.5 px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 text-[10px]">
                                可直接下发
                              </span>
                            )}
                          </td>
                          <td className="p-2.5 whitespace-nowrap text-ink-secondary">
                            {k.group_name || '-'} {k.platform ? `(${k.platform})` : ''}
                          </td>
                          <td className="p-2.5 font-mono tabular-nums text-ink-secondary whitespace-nowrap">
                            ${k.quota_used.toFixed(4)} / {k.quota > 0 ? `$${k.quota.toFixed(2)}` : '不限'}
                          </td>
                          <td className="p-2.5 tabular-nums text-ink-secondary">{k.current_concurrency}</td>
                          <td className="p-2.5 whitespace-nowrap">
                            <StatusBadge
                              status={k.status.toLowerCase() === 'active' ? 'running' : 'stopped'}
                              label={k.status}
                            />
                          </td>
                          <td className="p-2.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedKeyId(k.id);
                                setInnerTab('models');
                                void probeModels(k.id);
                              }}
                              className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                            >
                              探测可用模型
                            </button>
                          </td>
                        </tr>
                      ))}
                      {overview.api_keys.length === 0 && (
                        <tr>
                          <td colSpan={7} className="p-8 text-center text-ink-muted">
                            未获取到 API Keys。
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="bg-surface border border-line rounded-xl overflow-hidden">
                <div className="px-4 py-2.5 border-b border-line font-semibold text-ink flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-brand-fg" /> 分组列表 ({overview.groups.length})
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-subtle text-ink-muted border-b border-line">
                      <tr>
                        <th className="p-2.5 whitespace-nowrap">ID</th>
                        <th className="p-2.5 whitespace-nowrap">分组名</th>
                        <th className="p-2.5 whitespace-nowrap">平台</th>
                        <th className="p-2.5 whitespace-nowrap">倍率</th>
                        <th className="p-2.5 whitespace-nowrap">订阅模式</th>
                        <th className="p-2.5 whitespace-nowrap">日 / 周 / 月限额 ($)</th>
                        <th className="p-2.5 whitespace-nowrap">状态</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {overview.groups.map((g) => (
                        <tr key={g.id} className="hover:bg-subtle/50">
                          <td className="p-2.5 font-mono text-ink-muted">#{g.id}</td>
                          <td className="p-2.5 font-medium text-ink whitespace-nowrap">
                            {g.name}
                            {g.description && (
                              <span className="ml-2 text-ink-muted font-normal">{g.description}</span>
                            )}
                          </td>
                          <td className="p-2.5 font-mono text-ink-secondary">{g.platform || 'all'}</td>
                          <td className="p-2.5 tabular-nums text-ink-secondary">{g.rate_multiplier}x</td>
                          <td className="p-2.5 text-ink-secondary">{g.subscription_type || 'standard'}</td>
                          <td className="p-2.5 font-mono tabular-nums text-ink-muted whitespace-nowrap">
                            {g.daily_limit_usd ?? '-'} / {g.weekly_limit_usd ?? '-'} / {g.monthly_limit_usd ?? '-'}
                          </td>
                          <td className="p-2.5 whitespace-nowrap">
                            <StatusBadge
                              status={g.status.toLowerCase() === 'active' ? 'running' : 'stopped'}
                              label={g.status}
                            />
                          </td>
                        </tr>
                      ))}
                      {overview.groups.length === 0 && (
                        <tr>
                          <td colSpan={7} className="p-8 text-center text-ink-muted">
                            暂无分组数据。
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* Inner Tab 3: Upstream Accounts Pool & Usage */}
          {innerTab === 'accounts' && (
            <div className="space-y-4 text-xs">
              <div className="bg-surface border border-line rounded-xl overflow-hidden">
                <div className="px-4 py-2.5 border-b border-line font-semibold text-ink">
                  上游账号池 ({overview.accounts.length})
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-subtle text-ink-muted border-b border-line">
                      <tr>
                        <th className="p-2.5 whitespace-nowrap">ID</th>
                        <th className="p-2.5 whitespace-nowrap">账号名</th>
                        <th className="p-2.5 whitespace-nowrap">平台 / 类型</th>
                        <th className="p-2.5 whitespace-nowrap">并发 / 优先级</th>
                        <th className="p-2.5 whitespace-nowrap">状态</th>
                        <th className="p-2.5 whitespace-nowrap">异常信息</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {overview.accounts.map((a) => (
                        <tr key={a.id} className="hover:bg-subtle/50">
                          <td className="p-2.5 font-mono text-ink-muted">#{a.id}</td>
                          <td className="p-2.5 font-medium text-ink whitespace-nowrap">{a.name}</td>
                          <td className="p-2.5 font-mono text-ink-secondary whitespace-nowrap">
                            {a.platform} · {a.type}
                          </td>
                          <td className="p-2.5 tabular-nums text-ink-secondary whitespace-nowrap">
                            C{a.concurrency} · P{a.priority} · {a.rate_multiplier}x
                          </td>
                          <td className="p-2.5 whitespace-nowrap">
                            <StatusBadge
                              status={
                                a.status.toLowerCase() === 'active'
                                  ? 'running'
                                  : a.error_message
                                    ? 'error'
                                    : 'stopped'
                              }
                              label={a.status}
                            />
                          </td>
                          <td className="p-2.5 text-rose-500 max-w-md truncate">{a.error_message || '-'}</td>
                        </tr>
                      ))}
                      {overview.accounts.length === 0 && (
                        <tr>
                          <td colSpan={6} className="p-8 text-center text-ink-muted">
                            未获取到上游账号列表（需要 Admin Key 或管理员账号权限）。
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="bg-surface border border-line rounded-xl overflow-hidden">
                <div className="px-4 py-2.5 border-b border-line font-semibold text-ink">
                  Sub2API 模型用量分布 ({overview.model_stats.length})
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-subtle text-ink-muted border-b border-line">
                      <tr>
                        <th className="p-2.5 whitespace-nowrap">模型</th>
                        <th className="p-2.5 whitespace-nowrap">请求数</th>
                        <th className="p-2.5 whitespace-nowrap">Input Tokens</th>
                        <th className="p-2.5 whitespace-nowrap">Output Tokens</th>
                        <th className="p-2.5 whitespace-nowrap">Total Tokens</th>
                        <th className="p-2.5 whitespace-nowrap">消耗 ($)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {overview.model_stats.map((ms) => (
                        <tr key={ms.model} className="hover:bg-subtle/50">
                          <td className="p-2.5 font-mono font-medium text-ink whitespace-nowrap">{ms.model}</td>
                          <td className="p-2.5 tabular-nums text-ink-secondary">{ms.requests.toLocaleString()}</td>
                          <td className="p-2.5 tabular-nums text-ink-secondary">{ms.input_tokens.toLocaleString()}</td>
                          <td className="p-2.5 tabular-nums text-ink-secondary">{ms.output_tokens.toLocaleString()}</td>
                          <td className="p-2.5 tabular-nums text-ink-secondary">{ms.total_tokens.toLocaleString()}</td>
                          <td className="p-2.5 font-mono tabular-nums text-emerald-500">${ms.cost.toFixed(4)}</td>
                        </tr>
                      ))}
                      {overview.model_stats.length === 0 && (
                        <tr>
                          <td colSpan={6} className="p-8 text-center text-ink-muted">
                            暂无模型用量统计记录。
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};
