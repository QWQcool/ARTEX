import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderSync,
  KeyRound,
  Megaphone,
  MessageSquare,
  Paperclip,
  Plus,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile, openNodeSessionStream, withTokenQuery } from '../api';
import { CopyButton } from '../components/CopyButton';
import { Drawer } from '../components/Drawer';
import { MarkdownContent } from '../components/MarkdownContent';
import { Modal } from '../components/Modal';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_ACCENT, BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from '../components/ui';
import { formatBytes } from '../taskTemplates';
import type {
  AgentActivityItem,
  ArchivedSearchItem,
  BroadcastResultItem,
  ClusterHighlightsResponse,
  NodePublic,
  SessionIndexRecord,
  TaskIntentItem,
  TemplateAttachmentRecord,
} from '../types';

interface AgentSessionsPageProps {
  nodes: NodePublic[];
  focusTarget: { nodeId: string; taskId?: string } | null;
  onClearFocusTarget: () => void;
  onEnterNodePanel: (node: NodePublic, nextPath?: string) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type HubTab = 'highlights' | 'credentials' | 'sessions' | 'archive';

type DrawerSessionKind =
  | { kind: 'main'; seg?: number }
  | { kind: 'plan' }
  | { kind: 'audit' }
  | { kind: 'intent'; intentId: string; title: string };

const DEFAULT_REPORT_PROMPT =
  '请汇总截至目前你在当前任务上获取到的全部重要成果（包括已验证漏洞、提取的有效凭据/API Key/Token、已获取的主机/容器权限及关键结论），用简洁清晰的 Markdown 表格列出；如暂无实质成果请直接说明当前探索进度。';

function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function maskSecretValue(val: string): string {
  if (!val) return '-';
  if (val.length <= 10) return '••••••••';
  return `${val.slice(0, 6)}••••••${val.slice(-4)}`;
}

export const AgentSessionsPage: React.FC<AgentSessionsPageProps> = ({
  nodes,
  focusTarget,
  onClearFocusTarget,
  onEnterNodePanel,
  notify,
}) => {
  const [tab, setTab] = useState<HubTab>('highlights');
  const [sessionsIndex, setSessionsIndex] = useState<SessionIndexRecord[]>([]);
  const [intel, setIntel] = useState<ClusterHighlightsResponse | null>(null);
  const [collecting, setCollecting] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [includeWorkersOnArchive, setIncludeWorkersOnArchive] = useState(true);

  // Filters
  const [search, setSearch] = useState('');
  const [nodeFilter, setNodeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [onlyTables, setOnlyTables] = useState(false);
  const [revealSecrets, setRevealSecrets] = useState(false);

  // Checked targets for Batch Archive / Broadcast
  const [checkedTargets, setCheckedTargets] = useState<
    Record<string, { nodeId: string; taskId: string; label: string }>
  >({});

  // Quick Chat Drawer state
  const [drawerTask, setDrawerTask] = useState<{
    nodeId: string;
    taskId: string;
    taskName?: string;
  } | null>(null);
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState('');
  const [mainSegments, setMainSegments] = useState<Array<{ seq: number; created_at: string }>>([]);
  const [currentMainSeg, setCurrentMainSeg] = useState<number>(0);
  const [intents, setIntents] = useState<TaskIntentItem[]>([]);
  const [chatRunning, setChatRunning] = useState(false);
  const [activeSession, setActiveSession] = useState<DrawerSessionKind>({ kind: 'main' });
  const [dataSource, setDataSource] = useState<'auto' | 'archive'>('auto');
  const [liveStreamEnabled, setLiveStreamEnabled] = useState(true);
  const [activities, setActivities] = useState<AgentActivityItem[]>([]);
  const [histLoading, setHistLoading] = useState(false);
  const [histSource, setHistSource] = useState<'live' | 'archive'>('live');
  const [earliestCursor, setEarliestCursor] = useState(0);
  const [snapshotCursor, setSnapshotCursor] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [expandedTools, setExpandedTools] = useState<
    Record<number, { open: boolean; detail?: string; loading?: boolean }>
  >({});
  const streamEndRef = useRef<HTMLDivElement>(null);

  // Drawer Main Agent Chat Composer
  const [chatText, setChatText] = useState('');
  const [chatAttachments, setChatAttachments] = useState<Array<{ name: string; path: string; size: number }>>([]);
  const [uploadingChat, setUploadingChat] = useState(false);
  const [sendingChat, setSendingChat] = useState(false);
  const chatFileRef = useRef<HTMLInputElement>(null);

  // Broadcast Modal (used for both custom broadcast & "1-click summarize outcomes")
  const [broadcastModal, setBroadcastModal] = useState<{
    open: boolean;
    targets: Array<{ nodeId: string; taskId: string; label: string }>;
    message: string;
    attachments: TemplateAttachmentRecord[];
    sending: boolean;
    results: BroadcastResultItem[] | null;
  } | null>(null);
  const broadcastFileRef = useRef<HTMLInputElement>(null);

  // Archive Search
  const [archiveQuery, setArchiveQuery] = useState('');
  const [archiveResults, setArchiveResults] = useState<ArchivedSearchItem[]>([]);
  const [searchingArchive, setSearchingArchive] = useState(false);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const loadHubData = useCallback(async () => {
    try {
      const qs = nodeFilter ? `?node_id=${encodeURIComponent(nodeFilter)}` : '';
      const [idxRes, hlRes] = await Promise.all([
        apiFetch<{ sessions: SessionIndexRecord[] }>('/api/sessions/index'),
        apiFetch<ClusterHighlightsResponse>(`/api/sessions/highlights${qs}`),
      ]);
      setSessionsIndex(idxRes.sessions || []);
      setIntel(hlRes);
    } catch {
      // ignore
    }
  }, [nodeFilter]);

  useEffect(() => {
    void loadHubData();
  }, [loadHubData]);

  // Apply external drill-down focus target
  useEffect(() => {
    if (!focusTarget) return;
    setNodeFilter(focusTarget.taskId ? '' : focusTarget.nodeId);
    if (focusTarget.taskId) {
      setDrawerTask({ nodeId: focusTarget.nodeId, taskId: focusTarget.taskId });
      setTab('sessions');
    } else {
      setTab('highlights');
    }
    onClearFocusTarget();
  }, [focusTarget, onClearFocusTarget]);

  const handleCollectAll = async () => {
    setCollecting(true);
    try {
      const res = await apiFetch<{
        collected: number;
        errors: Array<{ node_name: string; error: string }>;
      }>('/api/sessions/collect', {
        method: 'POST',
        body: JSON.stringify({ node_ids: nodeFilter ? [nodeFilter] : undefined }),
      });
      await loadHubData();
      notify(
        res.errors.length > 0 && res.collected === 0 ? 'error' : 'success',
        `已收集 ${res.collected} 个节点任务战果与会话索引${res.errors.length > 0 ? `（${res.errors.length} 台失败）` : ''}`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setCollecting(false);
    }
  };

  // Load drawer directory when opening a specific task
  const loadDrawerDirectory = useCallback(async (nodeId: string, taskId: string) => {
    setDirLoading(true);
    setDirError('');
    try {
      const res = await apiFetch<{
        main_sessions: Array<{ seq: number; created_at: string }>;
        current_main_seg: number;
        intents: TaskIntentItem[];
        chat_running: boolean;
      }>(`/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/sessions`);
      setMainSegments(res.main_sessions || []);
      setCurrentMainSeg(res.current_main_seg || 0);
      setIntents(res.intents || []);
      setChatRunning(Boolean(res.chat_running));
    } catch (err) {
      setDirError(err instanceof Error ? err.message : String(err));
      setMainSegments([]);
      setIntents([]);
    } finally {
      setDirLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!drawerTask) return;
    setActiveSession({ kind: 'main' });
    setExpandedTools({});
    setChatAttachments([]);
    void loadDrawerDirectory(drawerTask.nodeId, drawerTask.taskId);
  }, [drawerTask, loadDrawerDirectory]);

  const sessionQueryKey = useMemo(() => {
    if (activeSession.kind === 'plan') return 'plan';
    if (activeSession.kind === 'intent') return `intent:${activeSession.intentId}`;
    return 'main';
  }, [activeSession]);

  const loadHistory = useCallback(
    async (before = 0, appendOlder = false) => {
      if (!drawerTask) return;
      setHistLoading(true);
      try {
        const qs = new URLSearchParams({
          session: sessionQueryKey,
          limit: '200',
          source: dataSource,
        });
        if (before > 0) qs.set('before', String(before));
        const res = await apiFetch<{
          source: 'live' | 'archive';
          items: AgentActivityItem[];
          snapshot_cursor: number;
          earliest_cursor: number;
          has_more: boolean;
        }>(
          `/api/nodes/${encodeURIComponent(drawerTask.nodeId)}/tasks/${encodeURIComponent(drawerTask.taskId)}/sessions/history?${qs.toString()}`,
        );
        setHistSource(res.source);
        setHasMore(Boolean(res.has_more));
        setEarliestCursor(res.earliest_cursor || 0);
        if (!appendOlder) {
          setSnapshotCursor(res.snapshot_cursor || 0);
          setActivities(res.items || []);
          window.setTimeout(() => streamEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 60);
        } else {
          setActivities((prev) => {
            const seen = new Set(prev.map((a) => a.seq));
            const older = (res.items || []).filter((a) => !seen.has(a.seq));
            return [...older, ...prev];
          });
        }
      } catch (err) {
        if (!appendOlder) setActivities([]);
        notify('error', err instanceof Error ? err.message : String(err));
      } finally {
        setHistLoading(false);
      }
    },
    [drawerTask, sessionQueryKey, dataSource, notify],
  );

  useEffect(() => {
    if (!drawerTask) return;
    void loadHistory(0, false);
  }, [drawerTask, sessionQueryKey, dataSource, loadHistory]);

  useEffect(() => {
    if (!drawerTask || !liveStreamEnabled || histSource !== 'live') return;
    return openNodeSessionStream(drawerTask.nodeId, drawerTask.taskId, snapshotCursor, (incoming) => {
      const targetKey =
        incoming.intent_id !== undefined && incoming.intent_id !== null && String(incoming.intent_id) !== ''
          ? `intent:${incoming.intent_id}`
          : incoming.worker === 'planner'
            ? 'plan'
            : 'main';
      if (targetKey !== sessionQueryKey) return;
      setActivities((prev) => (prev.some((a) => a.seq === incoming.seq) ? prev : [...prev, incoming]));
    });
  }, [drawerTask, liveStreamEnabled, histSource, snapshotCursor, sessionQueryKey]);

  const toggleToolDetail = async (act: AgentActivityItem) => {
    const cur = expandedTools[act.seq];
    if (cur?.open) {
      setExpandedTools((prev) => ({ ...prev, [act.seq]: { ...cur, open: false } }));
      return;
    }
    if (act.detail !== undefined || cur?.detail !== undefined || !drawerTask) {
      setExpandedTools((prev) => ({
        ...prev,
        [act.seq]: { open: true, detail: cur?.detail ?? act.detail ?? '' },
      }));
      return;
    }
    setExpandedTools((prev) => ({ ...prev, [act.seq]: { open: true, loading: true } }));
    try {
      const res = await apiFetch<{ detail: string }>(
        `/api/nodes/${encodeURIComponent(drawerTask.nodeId)}/tasks/${encodeURIComponent(drawerTask.taskId)}/activity/${act.seq}`,
      );
      setExpandedTools((prev) => ({ ...prev, [act.seq]: { open: true, detail: res.detail || '(无详情)' } }));
    } catch {
      setExpandedTools((prev) => ({ ...prev, [act.seq]: { open: true, detail: '(详情加载失败)' } }));
    }
  };

  const handleUploadChatFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || !drawerTask) return;
    setUploadingChat(true);
    try {
      const added: Array<{ name: string; path: string; size: number }> = [];
      for (const f of Array.from(files)) {
        const res = await apiUploadRawFile<{ attachments: Array<{ name: string; path: string; size: number }> }>(
          `/api/nodes/${encodeURIComponent(drawerTask.nodeId)}/tasks/${encodeURIComponent(drawerTask.taskId)}/chat/upload`,
          f,
        );
        added.push(...(res.attachments || []));
      }
      setChatAttachments((prev) => [...prev, ...added]);
      notify('success', `已上传 ${added.length} 个附件`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingChat(false);
      if (chatFileRef.current) chatFileRef.current.value = '';
    }
  };

  const handleSendChat = async () => {
    if (!drawerTask || (!chatText.trim() && chatAttachments.length === 0)) return;
    setSendingChat(true);
    try {
      const seg = activeSession.kind === 'main' ? activeSession.seg : undefined;
      await apiFetch(
        `/api/nodes/${encodeURIComponent(drawerTask.nodeId)}/tasks/${encodeURIComponent(drawerTask.taskId)}/chat`,
        {
          method: 'POST',
          body: JSON.stringify({ message: chatText.trim(), attachments: chatAttachments, seg }),
        },
      );
      setChatText('');
      setChatAttachments([]);
      void loadHistory(0, false);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSendingChat(false);
    }
  };

  const handleStopChat = async () => {
    if (!drawerTask) return;
    try {
      await apiFetch(
        `/api/nodes/${encodeURIComponent(drawerTask.nodeId)}/tasks/${encodeURIComponent(drawerTask.taskId)}/chat/stop`,
        { method: 'POST', body: '{}' },
      );
      setChatRunning(false);
      notify('success', '已发送停止主 Agent 指令');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleNewMainSegment = async () => {
    if (!drawerTask) return;
    try {
      const out = await apiFetch<{ seq: number; current: number }>(
        `/api/nodes/${encodeURIComponent(drawerTask.nodeId)}/tasks/${encodeURIComponent(drawerTask.taskId)}/sessions/new-main`,
        { method: 'POST', body: '{}' },
      );
      notify('success', `已新建主 Agent 会话段 #${out.seq}`);
      await loadDrawerDirectory(drawerTask.nodeId, drawerTask.taskId);
      setActiveSession({ kind: 'main', seg: out.current });
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleArchiveTargets = async (targets: Array<{ node_id: string; task_id: string }>) => {
    if (targets.length === 0) return;
    setArchiving(true);
    try {
      const res = await apiFetch<{
        results: Array<{ node_id: string; task_id: string; archived_new: number; error?: string }>;
      }>('/api/sessions/archive', {
        method: 'POST',
        body: JSON.stringify({
          targets: targets.map((t) => ({ ...t, include_workers: includeWorkersOnArchive })),
        }),
      });
      const totalNew = res.results.reduce((a, r) => a + r.archived_new, 0);
      await loadHubData();
      notify('success', `归档完成：新增 ${totalNew} 条会话记录`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setArchiving(false);
    }
  };

  const openSummaryBroadcast = () => {
    const checked = Object.values(checkedTargets);
    const defaultTargets =
      checked.length > 0
        ? checked
        : sessionsIndex
            .filter((s) => ['running', 'paused', 'queued'].includes(s.task_status.toLowerCase()))
            .concat(
              sessionsIndex.filter((s) => !['running', 'paused', 'queued'].includes(s.task_status.toLowerCase())),
            )
            .slice(0, 20)
            .map((s) => ({
              nodeId: s.node_id,
              taskId: s.task_id,
              label: `${s.node_name} · ${s.task_name} (#${s.task_id})`,
            }));

    if (defaultTargets.length === 0) {
      notify('error', '请先点击「收集战果与会话」获取远端节点任务列表');
      return;
    }

    setBroadcastModal({
      open: true,
      targets: defaultTargets,
      message: DEFAULT_REPORT_PROMPT,
      attachments: [],
      sending: false,
      results: null,
    });
  };

  const openCustomBroadcast = () => {
    const checked = Object.values(checkedTargets);
    if (checked.length === 0) {
      notify('error', '请先勾选至少一个节点任务');
      return;
    }
    setBroadcastModal({
      open: true,
      targets: checked,
      message: '',
      attachments: [],
      sending: false,
      results: null,
    });
  };

  const handleBroadcastExecute = async () => {
    if (!broadcastModal) return;
    if (!broadcastModal.message.trim() && broadcastModal.attachments.length === 0) {
      notify('error', '请输入广播指令或添加附件');
      return;
    }
    setBroadcastModal((prev) => (prev ? { ...prev, sending: true, results: null } : null));
    try {
      const res = await apiFetch<{ results: BroadcastResultItem[] }>('/api/sessions/broadcast', {
        method: 'POST',
        body: JSON.stringify({
          targets: broadcastModal.targets.map((t) => ({ node_id: t.nodeId, task_id: t.taskId })),
          message: broadcastModal.message.trim(),
          attachment_ids: broadcastModal.attachments.map((a) => a.id),
        }),
      });
      setBroadcastModal((prev) => (prev ? { ...prev, sending: false, results: res.results || [] } : null));
      const okCount = (res.results || []).filter((r) => r.ok).length;
      notify('success', `广播完成：${okCount}/${res.results.length} 个主 Agent 已响应`);
      // Re-collect so newly generated summary tables appear inside 重要战果聚合!
      void apiFetch('/api/sessions/collect', { method: 'POST', body: '{}' }).then(() => void loadHubData());
    } catch (err) {
      setBroadcastModal((prev) => (prev ? { ...prev, sending: false } : null));
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleArchiveSearch = async () => {
    setSearchingArchive(true);
    try {
      const qs = new URLSearchParams();
      if (archiveQuery.trim()) qs.set('q', archiveQuery.trim());
      if (nodeFilter) qs.set('node_id', nodeFilter);
      const res = await apiFetch<{ items: ArchivedSearchItem[] }>(`/api/sessions/archive/search?${qs.toString()}`);
      setArchiveResults(res.items || []);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSearchingArchive(false);
    }
  };

  const jumpNativeTaskPanel = (nodeId: string, taskId: string) => {
    const node = nodeMap.get(nodeId);
    if (!node) {
      notify('error', '找不到该节点配置');
      return;
    }
    onEnterNodePanel(node, `/function/tasks/detail/?id=${encodeURIComponent(taskId)}&tab=sessions`);
  };

  const filteredHighlights = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (intel?.highlights || []).filter((h) => {
      if (onlyTables && !h.has_table) return false;
      if (!q) return true;
      return (
        h.title.toLowerCase().includes(q) ||
        h.content.toLowerCase().includes(q) ||
        h.node_name.toLowerCase().includes(q) ||
        h.task_name.toLowerCase().includes(q)
      );
    });
  }, [intel?.highlights, onlyTables, search]);

  const filteredCreds = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (intel?.credentials || []).filter((c) => {
      if (!q) return true;
      return (
        c.label.toLowerCase().includes(q) ||
        c.domain.toLowerCase().includes(q) ||
        c.username.toLowerCase().includes(q) ||
        c.secret.toLowerCase().includes(q) ||
        c.note.toLowerCase().includes(q)
      );
    });
  }, [intel?.credentials, search]);

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessionsIndex.filter((s) => {
      if (nodeFilter && s.node_id !== nodeFilter) return false;
      if (statusFilter && s.task_status.toLowerCase() !== statusFilter) return false;
      if (!q) return true;
      return (
        s.node_name.toLowerCase().includes(q) ||
        s.task_name.toLowerCase().includes(q) ||
        s.task_id.toLowerCase().includes(q) ||
        s.last_activity_summary.toLowerCase().includes(q)
      );
    });
  }, [sessionsIndex, nodeFilter, statusFilter, search]);

  const drawerActivities = useMemo(() => {
    let list = activities.filter((a) => a.kind !== 'usage');
    if (activeSession.kind === 'main' && activeSession.seg !== undefined && mainSegments.length > 1) {
      list = list.filter((a) => a.main_seg === undefined || a.main_seg === activeSession.seg);
    }
    if (activeSession.kind === 'audit') {
      list = list.filter((a) => ['llm_switch', 'llm_failover', 'intercept_request'].includes(a.kind));
    }
    return list;
  }, [activities, activeSession, mainSegments.length]);

  const checkedList = Object.values(checkedTargets);

  return (
    <div className="space-y-5">
      {/* Top Header & Global Cluster Actions */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-ink">战果与会话聚合中心</h2>
          <p className="text-xs text-ink-muted mt-0.5">
            全宽度聚合各节点主 Agent 重要成果清单、自动抽取凭据/API Key 与播报里程碑；单机深度对话可一键弹出抽屉或免密进入原生 ARTEX 子面板。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs shrink-0">
          <button
            type="button"
            disabled={collecting || nodes.length === 0}
            onClick={() => void handleCollectAll()}
            className={`px-3.5 py-2 flex items-center gap-1.5 ${BTN_PRIMARY}`}
          >
            <FolderSync className={`w-3.5 h-3.5 ${collecting ? 'animate-spin' : ''}`} />
            {collecting ? '收集中...' : '收集全集群战果与会话'}
          </button>

          <button
            type="button"
            disabled={sessionsIndex.length === 0}
            onClick={openSummaryBroadcast}
            className={`px-3.5 py-2 flex items-center gap-1.5 ${BTN_ACCENT}`}
          >
            <Sparkles className="w-3.5 h-3.5" /> 一键让主 Agent 汇报战果
          </button>
        </div>
      </div>

      {/* Sub-Tabs & Shared Filter Bar */}
      <div className="bg-surface border border-line rounded-xl p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {[
            { id: 'highlights' as HubTab, label: '重要战果聚合', count: intel?.highlights.length ?? 0 },
            { id: 'credentials' as HubTab, label: '凭据与 Key 池', count: intel?.credentials.length ?? 0 },
            { id: 'sessions' as HubTab, label: '节点会话与广播', count: sessionsIndex.length },
            { id: 'archive' as HubTab, label: '归档全文检索' },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTab(t.id);
                if (t.id === 'archive') void handleArchiveSearch();
              }}
              className={`px-3 py-1.5 rounded-lg font-medium transition-colors flex items-center gap-1.5 ${
                tab === t.id ? 'bg-primary text-primary-ink' : 'text-ink-secondary hover:bg-subtle hover:text-ink'
              }`}
            >
              <span>{t.label}</span>
              {t.count !== undefined && (
                <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${tab === t.id ? 'bg-white/20' : 'bg-subtle border border-line'}`}>
                  {t.count}
                </span>
              )}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs shrink-0">
          <div className="w-40 shrink-0">
            <select
              value={nodeFilter}
              onChange={(e) => setNodeFilter(e.target.value)}
              className={`${SELECT_CLS} h-8 text-xs`}
            >
              <option value="">全部节点</option>
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </select>
          </div>

          {tab !== 'archive' && (
            <div className="relative w-56">
              <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="筛选节点、成果或关键词..."
                className={`${INPUT_CLS} h-8 pl-8 text-xs`}
              />
            </div>
          )}
        </div>
      </div>

      {/* Tab 1: Important Highlights Aggregation */}
      {tab === 'highlights' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <label className="inline-flex items-center gap-2 text-ink-secondary cursor-pointer">
              <input type="checkbox" checked={onlyTables} onChange={(e) => setOnlyTables(e.target.checked)} />
              仅显示包含结构化 Markdown 表格的汇总成果
            </label>
            <span className="text-ink-muted">
              当前展示 {filteredHighlights.length} 条高价值主 Agent 成果结论（点击右上角「收集」即可实时同步）
            </span>
          </div>

          {filteredHighlights.length === 0 ? (
            <div className="bg-surface border border-dashed border-line rounded-xl py-16 px-6 text-center space-y-2.5">
              <Sparkles className="w-8 h-8 text-ink-muted mx-auto" />
              <div className="text-sm font-medium text-ink">暂未聚合到主 Agent 重要成果摘要</div>
              <p className="text-xs text-ink-muted max-w-lg mx-auto">
                点击顶部「收集全集群战果与会话」会自动拉取每台机最近主 Agent 对话并提取带表格/漏洞/Key 的成果清单；也可点击「一键让主 Agent 汇报战果」立即向所有活跃节点索取汇总。
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {filteredHighlights.map((hl) => (
                <div key={hl.id} className="bg-surface border border-line rounded-xl overflow-hidden">
                  <div className="px-4 py-3 border-b border-line bg-subtle/50 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="px-2 py-0.5 rounded bg-brand-soft text-brand-fg font-semibold">
                        {hl.node_name}
                      </span>
                      <span className="font-mono text-ink-muted">#{hl.task_id}</span>
                      <span className="font-semibold text-ink truncate max-w-md">{hl.task_name}</span>
                      {hl.tags.map((tag) => (
                        <span
                          key={tag}
                          className="px-1.5 py-0.5 rounded bg-surface border border-line text-[10px] text-ink-secondary"
                        >
                          {tag}
                        </span>
                      ))}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-ink-muted">{hl.ts ? new Date(hl.ts).toLocaleString() : ''}</span>
                      <CopyButton text={hl.content} label="复制 MD" />
                      <button
                        type="button"
                        onClick={() =>
                          setDrawerTask({ nodeId: hl.node_id, taskId: hl.task_id, taskName: hl.task_name })
                        }
                        className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                      >
                        <MessageSquare className="w-3.5 h-3.5" /> 对话抽屉
                      </button>
                      <button
                        type="button"
                        onClick={() => jumpNativeTaskPanel(hl.node_id, hl.task_id)}
                        className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                      >
                        <ExternalLink className="w-3.5 h-3.5" /> 进入子面板
                      </button>
                    </div>
                  </div>
                  <div className="p-5">
                    <MarkdownContent content={hl.content} />
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Exploration Board Milestones Strip */}
          {intel && intel.milestones.length > 0 && (
            <div className="bg-surface border border-line rounded-xl p-4 space-y-3">
              <div className="text-xs font-semibold text-ink">
                各节点播报板关键探索节点 ({intel.milestones.length})
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
                {intel.milestones.slice(0, 18).map((m, idx) => (
                  <div key={idx} className="bg-subtle/60 border border-line rounded-lg p-3 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-brand-fg font-medium truncate">
                        {m.node_name} · #{m.task_id}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-surface border border-line text-[10px] text-ink-muted">
                        {String(m.kind || 'node')}
                      </span>
                    </div>
                    <div className="font-medium text-ink line-clamp-1">{String(m.title || m.summary || '-')}</div>
                    {Boolean(m.detail || m.value) && (
                      <div className="text-[11px] font-mono text-ink-muted truncate">
                        {String(m.value || m.detail)}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tab 2: Deduplicated Credentials & Keys Pool */}
      {tab === 'credentials' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setRevealSecrets((v) => !v)}
                className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
              >
                {revealSecrets ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                {revealSecrets ? '脱敏隐藏 Secret' : '显示明文 Secret'}
              </button>
              <span className="text-ink-muted">
                合并去重了 ARTEX 远端测试账号凭据与对话中提取的 API Keys / Tokens（共 {filteredCreds.length} 条）
              </span>
            </div>

            <div className="flex items-center gap-2">
              <a
                href={withTokenQuery(`/api/sessions/credentials/export?format=csv${nodeFilter ? `&node_id=${encodeURIComponent(nodeFilter)}` : ''}`)}
                className={`px-3 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
              >
                <Download className="w-3.5 h-3.5" /> 导出 CSV
              </a>
              <a
                href={withTokenQuery(`/api/sessions/credentials/export?format=md${nodeFilter ? `&node_id=${encodeURIComponent(nodeFilter)}` : ''}`)}
                className={`px-3 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
              >
                <Download className="w-3.5 h-3.5" /> 导出 MD
              </a>
              <a
                href={withTokenQuery(`/api/sessions/credentials/export?format=json${nodeFilter ? `&node_id=${encodeURIComponent(nodeFilter)}` : ''}`)}
                className={`px-3 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
              >
                <Download className="w-3.5 h-3.5" /> 导出 JSON
              </a>
            </div>
          </div>

          <div className="bg-surface border border-line rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-subtle text-ink-muted border-b border-line">
                  <tr>
                    <th className="p-3">类别 / 标签</th>
                    <th className="p-3">域名 / 用户名</th>
                    <th className="p-3">Secret / API Key</th>
                    <th className="p-3">来源节点任务</th>
                    <th className="p-3">备注</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {filteredCreds.map((c) => (
                    <tr key={c.id} className="hover:bg-subtle/50">
                      <td className="p-3 whitespace-nowrap">
                        <span className="px-2 py-0.5 rounded bg-subtle border border-line font-medium text-ink">
                          {c.label}
                        </span>
                      </td>
                      <td className="p-3 font-mono text-ink-secondary">
                        {c.domain || c.username ? `${c.domain || '-'} / ${c.username || '-'}` : '-'}
                      </td>
                      <td className="p-3 font-mono text-ink">
                        <div className="flex items-center gap-2">
                          <span className="break-all max-w-md">
                            {revealSecrets ? c.secret || '-' : maskSecretValue(c.secret)}
                          </span>
                          {c.secret && <CopyButton text={c.secret} label="复制" />}
                        </div>
                      </td>
                      <td className="p-3">
                        <div className="flex flex-wrap gap-1">
                          {c.sources.map((src, i) => (
                            <button
                              key={i}
                              type="button"
                              onClick={() => jumpNativeTaskPanel(src.node_id, src.task_id)}
                              className="px-2 py-0.5 rounded bg-brand-soft text-brand-fg hover:underline"
                              title="点击进入该节点原生 ARTEX 面板"
                            >
                              {src.node_name} #{src.task_id}
                            </button>
                          ))}
                        </div>
                      </td>
                      <td className="p-3 text-ink-muted max-w-xs truncate">{c.note || '-'}</td>
                    </tr>
                  ))}
                  {filteredCreds.length === 0 && (
                    <tr>
                      <td colSpan={5} className="p-12 text-center text-ink-muted">
                        <KeyRound className="w-7 h-7 mx-auto mb-2 opacity-50" />
                        暂无提取到的账号凭据或 API Key；点击「收集全集群战果与会话」或先让主 Agent 汇报战果后自动汇聚。
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Tab 3: Compact Node Sessions Table + Quick Chat Drawer + Broadcast */}
      {tab === 'sessions' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-36 shrink-0">
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className={`${SELECT_CLS} h-8 text-xs`}
                >
                  <option value="">全部任务状态</option>
                  <option value="running">运行中</option>
                  <option value="paused">已暂停</option>
                  <option value="completed">已完成</option>
                </select>
              </div>
              <label className="inline-flex items-center gap-1.5 text-ink-muted cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeWorkersOnArchive}
                  onChange={(e) => setIncludeWorkersOnArchive(e.target.checked)}
                />
                批量归档含 Workers
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={archiving || checkedList.length === 0}
                onClick={() =>
                  void handleArchiveTargets(
                    checkedList.map((c) => ({ node_id: c.nodeId, task_id: c.taskId })),
                  )
                }
                className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
              >
                <Archive className="w-3.5 h-3.5" />
                {archiving ? '归档中...' : `批量归档已选 (${checkedList.length})`}
              </button>
              <button
                type="button"
                disabled={checkedList.length === 0}
                onClick={openCustomBroadcast}
                className={`px-3.5 py-1.5 inline-flex items-center gap-1.5 ${BTN_ACCENT}`}
              >
                <Megaphone className="w-3.5 h-3.5" /> 批量广播指令 ({checkedList.length})
              </button>
            </div>
          </div>

          <div className="bg-surface border border-line rounded-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-subtle text-ink-muted border-b border-line">
                  <tr>
                    <th className="p-3 w-10">
                      <input
                        type="checkbox"
                        checked={filteredSessions.length > 0 && checkedList.length === filteredSessions.length}
                        onChange={(e) => {
                          if (e.target.checked) {
                            const next: typeof checkedTargets = {};
                            for (const s of filteredSessions) {
                              next[`${s.node_id}:${s.task_id}`] = {
                                nodeId: s.node_id,
                                taskId: s.task_id,
                                label: `${s.node_name} #${s.task_id}`,
                              };
                            }
                            setCheckedTargets(next);
                          } else {
                            setCheckedTargets({});
                          }
                        }}
                      />
                    </th>
                    <th className="p-3">节点 / 任务</th>
                    <th className="p-3">状态</th>
                    <th className="p-3">Workers (活/总)</th>
                    <th className="p-3">Token (入 / 出)</th>
                    <th className="p-3">最新动态摘要</th>
                    <th className="p-3 text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {filteredSessions.map((s) => {
                    const key = `${s.node_id}:${s.task_id}`;
                    return (
                      <tr key={key} className="hover:bg-subtle/50">
                        <td className="p-3">
                          <input
                            type="checkbox"
                            checked={Boolean(checkedTargets[key])}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setCheckedTargets((prev) => {
                                const next = { ...prev };
                                if (checked) {
                                  next[key] = {
                                    nodeId: s.node_id,
                                    taskId: s.task_id,
                                    label: `${s.node_name} #${s.task_id}`,
                                  };
                                } else {
                                  delete next[key];
                                }
                                return next;
                              });
                            }}
                          />
                        </td>
                        <td className="p-3">
                          <div className="flex items-center gap-1.5">
                            <span className="font-semibold text-brand-fg">{s.node_name}</span>
                            <span className="font-mono text-ink-muted">#{s.task_id}</span>
                          </div>
                          <div className="font-medium text-ink truncate max-w-[220px]">{s.task_name}</div>
                        </td>
                        <td className="p-3">
                          <StatusBadge status={s.task_status || 'unknown'} />
                        </td>
                        <td className="p-3 tabular-nums text-ink-secondary">
                          {s.active_worker_count} / {s.worker_count}
                          {s.archived_count > 0 && (
                            <span className="ml-1.5 text-[10px] text-emerald-600 dark:text-emerald-400">
                              (已归档 {s.archived_count})
                            </span>
                          )}
                        </td>
                        <td className="p-3 font-mono tabular-nums text-ink-secondary">
                          {fmtTokens(s.input_tokens)} / {fmtTokens(s.output_tokens)}
                        </td>
                        <td className="p-3 text-ink-muted max-w-sm truncate">
                          {s.last_activity_summary || '-'}
                        </td>
                        <td className="p-3 text-right whitespace-nowrap space-x-2">
                          <button
                            type="button"
                            onClick={() =>
                              setDrawerTask({ nodeId: s.node_id, taskId: s.task_id, taskName: s.task_name })
                            }
                            className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                          >
                            <MessageSquare className="w-3.5 h-3.5" /> 对话抽屉
                          </button>
                          <button
                            type="button"
                            onClick={() => jumpNativeTaskPanel(s.node_id, s.task_id)}
                            className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                          >
                            <ExternalLink className="w-3.5 h-3.5" /> 进入子面板
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredSessions.length === 0 && (
                    <tr>
                      <td colSpan={7} className="p-12 text-center text-ink-muted">
                        暂无已收集的会话记录，点击顶部「收集全集群战果与会话」同步各节点。
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Tab 4: Cluster Archive Full-Text Search */}
      {tab === 'archive' && (
        <div className="space-y-4">
          <div className="bg-surface border border-line rounded-xl p-4 flex flex-wrap gap-3 items-center">
            <div className="relative flex-1 min-w-[240px]">
              <Search className="w-4 h-4 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                value={archiveQuery}
                onChange={(e) => setArchiveQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleArchiveSearch();
                }}
                placeholder="跨全集群检索已归档对话、Key、漏洞结论或 Bash 工具输出..."
                className={`${INPUT_CLS} pl-9 text-xs`}
              />
            </div>
            <button
              type="button"
              disabled={searchingArchive}
              onClick={() => void handleArchiveSearch()}
              className={`px-4 h-9 text-xs ${BTN_PRIMARY}`}
            >
              {searchingArchive ? '检索中...' : '全文检索'}
            </button>
          </div>

          {archiveResults.length === 0 ? (
            <div className="bg-surface border border-dashed border-line rounded-xl py-14 text-center text-xs text-ink-muted">
              未检索到匹配记录。
            </div>
          ) : (
            <div className="space-y-3">
              {archiveResults.map((item) => (
                <div
                  key={`${item.node_id}:${item.task_id}:${item.seq}`}
                  className="bg-surface border border-line rounded-xl p-4 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <span className="px-2 py-0.5 rounded bg-brand-soft text-brand-fg font-medium">
                        {item.node_name}
                      </span>
                      <span className="font-mono text-ink-muted">
                        Task #{item.task_id} · {item.session_key} · #{item.seq}
                      </span>
                      <StatusBadge status={item.is_error ? 'error' : 'info'} label={item.tool || item.kind} />
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-ink-muted">{item.ts}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setDataSource('archive');
                          setDrawerTask({ nodeId: item.node_id, taskId: item.task_id });
                        }}
                        className="text-brand-fg hover:underline"
                      >
                        在抽屉查看
                      </button>
                      <button
                        type="button"
                        onClick={() => jumpNativeTaskPanel(item.node_id, item.task_id)}
                        className="text-ink-secondary hover:text-ink hover:underline"
                      >
                        进入子面板 →
                      </button>
                    </div>
                  </div>
                  <div className="text-xs font-medium text-ink break-words">{item.summary}</div>
                  {item.detail && item.detail !== item.summary && (
                    <pre className="bg-subtle border border-line rounded-lg p-2.5 text-[11px] font-mono text-ink-secondary max-h-40 overflow-y-auto whitespace-pre-wrap break-all">
                      {item.detail}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Spacious Quick Chat Drawer (replaces cramped 4-pane sidebars!) */}
      <Drawer
        open={Boolean(drawerTask)}
        onClose={() => setDrawerTask(null)}
        title={drawerTask ? `节点对话抽屉 · ${nodeMap.get(drawerTask.nodeId)?.name || drawerTask.nodeId} (#${drawerTask.taskId})` : ''}
        subtitle={drawerTask?.taskName || '实时双向对话 & 历史工具流（如需完整探索图谱或旁路提问，可点右侧免密直达原生 ARTEX）'}
        maxWidth="max-w-4xl"
        headerExtra={
          drawerTask ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => jumpNativeTaskPanel(drawerTask.nodeId, drawerTask.taskId)}
                className={`px-2.5 py-1 text-xs inline-flex items-center gap-1 ${BTN_PRIMARY}`}
              >
                <ExternalLink className="w-3.5 h-3.5" /> 进入原生会话
              </button>
              <a
                href={withTokenQuery(
                  `/api/sessions/archive/export?node_id=${encodeURIComponent(drawerTask.nodeId)}&task_id=${encodeURIComponent(drawerTask.taskId)}&format=md`,
                )}
                className={`px-2.5 py-1 text-xs inline-flex items-center gap-1 ${BTN_SECONDARY}`}
              >
                <Download className="w-3.5 h-3.5" /> 导出 MD
              </a>
            </div>
          ) : undefined
        }
      >
        {drawerTask && (
          <div className="flex flex-col h-[calc(100vh-140px)] min-h-[420px]">
            {/* Sub-session selector bar */}
            <div className="pb-3 border-b border-line flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
              <div className="flex flex-wrap items-center gap-1.5">
                {(mainSegments.length > 0 ? mainSegments : [{ seq: currentMainSeg || 1, created_at: '' }]).map(
                  (seg) => {
                    const active =
                      activeSession.kind === 'main' &&
                      (activeSession.seg === undefined || activeSession.seg === seg.seq);
                    return (
                      <button
                        key={seg.seq}
                        type="button"
                        onClick={() => setActiveSession({ kind: 'main', seg: seg.seq })}
                        className={`px-2.5 py-1 rounded-md border transition-colors ${
                          active ? 'bg-primary text-primary-ink border-primary' : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                        }`}
                      >
                        主 Agent #{seg.seq}
                      </button>
                    );
                  },
                )}
                <button
                  type="button"
                  onClick={() => void handleNewMainSegment()}
                  disabled={Boolean(dirError)}
                  className={`px-2 py-1 text-xs inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <Plus className="w-3 h-3" /> 新段
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSession({ kind: 'plan' })}
                  className={`px-2.5 py-1 rounded-md border ${
                    activeSession.kind === 'plan'
                      ? 'bg-primary text-primary-ink border-primary'
                      : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                  }`}
                >
                  Planner
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSession({ kind: 'audit' })}
                  className={`px-2.5 py-1 rounded-md border ${
                    activeSession.kind === 'audit'
                      ? 'bg-primary text-primary-ink border-primary'
                      : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                  }`}
                >
                  系统审计
                </button>
                {intents.length > 0 && (
                  <div className="w-44 shrink-0">
                    <select
                      value={activeSession.kind === 'intent' ? activeSession.intentId : ''}
                      onChange={(e) => {
                        const iid = e.target.value;
                        if (!iid) {
                          setActiveSession({ kind: 'main' });
                          return;
                        }
                        const hit = intents.find((it) => String(it.id) === iid);
                        setActiveSession({
                          kind: 'intent',
                          intentId: iid,
                          title: String(hit?.title || hit?.description || `Worker #${iid}`),
                        });
                      }}
                      className={`${SELECT_CLS} h-7 text-xs px-2`}
                    >
                      <option value="">切换 Worker ({intents.length})...</option>
                      {intents.map((it) => (
                        <option key={String(it.id)} value={String(it.id)}>
                          #{String(it.id)} {String(it.title || it.description || '')}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {dirLoading && <RefreshCw className="w-3.5 h-3.5 animate-spin text-ink-muted" />}
              </div>

              <div className="flex items-center gap-2">
                {hasMore && (
                  <button
                    type="button"
                    disabled={histLoading}
                    onClick={() => void loadHistory(earliestCursor, true)}
                    className="text-brand-fg hover:underline"
                  >
                    ↑ 更早历史
                  </button>
                )}
                <div className="w-48 shrink-0">
                  <select
                    value={dataSource}
                    onChange={(e) => setDataSource(e.target.value as 'auto' | 'archive')}
                    className={`${SELECT_CLS} h-7 text-xs px-2`}
                  >
                    <option value="auto">实时直连 (离线自动归档)</option>
                    <option value="archive">只读本地归档</option>
                  </select>
                </div>
                <button
                  type="button"
                  onClick={() => setLiveStreamEnabled((v) => !v)}
                  className={`px-2 py-1 rounded border text-[11px] ${
                    liveStreamEnabled
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-600 dark:text-emerald-400'
                      : 'bg-subtle border-line text-ink-muted'
                  }`}
                >
                  {liveStreamEnabled ? '● 实时' : '已暂停'}
                </button>
              </div>
            </div>

            {/* Stream Body */}
            <div className="flex-1 overflow-y-auto py-4 space-y-3 pr-1">
              {histLoading && drawerActivities.length === 0 ? (
                <div className="py-12 text-center text-xs text-ink-muted">正在加载会话记录...</div>
              ) : drawerActivities.length === 0 ? (
                <div className="py-12 text-center text-xs text-ink-muted border border-dashed border-line rounded-xl">
                  暂无会话记录。
                </div>
              ) : (
                drawerActivities.map((act) => {
                  if (act.kind === 'usage') return null;
                  if (act.kind === 'user') {
                    return (
                      <div key={act.seq} className="flex justify-end">
                        <div className="max-w-[80%] rounded-xl bg-primary text-primary-ink px-4 py-2.5 text-xs">
                          <div className="whitespace-pre-wrap break-words">{act.summary || act.detail}</div>
                        </div>
                      </div>
                    );
                  }
                  if (act.kind === 'tool_use' || act.kind === 'tool_result') {
                    const exp = expandedTools[act.seq];
                    return (
                      <div key={act.seq} className="border border-line rounded-lg bg-subtle/40 overflow-hidden">
                        <button
                          type="button"
                          onClick={() => void toggleToolDetail(act)}
                          className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left text-xs hover:bg-subtle"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            {exp?.open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                            <Terminal className="w-3.5 h-3.5 text-brand-fg shrink-0" />
                            <span className="font-mono font-semibold text-ink shrink-0">{act.tool || act.kind}</span>
                            <span className="font-mono text-ink-secondary truncate">{act.summary}</span>
                          </div>
                          <span className={`font-mono ${act.is_error ? 'text-rose-500' : 'text-emerald-500'}`}>
                            {act.is_error ? '✗' : '✓'}
                          </span>
                        </button>
                        {exp?.open && (
                          <pre className="border-t border-line bg-terminal text-terminal-ink p-3 text-xs font-mono whitespace-pre-wrap break-all max-h-64 overflow-y-auto">
                            {exp.loading ? '正在加载详情...' : exp.detail || act.detail || act.summary}
                          </pre>
                        )}
                      </div>
                    );
                  }
                  if (['llm_switch', 'llm_failover', 'intercept_request'].includes(act.kind)) {
                    return (
                      <div key={act.seq} className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs flex items-center gap-2">
                        <Cpu className="w-3.5 h-3.5 shrink-0" />
                        <span className="font-medium">[{act.kind}]</span>
                        <span className="truncate">{act.summary}</span>
                      </div>
                    );
                  }
                  if (act.kind === 'thinking') {
                    return (
                      <div key={act.seq} className="border-l-2 border-line-strong pl-3 text-xs text-ink-muted italic whitespace-pre-wrap">
                        {act.summary}
                      </div>
                    );
                  }
                  return (
                    <div key={act.seq} className="bg-surface border border-line rounded-xl p-3.5 space-y-1.5">
                      <div className="text-[11px] text-ink-muted flex justify-between">
                        <span>{act.worker || 'mainagent'} · #{act.seq}</span>
                        <span>{act.ts ? new Date(act.ts).toLocaleTimeString() : ''}</span>
                      </div>
                      <MarkdownContent content={act.detail || act.summary || ''} />
                    </div>
                  );
                })
              )}
              <div ref={streamEndRef} />
            </div>

            {/* Composer */}
            {activeSession.kind === 'main' && histSource === 'live' && (
              <div className="pt-3 border-t border-line space-y-2 shrink-0">
                {chatAttachments.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {chatAttachments.map((att, i) => (
                      <span key={i} className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-subtle border border-line text-[11px]">
                        <Paperclip className="w-3 h-3" /> {att.name}
                        <button type="button" onClick={() => setChatAttachments((prev) => prev.filter((_, idx) => idx !== i))}>
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <div className="flex items-end gap-2">
                  <input
                    ref={chatFileRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => void handleUploadChatFiles(e.target.files)}
                  />
                  <button
                    type="button"
                    disabled={uploadingChat}
                    onClick={() => chatFileRef.current?.click()}
                    className={`h-9 px-3 flex items-center ${BTN_SECONDARY}`}
                  >
                    <Paperclip className={`w-4 h-4 ${uploadingChat ? 'animate-pulse' : ''}`} />
                  </button>
                  <textarea
                    rows={2}
                    value={chatText}
                    onChange={(e) => setChatText(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                        e.preventDefault();
                        void handleSendChat();
                      }
                    }}
                    placeholder="直接给该节点主 Agent 发指令（Ctrl + Enter 发送）..."
                    className={`${TEXTAREA_CLS} text-xs resize-none min-h-[38px]`}
                  />
                  {chatRunning && (
                    <button
                      type="button"
                      onClick={() => void handleStopChat()}
                      className="h-9 px-3 rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-500 text-xs flex items-center gap-1"
                    >
                      <Square className="w-3.5 h-3.5" /> 停止
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={sendingChat || (!chatText.trim() && chatAttachments.length === 0)}
                    onClick={() => void handleSendChat()}
                    className={`h-9 px-4 text-xs flex items-center gap-1.5 ${BTN_PRIMARY}`}
                  >
                    <Send className="w-3.5 h-3.5" /> 发送
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </Drawer>

      {/* Broadcast / One-Click Outcome Summary Modal */}
      <Modal
        open={Boolean(broadcastModal)}
        onClose={() => setBroadcastModal(null)}
        title="向多个节点主 Agent 并发广播指令"
        subtitle={broadcastModal ? `共选定 ${broadcastModal.targets.length} 个任务主 Agent；回复汇总后将自动入库到「重要战果聚合」` : ''}
        maxWidth="max-w-2xl"
      >
        {broadcastModal && (
          <div className="space-y-4 text-xs">
            <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto p-2 rounded-lg bg-subtle border border-line">
              {broadcastModal.targets.map((t) => (
                <span key={`${t.nodeId}:${t.taskId}`} className="px-2 py-0.5 rounded bg-surface border border-line text-ink">
                  {t.label}
                </span>
              ))}
            </div>

            <textarea
              rows={4}
              value={broadcastModal.message}
              onChange={(e) =>
                setBroadcastModal((prev) => (prev ? { ...prev, message: e.target.value } : null))
              }
              placeholder="输入广播指令..."
              className={TEXTAREA_CLS}
            />

            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={broadcastFileRef}
                type="file"
                multiple
                className="hidden"
                onChange={async (e) => {
                  const files = e.target.files;
                  if (!files || files.length === 0) return;
                  try {
                    const added: TemplateAttachmentRecord[] = [];
                    for (const f of Array.from(files)) {
                      const res = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>(
                        '/api/attachments/upload',
                        f,
                      );
                      added.push(res.attachment);
                    }
                    setBroadcastModal((prev) =>
                      prev ? { ...prev, attachments: [...prev.attachments, ...added] } : null,
                    );
                  } catch (err) {
                    notify('error', err instanceof Error ? err.message : String(err));
                  } finally {
                    e.target.value = '';
                  }
                }}
              />
              <button
                type="button"
                onClick={() => broadcastFileRef.current?.click()}
                className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${BTN_SECONDARY}`}
              >
                <Paperclip className="w-3.5 h-3.5" /> 附带公共文件
              </button>
              {broadcastModal.attachments.map((a) => (
                <span key={a.id} className="inline-flex items-center gap-1 px-2 py-1 rounded bg-subtle border border-line">
                  {a.original_name} ({formatBytes(a.size_bytes)})
                  <button
                    type="button"
                    onClick={() =>
                      setBroadcastModal((prev) =>
                        prev ? { ...prev, attachments: prev.attachments.filter((x) => x.id !== a.id) } : null,
                      )
                    }
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>

            {broadcastModal.results && (
              <div className="max-h-60 overflow-y-auto border border-line rounded-lg divide-y divide-line">
                {broadcastModal.results.map((r, i) => (
                  <div key={i} className="p-2.5 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-ink">
                        {r.node_name} · #{r.task_id}
                      </span>
                      <StatusBadge status={r.ok ? 'success' : 'failed'} label={r.ok ? '已汇总' : '失败'} />
                    </div>
                    {r.error ? (
                      <div className="text-rose-500">{r.error}</div>
                    ) : (
                      <div className="text-ink-secondary line-clamp-4 whitespace-pre-wrap">{r.reply || '(已送达)'}</div>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-line">
              <button type="button" onClick={() => setBroadcastModal(null)} className={`px-4 py-2 ${BTN_SECONDARY}`}>
                关闭
              </button>
              <button
                type="button"
                disabled={broadcastModal.sending}
                onClick={() => void handleBroadcastExecute()}
                className={`px-4 py-2 flex items-center gap-1.5 ${BTN_ACCENT}`}
              >
                <Megaphone className="w-3.5 h-3.5" />
                {broadcastModal.sending ? '并发执行中...' : '立即并发广播'}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
};
