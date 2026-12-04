import React, { useEffect, useState } from 'react';
import {
  ArrowUpCircle,
  Cpu,
  Download,
  FolderSync,
  HardDriveDownload,
  Play,
  RotateCw,
  Square,
  Trash2,
} from 'lucide-react';
import { apiFetch, openJobStream, withTokenQuery } from '../api';
import { ConfirmModal } from '../components/ConfirmModal';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS } from '../components/ui';
import type { BackupRecord, HealthInfo, JobRecord, NavTab, NodePublic } from '../types';

interface OperationsPageProps {
  nodes: NodePublic[];
  backups: BackupRecord[];
  defaults: HealthInfo['defaults'] | null;
  onNavigate?: (tab: NavTab) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type OpsTab = 'lifecycle' | 'skills' | 'backups';

export const OperationsPage: React.FC<OperationsPageProps> = ({
  nodes,
  backups,
  defaults,
  onNavigate,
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

  // Confirm delete backup
  const [confirmDelete, setConfirmDelete] = useState<{
    kind: 'backup';
    id: string;
    label: string;
  } | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (defaults?.skills_dir && !skillsDir) setSkillsDir(defaults.skills_dir);
  }, [defaults, skillsDir]);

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

  const handleConfirmDelete = async () => {
    if (!confirmDelete) return;
    setDeleting(true);
    try {
      await apiFetch(`/api/backups/${confirmDelete.id}`, { method: 'DELETE' });
      notify('success', '备份已删除');
      setConfirmDelete(null);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  const tabs: Array<{ id: OpsTab; label: string }> = [
    { id: 'lifecycle', label: '生命周期管理' },
    { id: 'skills', label: 'Skills 批量同步' },
    { id: 'backups', label: '完整备份与下载' },
  ];

  const noSelection = selectedIds.length === 0;

  return (
    <div className="space-y-6">
      {/* Target Nodes Selector Bar */}
      <div className="bg-surface border border-line rounded-xl p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <span className="text-sm font-semibold text-ink">
            选择操作目标节点 ({selectedIds.length}/{nodes.length})
          </span>
          <div className="flex gap-3 text-xs">
            <button type="button" onClick={() => setSelectedIds(nodes.map((n) => n.id))} className="text-brand-fg hover:underline">
              全选
            </button>
            <button
              type="button"
              onClick={() => setSelectedIds(nodes.filter((n) => n.status === 'running').map((n) => n.id))}
              className="text-emerald-600 dark:text-emerald-400 hover:underline"
            >
              仅运行中
            </button>
            <button type="button" onClick={() => setSelectedIds([])} className="text-ink-muted hover:text-ink">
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
                    ? 'bg-brand-soft border-brand/50 text-brand-fg'
                    : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                }`}
              >
                <span>{n.name}</span>
                <StatusBadge status={n.status} />
              </button>
            );
          })}
          {nodes.length === 0 && <span className="text-xs text-ink-muted">暂无纳管节点</span>}
        </div>
      </div>

      {/* Sub Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
        <div className="flex flex-wrap gap-2">
          {tabs.map((t) => (
            <button
              type="button"
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`px-4 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                tab === t.id ? 'bg-primary text-primary-ink' : 'text-ink-muted hover:text-ink hover:bg-subtle'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        {onNavigate && (
          <button
            type="button"
            onClick={() => onNavigate('llm')}
            className="text-xs text-brand-fg hover:underline inline-flex items-center gap-1"
          >
            <Cpu className="w-3.5 h-3.5" /> 前往 LLM 模型中心 →
          </button>
        )}
      </div>

      {/* Tab Content */}
      {tab === 'lifecycle' && (
        <div className="bg-surface border border-line rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={noSelection}
              onClick={() => runLifecycle('start')}
              className="px-4 py-2 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 rounded-lg text-sm flex items-center gap-1.5 disabled:bg-muted-bg disabled:text-ink-muted disabled:border-line disabled:cursor-not-allowed transition-colors"
            >
              <Play className="w-4 h-4" /> 批量启动
            </button>
            <button
              type="button"
              disabled={noSelection}
              onClick={() => runLifecycle('stop')}
              className="px-4 py-2 bg-zinc-500/10 hover:bg-zinc-500/20 text-ink-secondary border border-line-strong rounded-lg text-sm flex items-center gap-1.5 disabled:bg-muted-bg disabled:text-ink-muted disabled:border-line disabled:cursor-not-allowed transition-colors"
            >
              <Square className="w-4 h-4" /> 批量停止
            </button>
            <button
              type="button"
              disabled={noSelection}
              onClick={() => runLifecycle('restart')}
              className="px-4 py-2 bg-amber-500/15 hover:bg-amber-500/25 text-amber-700 dark:text-amber-300 border border-amber-500/30 rounded-lg text-sm flex items-center gap-1.5 disabled:bg-muted-bg disabled:text-ink-muted disabled:border-line disabled:cursor-not-allowed transition-colors"
            >
              <RotateCw className="w-4 h-4" /> 批量重启
            </button>
            <button
              type="button"
              disabled={noSelection}
              onClick={() => setUninstallOpen(true)}
              className="px-4 py-2 bg-rose-500/15 hover:bg-rose-500/25 text-rose-700 dark:text-rose-300 border border-rose-500/30 rounded-lg text-sm flex items-center gap-1.5 disabled:bg-muted-bg disabled:text-ink-muted disabled:border-line disabled:cursor-not-allowed transition-colors"
            >
              <Trash2 className="w-4 h-4" /> 批量卸载
            </button>
          </div>

          <div className="pt-3 border-t border-line flex flex-wrap items-center gap-3">
            <input
              value={upgradeTag}
              onChange={(e) => setUpgradeTag(e.target.value)}
              placeholder="镜像模式升级 Tag（留空沿用当前 Tag；源码模式自动 git pull）"
              className={`${INPUT_CLS} max-w-md text-xs`}
            />
            <button
              type="button"
              disabled={noSelection}
              onClick={() => runLifecycle('upgrade')}
              className={`px-4 py-2 text-sm flex items-center gap-1.5 ${BTN_PRIMARY}`}
            >
              <ArrowUpCircle className="w-4 h-4" /> 批量滚动升级
            </button>
          </div>
          {noSelection && (
            <div className="text-xs text-ink-muted">请在上方选择至少一台目标服务器以启用批量生命周期操作。</div>
          )}
        </div>
      )}

      {tab === 'skills' && (
        <div className="bg-surface border border-line rounded-xl p-5 space-y-4">
          <div className="text-xs text-ink-muted">
            通过 SFTP 将本地的 <code className="text-ink font-mono">skills/</code> 目录同步到各节点{' '}
            <code className="text-ink font-mono">&lt;deploy_dir&gt;/skills</code>，ARTEX 容器挂载即生效，无需重启。
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <input
              value={skillsDir}
              onChange={(e) => setSkillsDir(e.target.value)}
              placeholder="本地 skills 目录绝对路径"
              className={`flex-1 min-w-72 ${INPUT_CLS} font-mono text-xs`}
            />
            <button
              type="button"
              onClick={handleSyncSkills}
              disabled={noSelection}
              className={`px-4 py-2 text-sm flex items-center gap-1.5 ${BTN_PRIMARY}`}
            >
              <FolderSync className="w-4 h-4" /> 批量同步 Skills
            </button>
          </div>
        </div>
      )}

      {tab === 'backups' && (
        <div className="space-y-4">
          <div className="bg-surface border border-line rounded-xl p-5 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-ink-muted">
              完整备份包含 <code className="text-ink font-mono">pg_dump</code> 导出、
              <code className="text-ink font-mono">data/</code> 以及{' '}
              <code className="text-emerald-600 dark:text-emerald-300 font-mono">keys/secret.key</code>
              （缺少密钥将无法解密库内凭据）。
            </div>
            <button
              type="button"
              onClick={handleBatchBackup}
              disabled={noSelection}
              className={`px-4 py-2 text-sm flex items-center gap-1.5 ${BTN_PRIMARY}`}
            >
              <HardDriveDownload className="w-4 h-4" /> 立即批量备份
            </button>
          </div>

          <div className="bg-surface border border-line rounded-xl overflow-hidden">
            <table className="w-full text-sm text-left">
              <thead className="bg-subtle text-xs text-ink-muted border-b border-line">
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
              <tbody className="divide-y divide-line">
                {backups.map((b) => (
                  <tr key={b.id}>
                    <td className="p-3 text-ink font-medium">{b.node_name}</td>
                    <td className="p-3 text-xs font-mono text-ink-secondary">{b.file_name}</td>
                    <td className="p-3 text-xs text-ink-muted">{(b.size_bytes / 1024).toFixed(1)} KB</td>
                    <td className="p-3">
                      <StatusBadge
                        status={b.includes_keys ? 'success' : 'error'}
                        label={b.includes_keys ? '含 secret.key' : '缺少 keys'}
                      />
                    </td>
                    <td className="p-3 text-xs font-mono text-ink-muted">{b.sha256.slice(0, 12)}...</td>
                    <td className="p-3 text-xs text-ink-muted">{new Date(b.created_at).toLocaleString()}</td>
                    <td className="p-3 text-right space-x-3">
                      <a
                        href={withTokenQuery(`/api/backups/${b.id}/download`)}
                        className="inline-flex items-center gap-1 text-xs text-brand-fg hover:underline"
                      >
                        <Download className="w-3.5 h-3.5" /> 下载
                      </a>
                      <button
                        type="button"
                        onClick={() =>
                          setConfirmDelete({ kind: 'backup', id: b.id, label: b.file_name })
                        }
                        className="text-xs text-rose-500 hover:underline"
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
                {backups.length === 0 && (
                  <tr>
                    <td colSpan={7} className="p-8 text-center text-xs text-ink-muted">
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
        <div className="bg-surface border border-line rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-ink">
              当前执行任务: {opsJob.kind} ({opsJob.succeeded_nodes}/{opsJob.total_nodes})
            </span>
            <StatusBadge status={opsJob.status} />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {(opsJob.nodes || []).map((jn) => (
              <div key={jn.node_id} className="bg-subtle border border-line rounded-lg p-3">
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs font-medium text-ink">{jn.node_name}</span>
                  <StatusBadge status={jn.status} />
                </div>
                {jn.error && <div className="text-xs text-rose-500 mb-1">{jn.error}</div>}
                <pre className="bg-terminal text-terminal-ink rounded p-2 text-[11px] font-mono max-h-36 overflow-y-auto whitespace-pre-wrap">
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
          <label className="flex items-center gap-2 text-ink-secondary cursor-pointer">
            <input
              type="checkbox"
              checked={removeVolumes}
              onChange={(e) => setRemoveVolumes(e.target.checked)}
            />
            同时清理 Docker 数据卷（<code className="text-rose-500">pgdata</code> 数据库将被清空）
          </label>
          <label className="flex items-center gap-2 text-ink-secondary cursor-pointer">
            <input
              type="checkbox"
              checked={removeFiles}
              onChange={(e) => setRemoveFiles(e.target.checked)}
            />
            同时删除部署目录（含 <code className="text-rose-500">data/</code>、<code className="text-rose-500">keys/</code>、<code className="text-rose-500">.env</code>）
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setUninstallOpen(false)} className={`px-4 py-2 ${BTN_SECONDARY}`}>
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

      {/* Delete Backup Confirm Modal */}
      <ConfirmModal
        open={Boolean(confirmDelete)}
        onClose={() => setConfirmDelete(null)}
        onConfirm={handleConfirmDelete}
        title="确认删除本地备份"
        message={
          confirmDelete
            ? `确定删除备份文件 "${confirmDelete.label}"？删除后不可恢复。`
            : ''
        }
        confirmLabel="确认删除"
        busy={deleting}
      />
    </div>
  );
};
