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
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import type { AccessMode, AuthType, DeployMode, NodePublic } from '../types';

interface NodesPageProps {
  nodes: NodePublic[];
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error', msg: string) => void;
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
  access_mode: 'tunnel',
  artex_password: '',
};

export const NodesPage: React.FC<NodesPageProps> = ({
  nodes,
  onRefresh,
  notify,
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

  // Detail & logs modal
  const [detailNode, setDetailNode] = useState<NodePublic | null>(null);
  const [detailLogs, setDetailLogs] = useState('');
  const [detailService, setDetailService] = useState('');
  const [detailContainers, setDetailContainers] = useState<Array<Record<string, unknown>>>([]);
  const [detailLoading, setDetailLoading] = useState(false);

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

  const handleDeleteNode = async (node: NodePublic) => {
    if (!window.confirm(`确定从列表中移除服务器 "${node.name}"？`)) return;
    try {
      await apiFetch(`/api/nodes/${node.id}`, { method: 'DELETE' });
      notify('success', `已移除 ${node.name}`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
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

  return (
    <div className="space-y-4">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索名称 / IP / 标签..."
              className="pl-9 pr-3 py-2 bg-slate-900 border border-slate-800 rounded-lg text-sm text-slate-100 w-64 focus:outline-none focus:border-violet-500"
            />
          </div>
          {allTags.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => setTagFilter('')}
                className={`px-2.5 py-1.5 rounded-lg text-xs border ${
                  tagFilter === ''
                    ? 'bg-violet-600/20 border-violet-500 text-violet-300'
                    : 'bg-slate-900 border-slate-800 text-slate-400'
                }`}
              >
                全部
              </button>
              {allTags.map((t) => (
                <button
                  type="button"
                  key={t}
                  onClick={() => setTagFilter(t === tagFilter ? '' : t)}
                  className={`px-2.5 py-1.5 rounded-lg text-xs border ${
                    tagFilter === t
                      ? 'bg-violet-600/20 border-violet-500 text-violet-300'
                      : 'bg-slate-900 border-slate-800 text-slate-400'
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
            className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 text-slate-100 text-sm rounded-lg border border-slate-700 flex items-center gap-1.5"
          >
            <Upload className="w-4 h-4 text-sky-400" /> 批量导入
          </button>
          <button
            type="button"
            onClick={openAdd}
            className="px-3.5 py-2 bg-violet-600 hover:bg-violet-500 text-white text-sm font-medium rounded-lg flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4" /> 添加服务器
          </button>
        </div>
      </div>

      {/* Batch Action Bar */}
      {selectedIds.length > 0 && (
        <div className="bg-violet-950/40 border border-violet-500/40 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm text-violet-200 font-medium">已选中 {selectedIds.length} 台服务器</span>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => runBatchAction('preflight')}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs text-slate-100 rounded-lg border border-slate-700 flex items-center gap-1"
            >
              <Activity className="w-3.5 h-3.5 text-sky-400" /> 批量探测
            </button>
            <button
              type="button"
              onClick={() => runBatchAction('start')}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs text-slate-100 rounded-lg border border-slate-700 flex items-center gap-1"
            >
              <Play className="w-3.5 h-3.5 text-emerald-400" /> 批量启动
            </button>
            <button
              type="button"
              onClick={() => runBatchAction('restart')}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs text-slate-100 rounded-lg border border-slate-700 flex items-center gap-1"
            >
              <RotateCw className="w-3.5 h-3.5 text-amber-400" /> 批量重启
            </button>
            <button
              type="button"
              onClick={() => onGoDeploy(selectedIds)}
              className="px-3 py-1.5 bg-violet-600 hover:bg-violet-500 text-xs text-white font-medium rounded-lg flex items-center gap-1"
            >
              <Rocket className="w-3.5 h-3.5" /> 批量部署 ARTEX
            </button>
          </div>
        </div>
      )}

      {/* Nodes Table */}
      <div className="bg-slate-900/80 border border-slate-800 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-950/70 text-slate-400 text-xs border-b border-slate-800">
              <tr>
                <th className="py-3 px-3 w-10">
                  <input
                    type="checkbox"
                    checked={filtered.length > 0 && selectedIds.length === filtered.length}
                    onChange={toggleAll}
                    className="rounded border-slate-700 bg-slate-900"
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
            <tbody className="divide-y divide-slate-800/80">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-slate-400">
                    暂无匹配的服务器节点
                  </td>
                </tr>
              ) : (
                filtered.map((n) => (
                  <tr key={n.id} className="hover:bg-slate-800/30 transition-colors">
                    <td className="py-3 px-3">
                      <input
                        type="checkbox"
                        checked={Boolean(selected[n.id])}
                        onChange={(e) => setSelected((prev) => ({ ...prev, [n.id]: e.target.checked }))}
                        className="rounded border-slate-700 bg-slate-900"
                      />
                    </td>
                    <td className="py-3 px-3">
                      <div className="font-medium text-slate-100">{n.name}</div>
                      <div className="text-xs text-slate-400 font-mono">
                        {n.ssh_user}@{n.host}:{n.ssh_port} · {n.auth_type === 'key' ? '私钥' : '密码'}
                        {n.use_sudo ? ' + sudo' : ''}
                      </div>
                      <div className="text-[11px] text-slate-500 font-mono">
                        {n.deploy_dir} · {n.access_mode === 'tunnel' ? 'SSH隧道' : '直连'}:{n.artex_port}
                      </div>
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex flex-col gap-1 items-start">
                        <StatusBadge status={n.status} />
                        {n.artex_initialized && (
                          <span className="text-[11px] text-emerald-400 flex items-center gap-1">
                            <KeyRound className="w-3 h-3" /> 已初始化
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-xs text-slate-300">
                      <div>{n.os_info?.prettyName || n.os_info?.id || '-'}</div>
                      <div className="text-slate-400">
                        {n.os_info?.arch || '-'} · {n.os_info?.cpus || '-'}C /{' '}
                        {n.os_info?.memTotalMb ? `${Math.round(n.os_info.memTotalMb / 1024)}G` : '-'} · 磁盘余{' '}
                        {n.os_info?.diskFreeGb ?? '-'}G
                      </div>
                    </td>
                    <td className="py-3 px-3 text-xs text-slate-300">
                      <div>
                        Docker: {n.docker_info?.running ? '运行中' : n.docker_info?.installed ? '未启动' : '未检测'}
                      </div>
                      <div className="text-slate-400">
                        ARTEX: <span className="font-mono">{n.artex_version || '-'}</span>
                      </div>
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex flex-wrap gap-1">
                        {n.tags.map((t) => (
                          <span key={t} className="px-2 py-0.5 text-xs rounded bg-slate-800 text-slate-300">
                            {t}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => onOpenConsole(n)}
                          title="打开 ARTEX 控制台"
                          className="p-1.5 rounded-lg text-violet-400 hover:bg-violet-500/15"
                        >
                          <ExternalLink className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => openDetail(n)}
                          title="容器详情与实时日志"
                          className="p-1.5 rounded-lg text-sky-400 hover:bg-sky-500/15"
                        >
                          <FileText className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handlePreflightOne(n)}
                          title="环境探测"
                          className="p-1.5 rounded-lg text-emerald-400 hover:bg-emerald-500/15"
                        >
                          <RefreshCw className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => openEdit(n)}
                          title="编辑配置"
                          className="p-1.5 rounded-lg text-slate-300 hover:bg-slate-700"
                        >
                          <Edit3 className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteNode(n)}
                          title="删除节点"
                          className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/15"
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
              <label className="block text-xs text-slate-400 mb-1">节点别名</label>
              <input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="例如: hk-scanner-01"
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">服务器 IP / 域名 *</label>
              <input
                required
                value={form.host}
                onChange={(e) => setForm({ ...form, host: e.target.value })}
                placeholder="192.168.1.10 或 host.docker.internal"
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">SSH 端口</label>
              <input
                type="number"
                value={form.ssh_port}
                onChange={(e) => setForm({ ...form, ssh_port: Number(e.target.value) })}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">SSH 用户名</label>
              <input
                value={form.ssh_user}
                onChange={(e) => setForm({ ...form, ssh_user: e.target.value })}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">SSH 认证方式</label>
              <select
                value={form.auth_type}
                onChange={(e) => setForm({ ...form, auth_type: e.target.value as AuthType })}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              >
                <option value="password">密码认证</option>
                <option value="key">SSH 私钥</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">标签（逗号分隔）</label>
              <input
                value={form.tags}
                onChange={(e) => setForm({ ...form, tags: e.target.value })}
                placeholder="prod, hk, edge"
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              />
            </div>
          </div>

          {form.auth_type === 'password' ? (
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                SSH 密码 {editingId ? '(留空保持不变)' : ''}
              </label>
              <input
                type="password"
                value={form.ssh_password}
                onChange={(e) => setForm({ ...form, ssh_password: e.target.value })}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              />
            </div>
          ) : (
            <div className="space-y-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">SSH 私钥内容 (PEM/OpenSSH)</label>
                <textarea
                  rows={4}
                  value={form.ssh_private_key}
                  onChange={(e) => setForm({ ...form, ssh_private_key: e.target.value })}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 font-mono text-xs"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">私钥口令 Passphrase（如无请留空）</label>
                <input
                  type="password"
                  value={form.ssh_passphrase}
                  onChange={(e) => setForm({ ...form, ssh_passphrase: e.target.value })}
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
                />
              </div>
            </div>
          )}

          <div className="flex items-center gap-4">
            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={form.use_sudo}
                onChange={(e) => setForm({ ...form, use_sudo: e.target.checked })}
                className="rounded border-slate-700 bg-slate-950"
              />
              非 root 账号使用 sudo 提权
            </label>
            {form.use_sudo && (
              <input
                type="password"
                value={form.sudo_password}
                onChange={(e) => setForm({ ...form, sudo_password: e.target.value })}
                placeholder="sudo 密码（免密 sudo 可留空）"
                className="flex-1 px-3 py-1.5 bg-slate-950 border border-slate-800 rounded-lg text-xs text-slate-100"
              />
            )}
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 pt-2 border-t border-slate-800">
            <div className="col-span-2">
              <label className="block text-xs text-slate-400 mb-1">部署目录</label>
              <input
                value={form.deploy_dir}
                onChange={(e) => setForm({ ...form, deploy_dir: e.target.value })}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">ARTEX 端口</label>
              <input
                type="number"
                value={form.artex_port}
                onChange={(e) => setForm({ ...form, artex_port: Number(e.target.value) })}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">控制访问模式</label>
              <select
                value={form.access_mode}
                onChange={(e) => setForm({ ...form, access_mode: e.target.value as AccessMode })}
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
              >
                <option value="tunnel">SSH 隧道 (推荐)</option>
                <option value="direct">直连主机端口</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1">
              已有 ARTEX 管理员密码（可选，用于纳管已部署节点）
            </label>
            <input
              type="password"
              value={form.artex_password}
              onChange={(e) => setForm({ ...form, artex_password: e.target.value })}
              placeholder="留空则在部署时自动生成并保存"
              className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-slate-100"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setFormOpen(false)}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 bg-violet-600 hover:bg-violet-500 text-white font-medium rounded-lg"
            >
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
            onChange={(e) => setBulkText(e.target.value)}
            placeholder={`# 示例（# 开头为注释）:\n10.0.0.11:22:root:Pass123!:hk-node-1:hk,prod\n10.0.0.12:2222:ops:OpsPass!:jp-node-2:jp\n127.0.0.1,2221,root,artexsim123,sim-node-1,sim`}
            className="w-full px-3 py-2.5 bg-slate-950 border border-slate-800 rounded-lg text-slate-100 font-mono text-xs"
          />

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleBulkPreview}
              disabled={!bulkText.trim()}
              className="px-3.5 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-100 text-sm rounded-lg border border-slate-700"
            >
              解析预览
            </button>
            <button
              type="button"
              onClick={handleBulkImport}
              disabled={!bulkText.trim()}
              className="px-4 py-2 bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white text-sm font-medium rounded-lg"
            >
              确认批量导入
            </button>
          </div>

          {bulkPreview && (
            <div className="space-y-2 border-t border-slate-800 pt-3">
              <div className="text-xs text-slate-300">
                解析成功 <span className="text-emerald-400 font-semibold">{bulkPreview.preview.length}</span> 条，错误{' '}
                <span className="text-rose-400 font-semibold">{bulkPreview.errors.length}</span> 条
              </div>
              {bulkPreview.errors.length > 0 && (
                <div className="bg-rose-950/30 border border-rose-500/30 rounded-lg p-2.5 text-xs text-rose-300 space-y-1">
                  {bulkPreview.errors.map((err) => (
                    <div key={err.line}>
                      第 {err.line} 行: {err.error} ({err.raw})
                    </div>
                  ))}
                </div>
              )}
              {bulkPreview.preview.length > 0 && (
                <div className="max-h-48 overflow-y-auto border border-slate-800 rounded-lg">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-950 text-slate-400">
                      <tr>
                        <th className="p-2">名称</th>
                        <th className="p-2">主机</th>
                        <th className="p-2">端口</th>
                        <th className="p-2">用户</th>
                        <th className="p-2">标签</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800">
                      {bulkPreview.preview.map((item, idx) => (
                        <tr key={idx}>
                          <td className="p-2 text-slate-200">{item.name}</td>
                          <td className="p-2 font-mono text-slate-300">{item.host}</td>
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

      {/* Node Detail & Logs Modal */}
      <Modal
        open={Boolean(detailNode)}
        onClose={() => setDetailNode(null)}
        title={detailNode ? `节点详情 · ${detailNode.name}` : ''}
        subtitle={detailNode ? `${detailNode.host} · ${detailNode.deploy_dir}` : ''}
        maxWidth="max-w-4xl"
      >
        {detailNode && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
              <div className="bg-slate-950 p-3 rounded-lg border border-slate-800">
                <div className="text-slate-400">操作系统</div>
                <div className="text-slate-100 mt-1">{detailNode.os_info?.prettyName || '-'}</div>
              </div>
              <div className="bg-slate-950 p-3 rounded-lg border border-slate-800">
                <div className="text-slate-400">架构 / SELinux</div>
                <div className="text-slate-100 mt-1">
                  {detailNode.os_info?.arch || '-'} / {detailNode.os_info?.selinux || '-'}
                </div>
              </div>
              <div className="bg-slate-950 p-3 rounded-lg border border-slate-800">
                <div className="text-slate-400">Docker 引擎</div>
                <div className="text-slate-100 mt-1 truncate">{detailNode.docker_info?.version || '-'}</div>
              </div>
              <div className="bg-slate-950 p-3 rounded-lg border border-slate-800">
                <div className="text-slate-400">Buildx / Compose v2</div>
                <div className="text-slate-100 mt-1">
                  {detailNode.docker_info?.buildx ? 'Buildx ✓' : '✗'} ·{' '}
                  {detailNode.docker_info?.composeV2 ? 'Compose ✓' : '✗'}
                </div>
              </div>
            </div>

            {detailContainers.length > 0 && (
              <div>
                <h4 className="text-xs font-semibold text-slate-300 mb-2">Compose 容器状态</h4>
                <div className="border border-slate-800 rounded-lg overflow-hidden">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-950 text-slate-400">
                      <tr>
                        <th className="p-2">服务</th>
                        <th className="p-2">状态</th>
                        <th className="p-2">健康/端口</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800">
                      {detailContainers.map((c, idx) => (
                        <tr key={idx}>
                          <td className="p-2 font-mono text-slate-200">{String(c.Service || c.Name || '-')}</td>
                          <td className="p-2">
                            <StatusBadge status={String(c.State || 'unknown')} label={String(c.Status || c.State || '')} />
                          </td>
                          <td className="p-2 font-mono text-slate-400">{String(c.Ports || c.Health || '-')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div>
              <div className="flex items-center justify-between mb-2">
                <h4 className="text-xs font-semibold text-slate-300">实时容器日志 (最近 200 行)</h4>
                <div className="flex items-center gap-2">
                  <select
                    value={detailService}
                    onChange={(e) => openDetail(detailNode, e.target.value)}
                    className="px-2 py-1 bg-slate-950 border border-slate-800 rounded text-xs text-slate-200"
                  >
                    <option value="">全部服务</option>
                    <option value="artex">artex</option>
                    <option value="artex-runner">artex-runner</option>
                    <option value="postgres">postgres</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => openDetail(detailNode, detailService)}
                    className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-xs rounded text-slate-200"
                  >
                    刷新
                  </button>
                </div>
              </div>
              <pre className="bg-slate-950 border border-slate-800 rounded-lg p-3 text-xs font-mono text-slate-300 max-h-80 overflow-y-auto whitespace-pre-wrap">
                {detailLoading ? '正在通过 SSH 读取日志...' : detailLogs}
              </pre>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
