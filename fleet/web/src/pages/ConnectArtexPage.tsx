import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  FileText,
  GitBranch,
  Globe,
  Link2,
  Loader2,
  Package,
  RefreshCw,
  Terminal,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../api';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from '../components/ui';
import type {
  AuthType,
  DeployMode,
  DirectProbeResult,
  FleetSettings,
  NavTab,
  NodePublic,
} from '../types';

interface ConnectArtexPageProps {
  nodes: NodePublic[];
  onRefresh: () => Promise<void>;
  onNavigate: (tab: NavTab) => void;
  onEnterNodePanel: (node: NodePublic) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type ConnectTab = 'existing' | 'source';
type ExistingMode = 'direct' | 'tunnel';

export const ConnectArtexPage: React.FC<ConnectArtexPageProps> = ({
  nodes,
  onRefresh,
  onNavigate,
  onEnterNodePanel,
  notify,
}) => {
  const [tab, setTab] = useState<ConnectTab>('existing');
  const [existingMode, setExistingMode] = useState<ExistingMode>('direct');

  // Mode A1: Direct URL (zero SSH)
  const [directName, setDirectName] = useState('');
  const [directUrl, setDirectUrl] = useState('');
  const [directPassword, setDirectPassword] = useState('');
  const [directTags, setDirectTags] = useState('');
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<DirectProbeResult | null>(null);
  const [connectingDirect, setConnectingDirect] = useState(false);

  // Mode A2: SSH Tunnel Adoption
  const [sshName, setSshName] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [sshPort, setSshPort] = useState(22);
  const [sshUser, setSshUser] = useState('root');
  const [sshAuthType, setSshAuthType] = useState<AuthType>('password');
  const [sshPassword, setSshPassword] = useState('');
  const [sshPrivateKey, setSshPrivateKey] = useState('');
  const [sshPassphrase, setSshPassphrase] = useState('');
  const [deployDir, setDeployDir] = useState('/opt/artex');
  const [artexPort, setArtexPort] = useState(8787);
  const [sshArtexPassword, setSshArtexPassword] = useState('');
  const [sshTags, setSshTags] = useState('');
  const [connectingSsh, setConnectingSsh] = useState(false);

  // Mode B: Custom ARTEX Release Source
  const [loadingSource, setLoadingSource] = useState(true);
  const [savingSource, setSavingSource] = useState(false);
  const [customMode, setCustomMode] = useState<DeployMode>('image');
  const [customImagePrefix, setCustomImagePrefix] = useState('');
  const [customImageTag, setCustomImageTag] = useState('');
  const [customRegistryUser, setCustomRegistryUser] = useState('');
  const [customRegistryPassword, setCustomRegistryPassword] = useState('');
  const [hasSavedRegPassword, setHasSavedRegPassword] = useState(false);
  const [customGitRepo, setCustomGitRepo] = useState('');
  const [customGitBranch, setCustomGitBranch] = useState('');
  const [customGitToken, setCustomGitToken] = useState('');
  const [hasSavedGitToken, setHasSavedGitToken] = useState(false);
  const [probingNodeId, setProbingNodeId] = useState('');

  useEffect(() => {
    let active = true;
    setLoadingSource(true);
    apiFetch<{ settings: FleetSettings }>('/api/settings/fleet')
      .then((res) => {
        if (!active) return;
        const s = res.settings;
        setCustomMode(s.custom_deploy_mode === 'source' ? 'source' : 'image');
        setCustomImagePrefix(s.custom_image_prefix || '');
        setCustomImageTag(s.custom_image_tag || '');
        setCustomRegistryUser(s.custom_registry_user || '');
        setHasSavedRegPassword(Boolean(s.has_custom_registry_password));
        setCustomGitRepo(s.custom_git_repo || '');
        setCustomGitBranch(s.custom_git_branch || '');
        setHasSavedGitToken(Boolean(s.has_custom_git_token));
      })
      .catch(() => {
        // ignore pre-auth or transient fetch failure
      })
      .finally(() => {
        if (active) setLoadingSource(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const parseTags = (raw: string) =>
    raw
      .split(/[,\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);

  const handleProbeDirect = async (): Promise<DirectProbeResult | null> => {
    if (!directUrl.trim()) {
      notify('error', '请输入完整 ARTEX URL');
      return null;
    }
    setProbing(true);
    setProbeResult(null);
    try {
      const res = await apiFetch<{ probe: DirectProbeResult }>('/api/nodes/probe-url', {
        method: 'POST',
        body: JSON.stringify({
          artex_url: directUrl.trim(),
          artex_password: directPassword,
        }),
      });
      setProbeResult(res.probe);
      if (res.probe.ok) {
        notify(
          'success',
          `连通正常 · ${res.probe.normalized_url}${res.probe.version ? ` (${res.probe.version})` : ''}`,
        );
      } else {
        notify('error', res.probe.error || 'ARTEX URL 不可达');
      }
      return res.probe;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      notify('error', msg);
      return null;
    } finally {
      setProbing(false);
    }
  };

  const handleConnectDirect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!directUrl.trim()) {
      notify('error', '请输入 ARTEX URL');
      return;
    }
    setConnectingDirect(true);
    try {
      const probeRes = await apiFetch<{ probe: DirectProbeResult }>('/api/nodes/probe-url', {
        method: 'POST',
        body: JSON.stringify({
          artex_url: directUrl.trim(),
          artex_password: directPassword,
        }),
      });
      setProbeResult(probeRes.probe);
      if (!probeRes.probe.ok) {
        notify('error', probeRes.probe.error || '连通性测试失败，未添加节点');
        return;
      }

      const created = await apiFetch<{ node: NodePublic }>('/api/nodes', {
        method: 'POST',
        body: JSON.stringify({
          name: directName.trim() || probeRes.probe.host,
          host: probeRes.probe.host,
          artex_port: probeRes.probe.port,
          artex_url: probeRes.probe.normalized_url,
          access_mode: 'direct',
          tags: parseTags(directTags),
          artex_password: directPassword || undefined,
        }),
      });

      await apiFetch(`/api/nodes/${created.node.id}/preflight`, { method: 'POST' }).catch(() => undefined);
      await apiFetch('/api/jobs/sync-cluster', {
        method: 'POST',
        body: JSON.stringify({ node_ids: [created.node.id] }),
      }).catch(() => undefined);

      setDirectName('');
      setDirectUrl('');
      setDirectPassword('');
      setDirectTags('');
      notify('success', `已接入直连 ARTEX 实例: ${created.node.name}`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setConnectingDirect(false);
    }
  };

  const handleConnectSsh = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sshHost.trim()) {
      notify('error', '请输入服务器地址');
      return;
    }
    setConnectingSsh(true);
    try {
      const created = await apiFetch<{ node: NodePublic }>('/api/nodes', {
        method: 'POST',
        body: JSON.stringify({
          name: sshName.trim() || sshHost.trim(),
          host: sshHost.trim(),
          ssh_port: Number(sshPort) || 22,
          ssh_user: sshUser.trim() || 'root',
          auth_type: sshAuthType,
          ssh_password: sshAuthType === 'password' ? sshPassword : undefined,
          ssh_private_key: sshAuthType === 'key' ? sshPrivateKey : undefined,
          ssh_passphrase: sshAuthType === 'key' ? sshPassphrase : undefined,
          deploy_dir: deployDir.trim() || '/opt/artex',
          artex_port: Number(artexPort) || 8787,
          access_mode: 'tunnel',
          artex_password: sshArtexPassword || undefined,
          tags: parseTags(sshTags),
        }),
      });

      await apiFetch(`/api/nodes/${created.node.id}/preflight`, { method: 'POST' }).catch(() => undefined);
      await apiFetch('/api/jobs/sync-cluster', {
        method: 'POST',
        body: JSON.stringify({ node_ids: [created.node.id] }),
      }).catch(() => undefined);

      setSshName('');
      setSshHost('');
      setSshPassword('');
      setSshPrivateKey('');
      setSshPassphrase('');
      setSshArtexPassword('');
      setSshTags('');
      notify('success', `已接入 SSH 节点并触发探测: ${created.node.name}`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setConnectingSsh(false);
    }
  };

  const handleProbeExistingNode = async (node: NodePublic) => {
    setProbingNodeId(node.id);
    try {
      await apiFetch(`/api/nodes/${node.id}/preflight`, { method: 'POST' });
      notify('success', `${node.name} 状态探测完成`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setProbingNodeId('');
    }
  };

  const saveCustomSource = async (goDeploy = false, overrides?: { clearRegPw?: boolean; clearGitTok?: boolean }) => {
    setSavingSource(true);
    try {
      const payload: Record<string, unknown> = {
        custom_deploy_mode: customMode,
        custom_image_prefix: customImagePrefix.trim(),
        custom_image_tag: customImageTag.trim(),
        custom_registry_user: customRegistryUser.trim(),
        custom_git_repo: customGitRepo.trim(),
        custom_git_branch: customGitBranch.trim(),
      };
      if (overrides?.clearRegPw) {
        payload.custom_registry_password = '';
      } else if (customRegistryPassword.trim()) {
        payload.custom_registry_password = customRegistryPassword.trim();
      }
      if (overrides?.clearGitTok) {
        payload.custom_git_token = '';
      } else if (customGitToken.trim()) {
        payload.custom_git_token = customGitToken.trim();
      }

      const res = await apiFetch<{ settings: FleetSettings }>('/api/settings/fleet', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setHasSavedRegPassword(Boolean(res.settings.has_custom_registry_password));
      setHasSavedGitToken(Boolean(res.settings.has_custom_git_token));
      setCustomRegistryPassword('');
      setCustomGitToken('');
      notify('success', '自定义 ARTEX 发行源已保存');
      await onRefresh();
      if (goDeploy) onNavigate('deploy');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSource(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <h2 className="text-base font-semibold text-ink">加载我的 ARTEX</h2>
        <div className="inline-flex rounded-lg bg-surface border border-line p-1 text-xs">
          <button
            type="button"
            onClick={() => setTab('existing')}
            className={`px-3.5 py-1.5 rounded-md font-medium flex items-center gap-1.5 transition-colors ${
              tab === 'existing' ? 'bg-primary text-primary-ink' : 'text-ink-muted hover:text-ink'
            }`}
          >
            <Link2 className="w-3.5 h-3.5" /> 接入已有 ARTEX
          </button>
          <button
            type="button"
            onClick={() => setTab('source')}
            className={`px-3.5 py-1.5 rounded-md font-medium flex items-center gap-1.5 transition-colors ${
              tab === 'source' ? 'bg-primary text-primary-ink' : 'text-ink-muted hover:text-ink'
            }`}
          >
            <Package className="w-3.5 h-3.5" /> 自定义 ARTEX 发行源
          </button>
        </div>
      </div>

      {tab === 'existing' ? (
        <div className="space-y-5">
          <div className="bg-surface border border-line rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="inline-flex rounded-lg bg-subtle border border-line p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setExistingMode('direct')}
                  className={`px-3 py-1.5 rounded-md font-medium flex items-center gap-1.5 transition-colors ${
                    existingMode === 'direct' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  <Globe className="w-3.5 h-3.5" /> URL 直连（免 SSH）
                </button>
                <button
                  type="button"
                  onClick={() => setExistingMode('tunnel')}
                  className={`px-3 py-1.5 rounded-md font-medium flex items-center gap-1.5 transition-colors ${
                    existingMode === 'tunnel' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  <Terminal className="w-3.5 h-3.5" /> SSH 隧道纳管
                </button>
              </div>
              <span className="text-xs text-ink-muted">
                {existingMode === 'direct'
                  ? '适用于已暴露 HTTP/HTTPS 的 ARTEX WebUI'
                  : '适用于仅监听 127.0.0.1 的内网/宿主机 ARTEX'}
              </span>
            </div>

            {existingMode === 'direct' ? (
              <form onSubmit={handleConnectDirect} className="space-y-4 text-xs">
                <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                  <div>
                    <label className="block text-ink-muted mb-1">节点名称</label>
                    <input
                      value={directName}
                      onChange={(e) => setDirectName(e.target.value)}
                      placeholder="my-artex-01"
                      className={INPUT_CLS}
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label className="block text-ink-muted mb-1">ARTEX WebUI URL *</label>
                    <input
                      required
                      value={directUrl}
                      onChange={(e) => {
                        setDirectUrl(e.target.value);
                        setProbeResult(null);
                      }}
                      placeholder="http://1.2.3.4:8787 或 https://artex.example.com"
                      className={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                  <div>
                    <label className="block text-ink-muted mb-1">管理员密码</label>
                    <input
                      type="password"
                      value={directPassword}
                      onChange={(e) => {
                        setDirectPassword(e.target.value);
                        setProbeResult(null);
                      }}
                      placeholder="ARTEX 登录密码"
                      className={INPUT_CLS}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="w-full sm:w-64">
                    <input
                      value={directTags}
                      onChange={(e) => setDirectTags(e.target.value)}
                      placeholder="标签，如: custom, direct"
                      className={`${INPUT_CLS} text-xs`}
                    />
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={probing || connectingDirect}
                      onClick={() => void handleProbeDirect()}
                      className={`px-3.5 py-2 flex items-center gap-1.5 ${BTN_SECONDARY}`}
                    >
                      {probing ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="w-3.5 h-3.5" />
                      )}
                      连通测试
                    </button>
                    <button
                      type="submit"
                      disabled={probing || connectingDirect}
                      className={`px-4 py-2 flex items-center gap-1.5 ${BTN_PRIMARY}`}
                    >
                      {connectingDirect && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      接入集群
                    </button>
                  </div>
                </div>

                {probeResult && (
                  <div
                    className={`rounded-lg border px-3 py-2 flex flex-wrap items-center gap-3 text-xs ${
                      probeResult.ok
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                        : 'bg-rose-500/10 border-rose-500/30 text-rose-700 dark:text-rose-300'
                    }`}
                  >
                    {probeResult.ok ? (
                      <>
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span className="font-mono">{probeResult.normalized_url}</span>
                        <span>版本: {probeResult.version || '-'}</span>
                        <span>登录校验: {probeResult.auth_ok ? '通过' : '未验证密码'}</span>
                        {probeResult.auth_ok && <span>任务数: {probeResult.tasks_count}</span>}
                      </>
                    ) : (
                      <>
                        <XCircle className="w-4 h-4 shrink-0" />
                        <span>{probeResult.error}</span>
                      </>
                    )}
                  </div>
                )}
              </form>
            ) : (
              <form onSubmit={handleConnectSsh} className="space-y-4 text-xs">
                <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                  <div>
                    <label className="block text-ink-muted mb-1">节点名称</label>
                    <input
                      value={sshName}
                      onChange={(e) => setSshName(e.target.value)}
                      placeholder="edge-01"
                      className={INPUT_CLS}
                    />
                  </div>
                  <div>
                    <label className="block text-ink-muted mb-1">主机 IP / 域名 *</label>
                    <input
                      required
                      value={sshHost}
                      onChange={(e) => setSshHost(e.target.value)}
                      placeholder="192.168.1.10"
                      className={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                  <div>
                    <label className="block text-ink-muted mb-1">SSH 端口 / 用户</label>
                    <div className="flex gap-2">
                      <input
                        type="number"
                        value={sshPort}
                        onChange={(e) => setSshPort(Number(e.target.value))}
                        className={`${INPUT_CLS} w-20`}
                      />
                      <input
                        value={sshUser}
                        onChange={(e) => setSshUser(e.target.value)}
                        className={INPUT_CLS}
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-ink-muted mb-1">认证方式</label>
                    <select
                      value={sshAuthType}
                      onChange={(e) => setSshAuthType(e.target.value as AuthType)}
                      className={SELECT_CLS}
                    >
                      <option value="password">SSH 密码</option>
                      <option value="key">SSH 私钥</option>
                    </select>
                  </div>
                </div>

                {sshAuthType === 'password' ? (
                  <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                    <div>
                      <label className="block text-ink-muted mb-1">SSH 密码</label>
                      <input
                        type="password"
                        value={sshPassword}
                        onChange={(e) => setSshPassword(e.target.value)}
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className="block text-ink-muted mb-1">ARTEX 目录</label>
                      <input
                        value={deployDir}
                        onChange={(e) => setDeployDir(e.target.value)}
                        className={`${INPUT_CLS} font-mono`}
                      />
                    </div>
                    <div>
                      <label className="block text-ink-muted mb-1">ARTEX 端口</label>
                      <input
                        type="number"
                        value={artexPort}
                        onChange={(e) => setArtexPort(Number(e.target.value))}
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className="block text-ink-muted mb-1">ARTEX 管理员密码</label>
                      <input
                        type="password"
                        value={sshArtexPassword}
                        onChange={(e) => setSshArtexPassword(e.target.value)}
                        className={INPUT_CLS}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <textarea
                      rows={3}
                      value={sshPrivateKey}
                      onChange={(e) => setSshPrivateKey(e.target.value)}
                      placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                      className={`${TEXTAREA_CLS} font-mono text-xs`}
                    />
                    <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                      <input
                        type="password"
                        value={sshPassphrase}
                        onChange={(e) => setSshPassphrase(e.target.value)}
                        placeholder="私钥口令（无则留空）"
                        className={INPUT_CLS}
                      />
                      <input
                        value={deployDir}
                        onChange={(e) => setDeployDir(e.target.value)}
                        placeholder="/opt/artex"
                        className={`${INPUT_CLS} font-mono`}
                      />
                      <input
                        type="number"
                        value={artexPort}
                        onChange={(e) => setArtexPort(Number(e.target.value))}
                        className={INPUT_CLS}
                      />
                      <input
                        type="password"
                        value={sshArtexPassword}
                        onChange={(e) => setSshArtexPassword(e.target.value)}
                        placeholder="ARTEX 管理员密码"
                        className={INPUT_CLS}
                      />
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <input
                    value={sshTags}
                    onChange={(e) => setSshTags(e.target.value)}
                    placeholder="标签，如: prod, hk"
                    className={`${INPUT_CLS} w-full sm:w-64 text-xs`}
                  />
                  <button
                    type="submit"
                    disabled={connectingSsh}
                    className={`px-4 py-2 flex items-center gap-1.5 ${BTN_PRIMARY}`}
                  >
                    {connectingSsh && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    接入并探测
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* Connected Instances Overview */}
          <div className="bg-surface border border-line rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-line flex items-center justify-between">
              <span className="text-sm font-semibold text-ink">已接入 ARTEX 实例 ({nodes.length})</span>
              <button
                type="button"
                onClick={() => onNavigate('nodes')}
                className="text-xs text-brand-fg hover:underline"
              >
                全部节点配置 →
              </button>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-line text-ink-muted">
                    <th className="py-2.5 px-4 whitespace-nowrap">实例名称</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">方式</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">地址 / URL</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">版本</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">状态</th>
                    <th className="py-2.5 px-4 text-right whitespace-nowrap">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {nodes.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-ink-muted">
                        暂无已接入实例
                      </td>
                    </tr>
                  ) : (
                    nodes.map((n) => (
                      <tr key={n.id} className="hover:bg-subtle/60 transition-colors">
                        <td className="py-2.5 px-4 font-medium text-ink whitespace-nowrap">{n.name}</td>
                        <td className="py-2.5 px-4 text-ink-secondary whitespace-nowrap">
                          {n.access_mode === 'direct' ? 'URL 直连' : 'SSH 隧道'}
                        </td>
                        <td className="py-2.5 px-4 font-mono text-ink-muted whitespace-nowrap">
                          {n.artex_url || `${n.host}:${n.artex_port}`}
                        </td>
                        <td className="py-2.5 px-4 font-mono text-ink-secondary whitespace-nowrap">
                          {n.artex_version || '-'}
                        </td>
                        <td className="py-2.5 px-4 whitespace-nowrap">
                          <StatusBadge status={n.status} />
                        </td>
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5 whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => onEnterNodePanel(n)}
                              className={`px-2 py-1 inline-flex items-center gap-1 whitespace-nowrap ${BTN_SECONDARY}`}
                            >
                              <ExternalLink className="w-3 h-3 text-brand-fg shrink-0" /> 子面板
                            </button>
                            <button
                              type="button"
                              onClick={() => onNavigate('reports')}
                              className={`px-2 py-1 inline-flex items-center gap-1 whitespace-nowrap ${BTN_SECONDARY}`}
                            >
                              <FileText className="w-3 h-3 shrink-0" /> 报告
                            </button>
                            <button
                              type="button"
                              disabled={probingNodeId === n.id}
                              onClick={() => void handleProbeExistingNode(n)}
                              className={`px-2 py-1 inline-flex items-center gap-1 whitespace-nowrap ${BTN_SECONDARY}`}
                              title="重新探测连通性"
                            >
                              <RefreshCw
                                className={`w-3 h-3 shrink-0 ${probingNodeId === n.id ? 'animate-spin' : ''}`}
                              />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : (
        <div className="bg-surface border border-line rounded-xl p-5 space-y-5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="inline-flex rounded-lg bg-subtle border border-line p-1">
              <button
                type="button"
                onClick={() => setCustomMode('image')}
                className={`px-3 py-1.5 rounded-md font-medium flex items-center gap-1.5 transition-colors ${
                  customMode === 'image' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink'
                }`}
              >
                <Package className="w-3.5 h-3.5" /> 私有镜像源
              </button>
              <button
                type="button"
                onClick={() => setCustomMode('source')}
                className={`px-3 py-1.5 rounded-md font-medium flex items-center gap-1.5 transition-colors ${
                  customMode === 'source' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink'
                }`}
              >
                <GitBranch className="w-3.5 h-3.5" /> 私有 Git 仓库源码
              </button>
            </div>
            <span className="text-ink-muted">保存后将在「批量部署」自动生效</span>
          </div>

          {loadingSource ? (
            <div className="py-10 text-center text-ink-muted">加载配置中...</div>
          ) : (
            <div className="space-y-4">
              {customMode === 'image' ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-ink-muted mb-1">镜像仓库前缀</label>
                    <input
                      value={customImagePrefix}
                      onChange={(e) => setCustomImagePrefix(e.target.value)}
                      placeholder="ghcr.io/your-org/artex"
                      className={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                  <div>
                    <label className="block text-ink-muted mb-1">默认镜像 Tag</label>
                    <input
                      value={customImageTag}
                      onChange={(e) => setCustomImageTag(e.target.value)}
                      placeholder="latest"
                      className={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                  <div>
                    <label className="block text-ink-muted mb-1">仓库用户名</label>
                    <input
                      value={customRegistryUser}
                      onChange={(e) => setCustomRegistryUser(e.target.value)}
                      placeholder="公开镜像可留空"
                      className={INPUT_CLS}
                    />
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-ink-muted">仓库密码 / Token</label>
                      {hasSavedRegPassword && (
                        <span className="text-[11px] text-emerald-600 dark:text-emerald-400 flex items-center gap-2">
                          已加密保存
                          <button
                            type="button"
                            onClick={() => void saveCustomSource(false, { clearRegPw: true })}
                            className="text-rose-500 hover:underline"
                          >
                            清除
                          </button>
                        </span>
                      )}
                    </div>
                    <input
                      type="password"
                      value={customRegistryPassword}
                      onChange={(e) => setCustomRegistryPassword(e.target.value)}
                      placeholder={hasSavedRegPassword ? '留空沿用已保存密码' : '输入仓库 Token / 密码'}
                      className={INPUT_CLS}
                    />
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className="md:col-span-2">
                    <label className="block text-ink-muted mb-1">Git 仓库地址</label>
                    <input
                      value={customGitRepo}
                      onChange={(e) => setCustomGitRepo(e.target.value)}
                      placeholder="https://github.com/your-org/ARTEX.git"
                      className={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                  <div>
                    <label className="block text-ink-muted mb-1">分支 / Tag</label>
                    <input
                      value={customGitBranch}
                      onChange={(e) => setCustomGitBranch(e.target.value)}
                      placeholder="main"
                      className={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                  <div className="md:col-span-3">
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-ink-muted">私有仓库 PAT Token（HTTPS 仓库克隆自动注入，不写入 .git/config）</label>
                      {hasSavedGitToken && (
                        <span className="text-[11px] text-emerald-600 dark:text-emerald-400 flex items-center gap-2">
                          已加密保存
                          <button
                            type="button"
                            onClick={() => void saveCustomSource(false, { clearGitTok: true })}
                            className="text-rose-500 hover:underline"
                          >
                            清除
                          </button>
                        </span>
                      )}
                    </div>
                    <input
                      type="password"
                      value={customGitToken}
                      onChange={(e) => setCustomGitToken(e.target.value)}
                      placeholder={hasSavedGitToken ? '留空沿用已保存 Token' : 'ghp_...（公开仓库留空）'}
                      className={`${INPUT_CLS} font-mono`}
                    />
                  </div>
                </div>
              )}

              <div className="flex flex-wrap justify-end gap-2 pt-2 border-t border-line">
                <button
                  type="button"
                  disabled={savingSource}
                  onClick={() => void saveCustomSource(false)}
                  className={`px-4 py-2 ${BTN_SECONDARY}`}
                >
                  {savingSource ? '保存中...' : '保存配置'}
                </button>
                <button
                  type="button"
                  disabled={savingSource}
                  onClick={() => void saveCustomSource(true)}
                  className={`px-4 py-2 ${BTN_PRIMARY}`}
                >
                  保存并去批量部署
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
