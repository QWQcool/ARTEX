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
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile, openNodeSessionStream, withTokenQuery } from '../api';
import { CopyButton } from '../components/CopyButton';
import { MarkdownContent } from '../components/MarkdownContent';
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

type HubTab = 'chat' | 'highlights' | 'credentials' | 'archive';

type SessionChannel =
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
  const [tab, setTab] = useState<HubTab>('chat');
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

  // Multi-select checkboxes on the left task pane (drives Broadcast Mode & Batch Archive)
  const [checkedTargets, setCheckedTargets] = useState<
    Record<string, { nodeId: string; taskId: string; label: string }>
  >({});

  // Selected active task on the right conversation pane
  const [activeTask, setActiveTask] = useState<{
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
  const [activeSession, setActiveSession] = useState<SessionChannel>({ kind: 'main' });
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

  // Unified Bottom Composer state (Single-chat mode vs Multi-target Broadcast mode)
  const [chatText, setChatText] = useState('');
  const [chatAttachments, setChatAttachments] = useState<Array<{ name: string; path: string; size: number }>>([]);
  const [broadcastAttachments, setBroadcastAttachments] = useState<TemplateAttachmentRecord[]>([]);
  const [uploadingChat, setUploadingChat] = useState(false);
  const [sendingChat, setSendingChat] = useState(false);
  const [broadcastSending, setBroadcastSending] = useState(false);
  const [broadcastResults, setBroadcastResults] = useState<BroadcastResultItem[] | null>(null);
  const chatFileRef = useRef<HTMLInputElement>(null);
  const broadcastFileRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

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
      // ignore initial empty state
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
      setActiveTask({ nodeId: focusTarget.nodeId, taskId: focusTarget.taskId });
    }
    setTab('chat');
    onClearFocusTarget();
  }, [focusTarget, onClearFocusTarget]);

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

  // Auto-open the first task into the right pane if nothing is selected yet
  useEffect(() => {
    if (!activeTask && filteredSessions.length > 0) {
      const first = filteredSessions[0];
      setActiveTask({ nodeId: first.node_id, taskId: first.task_id, taskName: first.task_name });
    }
  }, [activeTask, filteredSessions]);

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
        `已同步 ${res.collected} 个任务会话与战果索引${res.errors.length > 0 ? `（${res.errors.length} 台失败）` : ''}`,
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setCollecting(false);
    }
  };

  // Load session directory when activeTask changes
  const loadDirectory = useCallback(async (nodeId: string, taskId: string) => {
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
    if (!activeTask) return;
    setActiveSession({ kind: 'main' });
    setExpandedTools({});
    setChatAttachments([]);
    void loadDirectory(activeTask.nodeId, activeTask.taskId);
  }, [activeTask, loadDirectory]);

  const sessionQueryKey = useMemo(() => {
    if (activeSession.kind === 'plan') return 'plan';
    if (activeSession.kind === 'intent') return `intent:${activeSession.intentId}`;
    return 'main';
  }, [activeSession]);

  const loadHistory = useCallback(
    async (before = 0, appendOlder = false) => {
      if (!activeTask) return;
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
          `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/sessions/history?${qs.toString()}`,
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
    [activeTask, sessionQueryKey, dataSource, notify],
  );

  useEffect(() => {
    if (!activeTask) return;
    void loadHistory(0, false);
  }, [activeTask, sessionQueryKey, dataSource, loadHistory]);

  useEffect(() => {
    if (!activeTask || !liveStreamEnabled || histSource !== 'live') return;
    return openNodeSessionStream(activeTask.nodeId, activeTask.taskId, snapshotCursor, (incoming) => {
      const targetKey =
        incoming.intent_id !== undefined && incoming.intent_id !== null && String(incoming.intent_id) !== ''
          ? `intent:${incoming.intent_id}`
          : incoming.worker === 'planner'
            ? 'plan'
            : 'main';
      if (targetKey !== sessionQueryKey) return;
      setActivities((prev) => (prev.some((a) => a.seq === incoming.seq) ? prev : [...prev, incoming]));
    });
  }, [activeTask, liveStreamEnabled, histSource, snapshotCursor, sessionQueryKey]);

  const toggleToolDetail = async (act: AgentActivityItem) => {
    const cur = expandedTools[act.seq];
    if (cur?.open) {
      setExpandedTools((prev) => ({ ...prev, [act.seq]: { ...cur, open: false } }));
      return;
    }
    if (act.detail !== undefined || cur?.detail !== undefined || !activeTask) {
      setExpandedTools((prev) => ({
        ...prev,
        [act.seq]: { open: true, detail: cur?.detail ?? act.detail ?? '' },
      }));
      return;
    }
    setExpandedTools((prev) => ({ ...prev, [act.seq]: { open: true, loading: true } }));
    try {
      const res = await apiFetch<{ detail: string }>(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/activity/${act.seq}`,
      );
      setExpandedTools((prev) => ({ ...prev, [act.seq]: { open: true, detail: res.detail || '(无详情)' } }));
    } catch {
      setExpandedTools((prev) => ({ ...prev, [act.seq]: { open: true, detail: '(详情加载失败)' } }));
    }
  };

  const handleUploadChatFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || !activeTask) return;
    setUploadingChat(true);
    try {
      const added: Array<{ name: string; path: string; size: number }> = [];
      for (const f of Array.from(files)) {
        const res = await apiUploadRawFile<{ attachments: Array<{ name: string; path: string; size: number }> }>(
          `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/chat/upload`,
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

  const handleUploadBroadcastFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploadingChat(true);
    try {
      const added: TemplateAttachmentRecord[] = [];
      for (const f of Array.from(files)) {
        const res = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>(
          '/api/attachments/upload',
          f,
        );
        added.push(res.attachment);
      }
      setBroadcastAttachments((prev) => [...prev, ...added]);
      notify('success', `已上传 ${added.length} 个群发公共附件`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingChat(false);
      if (broadcastFileRef.current) broadcastFileRef.current.value = '';
    }
  };

  const handleSendSingleChat = async () => {
    if (!activeTask || (!chatText.trim() && chatAttachments.length === 0)) return;
    setSendingChat(true);
    try {
      const seg = activeSession.kind === 'main' ? activeSession.seg : undefined;
      await apiFetch(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/chat`,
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

  const checkedList = Object.values(checkedTargets);

  const handleSendBroadcast = async () => {
    if (checkedList.length === 0) return;
    if (!chatText.trim() && broadcastAttachments.length === 0) {
      notify('error', '请输入群发指令或添加附件');
      return;
    }
    setBroadcastSending(true);
    setBroadcastResults(null);
    try {
      const res = await apiFetch<{ results: BroadcastResultItem[] }>('/api/sessions/broadcast', {
        method: 'POST',
        body: JSON.stringify({
          targets: checkedList.map((t) => ({ node_id: t.nodeId, task_id: t.taskId })),
          message: chatText.trim(),
          attachment_ids: broadcastAttachments.map((a) => a.id),
        }),
      });
      setBroadcastResults(res.results || []);
      setChatText('');
      setBroadcastAttachments([]);
      const okCount = (res.results || []).filter((r) => r.ok).length;
      notify('success', `群发完成：${okCount}/${res.results.length} 个主 Agent 已接收指令`);
      if (activeTask && checkedTargets[`${activeTask.nodeId}:${activeTask.taskId}`]) {
        void loadHistory(0, false);
      }
      void apiFetch('/api/sessions/collect', { method: 'POST', body: '{}' }).then(() => void loadHubData());
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBroadcastSending(false);
    }
  };

  const handleStopChat = async () => {
    if (!activeTask) return;
    try {
      await apiFetch(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/chat/stop`,
        { method: 'POST', body: '{}' },
      );
      setChatRunning(false);
      notify('success', '已发送停止主 Agent 指令');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleNewMainSegment = async () => {
    if (!activeTask) return;
    try {
      const out = await apiFetch<{ seq: number; current: number }>(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/sessions/new-main`,
        { method: 'POST', body: '{}' },
      );
      notify('success', `已新建主 Agent 会话段 #${out.seq}`);
      await loadDirectory(activeTask.nodeId, activeTask.taskId);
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

  // Prepares inline multi-target broadcast in the unified bottom composer (no modal!)
  const prepareSummaryBroadcast = () => {
    const existingChecked = Object.values(checkedTargets);
    if (existingChecked.length === 0) {
      const pool = filteredSessions
        .filter((s) => ['running', 'paused', 'queued'].includes(s.task_status.toLowerCase()))
        .concat(
          filteredSessions.filter((s) => !['running', 'paused', 'queued'].includes(s.task_status.toLowerCase())),
        )
        .slice(0, 20);
      if (pool.length === 0) {
        notify('error', '请先点击「收集全集群会话」获取远端节点任务列表');
        return;
      }
      const next: typeof checkedTargets = {};
      for (const s of pool) {
        next[`${s.node_id}:${s.task_id}`] = {
          nodeId: s.node_id,
          taskId: s.task_id,
          label: `${s.node_name} #${s.task_id}`,
        };
      }
      setCheckedTargets(next);
    }
    setTab('chat');
    setChatText(DEFAULT_REPORT_PROMPT);
    window.setTimeout(() => composerRef.current?.focus(), 60);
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

  const visibleActivities = useMemo(() => {
    let list = activities.filter((a) => a.kind !== 'usage');
    if (activeSession.kind === 'main' && activeSession.seg !== undefined && mainSegments.length > 1) {
      list = list.filter((a) => a.main_seg === undefined || a.main_seg === activeSession.seg);
    }
    if (activeSession.kind === 'audit') {
      list = list.filter((a) => ['llm_switch', 'llm_failover', 'intercept_request'].includes(a.kind));
    }
    return list;
  }, [activities, activeSession, mainSegments.length]);

  const activeIndex = useMemo(
    () =>
      activeTask
        ? sessionsIndex.find((s) => s.node_id === activeTask.nodeId && s.task_id === activeTask.taskId) || null
        : null,
    [activeTask, sessionsIndex],
  );

  const activeNodeName = activeTask
    ? activeIndex?.node_name || nodeMap.get(activeTask.nodeId)?.name || activeTask.nodeId
    : '';

  const broadcastMode = checkedList.length > 0;

  return (
    <div className="space-y-4">
      {/* Top Header & Global Cluster Actions */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-ink">Agent 会话与群发工作台</h2>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs shrink-0">
          <button
            type="button"
            disabled={collecting || nodes.length === 0}
            onClick={() => void handleCollectAll()}
            className={`px-3.5 py-2 flex items-center gap-1.5 ${BTN_PRIMARY}`}
          >
            <FolderSync className={`w-3.5 h-3.5 ${collecting ? 'animate-spin' : ''}`} />
            {collecting ? '收集中...' : '收集全集群会话'}
          </button>

          <button
            type="button"
            disabled={sessionsIndex.length === 0}
            onClick={prepareSummaryBroadcast}
            className={`px-3.5 py-2 flex items-center gap-1.5 ${BTN_ACCENT}`}
          >
            <Megaphone className="w-3.5 h-3.5" /> 一键群发汇总
          </button>
        </div>
      </div>

      {/* Sub-Tabs & Shared Filter Bar */}
      <div className="bg-surface border border-line rounded-xl p-2.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {[
            { id: 'chat' as HubTab, label: 'Agent 会话台', count: sessionsIndex.length },
            { id: 'highlights' as HubTab, label: '重要战果聚合', count: intel?.highlights.length ?? 0 },
            { id: 'credentials' as HubTab, label: '凭据与 Key 池', count: intel?.credentials.length ?? 0 },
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
                <span
                  className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${
                    tab === t.id ? 'bg-white/20' : 'bg-subtle border border-line'
                  }`}
                >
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
                placeholder="筛选节点、任务或关键词..."
                className={`${INPUT_CLS} h-8 pl-8 text-xs`}
              />
            </div>
          )}
        </div>
      </div>

      {/* Tab 1 (Default): Native-Style Dual-Pane Agent Chat & Broadcast Workbench */}
      {tab === 'chat' && (
        <div className="bg-surface border border-line rounded-xl overflow-hidden grid grid-cols-1 lg:grid-cols-12 lg:h-[calc(100vh-235px)] lg:min-h-[560px]">
          {/* Left Pane: Task List + Multi-Select Checkboxes */}
          <div className="lg:col-span-4 xl:col-span-3 border-b lg:border-b-0 lg:border-r border-line flex flex-col min-h-0">
            <div className="p-2.5 border-b border-line bg-subtle/40 space-y-2 shrink-0 text-xs">
              <div className="flex items-center justify-between gap-2">
                <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer whitespace-nowrap">
                  <input
                    type="checkbox"
                    checked={
                      filteredSessions.length > 0 &&
                      filteredSessions.every((s) => Boolean(checkedTargets[`${s.node_id}:${s.task_id}`]))
                    }
                    onChange={(e) => {
                      if (e.target.checked) {
                        const next = { ...checkedTargets };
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
                  <span>全选 ({filteredSessions.length})</span>
                </label>

                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className={`${SELECT_CLS} h-7 text-xs w-28 px-2`}
                >
                  <option value="">全部状态</option>
                  <option value="running">运行中</option>
                  <option value="paused">已暂停</option>
                  <option value="completed">已完成</option>
                </select>
              </div>

              {broadcastMode && (
                <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1 border-t border-line/70">
                  <span className="text-[11px] font-medium text-brand-fg">
                    已勾选 {checkedList.length} 个任务
                  </span>
                  <div className="flex items-center gap-1.5">
                    <label className="inline-flex items-center gap-1 text-[11px] text-ink-muted cursor-pointer" title="归档含 Workers">
                      <input
                        type="checkbox"
                        checked={includeWorkersOnArchive}
                        onChange={(e) => setIncludeWorkersOnArchive(e.target.checked)}
                      />
                      Workers
                    </label>
                    <button
                      type="button"
                      disabled={archiving}
                      onClick={() =>
                        void handleArchiveTargets(
                          checkedList.map((c) => ({ node_id: c.nodeId, task_id: c.taskId })),
                        )
                      }
                      className={`px-2 py-0.5 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                    >
                      <Archive className="w-3 h-3" /> {archiving ? '归档中' : '归档'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setCheckedTargets({})}
                      className="text-[11px] text-ink-muted hover:text-ink"
                    >
                      清空
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-line max-h-72 lg:max-h-none">
              {filteredSessions.length === 0 ? (
                <div className="py-14 px-4 text-center text-xs text-ink-muted space-y-2">
                  <div>暂无任务会话记录</div>
                  <button
                    type="button"
                    disabled={collecting || nodes.length === 0}
                    onClick={() => void handleCollectAll()}
                    className={`px-3 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  >
                    <FolderSync className="w-3.5 h-3.5" /> 立即收集节点会话
                  </button>
                </div>
              ) : (
                filteredSessions.map((s) => {
                  const key = `${s.node_id}:${s.task_id}`;
                  const isActive = activeTask?.nodeId === s.node_id && activeTask?.taskId === s.task_id;
                  const isChecked = Boolean(checkedTargets[key]);
                  return (
                    <div
                      key={key}
                      onClick={() =>
                        setActiveTask({ nodeId: s.node_id, taskId: s.task_id, taskName: s.task_name })
                      }
                      className={`p-3 cursor-pointer transition-colors flex items-start gap-2.5 text-xs ${
                        isActive
                          ? 'bg-brand-soft/60 border-l-2 border-l-brand'
                          : 'hover:bg-subtle/60 border-l-2 border-l-transparent'
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="mt-1 shrink-0 cursor-pointer"
                        checked={isChecked}
                        onClick={(e) => e.stopPropagation()}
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
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="font-semibold text-brand-fg truncate">{s.node_name}</span>
                            <span className="font-mono text-ink-muted shrink-0">#{s.task_id}</span>
                          </div>
                          <StatusBadge status={s.task_status || 'unknown'} />
                        </div>
                        <div className="font-medium text-ink truncate">{s.task_name || `Task #${s.task_id}`}</div>
                        <div className="flex flex-wrap items-center gap-x-2 text-[11px] font-mono text-ink-muted tabular-nums">
                          <span>入 {fmtTokens(s.input_tokens)}</span>
                          <span>缓 {fmtTokens(s.cache_read_tokens)}</span>
                          <span>出 {fmtTokens(s.output_tokens)}</span>
                          <span>W {s.active_worker_count}/{s.worker_count}</span>
                          {s.archived_count > 0 && (
                            <span className="text-emerald-600 dark:text-emerald-400">归档 {s.archived_count}</span>
                          )}
                        </div>
                        {s.last_activity_summary && (
                          <div className="text-[11px] text-ink-muted truncate">{s.last_activity_summary}</div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Right Pane: Inline Agent Conversation Stream & Persistent Unified Composer */}
          <div className="lg:col-span-8 xl:col-span-9 flex flex-col min-h-0 bg-canvas/30">
            {!activeTask ? (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center text-xs text-ink-muted space-y-2">
                <MessageSquare className="w-8 h-8 opacity-40" />
                <div>从左侧选择任务查看实时主 Agent 对话流，或勾选多个任务在下方直接群发指令</div>
              </div>
            ) : (
              <>
                {/* Right Header: Task Meta + Channel Switcher */}
                <div className="px-4 py-3 border-b border-line bg-surface space-y-2.5 shrink-0 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="px-2 py-0.5 rounded bg-brand-soft text-brand-fg font-semibold shrink-0">
                        {activeNodeName}
                      </span>
                      <span className="font-mono text-ink-muted shrink-0">#{activeTask.taskId}</span>
                      <span className="font-semibold text-ink truncate max-w-md">
                        {activeIndex?.task_name || activeTask.taskName || `Task #${activeTask.taskId}`}
                      </span>
                      {activeIndex?.task_status && <StatusBadge status={activeIndex.task_status} />}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {activeIndex && (
                        <span className="hidden sm:inline-flex items-center gap-2 font-mono text-[11px] text-ink-muted tabular-nums mr-1">
                          <span>in {fmtTokens(activeIndex.input_tokens)}</span>
                          <span>cache {fmtTokens(activeIndex.cache_read_tokens)}</span>
                          <span>out {fmtTokens(activeIndex.output_tokens)}</span>
                        </span>
                      )}
                      <a
                        href={withTokenQuery(
                          `/api/sessions/archive/export?node_id=${encodeURIComponent(activeTask.nodeId)}&task_id=${encodeURIComponent(activeTask.taskId)}&format=md`,
                        )}
                        className={`px-2.5 py-1 inline-flex items-center gap-1 whitespace-nowrap ${BTN_SECONDARY}`}
                      >
                        <Download className="w-3.5 h-3.5" /> 导出 MD
                      </a>
                      <button
                        type="button"
                        onClick={() => jumpNativeTaskPanel(activeTask.nodeId, activeTask.taskId)}
                        className={`px-2.5 py-1 inline-flex items-center gap-1 whitespace-nowrap ${BTN_PRIMARY}`}
                      >
                        <ExternalLink className="w-3.5 h-3.5" /> 进入子面板
                      </button>
                    </div>
                  </div>

                  {/* Channel Tabs Row (Main segments, + New Segment, Planner, System Audit, Workers, Source & Live SSE) */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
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
                              className={`px-2.5 py-1 rounded-md border transition-colors whitespace-nowrap ${
                                active
                                  ? 'bg-primary text-primary-ink border-primary'
                                  : 'bg-subtle border-line text-ink-secondary hover:text-ink'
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
                        className={`px-2 py-1 text-xs inline-flex items-center gap-1 whitespace-nowrap ${BTN_SECONDARY}`}
                      >
                        <Plus className="w-3 h-3" /> 新段
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveSession({ kind: 'plan' })}
                        className={`px-2.5 py-1 rounded-md border whitespace-nowrap ${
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
                        className={`px-2.5 py-1 rounded-md border whitespace-nowrap ${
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

                    <div className="flex flex-wrap items-center gap-2">
                      {hasMore && (
                        <button
                          type="button"
                          disabled={histLoading}
                          onClick={() => void loadHistory(earliestCursor, true)}
                          className="text-brand-fg hover:underline whitespace-nowrap"
                        >
                          ↑ 更早历史
                        </button>
                      )}
                      <select
                        value={dataSource}
                        onChange={(e) => setDataSource(e.target.value as 'auto' | 'archive')}
                        className={`${SELECT_CLS} h-7 text-xs w-44 px-2`}
                      >
                        <option value="auto">实时直连 (离线自动归档)</option>
                        <option value="archive">只读本地归档</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => setLiveStreamEnabled((v) => !v)}
                        className={`px-2 py-1 rounded border text-[11px] whitespace-nowrap ${
                          liveStreamEnabled
                            ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-600 dark:text-emerald-400'
                            : 'bg-subtle border-line text-ink-muted'
                        }`}
                      >
                        {liveStreamEnabled ? '● 实时' : '已暂停'}
                      </button>
                    </div>
                  </div>
                </div>

                {/* Conversation Activity Stream */}
                <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3 min-h-0">
                  {histLoading && visibleActivities.length === 0 ? (
                    <div className="py-14 text-center text-xs text-ink-muted">正在加载会话记录...</div>
                  ) : visibleActivities.length === 0 ? (
                    <div className="py-14 text-center text-xs text-ink-muted border border-dashed border-line rounded-xl bg-surface/50">
                      当前会话通道暂无活动记录。
                    </div>
                  ) : (
                    visibleActivities.map((act) => {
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
                          <div key={act.seq} className="border border-line rounded-lg bg-surface overflow-hidden">
                            <button
                              type="button"
                              onClick={() => void toggleToolDetail(act)}
                              className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left text-xs hover:bg-subtle/60"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                {exp?.open ? (
                                  <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                                ) : (
                                  <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                                )}
                                <Terminal className="w-3.5 h-3.5 text-brand-fg shrink-0" />
                                <span className="font-mono font-semibold text-ink shrink-0">
                                  {act.tool || act.kind}
                                </span>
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
                          <div
                            key={act.seq}
                            className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs flex items-center gap-2"
                          >
                            <Cpu className="w-3.5 h-3.5 shrink-0" />
                            <span className="font-medium">[{act.kind}]</span>
                            <span className="truncate">{act.summary}</span>
                          </div>
                        );
                      }
                      if (act.kind === 'thinking') {
                        return (
                          <div
                            key={act.seq}
                            className="border-l-2 border-line-strong pl-3 text-xs text-ink-muted italic whitespace-pre-wrap"
                          >
                            {act.summary}
                          </div>
                        );
                      }
                      return (
                        <div key={act.seq} className="bg-surface border border-line rounded-xl p-3.5 space-y-1.5">
                          <div className="text-[11px] text-ink-muted flex justify-between">
                            <span>
                              {act.worker || 'mainagent'} · #{act.seq}
                            </span>
                            <span>{act.ts ? new Date(act.ts).toLocaleTimeString() : ''}</span>
                          </div>
                          <MarkdownContent content={act.detail || act.summary || ''} />
                        </div>
                      );
                    })
                  )}
                  <div ref={streamEndRef} />
                </div>

                {/* Inline Broadcast Result Receipt Banner */}
                {broadcastResults && (
                  <div className="mx-4 mb-2 border border-line bg-surface rounded-xl overflow-hidden text-xs shrink-0">
                    <div className="px-3 py-2 border-b border-line bg-subtle/50 flex items-center justify-between">
                      <span className="font-semibold text-ink">
                        群发执行回执（{broadcastResults.filter((r) => r.ok).length}/{broadcastResults.length} 成功）
                      </span>
                      <button
                        type="button"
                        onClick={() => setBroadcastResults(null)}
                        className="text-ink-muted hover:text-ink inline-flex items-center gap-1"
                      >
                        <X className="w-3.5 h-3.5" /> 收起
                      </button>
                    </div>
                    <div className="max-h-36 overflow-y-auto divide-y divide-line">
                      {broadcastResults.map((r, i) => (
                        <div key={i} className="px-3 py-2 flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="font-medium text-ink">
                              {r.node_name} · #{r.task_id}
                            </div>
                            {r.error ? (
                              <div className="text-rose-500 text-[11px]">{r.error}</div>
                            ) : (
                              <div className="text-ink-secondary text-[11px] line-clamp-2 whitespace-pre-wrap">
                                {r.reply || '已送达主 Agent 队列'}
                              </div>
                            )}
                          </div>
                          <StatusBadge status={r.ok ? 'success' : 'failed'} label={r.ok ? '成功' : '失败'} />
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Persistent Unified Bottom Composer */}
                <div className="px-4 py-3 border-t border-line bg-surface space-y-2 shrink-0 text-xs">
                  {broadcastMode ? (
                    <>
                      {/* Multi-Target Broadcast Target Strip */}
                      <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span className="font-semibold text-emerald-700 dark:text-emerald-300 inline-flex items-center gap-1 shrink-0">
                            <Megaphone className="w-3.5 h-3.5" /> 群发模式 · 已勾选 {checkedList.length} 个主 Agent
                          </span>
                          {checkedList.slice(0, 6).map((t) => (
                            <span
                              key={`${t.nodeId}:${t.taskId}`}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface border border-line text-[11px] text-ink"
                            >
                              {t.label}
                              <button
                                type="button"
                                onClick={() =>
                                  setCheckedTargets((prev) => {
                                    const next = { ...prev };
                                    delete next[`${t.nodeId}:${t.taskId}`];
                                    return next;
                                  })
                                }
                              >
                                <X className="w-3 h-3 text-ink-muted hover:text-ink" />
                              </button>
                            </span>
                          ))}
                          {checkedList.length > 6 && (
                            <span className="text-[11px] text-ink-muted">+{checkedList.length - 6} 项</span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setChatText(DEFAULT_REPORT_PROMPT);
                              composerRef.current?.focus();
                            }}
                            className="text-brand-fg hover:underline"
                          >
                            填入汇总指令
                          </button>
                          <button
                            type="button"
                            onClick={() => setCheckedTargets({})}
                            className="text-ink-muted hover:text-ink"
                          >
                            清空勾选
                          </button>
                        </div>
                      </div>

                      {broadcastAttachments.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {broadcastAttachments.map((att) => (
                            <span
                              key={att.id}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-subtle border border-line text-[11px]"
                            >
                              <Paperclip className="w-3 h-3" /> {att.original_name} ({formatBytes(att.size_bytes)})
                              <button
                                type="button"
                                onClick={() =>
                                  setBroadcastAttachments((prev) => prev.filter((x) => x.id !== att.id))
                                }
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}

                      <div className="flex items-end gap-2">
                        <input
                          ref={broadcastFileRef}
                          type="file"
                          multiple
                          className="hidden"
                          onChange={(e) => void handleUploadBroadcastFiles(e.target.files)}
                        />
                        <button
                          type="button"
                          disabled={uploadingChat}
                          onClick={() => broadcastFileRef.current?.click()}
                          className={`h-9 px-3 flex items-center ${BTN_SECONDARY}`}
                          title="上传群发公共附件"
                        >
                          <Paperclip className={`w-4 h-4 ${uploadingChat ? 'animate-pulse' : ''}`} />
                        </button>
                        <textarea
                          ref={composerRef}
                          rows={2}
                          value={chatText}
                          onChange={(e) => setChatText(e.target.value)}
                          onKeyDown={(e) => {
                            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                              e.preventDefault();
                              void handleSendBroadcast();
                            }
                          }}
                          placeholder={`向已勾选的 ${checkedList.length} 个任务主 Agent 并发群发指令（Ctrl + Enter 发送）...`}
                          className={`${TEXTAREA_CLS} text-xs resize-none min-h-[38px]`}
                        />
                        <button
                          type="button"
                          disabled={broadcastSending || (!chatText.trim() && broadcastAttachments.length === 0)}
                          onClick={() => void handleSendBroadcast()}
                          className={`h-9 px-4 text-xs flex items-center gap-1.5 whitespace-nowrap ${BTN_ACCENT}`}
                        >
                          <Megaphone className="w-3.5 h-3.5" />
                          {broadcastSending ? '群发中...' : `并发群发 (${checkedList.length})`}
                        </button>
                      </div>
                    </>
                  ) : activeSession.kind === 'main' && histSource === 'live' ? (
                    <>
                      {chatAttachments.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {chatAttachments.map((att, i) => (
                            <span
                              key={i}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-subtle border border-line text-[11px]"
                            >
                              <Paperclip className="w-3 h-3" /> {att.name}
                              <button
                                type="button"
                                onClick={() => setChatAttachments((prev) => prev.filter((_, idx) => idx !== i))}
                              >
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
                          title="上传附件到当前任务"
                        >
                          <Paperclip className={`w-4 h-4 ${uploadingChat ? 'animate-pulse' : ''}`} />
                        </button>
                        <textarea
                          ref={composerRef}
                          rows={2}
                          value={chatText}
                          onChange={(e) => setChatText(e.target.value)}
                          onKeyDown={(e) => {
                            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                              e.preventDefault();
                              void handleSendSingleChat();
                            }
                          }}
                          placeholder={`给 ${activeNodeName} · #${activeTask.taskId} 主 Agent 发消息（Ctrl + Enter 发送）...`}
                          className={`${TEXTAREA_CLS} text-xs resize-none min-h-[38px]`}
                        />
                        {chatRunning && (
                          <button
                            type="button"
                            onClick={() => void handleStopChat()}
                            className="h-9 px-3 rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-500 text-xs flex items-center gap-1 whitespace-nowrap"
                          >
                            <Square className="w-3.5 h-3.5" /> 停止
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={sendingChat || (!chatText.trim() && chatAttachments.length === 0)}
                          onClick={() => void handleSendSingleChat()}
                          className={`h-9 px-4 text-xs flex items-center gap-1.5 whitespace-nowrap ${BTN_PRIMARY}`}
                        >
                          <Send className="w-3.5 h-3.5" /> 发送
                        </button>
                      </div>
                    </>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2 py-1 text-xs text-ink-muted">
                      <span>
                        当前正在查看只读历史 / 子通道视图（左侧勾选复选框可随时开启多任务群发）
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setDataSource('auto');
                          setActiveSession({ kind: 'main' });
                        }}
                        className={`px-3 py-1.5 ${BTN_PRIMARY}`}
                      >
                        切回主 Agent 实时对话
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Tab 2: Important Highlights Aggregation */}
      {tab === 'highlights' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <label className="inline-flex items-center gap-2 text-ink-secondary cursor-pointer">
              <input type="checkbox" checked={onlyTables} onChange={(e) => setOnlyTables(e.target.checked)} />
              仅显示包含结构化 Markdown 表格的汇总成果
            </label>
            <span className="text-ink-muted">
              当前展示 {filteredHighlights.length} 条主 Agent 汇总成果
            </span>
          </div>

          {filteredHighlights.length === 0 ? (
            <div className="bg-surface border border-dashed border-line rounded-xl py-16 px-6 text-center space-y-2 text-xs text-ink-muted">
              <div className="text-sm font-medium text-ink">暂无已聚合战果数据</div>
              <div>可点击右上角「收集全集群会话」同步各节点数据。</div>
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
                        onClick={() => {
                          setActiveTask({ nodeId: hl.node_id, taskId: hl.task_id, taskName: hl.task_name });
                          setTab('chat');
                        }}
                        className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                      >
                        <MessageSquare className="w-3.5 h-3.5" /> 打开会话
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

      {/* Tab 3: Deduplicated Credentials & Keys Pool */}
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
              <span className="text-ink-muted">共 {filteredCreds.length} 条去重凭据</span>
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
                    <th className="p-3 whitespace-nowrap">类别 / 标签</th>
                    <th className="p-3 whitespace-nowrap">域名 / 用户名</th>
                    <th className="p-3 whitespace-nowrap">Secret / API Key</th>
                    <th className="p-3 whitespace-nowrap">来源节点任务</th>
                    <th className="p-3 whitespace-nowrap">备注</th>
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
                        暂无提取到的账号凭据或 API Key。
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
                placeholder="跨全集群检索已归档对话、Key、漏洞结论或工具输出..."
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
                          setActiveTask({ nodeId: item.node_id, taskId: item.task_id });
                          setTab('chat');
                        }}
                        className="text-brand-fg hover:underline"
                      >
                        在会话台查看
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
    </div>
  );
};
