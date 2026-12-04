import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Eye, Loader2, Play, RotateCcw, Terminal, XCircle } from 'lucide-react';
import { apiFetch, openJobStream } from '../api';
import { CopyButton } from '../components/CopyButton';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS } from '../components/ui';
import type { DeployMode, FleetSettings, HealthInfo, JobRecord, LLMTemplatePublic, NavTab, NodePublic } from '../types';

interface DeployPageProps {
  nodes: NodePublic[];
  templates: LLMTemplatePublic[];
  defaults: HealthInfo['defaults'] | null;
  preselectedNodeIds: string[];
  activeJobId: string | null;
  jobs: JobRecord[];
  onNavigate?: (tab: NavTab) => void;
  onSelectJob: (id: string) => void;
  onJobStarted: (jobId: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

export const DeployPage: React.FC<DeployPageProps> = ({
  nodes,
  templates,
  defaults,
  preselectedNodeIds,
  activeJobId,
  jobs,
  onNavigate,
  onSelectJob,
  onJobStarted,
  onRefresh,
  notify,
}) => {
  const [selectedIds, setSelectedIds] = useState<string[]>(preselectedNodeIds);
  const [deployMode, setDeployMode] = useState<DeployMode>('image');
  const [imagePrefix, setImagePrefix] = useState(defaults?.image_prefix || 'ghcr.io/qwqcool/artex');
  const [imageTag, setImageTag] = useState('latest');
  const [registryUser, setRegistryUser] = useState('');
  const [registryPassword, setRegistryPassword] = useState('');
  const [gitRepo, setGitRepo] = useState(defaults?.git_repo || 'https://github.com/QWQcool/ARTEX.git');
  const [gitBranch, setGitBranch] = useState(defaults?.git_branch || 'main');
  const [gitToken, setGitToken] = useState('');
  const [savedCustomRegPw, setSavedCustomRegPw] = useState(false);
  const [savedCustomGitTok, setSavedCustomGitTok] = useState(false);
  const [deployDir, setDeployDir] = useState('/opt/artex');
  const [bindAddr, setBindAddr] = useState('127.0.0.1');
  const [artexPort, setArtexPort] = useState(8787);
  const [autoInstallDocker, setAutoInstallDocker] = useState(true);
  const [concurrency, setConcurrency] = useState(3);
  const [passwordMode, setPasswordMode] = useState<'auto' | 'shared'>('auto');
  const [sharedPassword, setSharedPassword] = useState('');
  const [llmTemplateIds, setLlmTemplateIds] = useState<string[]>([]);
  const [syncSkills, setSyncSkills] = useState(false);
  const [skillsDir, setSkillsDir] = useState(defaults?.skills_dir || '');

  const [submitting, setSubmitting] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] = useState<{
    env_preview: string;
    compose_preview: string;
    selinux_overlay: string;
  } | null>(null);

  // Live Job Monitor State
  const [liveJob, setLiveJob] = useState<JobRecord | null>(null);
  const [focusedNodeId, setFocusedNodeId] = useState<string>('');
  const [logFilter, setLogFilter] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const logRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    if (preselectedNodeIds.length > 0) {
      setSelectedIds(preselectedNodeIds);
    }
  }, [preselectedNodeIds]);

  useEffect(() => {
    let active = true;
    apiFetch<{ settings: FleetSettings }>('/api/settings/fleet')
      .then((res) => {
        if (!active) return;
        const s = res.settings;
        if (s.custom_deploy_mode === 'source' || s.custom_deploy_mode === 'image') {
          setDeployMode(s.custom_deploy_mode);
        }
        if (s.custom_image_prefix) setImagePrefix(s.custom_image_prefix);
        if (s.custom_image_tag) setImageTag(s.custom_image_tag);
        if (s.custom_registry_user) setRegistryUser(s.custom_registry_user);
        if (s.custom_git_repo) setGitRepo(s.custom_git_repo);
        if (s.custom_git_branch) setGitBranch(s.custom_git_branch);
        setSavedCustomRegPw(Boolean(s.has_custom_registry_password));
        setSavedCustomGitTok(Boolean(s.has_custom_git_token));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (defaults) {
      if (!skillsDir && defaults.skills_dir) setSkillsDir(defaults.skills_dir);
    }
  }, [defaults, skillsDir]);

  useEffect(() => {
    if (!activeJobId) return;
    const close = openJobStream(activeJobId, (ev) => {
      if (ev.type === 'snapshot' || ev.type === 'job') {
        setLiveJob(ev.job);
        setFocusedNodeId((cur) => cur || ev.job.nodes?.[0]?.node_id || '');
        if (ev.type === 'job' && ev.job.status !== 'running') {
          void onRefresh();
        }
      } else if (ev.type === 'node') {
        setLiveJob((prev) => {
          if (!prev || prev.id !== ev.jobId) return prev;
          const nodesList = (prev.nodes || []).map((n) => (n.node_id === ev.node.node_id ? ev.node : n));
          return { ...prev, nodes: nodesList };
        });
      } else if (ev.type === 'log') {
        setLiveJob((prev) => {
          if (!prev || prev.id !== ev.jobId) return prev;
          const nodesList = (prev.nodes || []).map((n) =>
            n.node_id === ev.nodeId ? { ...n, log_text: n.log_text + ev.chunk } : n,
          );
          return { ...prev, nodes: nodesList };
        });
      }
    });
    return close;
  }, [activeJobId, onRefresh]);

  const focusedNode = useMemo(
    () => liveJob?.nodes?.find((n) => n.node_id === focusedNodeId) || liveJob?.nodes?.[0] || null,
    [liveJob, focusedNodeId],
  );

  const visibleLog = useMemo(() => {
    const raw = focusedNode?.log_text || '';
    if (!logFilter.trim()) return raw;
    const kw = logFilter.trim().toLowerCase();
    return raw
      .split('\n')
      .filter((line) => line.toLowerCase().includes(kw))
      .join('\n');
  }, [focusedNode?.log_text, logFilter]);

  useEffect(() => {
    if (autoScroll && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [visibleLog, autoScroll]);

  const buildPayload = () => ({
    node_ids: selectedIds,
    deploy_mode: deployMode,
    image_prefix: imagePrefix,
    image_tag: imageTag,
    registry_user: registryUser,
    registry_password: registryPassword,
    git_repo: gitRepo,
    git_branch: gitBranch,
    git_token: gitToken || undefined,
    deploy_dir: deployDir,
    artex_bind_addr: bindAddr,
    artex_port: Number(artexPort) || 8787,
    auto_install_docker: autoInstallDocker,
    concurrency,
    password_mode: passwordMode,
    shared_artex_password: sharedPassword,
    llm_template_id: llmTemplateIds[0] || undefined,
    llm_template_ids: llmTemplateIds.length > 0 ? llmTemplateIds : undefined,
    sync_skills: syncSkills,
    skills_dir: skillsDir,
  });

  const handlePreview = async () => {
    try {
      const res = await apiFetch<NonNullable<typeof previewData>>('/api/deploy/preview', {
        method: 'POST',
        body: JSON.stringify(buildPayload()),
      });
      setPreviewData(res);
      setPreviewOpen(true);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeploy = async () => {
    if (selectedIds.length === 0) {
      notify('error', '请至少选择一台目标服务器');
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/deploy', {
        method: 'POST',
        body: JSON.stringify(buildPayload()),
      });
      setFocusedNodeId(res.job.nodes?.[0]?.node_id || '');
      onJobStarted(res.job.id);
      notify('success', `已启动批量部署任务 (${selectedIds.length} 台服务器)`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryNode = async (jobId: string, nodeId: string) => {
    try {
      await apiFetch(`/api/jobs/${jobId}/nodes/${nodeId}/retry`, { method: 'POST' });
      notify('success', '已重新启动该节点部署');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const toggleNode = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-stretch">
        {/* Left: Target Node Selection */}
        <div className="xl:col-span-4 bg-surface border border-line rounded-xl p-5 flex flex-col">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-ink">1. 选择目标服务器 ({selectedIds.length})</h3>
            <div className="flex gap-2.5 text-xs">
              <button
                type="button"
                onClick={() => setSelectedIds(nodes.map((n) => n.id))}
                className="text-brand-fg hover:underline"
              >
                全选
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds(nodes.filter((n) => !n.artex_initialized).map((n) => n.id))}
                className="text-sky-500 hover:underline"
              >
                仅未部署
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds([])}
                className="text-ink-muted hover:text-ink"
              >
                清空
              </button>
            </div>
          </div>

          <div className="space-y-2 flex-1 max-h-[380px] overflow-y-auto pr-1">
            {nodes.length === 0 ? (
              <div className="py-12 text-center text-xs text-ink-muted border border-dashed border-line rounded-lg">
                请先在「服务器管理」添加服务器
              </div>
            ) : (
              nodes.map((n) => {
                const checked = selectedIds.includes(n.id);
                return (
                  <label
                    key={n.id}
                    className={`flex items-center justify-between p-2.5 rounded-lg border cursor-pointer transition-colors ${
                      checked
                        ? 'bg-brand-soft border-brand/50'
                        : 'bg-subtle/60 border-line hover:border-line-strong'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleNode(n.id)}
                      />
                      <div className="min-w-0">
                        <div className="text-sm text-ink font-medium truncate">{n.name}</div>
                        <div className="text-xs text-ink-muted font-mono truncate">
                          {n.host}:{n.ssh_port}
                        </div>
                      </div>
                    </div>
                    <StatusBadge status={n.status} />
                  </label>
                );
              })
            )}
          </div>
        </div>

        {/* Right: Deployment Configuration */}
        <div className="xl:col-span-8 bg-surface border border-line rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-ink">2. 部署策略与参数</h3>
            <div className="inline-flex rounded-lg bg-subtle p-1 border border-line text-xs">
              <button
                type="button"
                onClick={() => setDeployMode('image')}
                className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                  deployMode === 'image' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink'
                }`}
              >
                预构建镜像
              </button>
              <button
                type="button"
                onClick={() => setDeployMode('source')}
                className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                  deployMode === 'source' ? 'bg-brand text-white' : 'text-ink-muted hover:text-ink'
                }`}
              >
                Git 源码构建
              </button>
            </div>
          </div>

          {deployMode === 'image' ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block text-ink-muted mb-1">镜像仓库前缀 (含 4 个 ARTEX 镜像)</label>
                <input
                  value={imagePrefix}
                  onChange={(e) => setImagePrefix(e.target.value)}
                  className={`${INPUT_CLS} font-mono text-xs`}
                />
              </div>
              <div>
                <label className="block text-ink-muted mb-1">镜像 Tag</label>
                <input
                  value={imageTag}
                  onChange={(e) => setImageTag(e.target.value)}
                  className={`${INPUT_CLS} font-mono text-xs`}
                />
              </div>
              <div>
                <label className="block text-ink-muted mb-1">仓库用户名（私有仓库可选）</label>
                <input
                  value={registryUser}
                  onChange={(e) => setRegistryUser(e.target.value)}
                  placeholder="公开镜像留空"
                  className={`${INPUT_CLS} text-xs`}
                />
              </div>
              <div>
                <label className="block text-ink-muted mb-1">
                  仓库 Token/密码（可选{savedCustomRegPw ? '，留空沿用已保存凭据' : ''}）
                </label>
                <input
                  type="password"
                  value={registryPassword}
                  onChange={(e) => setRegistryPassword(e.target.value)}
                  placeholder={savedCustomRegPw ? '留空沿用自定义发行源已保存凭据' : '仅本次部署下发 docker login'}
                  className={`${INPUT_CLS} text-xs`}
                />
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
              <div className="md:col-span-2">
                <label className="block text-ink-muted mb-1">Git 仓库地址</label>
                <input
                  value={gitRepo}
                  onChange={(e) => setGitRepo(e.target.value)}
                  className={`${INPUT_CLS} font-mono text-xs`}
                />
              </div>
              <div>
                <label className="block text-ink-muted mb-1">分支 / Tag</label>
                <input
                  value={gitBranch}
                  onChange={(e) => setGitBranch(e.target.value)}
                  className={`${INPUT_CLS} font-mono text-xs`}
                />
              </div>
              <div>
                <label className="block text-ink-muted mb-1">
                  私有仓库 Token{savedCustomGitTok ? '（已保存）' : ''}
                </label>
                <input
                  type="password"
                  value={gitToken}
                  onChange={(e) => setGitToken(e.target.value)}
                  placeholder={savedCustomGitTok ? '留空沿用已保存 Token' : '公开仓库留空'}
                  className={`${INPUT_CLS} font-mono text-xs`}
                />
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs pt-2 border-t border-line">
            <div>
              <label className="block text-ink-muted mb-1">目标安装目录</label>
              <input
                value={deployDir}
                onChange={(e) => setDeployDir(e.target.value)}
                className={`${INPUT_CLS} font-mono text-xs`}
              />
            </div>
            <div>
              <label className="block text-ink-muted mb-1">ARTEX 绑定地址</label>
              <select
                value={bindAddr}
                onChange={(e) => setBindAddr(e.target.value)}
                className={`${SELECT_CLS} text-xs`}
              >
                <option value="127.0.0.1">127.0.0.1</option>
                <option value="0.0.0.0">0.0.0.0 (直连)</option>
              </select>
            </div>
            <div>
              <label className="block text-ink-muted mb-1">ARTEX 端口</label>
              <input
                type="number"
                value={artexPort}
                onChange={(e) => setArtexPort(Number(e.target.value))}
                className={`${INPUT_CLS} text-xs`}
              />
            </div>
            <div>
              <label className="block text-ink-muted mb-1">并发机器数: {concurrency}</label>
              <div className="h-9 flex items-center">
                <input
                  type="range"
                  min={1}
                  max={10}
                  value={concurrency}
                  onChange={(e) => setConcurrency(Number(e.target.value))}
                  className="w-full accent-brand"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs pt-2 border-t border-line">
            <div>
              <label className="block text-ink-muted mb-1">Setup 初始化密码策略</label>
              <select
                value={passwordMode}
                onChange={(e) => setPasswordMode(e.target.value as 'auto' | 'shared')}
                className={`${SELECT_CLS} text-xs`}
              >
                <option value="auto">每台自动生成强随机密码 (20位)</option>
                <option value="shared">统一指定密码 (需 12~72 字节)</option>
              </select>
            </div>
            {passwordMode === 'shared' ? (
              <div>
                <label className="block text-ink-muted mb-1">统一 ARTEX 密码 (≥12 位)</label>
                <input
                  type="password"
                  value={sharedPassword}
                  onChange={(e) => setSharedPassword(e.target.value)}
                  placeholder="至少 12 个字符"
                  className={`${INPUT_CLS} text-xs`}
                />
              </div>
            ) : (
              <div className="flex flex-col justify-center gap-2 pt-4">
                <label className="flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoInstallDocker}
                    onChange={(e) => setAutoInstallDocker(e.target.checked)}
                  />
                  缺少 Docker 时自动非交互安装
                </label>
                <label className="flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={syncSkills}
                    onChange={(e) => setSyncSkills(e.target.checked)}
                  />
                  部署后同步本地 Skills 目录
                </label>
              </div>
            )}
          </div>

          {passwordMode === 'shared' && (
            <div className="flex flex-wrap gap-5 text-xs text-ink-secondary">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoInstallDocker}
                  onChange={(e) => setAutoInstallDocker(e.target.checked)}
                />
                缺少 Docker 时自动非交互安装
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={syncSkills}
                  onChange={(e) => setSyncSkills(e.target.checked)}
                />
                部署后同步本地 Skills 目录
              </label>
            </div>
          )}

          {/* Dedicated Multi-Select LLM Deployment Section */}
          <div className="pt-2 border-t border-line space-y-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-ink-muted">
                部署后自动下发 LLM 模型（可多选，勾选第 1 个兼作 .env 主配置；已选 {llmTemplateIds.length} 套）
              </span>
              {onNavigate && (
                <button
                  type="button"
                  onClick={() => onNavigate('llm')}
                  className="text-brand-fg hover:underline"
                >
                  管理 LLM 模型 →
                </button>
              )}
            </div>
            {templates.length === 0 ? (
              <div className="px-3 py-2 rounded-lg bg-subtle border border-line text-ink-muted">
                暂无可选 LLM 模板，请先前往「LLM 模型中心」添加。
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {templates.map((t) => {
                  const idx = llmTemplateIds.indexOf(t.id);
                  const active = idx >= 0;
                  return (
                    <button
                      type="button"
                      key={t.id}
                      onClick={() =>
                        setLlmTemplateIds((prev) =>
                          prev.includes(t.id) ? prev.filter((x) => x !== t.id) : [...prev, t.id],
                        )
                      }
                      className={`px-2.5 py-1 rounded-lg border transition-colors ${
                        active
                          ? 'bg-primary text-primary-ink border-primary'
                          : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                      }`}
                    >
                      {active && <span className="mr-1 font-mono opacity-80">#{idx + 1}</span>}
                      {t.name} ({t.model})
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-line">
            <div className="text-xs text-ink-muted">
              支持部署同时绑定多套主/备 LLM，部署完成即可直接分发任务。
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handlePreview}
                className={`px-3.5 py-2 text-sm flex items-center gap-1.5 ${BTN_SECONDARY}`}
              >
                <Eye className="w-4 h-4 text-sky-500" /> 预览生成配置
              </button>
              <button
                type="button"
                onClick={handleDeploy}
                disabled={submitting || selectedIds.length === 0}
                className={`px-5 py-2 text-sm flex items-center gap-2 ${BTN_PRIMARY}`}
              >
                <Play className="w-4 h-4" />
                {submitting ? '提交中...' : `开始批量部署 (${selectedIds.length} 台)`}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Live Deploy Monitor */}
      <div className="bg-surface border border-line rounded-xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-3">
            <Terminal className="w-4 h-4 text-brand-fg" />
            <h3 className="text-sm font-semibold text-ink">实时部署监控与日志流</h3>
            {liveJob && <StatusBadge status={liveJob.status} />}
          </div>
          {jobs.length > 0 && (
            <select
              value={activeJobId || ''}
              onChange={(e) => e.target.value && onSelectJob(e.target.value)}
              className="h-8 px-3 bg-canvas border border-line rounded-lg text-xs text-ink"
            >
              <option value="">切换查看历史任务...</option>
              {jobs.slice(0, 20).map((j) => (
                <option key={j.id} value={j.id}>
                  [{j.kind}] {new Date(j.created_at).toLocaleString()} ({j.succeeded_nodes}/{j.total_nodes})
                </option>
              ))}
            </select>
          )}
        </div>

        {!liveJob ? (
          <div className="py-12 text-center text-sm text-ink-muted border border-dashed border-line rounded-lg">
            {jobs.length > 0
              ? '请从右上角下拉框选择历史任务，或在上方发起一次新的批量部署。'
              : '尚未发起任何部署任务，请在上方勾选服务器并点击「开始批量部署」。'}
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <div className="lg:col-span-5 space-y-2.5 max-h-[460px] overflow-y-auto pr-1">
              {(liveJob.nodes || []).map((jn) => {
                const isFocused = focusedNode?.node_id === jn.node_id;
                return (
                  <div
                    key={jn.node_id}
                    onClick={() => setFocusedNodeId(jn.node_id)}
                    className={`p-3 rounded-lg border cursor-pointer transition-colors ${
                      isFocused
                        ? 'bg-brand-soft border-brand/60'
                        : 'bg-subtle/60 border-line hover:border-line-strong'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-ink">{jn.node_name}</span>
                      <div className="flex items-center gap-2">
                        {jn.status === 'failed' && liveJob.kind === 'deploy' && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleRetryNode(liveJob.id, jn.node_id);
                            }}
                            className="px-2 py-0.5 text-[11px] bg-amber-500/20 text-amber-600 dark:text-amber-300 border border-amber-500/30 rounded flex items-center gap-1 hover:bg-amber-500/30"
                          >
                            <RotateCcw className="w-3 h-3" /> 重试
                          </button>
                        )}
                        <StatusBadge status={jn.status} />
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1.5 mt-2.5">
                      {jn.steps.map((s) => (
                        <span
                          key={s.key}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] border ${
                            s.status === 'success'
                              ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                              : s.status === 'running'
                                ? 'bg-brand-soft text-brand-fg border-brand/40'
                                : s.status === 'failed'
                                  ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/30'
                                  : 'bg-surface text-ink-muted border-line'
                          }`}
                        >
                          {s.status === 'running' && <Loader2 className="w-3 h-3 animate-spin" />}
                          {s.status === 'success' && <CheckCircle2 className="w-3 h-3" />}
                          {s.status === 'failed' && <XCircle className="w-3 h-3" />}
                          {s.label}
                        </span>
                      ))}
                    </div>

                    {jn.error && <div className="mt-2 text-xs text-rose-500 break-all">{jn.error}</div>}
                  </div>
                );
              })}
            </div>

            <div className="lg:col-span-7 flex flex-col">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted mb-2">
                <span>
                  节点日志: <strong className="text-ink">{focusedNode?.node_name || '-'}</strong>
                  {focusedNode?.current_step ? ` · ${focusedNode.current_step}` : ''}
                </span>
                <div className="flex items-center gap-2">
                  <input
                    value={logFilter}
                    onChange={(e) => setLogFilter(e.target.value)}
                    placeholder="过滤日志..."
                    className="h-7 px-2 bg-canvas border border-line rounded-md text-xs text-ink w-32 focus:outline-none focus:border-brand"
                  />
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoScroll}
                      onChange={(e) => setAutoScroll(e.target.checked)}
                    />
                    自动滚底
                  </label>
                  <CopyButton text={visibleLog} label="复制" />
                </div>
              </div>
              <pre
                ref={logRef}
                className="flex-1 min-h-[340px] max-h-[460px] bg-terminal border border-line rounded-lg p-3.5 text-xs font-mono text-terminal-ink overflow-y-auto whitespace-pre-wrap"
              >
                {visibleLog || '等待日志输出...'}
              </pre>
            </div>
          </div>
        )}
      </div>

      {/* Preview Modal */}
      <Modal
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        title="部署配置文件预览（已脱敏）"
        subtitle="所有配置文件统一使用 LF 换行符并启用 ARTEX_SANDBOX=required"
        maxWidth="max-w-4xl"
      >
        {previewData && (
          <div className="space-y-4">
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <h4 className="text-xs font-semibold text-ink-secondary">.env</h4>
                <CopyButton text={previewData.env_preview} label="复制 .env" />
              </div>
              <pre className="bg-terminal border border-line rounded-lg p-3 text-xs font-mono text-emerald-400 overflow-x-auto max-h-56">
                {previewData.env_preview}
              </pre>
            </div>
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <h4 className="text-xs font-semibold text-ink-secondary">docker-compose.yml</h4>
                <CopyButton text={previewData.compose_preview} label="复制 Compose" />
              </div>
              <pre className="bg-terminal border border-line rounded-lg p-3 text-xs font-mono text-sky-300 overflow-x-auto max-h-64">
                {previewData.compose_preview}
              </pre>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
