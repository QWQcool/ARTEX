import React, { useMemo, useState } from 'react';
import {
  Activity,
  Edit3,
  ExternalLink,
  FileText,
  KeyRound,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  RotateCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { apiFetch } from '../api';
import { ConfirmModal } from '../components/ConfirmModal';
import { CopyButton } from '../components/CopyButton';
import { Drawer } from '../components/Drawer';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from '../components/ui';
import type { AccessMode, AuthType, DeployMode, NodePublic } from '../types';

interface NodesPageProps {
  nodes: NodePublic[];
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
  onEnterNodePanel?: (node: NodePublic) => void;
  onOpenConsole: (node: NodePublic) => void;
  onGoDeploy: (nodeIds: string[]) => void;
  onStartJob: (jobId: string, navigateToDeploy?: boolean) => void;
}

interface NodeFormState {
  name: string;
  host: string;
  ssh_port: number;
  ssh_user: string;
  auth_type: AuthType;
  ssh_password: string;
  ssh_private_key: string;
  ssh_passphrase: string;
  use_sudo: boolean;
  sudo_password: string;
  tags: string;
  deploy_dir: string;
  deploy_mode: DeployMode;
  artex_bind_addr: string;
  artex_port: number;
  artex_url: string;
  access_mode: AccessMode;
  artex_password: string;
}

const EMPTY_FORM: NodeFormState = {
  name: '',
  host: '',
  ssh_port: 22,
  ssh_user: 'root',
  auth_type: 'password',
  ssh_password: '',
  ssh_private_key: '',
  ssh_passphrase: '',
  use_sudo: false,
  sudo_password: '',
  tags: '',
  deploy_dir: '/opt/artex',
  deploy_mode: 'image',
  artex_bind_addr: '127.0.0.1',
  artex_port: 8787,
  artex_url: '',
  access_mode: 'tunnel',
  artex_password: '',
};

export const NodesPage: React.FC<NodesPageProps> = ({
  nodes,
  onRefresh,
  notify,
  onEnterNodePanel,
  onOpenConsole,
  onGoDeploy,
  onStartJob,
}) => {
  const [search, setSearch] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [selected, setSelected] = useState<Record<string, boolean>>({});

  // Add / Edit modal
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<NodeFormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

  // Bulk import modal
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkText, setBulkText] = useState('');
  const [bulkPreview, setBulkPreview] = useState<{
    preview: Array<{
      name: string;
      host: string;
      ssh_port: number;
      ssh_user: string;
      has_password: boolean;
      tags: string[];
    }>;
    errors: Array<{ line: number; raw: string; error: string }>;
  } | null>(null);

  // Detail & logs drawer
  const [detailNode, setDetailNode] = useState<NodePublic | null>(null);
  const [detailLogs, setDetailLogs] = useState('');
  const [detailService, setDetailService] = useState('');
  const [detailLogFilter, setDetailLogFilter] = useState('');
  const [detailContainers, setDetailContainers] = useState<Array<Record<string, unknown>>>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  // Delete confirm modal
  const [deleteTarget, setDeleteTarget] = useState<NodePublic | null>(null);
  const [deleting, setDeleting] = useState(false);

  const allTags = useMemo(() => {
    const s = new Set<string>();
    for (const n of nodes) for (const t of n.tags) s.add(t);
    return Array.from(s).sort();
  }, [nodes]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return nodes.filter((n) => {
      if (tagFilter && !n.tags.includes(tagFilter)) return false;
      if (!q) return true;
      return (
        n.name.toLowerCase().includes(q) ||
        n.host.toLowerCase().includes(q) ||
        n.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [nodes, search, tagFilter]);

  const selectedIds = useMemo(
    () => filtered.filter((n) => selected[n.id]).map((n) => n.id),
    [filtered, selected],
  );

  const filteredLogs = useMemo(() => {
    if (!detailLogFilter.trim()) return detailLogs;
    const kw = detailLogFilter.trim().toLowerCase();
    return detailLogs
      .split('\n')
      .filter((line) => line.toLowerCase().includes(kw))
      .join('\n');
  }, [detailLogs, detailLogFilter]);

  const openAdd = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setFormOpen(true);
  };

  const openEdit = (n: NodePublic) => {
    setEditingId(n.id);
    setForm({
      name: n.name,
      host: n.host,
      ssh_port: n.ssh_port,
      ssh_user: n.ssh_user,
      auth_type: n.auth_type,
      ssh_password: '',
      ssh_private_key: '',
      ssh_passphrase: '',
      use_sudo: n.use_sudo,
      sudo_password: '',
      tags: n.tags.join(', '),
      deploy_dir: n.deploy_dir,
      deploy_mode: n.deploy_mode,
      artex_bind_addr: n.artex_bind_addr,
      artex_port: n.artex_port,
      artex_url: n.artex_url || '',
      access_mode: n.access_mode,
      artex_password: '',
    });
    setFormOpen(true);
  };

  const handleSaveNode = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        name: form.name.trim() || form.host.trim(),
        host: form.host.trim(),
        ssh_port: Number(form.ssh_port) || 22,
        ssh_user: form.ssh_user.trim() || 'root',
        auth_type: form.auth_type,
        use_sudo: form.use_sudo,
        tags: form.tags
          .split(/[,\s]+/)
          .map((t) => t.trim())
          .filter(Boolean),
        deploy_dir: form.deploy_dir.trim() || '/opt/artex',
        deploy_mode: form.deploy_mode,
        artex_bind_addr: form.artex_bind_addr.trim() || '127.0.0.1',
        artex_port: Number(form.artex_port) || 8787,
        access_mode: form.access_mode,
      };
      if (form.artex_url.trim() || editingId) {
        payload.artex_url = form.artex_url.trim();
      }
      if (form.ssh_password) payload.ssh_password = form.ssh_password;
      if (form.ssh_private_key) payload.ssh_private_key = form.ssh_private_key;
      if (form.ssh_passphrase) payload.ssh_passphrase = form.ssh_passphrase;
      if (form.sudo_password) payload.sudo_password = form.sudo_password;
      if (form.artex_password) payload.artex_password = form.artex_password;

      if (editingId) {
        await apiFetch(`/api/nodes/${editingId}`, { method: 'PUT', body: JSON.stringify(payload) });
        notify('success', '服务器节点已更新');
      } else {
        await apiFetch('/api/nodes', { method: 'POST', body: JSON.stringify(payload) });
        notify('success', '服务器节点已添加');
      }
      setFormOpen(false);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleBulkPreview = async () => {
    try {
      const res = await apiFetch<NonNullable<typeof bulkPreview>>('/api/nodes/bulk-import', {
        method: 'POST',
        body: JSON.stringify({ text: bulkText, dry_run: true }),
      });
      setBulkPreview(res);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleBulkImport = async () => {
    try {
      const res = await apiFetch<{ created: NodePublic[]; errors: Array<{ line: number; error: string }> }>(
        '/api/nodes/bulk-import',
        { method: 'POST', body: JSON.stringify({ text: bulkText, dry_run: false }) },
      );
      notify('success', `成功导入 ${res.created.length} 台服务器`);
      setBulkOpen(false);
      setBulkText('');
      setBulkPreview(null);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handlePreflightOne = async (node: NodePublic) => {
    try {
      await apiFetch(`/api/nodes/${node.id}/preflight`, { method: 'POST' });
      notify('success', `${node.name} 环境探测完成`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
      await onRefresh();
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await apiFetch(`/api/nodes/${deleteTarget.id}`, { method: 'DELETE' });
      notify('success', `已移除 ${deleteTarget.name}`);
      setDeleteTarget(null);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  const openDetail = async (node: NodePublic, svc = '') => {
    setDetailNode(node);
    setDetailService(svc);
    setDetailLoading(true);
    setDetailLogs('');
    setDetailContainers([]);
    try {
      const [cRes, lRes] = await Promise.all([
        apiFetch<{ containers: Array<Record<string, unknown>> }>(`/api/nodes/${node.id}/containers`).catch(
          () => ({ containers: [] }),
        ),
        apiFetch<{ logs: string }>(
          `/api/nodes/${node.id}/logs?tail=200${svc ? `&service=${encodeURIComponent(svc)}` : ''}`,
        ).catch((e) => ({ logs: `无法读取日志: ${e instanceof Error ? e.message : String(e)}` })),
      ]);
      setDetailContainers(cRes.containers || []);
      setDetailLogs(lRes.logs || '(无日志输出)');
    } finally {
      setDetailLoading(false);
    }
  };

  const runBatchAction = async (kind: 'preflight' | 'start' | 'restart') => {
    if (selectedIds.length === 0) return;
    try {
      const url = kind === 'preflight' ? '/api/jobs/preflight' : '/api/jobs/lifecycle';
      const body = kind === 'preflight' ? { node_ids: selectedIds } : { action: kind, node_ids: selectedIds };
      const res = await apiFetch<{ job: { id: string } }>(url, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      notify('success', `已发起批量任务 (${selectedIds.length} 台)`);
      onStartJob(res.job.id, false);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const toggleAll = () => {
    if (selectedIds.length === filtered.length && filtered.length > 0) {
      setSelected({});
    } else {
      const next: Record<string, boolean> = {};
      for (const n of filtered) next[n.id] = true;
      setSelected(next);
    }
  };

  const isFiltered = search.trim() !== '' || tagFilter !== '';

  return (
    <div className="space-y-4">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-4 h-4 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索名称 / IP / 标签..."
              className="h-9 pl-9 pr-3 bg-surface border border-line rounded-lg text-sm text-ink placeholder:text-ink-muted w-64 focus:outline-none focus:border-brand"
            />
          </div>
          {allTags.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => setTagFilter('')}
                className={`px-2.5 py-1.5 rounded-lg text-xs border transition-colors ${
                  tagFilter === ''
                    ? 'bg-brand-soft border-brand/40 text-brand-fg'
                    : 'bg-surface border-line text-ink-muted hover:text-ink'
                }`}
              >
                全部
              </button>
              {allTags.map((t) => (
                <button
                  type="button"
                  key={t}
                  onClick={() => setTagFilter(t === tagFilter ? '' : t)}
                  className={`px-2.5 py-1.5 rounded-lg text-xs border transition-colors ${
                    tagFilter === t
                      ? 'bg-brand-soft border-brand/40 text-brand-fg'
                      : 'bg-surface border-line text-ink-muted hover:text-ink'
                  }`}
                >
                  {t}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setBulkOpen(true)}
            className={`px-3.5 py-2 text-sm flex items-center gap-1.5 ${BTN_SECONDARY}`}
          >
            <Upload className="w-4 h-4 text-sky-500" /> 批量导入
          </button>
          <button
            type="button"
            onClick={openAdd}
            className={`px-3.5 py-2 text-sm flex items-center gap-1.5 ${BTN_PRIMARY}`}
          >
            <Plus className="w-4 h-4" /> 添加服务器
          </button>
        </div>
      </div>

      {/* Batch Action Bar */}
      {selectedIds.length > 0 && (
        <div className="bg-brand-soft border border-brand/40 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm text-brand-fg font-medium">已选中 {selectedIds.length} 台服务器</span>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => runBatchAction('preflight')}
              className={`px-3 py-1.5 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
            >
              <Activity className="w-3.5 h-3.5 text-sky-500" /> 批量探测
            </button>
            <button
              type="button"
              onClick={() => runBatchAction('start')}
              className={`px-3 py-1.5 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
            >
              <Play className="w-3.5 h-3.5 text-emerald-500" /> 批量启动
            </button>
            <button
              type="button"
              onClick={() => runBatchAction('restart')}
              className={`px-3 py-1.5 text-xs flex items-center gap-1 ${BTN_SECONDARY}`}
            >
              <RotateCw className="w-3.5 h-3.5 text-amber-500" /> 批量重启
            </button>
            <button
              type="button"
              onClick={() => onGoDeploy(selectedIds)}
              className={`px-3 py-1.5 text-xs flex items-center gap-1 ${BTN_PRIMARY}`}
            >
              <Rocket className="w-3.5 h-3.5" /> 批量部署 ARTEX
            </button>
          </div>
        </div>
      )}

      {/* Nodes Table */}
      <div className="bg-surface border border-line rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-subtle text-ink-muted text-xs border-b border-line">
              <tr>
                <th className="py-3 px-3 w-10">
                  <input
                    type="checkbox"
                    checked={filtered.length > 0 && selectedIds.length === filtered.length}
                    onChange={toggleAll}
                    disabled={filtered.length === 0}
                  />
                </th>
                <th className="py-3 px-3">节点名称 / SSH 地址</th>
                <th className="py-3 px-3">状态</th>
                <th className="py-3 px-3">系统 & 资源</th>
                <th className="py-3 px-3">Docker / 版本</th>
                <th className="py-3 px-3">标签</th>
                <th className="py-3 px-3 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-14 text-center">
                    {nodes.length === 0 ? (
                      <div className="space-y-3">
                        <div className="text-sm text-ink-muted">尚未纳管任何服务器节点</div>
                        <div className="flex justify-center gap-2">
                          <button
                            type="button"
                            onClick={openAdd}
                            className={`px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
                          >
                            <Plus className="w-3.5 h-3.5" /> 添加服务器
                          </button>
                          <button
                            type="button"
                            onClick={() => setBulkOpen(true)}
                            className={`px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
                          >
                            <Upload className="w-3.5 h-3.5 text-sky-500" /> 批量导入
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <div className="text-sm text-ink-muted">暂无匹配的服务器节点</div>
                        {isFiltered && (
                          <button
                            type="button"
                            onClick={() => {
                              setSearch('');
                              setTagFilter('');
                            }}
                            className="text-xs text-brand-fg hover:underline"
                          >
                            清除搜索与标签筛选
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ) : (
                filtered.map((n) => (
                  <tr key={n.id} className="hover:bg-subtle/60 transition-colors">
                    <td className="py-3 px-3">
                      <input
                        type="checkbox"
                        checked={Boolean(selected[n.id])}
                        onChange={(e) => setSelected((prev) => ({ ...prev, [n.id]: e.target.checked }))}
                      />
                    </td>
                    <td className="py-3 px-3">
                      <div className="font-medium text-ink">{n.name}</div>
                      <div className="text-xs text-ink-muted font-mono">
                        {n.access_mode === 'direct' && !n.has_ssh_password && !n.has_ssh_private_key
                          ? '免 SSH 直连'
                          : `${n.ssh_user}@${n.host}:${n.ssh_port} · ${n.auth_type === 'key' ? '私钥' : '密码'}${n.use_sudo ? ' + sudo' : ''}`}
                      </div>
                      <div className="text-[11px] text-ink-muted font-mono">
                        {n.artex_url ? `URL · ${n.artex_url}` : `${n.deploy_dir} · ${n.access_mode === 'tunnel' ? 'SSH隧道' : '直连'}:${n.artex_port}`}
                      </div>
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex flex-col gap-1 items-start">
                        <StatusBadge status={n.status} />
                        {n.artex_initialized && (
                          <span className="text-[11px] text-emerald-600 dark:text-emerald-400 flex items-center gap-1">
                            <KeyRound className="w-3 h-3" /> 已初始化
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-xs text-ink-secondary">
                      <div>{n.os_info?.prettyName || n.os_info?.id || '-'}</div>
                      <div className="text-ink-muted">
                        {n.os_info?.arch || '-'} · {n.os_info?.cpus || '-'}C /{' '}
                        {n.os_info?.memTotalMb ? `${Math.round(n.os_info.memTotalMb / 1024)}G` : '-'} · 磁盘余{' '}
                        {n.os_info?.diskFreeGb ?? '-'}G
                      </div>
                    </td>
                    <td className="py-3 px-3 text-xs text-ink-secondary">
                      <div>
                        Docker: {n.docker_info?.running ? '运行中' : n.docker_info?.installed ? '未启动' : '未检测'}
                      </div>
                      <div className="text-ink-muted">
                        ARTEX: <span className="font-mono">{n.artex_version || '-'}</span>
                      </div>
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex flex-wrap gap-1">
                        {n.tags.map((t) => (
                          <span key={t} className="px-2 py-0.5 text-xs rounded bg-muted-bg text-ink-secondary">
                            {t}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => (onEnterNodePanel ? onEnterNodePanel(n) : onOpenConsole(n))}
                          title="进入 ARTEX 子面板 (免密反代)"
                          className="p-1.5 rounded-lg text-brand-fg hover:bg-brand-soft"
                        >
                          <ExternalLink className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenConsole(n)}
                          title="查看 SSH 隧道与管理员密码"
                          className="p-1.5 rounded-lg text-ink-secondary hover:text-ink hover:bg-muted-bg"
                        >
                          <KeyRound className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => openDetail(n)}
                          title="容器详情与实时日志"
                          className="p-1.5 rounded-lg text-sky-500 hover:bg-sky-500/15"
                        >
                          <FileText className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handlePreflightOne(n)}
                          title="环境探测"
                          className="p-1.5 rounded-lg text-emerald-500 hover:bg-emerald-500/15"
                        >
                          <RefreshCw className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => openEdit(n)}
                          title="编辑配置"
                          className="p-1.5 rounded-lg text-ink-secondary hover:bg-subtle"
                        >
                          <Edit3 className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(n)}
                          title="删除节点"
                          className="p-1.5 rounded-lg text-rose-500 hover:bg-rose-500/15"
                        >
                          <Trash2 className="w-4 h-4" />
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

      {/* Add/Edit Node Modal */}
      <Modal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editingId ? '编辑服务器节点' : '添加服务器节点'}
        subtitle="凭据采用本地 AES-256-GCM 加密存储，编辑时留空密码字段将保留原有凭据。"
      >
        <form onSubmit={handleSaveNode} className="space-y-4 text-sm">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-ink-muted mb-1">节点别名</label>
              <input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="例如: hk-scanner-01"
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">服务器 IP / 域名 *</label>
              <input
                required
                value={form.host}
                onChange={(e) => setForm({ ...form, host: e.target.value })}
                placeholder="192.168.1.10 或 host.docker.internal"
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">SSH 端口</label>
              <input
                type="number"
                value={form.ssh_port}
                onChange={(e) => setForm({ ...form, ssh_port: Number(e.target.value) })}
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">SSH 用户名</label>
              <input
                value={form.ssh_user}
                onChange={(e) => setForm({ ...form, ssh_user: e.target.value })}
                className={INPUT_CLS}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-ink-muted mb-1">SSH 认证方式</label>
              <select
                value={form.auth_type}
                onChange={(e) => setForm({ ...form, auth_type: e.target.value as AuthType })}
                className={SELECT_CLS}
              >
                <option value="password">密码认证</option>
                <option value="key">SSH 私钥</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">标签（逗号分隔）</label>
              <input
                value={form.tags}
                onChange={(e) => setForm({ ...form, tags: e.target.value })}
                placeholder="prod, hk, edge"
                className={INPUT_CLS}
              />
            </div>
          </div>

          {form.auth_type === 'password' ? (
            <div>
              <label className="block text-xs text-ink-muted mb-1">
                SSH 密码 {editingId ? '(留空保持不变)' : ''}
              </label>
              <input
                type="password"
                value={form.ssh_password}
                onChange={(e) => setForm({ ...form, ssh_password: e.target.value })}
                className={INPUT_CLS}
              />
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <label className="block text-xs text-ink-muted mb-1">SSH 私钥内容 (PEM/OpenSSH)</label>
                <textarea
                  rows={4}
                  value={form.ssh_private_key}
                  onChange={(e) => setForm({ ...form, ssh_private_key: e.target.value })}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                  className={`${TEXTAREA_CLS} font-mono text-xs`}
                />
              </div>
              <div>
                <label className="block text-xs text-ink-muted mb-1">私钥口令 Passphrase（如无请留空）</label>
                <input
                  type="password"
                  value={form.ssh_passphrase}
                  onChange={(e) => setForm({ ...form, ssh_passphrase: e.target.value })}
                  className={INPUT_CLS}
                />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs text-ink-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={form.use_sudo}
                onChange={(e) => setForm({ ...form, use_sudo: e.target.checked })}
              />
              非 root 账号使用 sudo 提权
            </label>
            {form.use_sudo && (
              <input
                type="password"
                value={form.sudo_password}
                onChange={(e) => setForm({ ...form, sudo_password: e.target.value })}
                placeholder="sudo 密码（免密 sudo 可留空）"
                className={`flex-1 min-w-52 ${INPUT_CLS} text-xs`}
              />
            )}
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 pt-2 border-t border-line">
            <div className="col-span-2">
              <label className="block text-xs text-ink-muted mb-1">部署目录</label>
              <input
                value={form.deploy_dir}
                onChange={(e) => setForm({ ...form, deploy_dir: e.target.value })}
                className={`${INPUT_CLS} font-mono text-xs`}
              />
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">ARTEX 端口</label>
              <input
                type="number"
                value={form.artex_port}
                onChange={(e) => setForm({ ...form, artex_port: Number(e.target.value) })}
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-xs text-ink-muted mb-1">控制访问模式</label>
              <select
                value={form.access_mode}
                onChange={(e) => setForm({ ...form, access_mode: e.target.value as AccessMode })}
                className={`${SELECT_CLS} text-xs`}
              >
                <option value="tunnel">SSH 隧道</option>
                <option value="direct">直连主机端口</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs text-ink-muted mb-1">
              ARTEX 访问 URL（可选，支持 Nginx 子路径，如 http://IP/随机后缀/）
            </label>
            <input
              value={form.artex_url}
              onChange={(e) => setForm({ ...form, artex_url: e.target.value })}
              placeholder="http://192.3.8.154/lxr17ohs7de2f0/"
              className={`${INPUT_CLS} font-mono text-xs`}
            />
          </div>

          <div>
            <label className="block text-xs text-ink-muted mb-1">
              已有 ARTEX 管理员密码（可选，用于纳管已部署节点）
            </label>
            <input
              type="password"
              value={form.artex_password}
              onChange={(e) => setForm({ ...form, artex_password: e.target.value })}
              placeholder="留空则在部署时自动生成并保存"
              className={INPUT_CLS}
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setFormOpen(false)} className={`px-4 py-2 ${BTN_SECONDARY}`}>
              取消
            </button>
            <button type="submit" disabled={saving} className={`px-4 py-2 ${BTN_PRIMARY}`}>
              {saving ? '保存中...' : '保存节点'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Bulk Import Modal */}
      <Modal
        open={bulkOpen}
        onClose={() => setBulkOpen(false)}
        title="批量导入服务器"
        subtitle="支持冒号格式 (host:port:user:password[:name[:tags]]) 或 CSV (host,port,user,password,name,tags)"
        maxWidth="max-w-3xl"
      >
        <div className="space-y-4">
          <textarea
            rows={7}
            value={bulkText}
            onChange={(e) => {
              setBulkText(e.target.value);
              if (bulkPreview) setBulkPreview(null);
            }}
            placeholder={`# 示例（# 开头为注释）:\n10.0.0.11:22:root:Pass123!:hk-node-1:hk,prod\n10.0.0.12:2222:ops:OpsPass!:jp-node-2:jp\n127.0.0.1,2221,root,artexsim123,sim-node-1,sim`}
            className={`${TEXTAREA_CLS} font-mono text-xs`}
          />

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleBulkPreview}
              disabled={!bulkText.trim()}
              className={`px-3.5 py-2 text-sm ${BTN_SECONDARY}`}
            >
              1. 解析预览
            </button>
            <button
              type="button"
              onClick={handleBulkImport}
              disabled={!bulkPreview || bulkPreview.preview.length === 0}
              className={`px-4 py-2 text-sm ${BTN_PRIMARY}`}
            >
              2. 确认批量导入
            </button>
            {!bulkPreview && bulkText.trim() && (
              <span className="text-xs text-ink-muted">请先点击「解析预览」校验格式后再导入</span>
            )}
          </div>

          {bulkPreview && (
            <div className="space-y-2 border-t border-line pt-3">
              <div className="text-xs text-ink-secondary">
                解析成功 <span className="text-emerald-600 dark:text-emerald-400 font-semibold">{bulkPreview.preview.length}</span> 条，错误{' '}
                <span className="text-rose-600 dark:text-rose-400 font-semibold">{bulkPreview.errors.length}</span> 条
              </div>
              {bulkPreview.errors.length > 0 && (
                <div className="bg-rose-500/10 border border-rose-500/30 rounded-lg p-2.5 text-xs text-rose-600 dark:text-rose-300 space-y-1">
                  {bulkPreview.errors.map((err) => (
                    <div key={err.line}>
                      第 {err.line} 行: {err.error} ({err.raw})
                    </div>
                  ))}
                </div>
              )}
              {bulkPreview.preview.length > 0 && (
                <div className="max-h-48 overflow-y-auto border border-line rounded-lg">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-subtle text-ink-muted">
                      <tr>
                        <th className="p-2">名称</th>
                        <th className="p-2">主机</th>
                        <th className="p-2">端口</th>
                        <th className="p-2">用户</th>
                        <th className="p-2">标签</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {bulkPreview.preview.map((item, idx) => (
                        <tr key={idx}>
                          <td className="p-2 text-ink">{item.name}</td>
                          <td className="p-2 font-mono text-ink-secondary">{item.host}</td>
                          <td className="p-2">{item.ssh_port}</td>
                          <td className="p-2">{item.ssh_user}</td>
                          <td className="p-2">{item.tags.join(', ')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </Modal>

      {/* Node Detail & Logs Drawer */}
      <Drawer
        open={Boolean(detailNode)}
        onClose={() => setDetailNode(null)}
        title={detailNode ? `节点详情 · ${detailNode.name}` : ''}
        subtitle={detailNode ? `${detailNode.ssh_user}@${detailNode.host}:${detailNode.ssh_port} · ${detailNode.deploy_dir}` : ''}
        maxWidth="max-w-3xl"
      >
        {detailNode && (
          <div className="space-y-5">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
              <div className="bg-subtle p-3 rounded-lg border border-line">
                <div className="text-ink-muted">操作系统</div>
                <div className="text-ink mt-1 font-medium">{detailNode.os_info?.prettyName || '-'}</div>
              </div>
              <div className="bg-subtle p-3 rounded-lg border border-line">
                <div className="text-ink-muted">架构 / SELinux</div>
                <div className="text-ink mt-1 font-medium">
                  {detailNode.os_info?.arch || '-'} / {detailNode.os_info?.selinux || '-'}
                </div>
              </div>
              <div className="bg-subtle p-3 rounded-lg border border-line">
                <div className="text-ink-muted">Docker 引擎</div>
                <div className="text-ink mt-1 truncate font-medium">{detailNode.docker_info?.version || '-'}</div>
              </div>
              <div className="bg-subtle p-3 rounded-lg border border-line">
                <div className="text-ink-muted">Buildx / Compose v2</div>
                <div className="text-ink mt-1 font-medium">
                  {detailNode.docker_info?.buildx ? 'Buildx ✓' : '✗'} ·{' '}
                  {detailNode.docker_info?.composeV2 ? 'Compose ✓' : '✗'}
                </div>
              </div>
            </div>

            {detailContainers.length > 0 && (
              <div>
                <h4 className="text-xs font-semibold text-ink-secondary mb-2">Compose 容器状态</h4>
                <div className="border border-line rounded-lg overflow-hidden">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-subtle text-ink-muted">
                      <tr>
                        <th className="p-2.5">服务</th>
                        <th className="p-2.5">状态</th>
                        <th className="p-2.5">健康 / 端口</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {detailContainers.map((c, idx) => (
                        <tr key={idx}>
                          <td className="p-2.5 font-mono text-ink">{String(c.Service || c.Name || '-')}</td>
                          <td className="p-2.5">
                            <StatusBadge status={String(c.State || 'unknown')} label={String(c.Status || c.State || '')} />
                          </td>
                          <td className="p-2.5 font-mono text-ink-muted">{String(c.Ports || c.Health || '-')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-ink-secondary">容器日志 (最近 200 行)</h4>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    value={detailLogFilter}
                    onChange={(e) => setDetailLogFilter(e.target.value)}
                    placeholder="过滤关键字..."
                    className="h-7 px-2.5 bg-canvas border border-line rounded-md text-xs text-ink placeholder:text-ink-muted w-40 focus:outline-none focus:border-brand"
                  />
                  <select
                    value={detailService}
                    onChange={(e) => openDetail(detailNode, e.target.value)}
                    className="h-7 px-2 bg-canvas border border-line rounded-md text-xs text-ink"
                  >
                    <option value="">全部服务</option>
                    <option value="artex">artex</option>
                    <option value="artex-runner">artex-runner</option>
                    <option value="postgres">postgres</option>
                  </select>
                  <CopyButton text={filteredLogs} label="复制日志" />
                  <button
                    type="button"
                    onClick={() => openDetail(detailNode, detailService)}
                    className={`px-2.5 py-1 text-xs ${BTN_SECONDARY}`}
                  >
                    刷新
                  </button>
                </div>
              </div>
              <pre className="bg-terminal border border-line rounded-lg p-3.5 text-xs font-mono text-terminal-ink max-h-[55vh] overflow-y-auto whitespace-pre-wrap">
                {detailLoading ? '正在通过 SSH 读取日志...' : filteredLogs || '(无匹配日志)'}
              </pre>
            </div>
          </div>
        )}
      </Drawer>

      {/* Delete Confirm Modal */}
      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleConfirmDelete}
        title="确认移除服务器"
        message={deleteTarget ? `确定从 ArtexFleet 列表中移除服务器 "${deleteTarget.name}" (${deleteTarget.host})？此操作不会卸载目标机上已部署的 ARTEX 容器。` : ''}
        confirmLabel="确认移除"
        busy={deleting}
      />
    </div>
  );
};
