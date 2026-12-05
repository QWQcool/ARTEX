import React, { useCallback, useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Cpu,
  Archive,
  Database,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  KeyRound,
  LayoutDashboard,
  Link2,
  Lock,
  MessageSquare,
  Moon,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Rocket,
  ScrollText,
  Search,
  Send,
  Server,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Unplug,
  Wrench,
  X,
} from 'lucide-react';
import { apiFetch, getPanelToken, onUnauthorized, setPanelToken } from './api';
import { CommandPalette } from './components/CommandPalette';
import { CopyButton } from './components/CopyButton';
import { Drawer } from './components/Drawer';
import { DEFAULT_ENABLED_MODULES, FleetSettingsModal } from './components/FleetSettingsModal';
import { Modal } from './components/Modal';
import { NodeConsoleWorkspace } from './components/NodeConsoleWorkspace';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS } from './components/ui';
import { AgentSessionsPage } from './pages/AgentSessionsPage';
import { ClusterDataPage } from './pages/ClusterDataPage';
import { CommandCenterPage } from './pages/CommandCenterPage';
import { ConnectArtexPage } from './pages/ConnectArtexPage';
import { DashboardPage } from './pages/DashboardPage';
import { DeployPage } from './pages/DeployPage';
import { DispatchPage } from './pages/DispatchPage';
import { LLMHubPage } from './pages/LLMHubPage';
import { LogsPage } from './pages/LogsPage';
import { NodesPage } from './pages/NodesPage';
import { OperationsPage } from './pages/OperationsPage';
import { ReconForgePage } from './pages/ReconForgePage';
import { ReportsPage } from './pages/ReportsPage';
import { TaskTemplatesPage } from './pages/TaskTemplatesPage';
import type {
  BackupRecord,
  ClusterSummary,
  FleetEnabledModules,
  FleetSettings,
  FleetUiMode,
  HealthInfo,
  JobRecord,
  LLMTemplatePublic,
  NavTab,
  NodePublic,
  SsoSessionInfo,
  TaskTemplateRecord,
  TunnelInfo,
} from './types';

const VALID_TABS: NavTab[] = [
  'dashboard',
  'connect',
  'nodes',
  'deploy',
  'llm',
  'ops',
  'templates',
  'recon',
  'dispatch',
  'sessions',
  'reports',
  'command',
  'cluster',
  'logs',
];

function parseHashTab(): NavTab {
  const raw = window.location.hash.replace(/^#\/?/, '') as NavTab;
  return VALID_TABS.includes(raw) ? raw : 'sessions';
}

const SIMPLE_CORE_TABS: NavTab[] = ['sessions', 'dispatch', 'recon', 'reports', 'llm'];
const SIMPLE_MORE_TABS: NavTab[] = ['dashboard', 'connect', 'templates', 'nodes', 'deploy', 'cluster', 'command', 'ops', 'logs'];

export const App: React.FC = () => {
  const [tab, setTab] = useState<NavTab>(() => parseHashTab());
  const [theme, setTheme] = useState<'dark' | 'light'>(() =>
    localStorage.getItem('artex_fleet_theme') === 'light' ? 'light' : 'dark',
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => localStorage.getItem('artex_fleet_sidebar_collapsed') === '1',
  );

  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [nodes, setNodes] = useState<NodePublic[]>([]);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [tunnels, setTunnels] = useState<TunnelInfo[]>([]);
  const [templates, setTemplates] = useState<LLMTemplatePublic[]>([]);
  const [taskTemplates, setTaskTemplates] = useState<TaskTemplateRecord[]>([]);
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [cluster, setCluster] = useState<ClusterSummary | null>(null);
  const [fleetSettings, setFleetSettings] = useState<FleetSettings>({
    auto_sync_enabled: true,
    auto_sync_interval_sec: 30,
    notify_webhook_url: '',
    ui_mode: 'simple',
    enabled_modules: DEFAULT_ENABLED_MODULES,
  });

  const [moreNavOpen, setMoreNavOpen] = useState(false);
  const [togglingUiMode, setTogglingUiMode] = useState(false);

  const [preselectedDeployIds, setPreselectedDeployIds] = useState<string[]>([]);
  const [preselectedDispatchTemplateId, setPreselectedDispatchTemplateId] = useState<string | null>(null);
  const [sessionFocus, setSessionFocus] = useState<{ nodeId: string; taskId?: string } | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [syncingCluster, setSyncingCluster] = useState(false);

  // Command Palette, Settings & Tunnel drawer
  const [cmdOpen, setCmdOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [tunnelDrawerOpen, setTunnelDrawerOpen] = useState(false);

  // Panel lock modal
  const [authLocked, setAuthLocked] = useState(false);
  const [panelPassword, setPanelPassword] = useState('');
  const [authErr, setAuthErr] = useState('');

  // Console launcher modal
  const [consoleModal, setConsoleModal] = useState<{
    node: NodePublic;
    url: string;
    password: string;
  } | null>(null);

  // Embedded Sub-ARTEX SSO Workspace
  const [ssoWorkspace, setSsoWorkspace] = useState<{
    session: SsoSessionInfo;
    taskId?: string;
  } | null>(null);
  const [ssoLoading, setSsoLoading] = useState(false);

  // Toast
  const [toast, setToast] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);

  const navigateTab = useCallback((next: NavTab) => {
    setTab(next);
    const targetHash = `#${next}`;
    if (window.location.hash !== targetHash) {
      window.location.hash = targetHash;
    }
  }, []);

  useEffect(() => {
    if (!window.location.hash) {
      window.history.replaceState(null, '', `#${tab}`);
    }
    const onHash = () => setTab(parseHashTab());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [tab]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      localStorage.setItem('artex_fleet_theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  useEffect(() => {
    try {
      localStorage.setItem('artex_fleet_sidebar_collapsed', sidebarCollapsed ? '1' : '0');
    } catch {
      // ignore storage errors
    }
  }, [sidebarCollapsed]);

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
      if (h.auth_required && !getPanelToken()) {
        setAuthLocked(true);
        return;
      }
      const [nRes, jRes, tRes, tplRes, taskTplRes, bRes, cRes, sRes] = await Promise.all([
        apiFetch<{ nodes: NodePublic[] }>('/api/nodes'),
        apiFetch<{ jobs: JobRecord[] }>('/api/jobs?limit=30'),
        apiFetch<{ tunnels: TunnelInfo[] }>('/api/tunnels'),
        apiFetch<{ templates: LLMTemplatePublic[] }>('/api/llm-templates'),
        apiFetch<{ templates: TaskTemplateRecord[] }>('/api/task-templates'),
        apiFetch<{ backups: BackupRecord[] }>('/api/backups'),
        apiFetch<ClusterSummary>('/api/cluster/summary'),
        apiFetch<{ settings: FleetSettings }>('/api/settings/fleet'),
      ]);
      setNodes(nRes.nodes);
      setJobs(jRes.jobs);
      setTunnels(tRes.tunnels);
      setTemplates(tplRes.templates);
      setTaskTemplates(taskTplRes.templates);
      setBackups(bRes.backups);
      setCluster(cRes);
      if (sRes?.settings) {
        setFleetSettings(sRes.settings);
      }
      setAuthLocked(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!authLocked && !msg.includes('Panel authentication required')) {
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const openSession = useCallback(
    (nodeId: string, taskId?: string) => {
      setSessionFocus({ nodeId, taskId });
      navigateTab('sessions');
    },
    [navigateTab],
  );

  const dispatchWithTemplate = useCallback(
    (templateId: string) => {
      setPreselectedDispatchTemplateId(templateId);
      navigateTab('dispatch');
    },
    [navigateTab],
  );

  const handleCollectSessionsQuick = useCallback(async () => {
    try {
      const res = await apiFetch<{ collected: number }>('/api/sessions/collect', { method: 'POST', body: '{}' });
      notify('success', `已收集 ${res.collected} 个远端任务会话索引`);
      navigateTab('sessions');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  }, [notify, navigateTab]);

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

  const handleEnterNodePanel = useCallback(
    async (nodeOrId: NodePublic | string, nextPath?: string, taskId?: string) => {
      const nodeId = typeof nodeOrId === 'string' ? nodeOrId : nodeOrId.id;
      if (!nodeId) return;
      const defaultPath =
        nextPath ||
        (taskId ? `/function/tasks/detail/?id=${encodeURIComponent(taskId)}&tab=sessions` : '/function/tasks/');
      setSsoLoading(true);
      try {
        const session = await apiFetch<SsoSessionInfo>(`/api/nodes/${nodeId}/sso-session`, {
          method: 'POST',
          body: JSON.stringify({ next_path: defaultPath }),
        });
        setSsoWorkspace((prev) => ({
          session,
          taskId: taskId !== undefined ? taskId : prev?.session.node_id === nodeId ? prev.taskId : undefined,
        }));
        if (!session.auto_logged_in) {
          if (session.has_saved_password || session.sso_error) {
            notify(
              'error',
              `已打开子面板反代，但自动登录失败（${session.sso_error || '请检查 ARTEX 管理员密码'}），请手动登录`,
            );
          } else {
            notify('success', '已打开子面板反代（该节点未保存管理员密码，需手动输入密码登录）');
          }
        }
        void refreshAll();
      } catch (err) {
        notify('error', `无法进入子面板: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setSsoLoading(false);
      }
    },
    [notify, refreshAll],
  );

  const handleOpenConsole = async (node: NodePublic) => {
    try {
      let url =
        node.access_mode === 'direct'
          ? (node.artex_url || `http://${node.host}:${node.artex_port}`).replace(/\/+$/, '')
          : `http://${node.host}:${node.artex_port}`;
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
      });
      void refreshAll();
    } catch (err) {
      notify('error', `无法打通节点控制台: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCloseTunnel = async (nodeId: string) => {
    try {
      await apiFetch(`/api/nodes/${nodeId}/tunnel`, { method: 'DELETE' });
      notify('success', 'SSH 隧道已断开');
      await refreshAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCloseAllTunnels = async () => {
    try {
      await Promise.all(tunnels.map((t) => apiFetch(`/api/nodes/${t.nodeId}/tunnel`, { method: 'DELETE' })));
      notify('success', '已断开全部活跃隧道');
      await refreshAll();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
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
      navigateTab('deploy');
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
  const onlineNodes = new Set(nodes.filter((n) => n.status === 'running' || n.status === 'online').map((n) => n.id));
  const busyNodes = new Set(cluster?.tasks.filter((t) => String(t.status).toLowerCase() === 'running').map((t) => t._node_id));
  const idleCount = cluster?.snapshots.filter((snapshot) =>
    onlineNodes.has(snapshot.node_id) && snapshot.synced_at && !snapshot.sync_error && !busyNodes.has(snapshot.node_id),
  ).length;
  const uiMode: FleetUiMode = fleetSettings.ui_mode === 'pro' ? 'pro' : 'simple';
  const isSimpleMode = uiMode === 'simple';
  const enabledModules: FleetEnabledModules = fleetSettings.enabled_modules ?? DEFAULT_ENABLED_MODULES;
  const isModuleEnabled = useCallback(
    (id: NavTab) => (id in enabledModules ? enabledModules[id as keyof FleetEnabledModules] !== false : true),
    [enabledModules],
  );

  const handleToggleUiMode = useCallback(async () => {
    if (togglingUiMode) return;
    const nextMode: FleetUiMode = isSimpleMode ? 'pro' : 'simple';
    setTogglingUiMode(true);
    try {
      const res = await apiFetch<{ settings: FleetSettings }>('/api/settings/fleet', {
        method: 'PUT',
        body: JSON.stringify({ ui_mode: nextMode }),
      });
      if (res?.settings) {
        setFleetSettings(res.settings);
      } else {
        setFleetSettings((prev) => ({ ...prev, ui_mode: nextMode }));
      }
      notify('success', nextMode === 'pro' ? '已切换至专业完整模式' : '已切换至极简傻瓜模式');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setTogglingUiMode(false);
    }
  }, [togglingUiMode, isSimpleMode, notify]);

  useEffect(() => {
    if (!isModuleEnabled(tab)) {
      setTab('dashboard');
      if (window.location.hash !== '#dashboard') {
        window.location.hash = 'dashboard';
      }
    }
  }, [tab, isModuleEnabled]);

  useEffect(() => {
    if (isSimpleMode && SIMPLE_MORE_TABS.includes(tab)) {
      setMoreNavOpen(true);
    }
  }, [isSimpleMode, tab]);

  interface NavItemDef {
    id: NavTab;
    label: string;
    icon: React.FC<{ className?: string }>;
    badge?: number;
  }

  const navById: Record<NavTab, NavItemDef> = {
    dashboard: { id: 'dashboard', label: '集群总览', icon: LayoutDashboard },
    connect: { id: 'connect', label: '接入 ARTEX', icon: Link2 },
    nodes: { id: 'nodes', label: '服务器管理', icon: Server },
    deploy: { id: 'deploy', label: '批量部署', icon: Rocket },
    llm: { id: 'llm', label: isSimpleMode ? '节点与模型' : 'LLM 模型中心', icon: Cpu, badge: templates.length || undefined },
    ops: { id: 'ops', label: '运维与备份', icon: Wrench },
    templates: { id: 'templates', label: '任务模板库', icon: FileText, badge: taskTemplates.length || undefined },
    recon: { id: 'recon', label: isSimpleMode ? '弹药与资产库' : '资产测绘工坊', icon: Archive },
    dispatch: { id: 'dispatch', label: isSimpleMode ? '新建开火任务' : '任务分发', icon: Send },
    sessions: { id: 'sessions', label: isSimpleMode ? '作战指挥台' : 'Agent 会话', icon: MessageSquare },
    reports: { id: 'reports', label: '报告中心', icon: FileSpreadsheet },
    command: { id: 'command', label: '审批与监控', icon: ShieldCheck, badge: pendingCount },
    cluster: { id: 'cluster', label: '漏洞与任务', icon: Database },
    logs: { id: 'logs', label: '日志中心', icon: ScrollText },
  };

  const proNavGroups: Array<{ section: string; items: NavItemDef[] }> = [
    {
      section: '基础设施',
      items: [navById.dashboard, navById.connect, navById.nodes, navById.deploy, navById.llm, navById.ops],
    },
    {
      section: '任务编排',
      items: [navById.templates, navById.recon, navById.dispatch],
    },
    {
      section: '战果与监控',
      items: [navById.sessions, navById.reports, navById.command, navById.cluster, navById.logs],
    },
  ];

  const simpleCoreItems = SIMPLE_CORE_TABS.map((id) => navById[id]).filter((it) => isModuleEnabled(it.id));
  const simpleMoreItems = SIMPLE_MORE_TABS.map((id) => navById[id]).filter((it) => isModuleEnabled(it.id));

  const navGroups = (
    isSimpleMode ? [{ section: '常用工作台', items: simpleCoreItems }] : proNavGroups
  )
    .map((grp) => ({
      ...grp,
      items: grp.items.filter((it) => isModuleEnabled(it.id)),
    }))
    .filter((grp) => grp.items.length > 0);

  const allNavItems = isSimpleMode
    ? [...simpleCoreItems, ...simpleMoreItems]
    : navGroups.flatMap((g) => g.items);

  const renderNavButton = (item: NavItemDef) => {
    const Icon = item.icon;
    const active = tab === item.id;
    return (
      <button
        type="button"
        key={item.id}
        onClick={() => navigateTab(item.id)}
        title={item.label}
        className={`relative w-full flex items-center ${
          sidebarCollapsed ? 'justify-center px-2' : 'justify-between px-3'
        } py-2 rounded-lg text-sm transition-colors ${
          active
            ? 'bg-subtle text-ink font-semibold border border-line-strong'
            : 'text-ink-muted hover:text-ink hover:bg-subtle/60 border border-transparent font-medium'
        }`}
      >
        {active && !sidebarCollapsed && (
          <span className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r bg-brand" />
        )}
        <span className="flex items-center gap-2.5">
          <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-brand-fg' : ''}`} />
          {!sidebarCollapsed && <span>{item.label}</span>}
        </span>
        {!sidebarCollapsed && item.badge !== undefined && item.badge > 0 && (
          <span
            className={`px-1.5 py-0.5 text-[10px] rounded-full font-semibold ${
              item.id === 'command'
                ? 'bg-rose-500 text-white'
                : 'bg-muted-bg text-ink-secondary'
            }`}
          >
            {item.badge}
          </span>
        )}
        {sidebarCollapsed && item.badge !== undefined && item.badge > 0 && (
          <span
            className={`absolute top-1.5 right-1.5 w-2 h-2 rounded-full ${
              item.id === 'command' ? 'bg-rose-500' : 'bg-brand'
            }`}
          />
        )}
      </button>
    );
  };

  return (
    <div className="h-screen flex bg-canvas text-ink transition-colors overflow-hidden">
      {/* Sidebar */}
      <aside
        className={`${
          sidebarCollapsed ? 'w-16' : 'w-60'
        } shrink-0 bg-surface border-r border-line flex flex-col transition-all duration-200`}
      >
        <div
          className={`h-14 border-b border-line flex items-center ${
            sidebarCollapsed ? 'justify-center px-2' : 'justify-between px-4'
          }`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="relative w-8 h-8 rounded-lg bg-primary text-primary-ink flex items-center justify-center font-bold shadow-xs shrink-0">
              AF
              <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-brand border-2 border-surface" />
            </div>
            {!sidebarCollapsed && (
              <div className="min-w-0">
                <div className="text-sm font-bold tracking-wide text-ink truncate">ArtexFleet</div>
                <div className="text-[11px] text-ink-muted truncate">ARTEX 分布式控制面</div>
              </div>
            )}
          </div>
          {!sidebarCollapsed && (
            <button
              type="button"
              onClick={() => setSidebarCollapsed(true)}
              title="折叠侧边栏"
              aria-label="折叠侧边栏"
              className="p-1.5 rounded-lg text-ink-muted hover:text-ink hover:bg-subtle transition-colors"
            >
              <PanelLeftClose className="w-4 h-4" />
            </button>
          )}
        </div>

        <nav className="flex-1 overflow-y-auto p-2.5 space-y-4">
          {navGroups.map((grp) => (
            <div key={grp.section} className="space-y-1">
              {!sidebarCollapsed && (
                <div className="px-2.5 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-ink-muted">
                  {grp.section}
                </div>
              )}
              {grp.items.map(renderNavButton)}
            </div>
          ))}

          {isSimpleMode && simpleMoreItems.length > 0 && (
            <div className="space-y-1 pt-2 border-t border-line/70">
              {sidebarCollapsed ? (
                <button
                  type="button"
                  onClick={() => {
                    setSidebarCollapsed(false);
                    setMoreNavOpen(true);
                  }}
                  title="展开更多运维"
                  className={`relative w-full flex items-center justify-center px-2 py-2 rounded-lg text-sm transition-colors ${
                    SIMPLE_MORE_TABS.includes(tab)
                      ? 'bg-subtle text-ink font-semibold border border-line-strong'
                      : 'text-ink-muted hover:text-ink hover:bg-subtle/60 border border-transparent'
                  }`}
                >
                  <SlidersHorizontal className="w-4 h-4 shrink-0" />
                  {pendingCount > 0 && isModuleEnabled('command') && (
                    <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-rose-500" />
                  )}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setMoreNavOpen((v) => !v)}
                    className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-[11px] font-semibold text-ink-muted hover:text-ink hover:bg-subtle/50 transition-colors"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {moreNavOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                      <span>更多运维 ({simpleMoreItems.length})</span>
                    </span>
                    {!moreNavOpen && pendingCount > 0 && isModuleEnabled('command') && (
                      <span className="px-1.5 py-0.5 text-[10px] rounded-full font-semibold bg-rose-500 text-white">
                        {pendingCount}
                      </span>
                    )}
                  </button>
                  {moreNavOpen && <div className="space-y-1">{simpleMoreItems.map(renderNavButton)}</div>}
                </>
              )}
            </div>
          )}
        </nav>

        <div className="p-3 border-t border-line text-xs space-y-2 text-ink-muted">
          {sidebarCollapsed ? (
            <button
              type="button"
              onClick={() => setSidebarCollapsed(false)}
              title="展开侧边栏"
              aria-label="展开侧边栏"
              className="w-full flex justify-center p-1.5 rounded-lg hover:bg-subtle hover:text-ink transition-colors"
            >
              <PanelLeftOpen className="w-4 h-4" />
            </button>
          ) : (
            <>
              <div className="flex items-center justify-between">
                <span>在线节点</span>
                <span className="text-emerald-600 dark:text-emerald-400 font-semibold tabular-nums">
                  {health?.running_nodes ?? 0} / {health?.total_nodes ?? 0}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>SSH 隧道</span>
                <button
                  type="button"
                  onClick={() => setTunnelDrawerOpen(true)}
                  className="text-brand-fg font-semibold hover:underline tabular-nums"
                >
                  {tunnels.length} 条
                </button>
              </div>
              <div className="flex items-center justify-between">
                <span>界面模式</span>
                <button
                  type="button"
                  disabled={togglingUiMode}
                  onClick={() => void handleToggleUiMode()}
                  title="点击切换极简傻瓜模式 / 专业完整模式，也可在右上角设置中修改"
                  className="text-brand-fg font-semibold hover:underline disabled:opacity-50"
                >
                  {isSimpleMode ? '极简 · 切专业' : '专业 · 切极简'}
                </button>
              </div>
            </>
          )}
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        <header className="h-14 px-6 border-b border-line bg-surface/90 backdrop-blur-xs flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="text-sm font-semibold text-ink whitespace-nowrap shrink-0">
              {allNavItems.find((i) => i.id === tab)?.label}
            </div>
            <button
              type="button"
              onClick={() => navigateTab(isModuleEnabled('cluster') ? 'cluster' : 'dashboard')}
              className="hidden lg:inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-subtle border border-line text-[11px] text-ink-secondary hover:border-line-strong tabular-nums"
              title="空闲数按最近成功同步的在线节点快照统计，点击查看跨节点漏洞与任务"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
              <span>节点 {health?.running_nodes ?? 0}/{health?.total_nodes ?? 0}</span>
              <span>空闲 {idleCount ?? '—'}/{nodes.length}</span>
              <span className="text-line-strong">·</span>
              <span>任务 {cluster?.totals.tasks ?? 0}</span>
            </button>
          </div>

          <div className="flex items-center gap-2 text-xs shrink-0">
            <button
              type="button"
              onClick={() => navigateTab('dispatch')}
              title="新建并派发任务"
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs ${BTN_PRIMARY}`}
            >
              <Send className="w-3.5 h-3.5" />
              <span>新建任务</span>
            </button>

            <button
              type="button"
              onClick={() => setCmdOpen(true)}
              title="快速跳转 (Ctrl+K)"
              className="hidden sm:inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-subtle border border-line text-ink-muted hover:text-ink hover:border-line-strong transition-colors"
            >
              <Search className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">快速跳转</span>
              <kbd className="hidden lg:inline px-1 py-0.5 text-[10px] font-mono rounded bg-surface border border-line">Ctrl+K</kbd>
            </button>

            {enabledModules.command !== false && pendingCount > 0 && (
              <button
                type="button"
                onClick={() => navigateTab('command')}
                className="px-2.5 py-1.5 rounded-full bg-rose-500/15 border border-rose-500/40 text-rose-600 dark:text-rose-300 flex items-center gap-1.5 hover:bg-rose-500/25 transition-colors"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>{pendingCount} 待人工审批</span>
              </button>
            )}

            {cluster?.auto_sync?.enabled && (
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="hidden xl:inline-flex px-2.5 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20 transition-colors"
                title="点击管理巡检周期或界面/模块开关"
              >
                自动巡检: {cluster.auto_sync.interval_sec}s
              </button>
            )}

            {(!isSimpleMode || tunnels.length > 0) && (
              <button
                type="button"
                onClick={() => setTunnelDrawerOpen(true)}
                className={`px-2.5 py-1.5 rounded-full border flex items-center gap-1.5 transition-colors ${
                  tunnels.length > 0
                    ? 'bg-brand-soft border-brand/30 text-brand-fg hover:bg-brand/20'
                    : 'bg-subtle border-line text-ink-muted hover:text-ink'
                }`}
              >
                <Network className="w-3.5 h-3.5" />
                <span>{tunnels.length > 0 ? `${tunnels.length} 隧道活跃` : 'SSH 隧道'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
              title={theme === 'dark' ? '切换到白天模式' : '切换到暗夜模式'}
              aria-label={theme === 'dark' ? '切换到白天模式' : '切换到暗夜模式'}
              className="px-2.5 py-1.5 rounded-lg border border-line bg-subtle hover:bg-muted-bg text-ink-secondary flex items-center gap-1.5 transition-colors"
            >
              {theme === 'dark' ? (
                <>
                  <Sun className="w-3.5 h-3.5 text-amber-400" />
                  <span className="hidden md:inline">白天</span>
                </>
              ) : (
                <>
                  <Moon className="w-3.5 h-3.5 text-brand-fg" />
                  <span className="hidden md:inline">暗夜</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              title="系统设置与模块开关"
              aria-label="系统设置与模块开关"
              className="px-2.5 py-1.5 rounded-lg border border-line bg-subtle hover:bg-muted-bg text-ink-secondary flex items-center gap-1.5 transition-colors"
            >
              <Settings className="w-3.5 h-3.5 text-brand-fg" />
              <span className="hidden md:inline">设置</span>
            </button>

            <span className="hidden 2xl:inline text-ink-muted">AES-256-GCM Vault</span>
          </div>
        </header>

        <main className="flex-1 p-6 overflow-y-auto">
          {isSimpleMode && tab === 'llm' && (
            <nav aria-label="节点与模型管理" className="mb-4 flex flex-wrap gap-2">
              {(['connect', 'nodes', 'templates'] as const).map((id) => (
                <button key={id} type="button" onClick={() => navigateTab(id)}
                  className={`px-3 py-1.5 text-xs ${BTN_SECONDARY}`}>
                  {navById[id].label}
                </button>
              ))}
            </nav>
          )}
          {tab === 'dashboard' && (
            <DashboardPage
              nodes={nodes}
              jobs={jobs}
              tunnels={tunnels}
              cluster={cluster}
              uiMode={uiMode}
              onNavigate={navigateTab}
              onEnterNodePanel={(node, nextPath) => void handleEnterNodePanel(node, nextPath)}
              onOpenConsole={handleOpenConsole}
              onOpenSession={openSession}
              onPreflightAll={handlePreflightAll}
              onSyncCluster={handleSyncCluster}
              onSelectJob={(jobId) => {
                setActiveJobId(jobId);
                navigateTab('deploy');
              }}
            />
          )}

          {tab === 'connect' && (
            <ConnectArtexPage
              nodes={nodes}
              onRefresh={refreshAll}
              onNavigate={navigateTab}
              onEnterNodePanel={(node) => void handleEnterNodePanel(node)}
              notify={notify}
            />
          )}

          {tab === 'nodes' && (
            <NodesPage
              nodes={nodes}
              onRefresh={refreshAll}
              notify={notify}
              onEnterNodePanel={(node) => void handleEnterNodePanel(node)}
              onOpenConsole={handleOpenConsole}
              onGoDeploy={(ids) => {
                setPreselectedDeployIds(ids);
                navigateTab('deploy');
              }}
              onStartJob={(jobId, nav) => {
                setActiveJobId(jobId);
                if (nav !== false) navigateTab('deploy');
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
              onNavigate={navigateTab}
              onSelectJob={setActiveJobId}
              onJobStarted={(id) => setActiveJobId(id)}
              onRefresh={refreshAll}
              notify={notify}
            />
          )}

          {tab === 'llm' && (
            <LLMHubPage
              nodes={nodes}
              templates={templates}
              onOpenSession={openSession}
              onRefresh={refreshAll}
              notify={notify}
            />
          )}

          {tab === 'templates' && (
            <TaskTemplatesPage
              templates={taskTemplates}
              llmTemplates={templates}
              nodes={nodes}
              onRefresh={refreshAll}
              onNavigate={navigateTab}
              onDispatchWithTemplate={dispatchWithTemplate}
              onJobStarted={(jobId) => {
                setActiveJobId(jobId);
                navigateTab('deploy');
              }}
              notify={notify}
            />
          )}

          {tab === 'recon' && (
            <ReconForgePage
              llmTemplates={templates}
              onNavigate={navigateTab}
              notify={notify}
            />
          )}

          {tab === 'dispatch' && (
            <DispatchPage
              nodes={nodes}
              taskTemplates={taskTemplates}
              llmTemplates={templates}
              uiMode={uiMode}
              preselectedTemplateId={preselectedDispatchTemplateId}
              onClearPreselectedTemplate={() => setPreselectedDispatchTemplateId(null)}
              onNavigate={navigateTab}
              onOpenSession={openSession}
              onRefresh={refreshAll}
              notify={notify}
            />
          )}

          {tab === 'sessions' && (
            <AgentSessionsPage
              nodes={nodes}
              cluster={cluster}
              onRefresh={refreshAll}
              llmTemplates={templates}
              focusTarget={sessionFocus}
              onClearFocusTarget={() => setSessionFocus(null)}
              onEnterNodePanel={(node, nextPath) => void handleEnterNodePanel(node, nextPath)}
              onQuickCreateTask={() => navigateTab('dispatch')}
              notify={notify}
            />
          )}

          {tab === 'reports' && (
            <ReportsPage
              nodes={nodes}
              onEnterNodeById={(nodeId, nextPath) => void handleEnterNodePanel(nodeId, nextPath)}
              notify={notify}
            />
          )}

          {tab === 'command' && (
            <CommandCenterPage
              nodesCount={nodes.length}
              onRefresh={refreshAll}
              onOpenSession={openSession}
              onEnterNodeById={(nodeId, nextPath) => void handleEnterNodePanel(nodeId, nextPath)}
              notify={notify}
            />
          )}

          {tab === 'ops' && (
            <OperationsPage
              nodes={nodes}
              backups={backups}
              defaults={health?.defaults || null}
              onNavigate={navigateTab}
              onRefresh={refreshAll}
              notify={notify}
            />
          )}

          {tab === 'cluster' && (
            <ClusterDataPage
              cluster={cluster}
              syncing={syncingCluster}
              onSyncCluster={handleSyncCluster}
              onOpenSession={openSession}
              onEnterNodeById={(nodeId, nextPath) => void handleEnterNodePanel(nodeId, nextPath)}
              onRefresh={refreshAll}
              notify={notify}
            />
          )}

          {tab === 'logs' && (
            <LogsPage nodes={nodes} jobs={jobs} onRefreshJobs={refreshAll} notify={notify} />
          )}
        </main>
      </div>

      {ssoWorkspace && (
        <NodeConsoleWorkspace
          session={ssoWorkspace.session}
          nodes={nodes}
          taskId={ssoWorkspace.taskId}
          loading={ssoLoading}
          onExit={() => setSsoWorkspace(null)}
          onSwitchNode={(nodeId, nextPath) => void handleEnterNodePanel(nodeId, nextPath)}
          onOpenCredsModal={(node) => void handleOpenConsole(node)}
        />
      )}

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        nodes={nodes}
        taskTemplates={taskTemplates}
        theme={theme}
        uiMode={uiMode}
        enabledModules={enabledModules}
        onNavigate={navigateTab}
        onOpenSession={openSession}
        onEnterNodePanel={(node) => void handleEnterNodePanel(node)}
        onOpenConsole={handleOpenConsole}
        onDispatchWithTemplate={dispatchWithTemplate}
        onSyncCluster={() => void handleSyncCluster()}
        onCollectSessions={() => void handleCollectSessionsQuick()}
        onOpenTunnels={() => setTunnelDrawerOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onToggleUiMode={() => void handleToggleUiMode()}
        onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
      />

      <FleetSettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={fleetSettings}
        autoSync={cluster?.auto_sync ?? null}
        onSaved={(next) => {
          setFleetSettings(next);
          void refreshAll();
        }}
        notify={notify}
      />

      {/* SSH Tunnels Drawer */}
      <Drawer
        open={tunnelDrawerOpen}
        onClose={() => setTunnelDrawerOpen(false)}
        title="活跃 SSH 本地端口转发隧道"
        subtitle="目标服务器保持 127.0.0.1 绑定，所有控制台访问与控制面 API 均走本地加密 SSH 隧道"
        maxWidth="max-w-xl"
        headerExtra={
          tunnels.length > 0 ? (
            <button
              type="button"
              onClick={handleCloseAllTunnels}
              className="px-2.5 py-1 text-xs rounded-md border border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-300 hover:bg-rose-500/20"
            >
              断开全部
            </button>
          ) : undefined
        }
      >
        {tunnels.length === 0 ? (
          <div className="py-16 text-center text-sm text-ink-muted border border-dashed border-line rounded-xl">
            当前没有活跃 SSH 隧道。在「服务器管理」或「集群总览」点击任意节点的「打开控制台」即可自动建立。
          </div>
        ) : (
          <div className="space-y-3">
            {tunnels.map((t) => (
              <div
                key={t.nodeId}
                className="bg-subtle border border-line rounded-xl p-4 flex flex-col gap-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-semibold text-ink">{t.nodeName}</div>
                    <div className="text-xs text-ink-muted font-mono">
                      远端 {t.remoteHost} (127.0.0.1:{t.remotePort})
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleCloseTunnel(t.nodeId)}
                    className="px-2.5 py-1 rounded-md text-xs border border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-300 hover:bg-rose-500/20 flex items-center gap-1"
                  >
                    <Unplug className="w-3.5 h-3.5" /> 断开
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 bg-canvas border border-line rounded-lg px-3 py-2">
                  <code className="text-xs font-mono text-brand-fg">{t.url}</code>
                  <div className="flex items-center gap-2">
                    <CopyButton text={t.url} />
                    <a
                      href={t.url}
                      target="_blank"
                      rel="noreferrer"
                      className={`px-2.5 py-1 text-xs inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                    >
                      <ExternalLink className="w-3.5 h-3.5" /> 打开
                    </a>
                  </div>
                </div>

                <div className="text-[11px] text-ink-muted">
                  建立时间：{new Date(t.createdAt).toLocaleString()}
                </div>
              </div>
            ))}
          </div>
        )}
      </Drawer>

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
            <div className="bg-subtle border border-line rounded-lg p-3.5 space-y-2">
              <div className="text-xs text-ink-muted">本地访问地址</div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <code className="text-brand-fg font-mono text-sm">{consoleModal.url}</code>
                <div className="flex items-center gap-2">
                  <CopyButton text={consoleModal.url} label="复制地址" />
                  <a
                    href={consoleModal.url}
                    target="_blank"
                    rel="noreferrer"
                    className={`px-3 py-1.5 text-xs inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                  >
                    <ExternalLink className="w-3.5 h-3.5" /> 新标签页打开
                  </a>
                </div>
              </div>
            </div>

            {consoleModal.node.artex_url &&
              consoleModal.node.artex_url.replace(/\/+$/, '') !== consoleModal.url.replace(/\/+$/, '') && (
                <div className="bg-subtle border border-line rounded-lg p-3.5 space-y-2">
                  <div className="text-xs text-ink-muted">公网随机后缀访问地址 (Nginx)</div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <code className="text-sky-600 dark:text-sky-300 font-mono text-xs break-all">
                      {consoleModal.node.artex_url}
                    </code>
                    <div className="flex items-center gap-2 shrink-0">
                      <CopyButton text={consoleModal.node.artex_url} label="复制地址" />
                      <a
                        href={consoleModal.node.artex_url}
                        target="_blank"
                        rel="noreferrer"
                        className={`px-2.5 py-1 text-xs inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                      >
                        <ExternalLink className="w-3.5 h-3.5" /> 打开
                      </a>
                    </div>
                  </div>
                </div>
              )}

            <div className="bg-subtle border border-line rounded-lg p-3.5 space-y-2">
              <div className="text-xs text-ink-muted flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-emerald-500" /> ARTEX 登录凭据（用户名固定为 ARTEX）
              </div>
              {consoleModal.password ? (
                <div className="flex items-center justify-between gap-2">
                  <code className="text-emerald-600 dark:text-emerald-300 font-mono text-xs">
                    {consoleModal.password}
                  </code>
                  <CopyButton text={consoleModal.password} label="复制密码" />
                </div>
              ) : (
                <div className="text-xs text-ink-muted">
                  未保存该节点管理员密码（请使用你手动初始化的密码）。
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>

      {/* Panel Lock Modal */}
      <Modal open={authLocked} onClose={() => {}} title="ArtexFleet 管理面板解锁" maxWidth="max-w-md">
        <form onSubmit={handlePanelLogin} className="space-y-4">
          <div className="flex items-center gap-2 text-xs text-ink-muted">
            <Lock className="w-4 h-4 text-brand-fg" /> 当前控制面开启了管理员密码保护（FLEET_ADMIN_PASSWORD）。
          </div>
          <input
            type="password"
            required
            value={panelPassword}
            onChange={(e) => setPanelPassword(e.target.value)}
            placeholder="输入控制面管理密码"
            className={INPUT_CLS}
          />
          {authErr && <div className="text-xs text-rose-500">{authErr}</div>}
          <button type="submit" className={`w-full py-2 text-sm ${BTN_PRIMARY}`}>
            解锁控制台
          </button>
        </form>
      </Modal>

      {/* Toast */}
      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-lg border shadow-xl flex items-center gap-2 text-sm ${
            toast.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/90 dark:border-emerald-500/40 dark:text-emerald-200'
              : 'bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/90 dark:border-rose-500/40 dark:text-rose-200'
          }`}
        >
          <span>{toast.msg}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className={`opacity-70 hover:opacity-100 ${BTN_SECONDARY} border-0 bg-transparent p-0.5`}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
};
