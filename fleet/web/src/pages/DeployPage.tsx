import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Eye, Loader2, Play, RotateCcw, Terminal, XCircle } from 'lucide-react';
import { apiFetch, openJobStream } from '../api';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import type { DeployMode, HealthInfo, JobRecord, LLMTemplatePublic, NodePublic } from '../types';

interface DeployPageProps {
  nodes: NodePublic[];
  templates: LLMTemplatePublic[];
  defaults: HealthInfo['defaults'] | null;
  preselectedNodeIds: string[];
  activeJobId: string | null;
  jobs: JobRecord[];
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
  const [deployDir, setDeployDir] = useState('/opt/artex');
  const [bindAddr, setBindAddr] = useState('127.0.0.1');
  const [artexPort, setArtexPort] = useState(8787);
  const [autoInstallDocker, setAutoInstallDocker] = useState(true);
  const [concurrency, setConcurrency] = useState(3);
  const [passwordMode, setPasswordMode] = useState<'auto' | 'shared'>('auto');
  const [sharedPassword, setSharedPassword] = useState('');
  const [llmTemplateId, setLlmTemplateId] = useState('');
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
  const logRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    if (preselectedNodeIds.length > 0) {
      setSelectedIds(preselectedNodeIds);
    }
  }, [preselectedNodeIds]);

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

  useEffect(() => {
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [focusedNode?.log_text]);

  const buildPayload = () => ({
    node_ids: selectedIds,
    deploy_mode: deployMode,
    image_prefix: imagePrefix,
    image_tag: imageTag,
    registry_user: registryUser,
    registry_password: registryPassword,
    git_repo: gitRepo,
    git_branch: gitBranch,
    deploy_dir: deployDir,
    artex_bind_addr: bindAddr,
    artex_port: Number(artexPort) || 8787,
    auto_install_docker: autoInstallDocker,
    concurrency,
    password_mode: passwordMode,
    shared_artex_password: sharedPassword,
    llm_template_id: llmTemplateId || undefined,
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
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        {/* Left: Target Node Selection */}
        <div className="xl:col-span-4 bg-slate-900/80 border border-slate-800 rounded-xl p-4 flex flex-col">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-slate-100">1. 选择目标服务器 ({selectedIds.length})</h3>
            <div className="flex gap-2 text-xs">
              <button
                type="button"
                onClick={() => setSelectedIds(nodes.map((n) => n.id))}
                className="text-violet-400 hover:text-violet-300"
              >
                全选
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds(nodes.filter((n) => !n.artex_initialized).map((n) => n.id))}
                className="text-sky-400 hover:text-sky-300"
              >
                仅未部署
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds([])}
                className="text-slate-400 hover:text-slate-200"
              >
                清空
              </button>
            </div>
          </div>

          <div className="space-y-2 max-h-[380px] overflow-y-auto pr-1">
            {nodes.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-400">请先在「服务器管理」添加服务器</div>
            ) : (
              nodes.map((n) => {
                const checked = selectedIds.includes(n.id);
                return (
                  <label
                    key={n.id}
                    className={`flex items-center justify-between p-2.5 rounded-lg border cursor-pointer transition-colors ${
                      checked
                        ? 'bg-violet-950/30 border-violet-500/60'
                        : 'bg-slate-950/60 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleNode(n.id)}
                        className="rounded border-slate-700 bg-slate-900"
                      />
                      <div className="min-w-0">
                        <div className="text-sm text-slate-100 truncate">{n.name}</div>
                        <div className="text-xs text-slate-400 font-mono truncate">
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
        <div className="xl:col-span-8 bg-slate-900/80 border border-slate-800 rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-100">2. 部署策略与参数</h3>
            <div className="inline-flex rounded-lg bg-slate-950 p-1 border border-slate-800 text-xs">
              <button
                type="button"
                onClick={() => setDeployMode('image')}
                className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                  deployMode === 'image' ? 'bg-violet-600 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                预构建镜像模式（推荐）
              </button>
              <button
                type="button"
                onClick={() => setDeployMode('source')}
                className={`px-3 py-1.5 rounded-md font-medium transition-colors ${
                  deployMode === 'source' ? 'bg-violet-600 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                GitHub 源码构建模式
              </button>
            </div>
          </div>

          {deployMode === 'image' ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
              <div>
                <label className="block text-xs text-slate-400 mb-1">镜像仓库前缀 (含 4 个 ARTEX 镜像)</label>
                <input
                  value={imagePrefix}
                  onChange={(e) => setImagePrefix(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 font-mono text-xs"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">镜像 Tag</label>
                <input
                  value={imageTag}
                  onChange={(e) => setImageTag(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 font-mono text-xs"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">仓库用户名（私有仓库可选）</label>
                <input
                  value={registryUser}
                  onChange={(e) => setRegistryUser(e.target.value)}
                  placeholder="公开镜像留空"
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">仓库 Token/密码（可选）</label>
                <input
                  type="password"
                  value={registryPassword}
                  onChange={(e) => setRegistryPassword(e.target.value)}
                  placeholder="仅本次部署下发 docker login"
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 text-xs"
                />
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-sm">
              <div className="md:col-span-2">
                <label className="block text-xs text-slate-400 mb-1">GitHub Fork 仓库地址</label>
                <input
                  value={gitRepo}
                  onChange={(e) => setGitRepo(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 font-mono text-xs"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">分支 / Tag</label>
                <input
                  value={gitBranch}
                  onChange={(e) => setGitBranch(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 font-mono text-xs"
                />
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm pt-2 border-t border-slate-800/80">
            <div>
              <label className="block text-xs text-slate-400 mb-1">目标安装目录</label>
              <input
                value={deployDir}
                onChange={(e) => setDeployDir(e.target.value)}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">ARTEX 绑定地址</label>
              <select
                value={bindAddr}
                onChange={(e) => setBindAddr(e.target.value)}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 text-xs"
              >
                <option value="127.0.0.1">127.0.0.1 (仅本机+SSH隧道，安全)</option>
                <option value="0.0.0.0">0.0.0.0 (公网/内网直连)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">ARTEX 端口</label>
              <input
                type="number"
                value={artexPort}
                onChange={(e) => setArtexPort(Number(e.target.value))}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 text-xs"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">并发机器数: {concurrency}</label>
              <input
                type="range"
                min={1}
                max={10}
                value={concurrency}
                onChange={(e) => setConcurrency(Number(e.target.value))}
                className="w-full mt-2 accent-violet-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-sm pt-2 border-t border-slate-800/80">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Setup 初始化密码策略</label>
              <select
                value={passwordMode}
                onChange={(e) => setPasswordMode(e.target.value as 'auto' | 'shared')}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 text-xs"
              >
                <option value="auto">每台自动生成强随机密码 (20位)</option>
                <option value="shared">统一指定密码 (需 12~72 字节)</option>
              </select>
            </div>
            {passwordMode === 'shared' ? (
              <div>
                <label className="block text-xs text-slate-400 mb-1">统一 ARTEX 密码 (≥12 位)</label>
                <input
                  type="password"
                  value={sharedPassword}
                  onChange={(e) => setSharedPassword(e.target.value)}
                  placeholder="至少 12 个字符"
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 text-xs"
                />
              </div>
            ) : (
              <div>
                <label className="block text-xs text-slate-400 mb-1">部署后自动下发 LLM 模板</label>
                <select
                  value={llmTemplateId}
                  onChange={(e) => setLlmTemplateId(e.target.value)}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 text-xs"
                >
                  <option value="">暂不下发</option>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.model})
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="flex flex-col justify-center gap-2 pt-2">
              <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoInstallDocker}
                  onChange={(e) => setAutoInstallDocker(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-950"
                />
                缺少 Docker 时自动非交互安装
              </label>
              <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={syncSkills}
                  onChange={(e) => setSyncSkills(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-950"
                />
                部署后同步本地 Skills 目录
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-800">
            <div className="text-xs text-slate-400">
              {passwordMode === 'shared' && templates.length > 0 && (
                <span>提示：可在「运维与同步」中进一步批量下发 LLM 模板。</span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handlePreview}
                className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-sm rounded-lg border border-slate-700 flex items-center gap-1.5"
              >
                <Eye className="w-4 h-4 text-sky-400" /> 预览生成配置
              </button>
              <button
                type="button"
                onClick={handleDeploy}
                disabled={submitting || selectedIds.length === 0}
                className="px-5 py-2 bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white text-sm font-medium rounded-lg flex items-center gap-2"
              >
                <Play className="w-4 h-4" />
                {submitting ? '提交中...' : `开始批量部署 (${selectedIds.length} 台)`}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Live Deploy Monitor */}
      <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-3">
            <Terminal className="w-4 h-4 text-violet-400" />
            <h3 className="text-sm font-semibold text-slate-100">实时部署监控与日志流</h3>
            {liveJob && <StatusBadge status={liveJob.status} />}
          </div>
          {jobs.length > 0 && (
            <select
              value={activeJobId || ''}
              onChange={(e) => e.target.value && onSelectJob(e.target.value)}
              className="px-3 py-1.5 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-200"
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
          <div className="py-12 text-center text-sm text-slate-400 border border-dashed border-slate-800 rounded-lg">
            发起一次批量部署或从右上角选择历史任务即可在此实时观察各节点进度与终端输出。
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
                        ? 'bg-slate-800/80 border-violet-500/70'
                        : 'bg-slate-950/70 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium text-slate-100">{jn.node_name}</span>
                      <div className="flex items-center gap-2">
                        {jn.status === 'failed' && liveJob.kind === 'deploy' && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleRetryNode(liveJob.id, jn.node_id);
                            }}
                            className="px-2 py-0.5 text-[11px] bg-amber-500/20 text-amber-300 border border-amber-500/30 rounded flex items-center gap-1 hover:bg-amber-500/30"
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
                              ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                              : s.status === 'running'
                                ? 'bg-violet-500/15 text-violet-300 border-violet-500/40'
                                : s.status === 'failed'
                                  ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                                  : 'bg-slate-900 text-slate-500 border-slate-800'
                          }`}
                        >
                          {s.status === 'running' && <Loader2 className="w-3 h-3 animate-spin" />}
                          {s.status === 'success' && <CheckCircle2 className="w-3 h-3" />}
                          {s.status === 'failed' && <XCircle className="w-3 h-3" />}
                          {s.label}
                        </span>
                      ))}
                    </div>

                    {jn.error && <div className="mt-2 text-xs text-rose-400 break-all">{jn.error}</div>}
                  </div>
                );
              })}
            </div>

            <div className="lg:col-span-7 flex flex-col">
              <div className="text-xs text-slate-400 mb-1.5 flex items-center justify-between">
                <span>节点日志: {focusedNode?.node_name || '-'}</span>
                <span className="font-mono">{focusedNode?.current_step || ''}</span>
              </div>
              <pre
                ref={logRef}
                className="flex-1 min-h-[340px] max-h-[460px] bg-slate-950 border border-slate-800 rounded-lg p-3.5 text-xs font-mono text-slate-200 overflow-y-auto whitespace-pre-wrap"
              >
                {focusedNode?.log_text || '等待日志输出...'}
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
              <h4 className="text-xs font-semibold text-slate-300 mb-1.5">.env</h4>
              <pre className="bg-slate-950 border border-slate-800 rounded-lg p-3 text-xs font-mono text-emerald-300 overflow-x-auto max-h-56">
                {previewData.env_preview}
              </pre>
            </div>
            <div>
              <h4 className="text-xs font-semibold text-slate-300 mb-1.5">docker-compose.yml</h4>
              <pre className="bg-slate-950 border border-slate-800 rounded-lg p-3 text-xs font-mono text-sky-300 overflow-x-auto max-h-64">
                {previewData.compose_preview}
              </pre>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
