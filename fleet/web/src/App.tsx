import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Database,
  ExternalLink,
  KeyRound,
  LayoutDashboard,
  Lock,
  Network,
  Rocket,
  Send,
  Server,
  ShieldCheck,
  Wrench,
  X,
} from 'lucide-react';
import { apiFetch, onUnauthorized, setPanelToken } from './api';
import { Modal } from './components/Modal';
import { ClusterDataPage } from './pages/ClusterDataPage';
import { CommandCenterPage } from './pages/CommandCenterPage';
import { DashboardPage, type NavTab } from './pages/DashboardPage';
import { DeployPage } from './pages/DeployPage';
import { DispatchPage } from './pages/DispatchPage';
import { NodesPage } from './pages/NodesPage';
import { OperationsPage } from './pages/OperationsPage';
import type {
  BackupRecord,
  ClusterSummary,
  HealthInfo,
  JobRecord,
  LLMTemplatePublic,
  NodePublic,
  TunnelInfo,
} from './types';

export const App: React.FC = () => {
  const [tab, setTab] = useState<NavTab>('dashboard');
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [nodes, setNodes] = useState<NodePublic[]>([]);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [tunnels, setTunnels] = useState<TunnelInfo[]>([]);
  const [templates, setTemplates] = useState<LLMTemplatePublic[]>([]);
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [cluster, setCluster] = useState<ClusterSummary | null>(null);

  const [preselectedDeployIds, setPreselectedDeployIds] = useState<string[]>([]);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [syncingCluster, setSyncingCluster] = useState(false);

  // Panel lock modal
  const [authLocked, setAuthLocked] = useState(false);
  const [panelPassword, setPanelPassword] = useState('');
  const [authErr, setAuthErr] = useState('');

  // Console launcher modal
  const [consoleModal, setConsoleModal] = useState<{
    node: NodePublic;
    url: string;
    password: string;
    copied: boolean;
  } | null>(null);

  // Toast
  const [toast, setToast] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);

  const notify = useCallback((type: 'success' | 'error', msg: string) => {
    setToast({ type, msg });
    window.setTimeout(() => {
      setToast((cur) => (cur?.msg === msg ? null : cur));
    }, 4500);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const h = await apiFetch<HealthInfo>('/api/health');
      setHealth(h);
      const [nRes, jRes, tRes, tplRes, bRes, cRes] = await Promise.all([
        apiFetch<{ nodes: NodePublic[] }>('/api/nodes'),
        apiFetch<{ jobs: JobRecord[] }>('/api/jobs?limit=30'),
        apiFetch<{ tunnels: TunnelInfo[] }>('/api/tunnels'),
        apiFetch<{ templates: LLMTemplatePublic[] }>('/api/llm-templates'),
        apiFetch<{ backups: BackupRecord[] }>('/api/backups'),
        apiFetch<ClusterSummary>('/api/cluster/summary'),
      ]);
      setNodes(nRes.nodes);
      setJobs(jRes.jobs);
      setTunnels(tRes.tunnels);
      setTemplates(tplRes.templates);
      setBackups(bRes.backups);
      setCluster(cRes);
      setAuthLocked(false);
    } catch (err) {
      // handled by unauthorized listener if 401
      if (!authLocked) {
        console.error(err);
      }
    }
  }, [authLocked]);

  useEffect(() => {
    onUnauthorized(() => setAuthLocked(true));
    void refreshAll();
    const timer = window.setInterval(() => {
      void refreshAll();
    }, 10000);
    return () => window.clearInterval(timer);
  }, [refreshAll]);

  const handlePanelLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthErr('');
    try {
      const res = await apiFetch<{ token: string }>('/api/panel-auth/login', {
        method: 'POST',
        body: JSON.stringify({ password: panelPassword }),
      });
      setPanelToken(res.token);
      setAuthLocked(false);
      setPanelPassword('');
      await refreshAll();
    } catch (err) {
      setAuthErr(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenConsole = async (node: NodePublic) => {
    try {
      let url = `http://${node.host}:${node.artex_port}`;
      if (node.access_mode !== 'direct') {
        const tRes = await apiFetch<{ tunnel: TunnelInfo }>(`/api/nodes/${node.id}/tunnel`, {
          method: 'POST',
        });
        url = tRes.tunnel.url;
      }
      const pwRes = await apiFetch<{ password: string }>(
        `/api/nodes/${node.id}/reveal-artex-password`,
        { method: 'POST' },
      ).catch(() => ({ password: '' }));

      setConsoleModal({
        node,
        url,
        password: pwRes.password || '',
        copied: false,
      });
      void refreshAll();
    } catch (err) {
      notify('error', `无法打通节点控制台: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handlePreflightAll = async () => {
    if (nodes.length === 0) return;
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/preflight', {
        method: 'POST',
        body: JSON.stringify({ node_ids: nodes.map((n) => n.id) }),
      });
      setActiveJobId(res.job.id);
      setTab('deploy');
      notify('success', `已对全部 ${nodes.length} 台服务器发起环境探测`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSyncCluster = async () => {
    setSyncingCluster(true);
    try {
      const res = await apiFetch<{ job: JobRecord }>('/api/jobs/sync-cluster', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      notify('success', `已发起集群数据采集 (${res.job.total_nodes} 台)`);
      window.setTimeout(() => {
        void refreshAll().finally(() => setSyncingCluster(false));
      }, 2500);
    } catch (err) {
      setSyncingCluster(false);
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const pendingCount = cluster?.totals.pending_intercepts ?? 0;

  const navItems: Array<{
    id: NavTab;
    label: string;
    icon: React.FC<{ className?: string }>;
    badge?: number;
  }> = [
    { id: 'dashboard', label: '集群总览', icon: LayoutDashboard },
    { id: 'nodes', label: '服务器管理', icon: Server },
    { id: 'deploy', label: '批量部署', icon: Rocket },
    { id: 'dispatch', label: '任务分发', icon: Send },
    { id: 'command', label: '审批与监控', icon: ShieldCheck, badge: pendingCount },
    { id: 'ops', label: '运维与同步', icon: Wrench },
    { id: 'cluster', label: '数据汇总', icon: Database },
  ];

  return (
    <div className="min-h-screen flex bg-slate-950 text-slate-100">
      {/* Sidebar */}
      <aside className="w-60 shrink-0 bg-slate-900/90 border-r border-slate-800 flex flex-col">
        <div className="px-5 py-5 border-b border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-violet-600 flex items-center justify-center font-bold text-white shadow-lg shadow-violet-600/30">
              AF
            </div>
            <div>
              <div className="text-sm font-bold tracking-wide text-slate-100">ArtexFleet</div>
              <div className="text-[11px] text-slate-400">ARTEX 分布式控制面</div>
            </div>
          </div>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                type="button"
                key={item.id}
                onClick={() => setTab(item.id)}
                className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-lg text-sm font-medium transition-colors ${
                  active
                    ? 'bg-violet-600/20 text-violet-300 border border-violet-500/30'
                    : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/60'
                }`}
              >
                <span className="flex items-center gap-3">
                  <Icon className="w-4 h-4" />
                  {item.label}
                </span>
                {item.badge !== undefined && item.badge > 0 && (
                  <span className="px-1.5 py-0.5 text-[10px] rounded-full bg-rose-500 text-white font-bold">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-800 text-xs space-y-2 text-slate-400">
          <div className="flex items-center justify-between">
            <span>在线节点</span>
            <span className="text-emerald-400 font-semibold">
              {health?.running_nodes ?? 0} / {health?.total_nodes ?? 0}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>SSH 隧道</span>
            <span className="text-violet-400 font-semibold">{tunnels.length} 条</span>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-14 px-6 border-b border-slate-800 bg-slate-900/50 flex items-center justify-between">
          <div className="text-sm font-semibold text-slate-200">
            {navItems.find((i) => i.id === tab)?.label}
          </div>
          <div className="flex items-center gap-3 text-xs">
            {pendingCount > 0 && (
              <button
                type="button"
                onClick={() => setTab('command')}
                className="px-2.5 py-1 rounded-full bg-rose-500/15 border border-rose-500/40 text-rose-300 flex items-center gap-1.5 hover:bg-rose-500/25"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                {pendingCount} 待人工审批
              </button>
            )}
            {cluster?.auto_sync?.enabled && (
              <span className="px-2.5 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">
                自动巡检: {cluster.auto_sync.interval_sec}s
              </span>
            )}
            {tunnels.length > 0 && (
              <div className="px-2.5 py-1 rounded-full bg-violet-500/15 border border-violet-500/30 text-violet-300 flex items-center gap-1.5">
                <Network className="w-3.5 h-3.5" />
                {tunnels.length} 隧道活跃
              </div>
            )}
            <span className="text-slate-500">AES-256-GCM Vault</span>
          </div>
        </header>

        <main className="flex-1 p-6 overflow-y-auto">
          {tab === 'dashboard' && (
            <DashboardPage
              nodes={nodes}
              jobs={jobs}
              tunnels={tunnels}
              cluster={cluster}
              onNavigate={setTab}
              onOpenConsole={handleOpenConsole}
              onPreflightAll={handlePreflightAll}
              onSyncCluster={handleSyncCluster}
              onSelectJob={(jobId) => {
                setActiveJobId(jobId);
                setTab('deploy');
              }}
            />
          )}

          {tab === 'nodes' && (
            <NodesPage
              nodes={nodes}
              onRefresh={refreshAll}
              notify={notify}
              onOpenConsole={handleOpenConsole}
              onGoDeploy={(ids) => {
                setPreselectedDeployIds(ids);
                setTab('deploy');
              }}
              onStartJob={(jobId, nav) => {
                setActiveJobId(jobId);
                if (nav !== false) setTab('deploy');
              }}
            />
          )}

          {tab === 'deploy' && (
            <DeployPage
              nodes={nodes}
              templates={templates}
              defaults={health?.defaults || null}
              preselectedNodeIds={preselectedDeployIds}
              activeJobId={activeJobId}
              jobs={jobs}
              onSelectJob={setActiveJobId}
              onJobStarted={(id) => setActiveJobId(id)}
              onRefresh={refreshAll}
              notify={notify}
            />
          )}

          {tab === 'dispatch' && (
            <DispatchPage nodes={nodes} onRefresh={refreshAll} notify={notify} />
          )}

          {tab === 'command' && (
            <CommandCenterPage onRefresh={refreshAll} notify={notify} />
          )}

          {tab === 'ops' && (
            <OperationsPage
              nodes={nodes}
              templates={templates}
              backups={backups}
              defaults={health?.defaults || null}
              onRefresh={refreshAll}
              notify={notify}
            />
          )}

          {tab === 'cluster' && (
            <ClusterDataPage
              cluster={cluster}
              syncing={syncingCluster}
              onSyncCluster={handleSyncCluster}
              onRefresh={refreshAll}
              notify={notify}
            />
          )}
        </main>
      </div>

      {/* Console Launcher Modal */}
      <Modal
        open={Boolean(consoleModal)}
        onClose={() => setConsoleModal(null)}
        title={consoleModal ? `直达 ARTEX 控制台 · ${consoleModal.node.name}` : ''}
        subtitle={
          consoleModal?.node.access_mode === 'direct'
            ? '直连模式'
            : '已自动建立本地加密 SSH 隧道（目标机无需暴露 8787 公网端口）'
        }
      >
        {consoleModal && (
          <div className="space-y-4 text-sm">
            <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2">
              <div className="text-xs text-slate-400">本地访问地址</div>
              <div className="flex items-center justify-between gap-2">
                <code className="text-violet-300 font-mono text-sm">{consoleModal.url}</code>
                <a
                  href={consoleModal.url}
                  target="_blank"
                  rel="noreferrer"
                  className="px-3 py-1.5 bg-violet-600 hover:bg-violet-500 text-white text-xs font-medium rounded-lg flex items-center gap-1"
                >
                  <ExternalLink className="w-3.5 h-3.5" /> 新标签页打开
                </a>
              </div>
            </div>

            <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2">
              <div className="text-xs text-slate-400 flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-emerald-400" /> ARTEX 登录凭据（用户名固定为 ARTEX）
              </div>
              {consoleModal.password ? (
                <div className="flex items-center justify-between gap-2">
                  <code className="text-emerald-300 font-mono text-xs">{consoleModal.password}</code>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(consoleModal.password);
                      setConsoleModal((prev) => (prev ? { ...prev, copied: true } : prev));
                    }}
                    className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded flex items-center gap-1"
                  >
                    {consoleModal.copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    {consoleModal.copied ? '已复制' : '复制密码'}
                  </button>
                </div>
              ) : (
                <div className="text-xs text-slate-500">未保存该节点管理员密码（请使用你手动初始化的密码）。</div>
              )}
            </div>
          </div>
        )}
      </Modal>

      {/* Panel Lock Modal */}
      <Modal open={authLocked} onClose={() => {}} title="ArtexFleet 管理面板解锁" maxWidth="max-w-md">
        <form onSubmit={handlePanelLogin} className="space-y-4">
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <Lock className="w-4 h-4 text-violet-400" /> 当前控制面开启了管理员密码保护（FLEET_ADMIN_PASSWORD）。
          </div>
          <input
            type="password"
            required
            value={panelPassword}
            onChange={(e) => setPanelPassword(e.target.value)}
            placeholder="输入控制面管理密码"
            className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-sm text-slate-100"
          />
          {authErr && <div className="text-xs text-rose-400">{authErr}</div>}
          <button
            type="submit"
            className="w-full py-2 bg-violet-600 hover:bg-violet-500 text-white text-sm font-medium rounded-lg"
          >
            解锁控制台
          </button>
        </form>
      </Modal>

      {/* Toast */}
      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-lg border shadow-xl flex items-center gap-2 text-sm ${
            toast.type === 'success'
              ? 'bg-emerald-950/90 border-emerald-500/40 text-emerald-200'
              : 'bg-rose-950/90 border-rose-500/40 text-rose-200'
          }`}
        >
          <span>{toast.msg}</span>
          <button type="button" onClick={() => setToast(null)} className="opacity-70 hover:opacity-100">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
};
