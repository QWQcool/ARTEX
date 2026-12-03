import React, { useEffect, useState } from 'react';
import {
  ArrowUpCircle,
  Cpu,
  Download,
  FolderSync,
  HardDriveDownload,
  Play,
  Plus,
  RotateCw,
  Square,
  Trash2,
} from 'lucide-react';
import { apiFetch, openJobStream, withTokenQuery } from '../api';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import type { BackupRecord, HealthInfo, JobRecord, LLMTemplatePublic, NodePublic } from '../types';

interface OperationsPageProps {
  nodes: NodePublic[];
  templates: LLMTemplatePublic[];
  backups: BackupRecord[];
  defaults: HealthInfo['defaults'] | null;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type OpsTab = 'lifecycle' | 'llm' | 'skills' | 'backups';

const EMPTY_TPL = {
  name: '',
  format: 'anthropic' as LLMTemplatePublic['format'],
  base_url: '',
  proxy: '',
  model: 'claude-sonnet-4-5',
  api_key: '',
  is_default: true,
  priority: 10,
  streaming: true,
  context_window_k: 200,
  max_tokens: 0,
};

export const OperationsPage: React.FC<OperationsPageProps> = ({
  nodes,
  templates,
  backups,
  defaults,
  onRefresh,
  notify,
}) => {
  const [tab, setTab] = useState<OpsTab>('lifecycle');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [upgradeTag, setUpgradeTag] = useState('');
  const [skillsDir, setSkillsDir] = useState(defaults?.skills_dir || '');

  // Live ops job feedback
  const [opsJob, setOpsJob] = useState<JobRecord | null>(null);

  // Uninstall confirm modal
  const [uninstallOpen, setUninstallOpen] = useState(false);
  const [removeVolumes, setRemoveVolumes] = useState(false);
  const [removeFiles, setRemoveFiles] = useState(false);

  // LLM template modal
  const [tplOpen, setTplOpen] = useState(false);
  const [editingTplId, setEditingTplId] = useState<string | null>(null);
  const [tplForm, setTplForm] = useState(EMPTY_TPL);
  const [selectedTplId, setSelectedTplId] = useState('');

  useEffect(() => {
    if (defaults?.skills_dir && !skillsDir) setSkillsDir(defaults.skills_dir);
  }, [defaults, skillsDir]);

  useEffect(() => {
    if (!selectedTplId && templates.length > 0) {
      setSelectedTplId(templates[0].id);
    }
  }, [templates, selectedTplId]);

  useEffect(() => {
    if (!opsJob?.id || opsJob.status !== 'running') return;
    return openJobStream(opsJob.id, (ev) => {
      if (ev.type === 'snapshot' || ev.type === 'job') {
        setOpsJob(ev.job);
        if (ev.type === 'job' && ev.job.status !== 'running') void onRefresh();
      } else if (ev.type === 'node') {
        setOpsJob((prev) =>
          prev && prev.id === ev.jobId
            ? {
                ...prev,
                nodes: (prev.nodes || []).map((n) => (n.node_id === ev.node.node_id ? ev.node : n)),
              }
            : prev,
        );
      } else if (ev.type === 'log') {
        setOpsJob((prev) =>
          prev && prev.id === ev.jobId
            ? {
                ...prev,
                nodes: (prev.nodes || []).map((n) =>
                  n.node_id === ev.nodeId ? { ...n, log_text: n.log_text + ev.chunk } : n,
                ),
              }
            : prev,
        );
      }
    });
  }, [opsJob?.id, opsJob?.status, onRefresh]);

  const toggleNode = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const runLifecycle = async (action: 'start' | 'stop' | 'restart' | 'upgrade' | 'uninstall') => {
    if (selectedIds.length === 0) {
      notify('error', '请先勾选目标节点');
      return;
    }
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/lifecycle', {
        method: 'POST',
        body: JSON.stringify({
          action,
          node_ids: selectedIds,
          image_tag: upgradeTag.trim() || undefined,
          remove_volumes: removeVolumes,
          remove_files: removeFiles,
        }),
      });
      setOpsJob(res.job);
      setUninstallOpen(false);
      notify('success', `已发起批量 ${action} 任务`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (editingTplId) {
        await apiFetch(`/api/llm-templates/${editingTplId}`, {
          method: 'PUT',
          body: JSON.stringify(tplForm),
        });
        notify('success', 'LLM 模板已更新');
      } else {
        await apiFetch('/api/llm-templates', {
          method: 'POST',
          body: JSON.stringify(tplForm),
        });
        notify('success', 'LLM 模板已创建');
      }
      setTplOpen(false);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSyncLLM = async () => {
    if (selectedIds.length === 0 || !selectedTplId) {
      notify('error', '请选择目标节点和 LLM 模板');
      return;
    }
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/sync-llm', {
        method: 'POST',
        body: JSON.stringify({ node_ids: selectedIds, template_id: selectedTplId }),
      });
      setOpsJob(res.job);
      notify('success', '已发起 LLM 配置批量下发');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSyncSkills = async () => {
    if (selectedIds.length === 0) {
      notify('error', '请选择目标节点');
      return;
    }
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/sync-skills', {
        method: 'POST',
        body: JSON.stringify({ node_ids: selectedIds, skills_dir: skillsDir }),
      });
      setOpsJob(res.job);
      notify('success', '已发起 Skills 批量同步');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleBatchBackup = async () => {
    if (selectedIds.length === 0) {
      notify('error', '请选择要备份的节点');
      return;
    }
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/backup', {
        method: 'POST',
        body: JSON.stringify({ node_ids: selectedIds }),
      });
      setOpsJob(res.job);
      notify('success', '已启动批量备份（含 PostgreSQL + data + keys）');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteBackup = async (b: BackupRecord) => {
    if (!window.confirm(`确定删除本地备份 "${b.file_name}"？`)) return;
    try {
      await apiFetch(`/api/backups/${b.id}`, { method: 'DELETE' });
      notify('success', '备份已删除');
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const tabs: Array<{ id: OpsTab; label: string }> = [
    { id: 'lifecycle', label: '生命周期管理' },
    { id: 'llm', label: 'LLM 模板与下发' },
    { id: 'skills', label: 'Skills 批量同步' },
    { id: 'backups', label: '完整备份与下载' },
  ];

  return (
    <div className="space-y-6">
      {/* Target Nodes Selector Bar */}
      <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <span className="text-sm font-semibold text-slate-200">选择操作目标节点 ({selectedIds.length}/{nodes.length})</span>
          <div className="flex gap-3 text-xs">
            <button type="button" onClick={() => setSelectedIds(nodes.map((n) => n.id))} className="text-violet-400">
              全选
            </button>
            <button
              type="button"
              onClick={() => setSelectedIds(nodes.filter((n) => n.status === 'running').map((n) => n.id))}
              className="text-emerald-400"
            >
              仅运行中
            </button>
            <button type="button" onClick={() => setSelectedIds([])} className="text-slate-400">
              清空
            </button>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {nodes.map((n) => {
            const active = selectedIds.includes(n.id);
            return (
              <button
                type="button"
                key={n.id}
                onClick={() => toggleNode(n.id)}
                className={`px-3 py-1.5 rounded-lg text-xs border flex items-center gap-2 transition-colors ${
                  active
                    ? 'bg-violet-600/20 border-violet-500 text-violet-200'
                    : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-700'
                }`}
              >
                <span>{n.name}</span>
                <StatusBadge status={n.status} />
              </button>
            );
          })}
          {nodes.length === 0 && <span className="text-xs text-slate-500">暂无纳管节点</span>}
        </div>
      </div>

      {/* Sub Tabs */}
      <div className="flex gap-2 border-b border-slate-800 pb-2">
        {tabs.map((t) => (
          <button
            type="button"
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              tab === t.id ? 'bg-violet-600 text-white' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      {tab === 'lifecycle' && (
        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => runLifecycle('start')}
              className="px-4 py-2 bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/30 rounded-lg text-sm flex items-center gap-1.5"
            >
              <Play className="w-4 h-4" /> 批量启动
            </button>
            <button
              type="button"
              onClick={() => runLifecycle('stop')}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-lg text-sm flex items-center gap-1.5"
            >
              <Square className="w-4 h-4" /> 批量停止
            </button>
            <button
              type="button"
              onClick={() => runLifecycle('restart')}
              className="px-4 py-2 bg-amber-600/20 hover:bg-amber-600/30 text-amber-300 border border-amber-500/30 rounded-lg text-sm flex items-center gap-1.5"
            >
              <RotateCw className="w-4 h-4" /> 批量重启
            </button>
            <button
              type="button"
              onClick={() => setUninstallOpen(true)}
              className="px-4 py-2 bg-rose-600/20 hover:bg-rose-600/30 text-rose-300 border border-rose-500/30 rounded-lg text-sm flex items-center gap-1.5"
            >
              <Trash2 className="w-4 h-4" /> 批量卸载
            </button>
          </div>

          <div className="pt-3 border-t border-slate-800 flex flex-wrap items-center gap-3">
            <input
              value={upgradeTag}
              onChange={(e) => setUpgradeTag(e.target.value)}
              placeholder="镜像模式升级 Tag（留空沿用当前 Tag；源码模式自动 git pull）"
              className="w-96 px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-100"
            />
            <button
              type="button"
              onClick={() => runLifecycle('upgrade')}
              className="px-4 py-2 bg-violet-600 hover:bg-violet-500 text-white rounded-lg text-sm font-medium flex items-center gap-1.5"
            >
              <ArrowUpCircle className="w-4 h-4" /> 批量滚动升级
            </button>
          </div>
        </div>
      )}

      {tab === 'llm' && (
        <div className="space-y-4">
          <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <Cpu className="w-5 h-5 text-violet-400" />
              <select
                value={selectedTplId}
                onChange={(e) => setSelectedTplId(e.target.value)}
                className="px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-sm text-slate-100 min-w-64"
              >
                {templates.length === 0 && <option value="">请先创建一个 LLM 模板</option>}
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} · {t.format} · {t.model}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={handleSyncLLM}
                disabled={templates.length === 0 || selectedIds.length === 0}
                className="px-4 py-2 bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white text-sm font-medium rounded-lg"
              >
                批量下发到选中节点
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                setEditingTplId(null);
                setTplForm(EMPTY_TPL);
                setTplOpen(true);
              }}
              className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-100 text-sm rounded-lg border border-slate-700 flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" /> 新建 LLM 模板
            </button>
          </div>

          <div className="bg-slate-900/80 border border-slate-800 rounded-xl overflow-hidden">
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-950 text-xs text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="p-3">模板名称</th>
                  <th className="p-3">Format / Model</th>
                  <th className="p-3">Base URL</th>
                  <th className="p-3">API Key</th>
                  <th className="p-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {templates.map((t) => (
                  <tr key={t.id}>
                    <td className="p-3 font-medium text-slate-100">
                      {t.name} {t.is_default && <span className="text-[11px] text-emerald-400">(默认)</span>}
                    </td>
                    <td className="p-3 text-xs text-slate-300 font-mono">
                      {t.format} / {t.model}
                    </td>
                    <td className="p-3 text-xs text-slate-400 font-mono">{t.base_url || '(官方默认)'}</td>
                    <td className="p-3 text-xs text-slate-400 font-mono">{t.api_key_hint || '(空)'}</td>
                    <td className="p-3 text-right space-x-2">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingTplId(t.id);
                          setTplForm({
                            name: t.name,
                            format: t.format,
                            base_url: t.base_url,
                            proxy: t.proxy,
                            model: t.model,
                            api_key: '',
                            is_default: t.is_default,
                            priority: t.priority,
                            streaming: t.streaming,
                            context_window_k: t.context_window_k,
                            max_tokens: t.max_tokens,
                          });
                          setTplOpen(true);
                        }}
                        className="text-xs text-sky-400 hover:underline"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await apiFetch(`/api/llm-templates/${t.id}`, { method: 'DELETE' });
                          await onRefresh();
                        }}
                        className="text-xs text-rose-400 hover:underline"
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
                {templates.length === 0 && (
                  <tr>
                    <td colSpan={5} className="p-8 text-center text-xs text-slate-500">
                      暂无模板
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'skills' && (
        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-5 space-y-4">
          <div className="text-xs text-slate-400">
            通过 SFTP 将本地的 <code className="text-slate-200">skills/</code> 目录同步到各节点{' '}
            <code className="text-slate-200">&lt;deploy_dir&gt;/skills</code>，ARTEX 容器挂载即生效，无需重启。
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <input
              value={skillsDir}
              onChange={(e) => setSkillsDir(e.target.value)}
              placeholder="本地 skills 目录绝对路径"
              className="flex-1 min-w-72 px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs font-mono text-slate-100"
            />
            <button
              type="button"
              onClick={handleSyncSkills}
              disabled={selectedIds.length === 0}
              className="px-4 py-2 bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white text-sm font-medium rounded-lg flex items-center gap-1.5"
            >
              <FolderSync className="w-4 h-4" /> 批量同步 Skills
            </button>
          </div>
        </div>
      )}

      {tab === 'backups' && (
        <div className="space-y-4">
          <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-5 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-slate-400">
              完整备份包含 <code className="text-slate-200">pg_dump</code> 导出、
              <code className="text-slate-200">data/</code> 以及{' '}
              <code className="text-emerald-300">keys/secret.key</code>（缺少密钥将无法解密库内凭据）。
            </div>
            <button
              type="button"
              onClick={handleBatchBackup}
              disabled={selectedIds.length === 0}
              className="px-4 py-2 bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white text-sm font-medium rounded-lg flex items-center gap-1.5"
            >
              <HardDriveDownload className="w-4 h-4" /> 立即批量备份
            </button>
          </div>

          <div className="bg-slate-900/80 border border-slate-800 rounded-xl overflow-hidden">
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-950 text-xs text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="p-3">节点</th>
                  <th className="p-3">备份文件</th>
                  <th className="p-3">大小</th>
                  <th className="p-3">密钥完整性</th>
                  <th className="p-3">SHA-256</th>
                  <th className="p-3">时间</th>
                  <th className="p-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {backups.map((b) => (
                  <tr key={b.id}>
                    <td className="p-3 text-slate-200">{b.node_name}</td>
                    <td className="p-3 text-xs font-mono text-slate-300">{b.file_name}</td>
                    <td className="p-3 text-xs text-slate-400">{(b.size_bytes / 1024).toFixed(1)} KB</td>
                    <td className="p-3">
                      <StatusBadge
                        status={b.includes_keys ? 'success' : 'error'}
                        label={b.includes_keys ? '含 secret.key' : '缺少 keys'}
                      />
                    </td>
                    <td className="p-3 text-xs font-mono text-slate-500">{b.sha256.slice(0, 12)}...</td>
                    <td className="p-3 text-xs text-slate-400">{new Date(b.created_at).toLocaleString()}</td>
                    <td className="p-3 text-right space-x-2">
                      <a
                        href={withTokenQuery(`/api/backups/${b.id}/download`)}
                        className="inline-flex items-center gap-1 text-xs text-violet-400 hover:underline"
                      >
                        <Download className="w-3.5 h-3.5" /> 下载
                      </a>
                      <button
                        type="button"
                        onClick={() => handleDeleteBackup(b)}
                        className="text-xs text-rose-400 hover:underline"
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
                {backups.length === 0 && (
                  <tr>
                    <td colSpan={7} className="p-8 text-center text-xs text-slate-500">
                      暂无备份记录
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Ops Live Job Panel */}
      {opsJob && (
        <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-200">
              当前执行任务: {opsJob.kind} ({opsJob.succeeded_nodes}/{opsJob.total_nodes})
            </span>
            <StatusBadge status={opsJob.status} />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {(opsJob.nodes || []).map((jn) => (
              <div key={jn.node_id} className="bg-slate-950 border border-slate-800 rounded-lg p-3">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs font-medium text-slate-200">{jn.node_name}</span>
                  <StatusBadge status={jn.status} />
                </div>
                {jn.error && <div className="text-xs text-rose-400 mb-1">{jn.error}</div>}
                <pre className="text-[11px] font-mono text-slate-400 max-h-36 overflow-y-auto whitespace-pre-wrap">
                  {jn.log_text || '执行中...'}
                </pre>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Uninstall Confirm Modal */}
      <Modal
        open={uninstallOpen}
        onClose={() => setUninstallOpen(false)}
        title="确认批量卸载 ARTEX"
        subtitle={`将停止并移除所选 ${selectedIds.length} 台服务器上的 ARTEX 容器。`}
      >
        <div className="space-y-4 text-sm">
          <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={removeVolumes}
              onChange={(e) => setRemoveVolumes(e.target.checked)}
              className="rounded border-slate-700 bg-slate-950"
            />
            同时清理 Docker 数据卷（<code className="text-rose-400">pgdata</code> 数据库将被清空）
          </label>
          <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={removeFiles}
              onChange={(e) => setRemoveFiles(e.target.checked)}
              className="rounded border-slate-700 bg-slate-950"
            />
            同时删除部署目录（含 <code className="text-rose-400">data/</code>、<code className="text-rose-400">keys/</code>、<code className="text-rose-400">.env</code>）
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setUninstallOpen(false)}
              className="px-4 py-2 bg-slate-800 text-slate-200 rounded-lg"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => runLifecycle('uninstall')}
              className="px-4 py-2 bg-rose-600 hover:bg-rose-500 text-white font-medium rounded-lg"
            >
              确认卸载
            </button>
          </div>
        </div>
      </Modal>

      {/* LLM Template Modal */}
      <Modal
        open={tplOpen}
        onClose={() => setTplOpen(false)}
        title={editingTplId ? '编辑 LLM 模板' : '新建 LLM 模板'}
      >
        <form onSubmit={handleSaveTemplate} className="space-y-3 text-sm">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">模板名称 *</label>
              <input
                required
                value={tplForm.name}
                onChange={(e) => setTplForm({ ...tplForm, name: e.target.value })}
                placeholder="例如: claude-primary"
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">接口格式 Format *</label>
              <select
                value={tplForm.format}
                onChange={(e) =>
                  setTplForm({ ...tplForm, format: e.target.value as LLMTemplatePublic['format'] })
                }
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              >
                <option value="anthropic">anthropic</option>
                <option value="openai">openai</option>
                <option value="openai-responses">openai-responses</option>
                <option value="bedrock-gateway">bedrock-gateway</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">模型 Model *</label>
              <input
                required
                value={tplForm.model}
                onChange={(e) => setTplForm({ ...tplForm, model: e.target.value })}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Base URL (可选)</label>
              <input
                value={tplForm.base_url}
                onChange={(e) => setTplForm({ ...tplForm, base_url: e.target.value })}
                placeholder="https://api.openai.com/v1"
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1">
              API Key {editingTplId ? '(留空保持原 Key)' : ''}
            </label>
            <input
              type="password"
              value={tplForm.api_key}
              onChange={(e) => setTplForm({ ...tplForm, api_key: e.target.value })}
              className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
            />
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Context Window (K)</label>
              <input
                type="number"
                value={tplForm.context_window_k}
                onChange={(e) => setTplForm({ ...tplForm, context_window_k: Number(e.target.value) })}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">优先级</label>
              <input
                type="number"
                value={tplForm.priority}
                onChange={(e) => setTplForm({ ...tplForm, priority: Number(e.target.value) })}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              />
            </div>
            <div className="flex items-end pb-2">
              <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={tplForm.is_default}
                  onChange={(e) => setTplForm({ ...tplForm, is_default: e.target.checked })}
                  className="rounded border-slate-700 bg-slate-950"
                />
                设为默认激活
              </label>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setTplOpen(false)}
              className="px-4 py-2 bg-slate-800 text-slate-200 rounded-lg"
            >
              取消
            </button>
            <button
              type="submit"
              className="px-4 py-2 bg-violet-600 hover:bg-violet-500 text-white font-medium rounded-lg"
            >
              保存模板
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
