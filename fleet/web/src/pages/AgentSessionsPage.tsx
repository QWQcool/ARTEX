import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderSync,
  GripVertical,
  Loader2,
  Maximize2,
  Megaphone,
  MessageSquare,
  Minimize2,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { apiFetch, apiUploadRawFile, openNodeSessionStream, withTokenQuery } from '../api';
import { ConfirmModal } from '../components/ConfirmModal';
import { Modal } from '../components/Modal';
import { CopyButton } from '../components/CopyButton';
import { MarkdownContent } from '../components/MarkdownContent';
import { StatusBadge } from '../components/StatusBadge';
import { BTN_ACCENT, BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS, SELECT_CLS, TEXTAREA_CLS } from '../components/ui';
import { formatBytes } from '../taskTemplates';
import { formatTaskCreatedAt, formatTaskRuntime, taskRuntimeSeconds } from '../taskTime';
import type {
  AgentActivityItem,
  ArchivedSearchItem,
  BroadcastResultItem,
  BroadcastTemplateRecord,
  CanonicalTaskStatus,
  ClusterHighlightsResponse,
  ClusterSummary,
  LLMTemplatePublic,
  NodePublic,
  SessionIndexRecord,
  StatusHookLogRecord,
  StatusHookRuleRecord,
  TaskIntentItem,
  TaskLLMRecordItem,
  TaskLLMStateResponse,
  TemplateAttachmentRecord,
} from '../types';

interface AgentSessionsPageProps {
  nodes: NodePublic[];
  cluster: ClusterSummary | null;
  onRefresh: () => Promise<void>;
  llmTemplates?: LLMTemplatePublic[];
  focusTarget: { nodeId: string; taskId?: string } | null;
  onClearFocusTarget: () => void;
  onEnterNodePanel: (node: NodePublic, nextPath?: string) => void;
  onQuickCreateTask?: () => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

type HubTab = 'chat' | 'highlights' | 'credentials' | 'archive';
type TaskViewTab = 'chat' | 'llm_records' | 'llm_config' | 'task_intel';
type TaskAction = 'pause' | 'resume' | 'stop';
type TaskSummary = Pick<SessionIndexRecord,
  'node_id' | 'task_id' | 'node_name' | 'task_name' | 'task_status' | 'input_tokens' | 'output_tokens' |
  'task_created_at' | 'task_started_at' | 'task_finished_at' | 'runtime_seconds' | 'needs_human_decision'>;
const actionLabels = { pause: '暂停', resume: '恢复', stop: '停止' };
const DEFAULT_QUICK_PHRASES = [
  '请简要汇报当前任务的进度、已完成事项与待确认问题',
  '请收敛低收益长尾支线，整理当前有效结论并输出阶段总结报告',
  '请按结构化清单汇总当前已验证的核心发现与证据',
];
const statusLabels: Record<string, string> = {
  running: '运行中', paused: '已暂停', completed: '已完成', done: '已完成',
  stopped: '已停止', failed: '失败', timeout: '已超时', queued: '排队中', pending: '等待中',
  any: '任意状态',
};

function canonicalTaskStatus(raw?: string): string {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'running' || s === 'in_progress' || s === 'active') return 'running';
  if (s === 'done' || s === 'completed' || s === 'success') return 'done';
  if (s === 'paused') return 'paused';
  if (s === 'stopped' || s === 'cancelled' || s === 'canceled') return 'stopped';
  if (s === 'failed' || s === 'error' || s === 'timeout') return 'failed';
  if (s === 'queued' || s === 'pending') return 'queued';
  return s;
}

type SessionChannel =
  | { kind: 'main'; seg?: number }
  | { kind: 'plan' }
  | { kind: 'audit' }
  | { kind: 'intent'; intentId: string; title: string };

function archivedChannel(item: ArchivedSearchItem): SessionChannel {
  if (item.session_key === 'plan') return { kind: 'plan' };
  if (item.session_key.startsWith('intent:')) {
    return { kind: 'intent', intentId: item.session_key.slice(7), title: item.worker };
  }
  const seg = item.session_key.startsWith('main:') ? Number(item.session_key.slice(5)) : item.main_seg;
  return { kind: 'main', seg };
}

function belongsToChannel(item: AgentActivityItem, session: SessionChannel, currentSeg: number): boolean {
  switch (session.kind) {
    case 'audit':
      return ['llm_switch', 'llm_failover', 'intercept_request'].includes(item.kind);
    case 'intent':
      return String(item.intent_id ?? '') === session.intentId;
    case 'plan':
      return item.worker === 'planner';
    case 'main':
      // ARTEX stores the original conversation as segment 0, including legacy NULLs.
      return item.worker === 'mainagent' && Number(item.main_seg ?? 0) === (session.seg ?? currentSeg);
  }
}

const DEFAULT_REPORT_PROMPT =
  '请简要汇报当前任务的进度、已完成事项、阻塞原因和需要人工确认的问题。请隐去敏感信息。';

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

function prettyMaybeJson(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

export const AgentSessionsPage: React.FC<AgentSessionsPageProps> = ({
  nodes,
  cluster,
  onRefresh,
  llmTemplates = [],
  focusTarget,
  onClearFocusTarget,
  onEnterNodePanel,
  onQuickCreateTask,
  notify,
}) => {
  const [tab, setTab] = useState<HubTab>('chat');
  const [quickPhrases, setQuickPhrases] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('artex_fleet_quick_phrases');
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
        return parsed.length > 0 ? parsed : DEFAULT_QUICK_PHRASES;
      }
    } catch {
      // ignore corrupted local storage
    }
    return DEFAULT_QUICK_PHRASES;
  });
  const [addingPhrase, setAddingPhrase] = useState(false);
  const [newPhraseInput, setNewPhraseInput] = useState('');

  const saveQuickPhrases = (next: string[]) => {
    setQuickPhrases(next);
    try {
      localStorage.setItem('artex_fleet_quick_phrases', JSON.stringify(next));
    } catch {
      // ignore storage quota errors
    }
  };
  const [indexRows, setSessionsIndex] = useState<SessionIndexRecord[]>([]);
  const [intel, setIntel] = useState<ClusterHighlightsResponse | null>(null);
  const [loadingIntel, setLoadingIntel] = useState(false);
  const [collecting, setCollecting] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [includeWorkersOnArchive, setIncludeWorkersOnArchive] = useState(true);

  // Filters & Layout Preferences
  const [search, setSearch] = useState('');
  const [nodeFilter, setNodeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [sort, setSort] = useState('created-desc');
  const [wideFocus, setWideFocus] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('artex_sessions_wide_focus_v1') === '1';
    } catch {
      return false;
    }
  });
  const [expandedMachines, setExpandedMachines] = useState<Record<string, boolean>>({});
  const [machineSortMode, setMachineSortMode] = useState<'custom' | 'running-first' | 'idle-first'>(() => {
    try {
      const saved = window.localStorage.getItem('artex_machine_sort_mode_v1');
      if (saved === 'running-first' || saved === 'idle-first' || saved === 'custom') return saved;
    } catch {
      // ignore storage errors
    }
    return 'custom';
  });
  const [machineCustomOrder, setMachineCustomOrder] = useState<string[]>(() => {
    try {
      const raw = window.localStorage.getItem('artex_machine_custom_order_v1');
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) return parsed;
    } catch {
      // ignore storage errors
    }
    return [];
  });
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const [dragOverNodeId, setDragOverNodeId] = useState<string | null>(null);

  const toggleWideFocus = useCallback((next?: boolean) => {
    setWideFocus((prev) => {
      const val = typeof next === 'boolean' ? next : !prev;
      try {
        window.localStorage.setItem('artex_sessions_wide_focus_v1', val ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return val;
    });
  }, []);

  const updateMachineSortMode = useCallback((mode: 'custom' | 'running-first' | 'idle-first') => {
    setMachineSortMode(mode);
    try {
      window.localStorage.setItem('artex_machine_sort_mode_v1', mode);
    } catch {
      // ignore storage errors
    }
  }, []);

  const saveMachineCustomOrder = useCallback((order: string[]) => {
    setMachineCustomOrder(order);
    try {
      window.localStorage.setItem('artex_machine_custom_order_v1', JSON.stringify(order));
    } catch {
      // ignore storage errors
    }
  }, []);
  const [now, setNow] = useState(Date.now);
  const [pendingAction, setPendingAction] = useState<TaskAction | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [onlyTables, setOnlyTables] = useState(false);
  const [revealSecrets, setRevealSecrets] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('artex_cred_reveal_secrets_v1') !== '0';
    } catch {
      return true;
    }
  });
  const [collapsedCredGroups, setCollapsedCredGroups] = useState<Record<string, boolean>>({});
  const [highlightedCredGroup, setHighlightedCredGroup] = useState<string | null>(null);
  const highlightGroupTimerRef = useRef<number>(0);

  const updateRevealSecrets = useCallback((next?: boolean) => {
    setRevealSecrets((prev) => {
      const val = typeof next === 'boolean' ? next : !prev;
      try {
        window.localStorage.setItem('artex_cred_reveal_secrets_v1', val ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return val;
    });
  }, []);

  const scrollToCredentialGroup = useCallback((groupKey: string) => {
    setCollapsedCredGroups((prev) => (prev[groupKey] ? { ...prev, [groupKey]: false } : prev));
    window.requestAnimationFrame(() => {
      const el = document.getElementById(`cred-group-${groupKey}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      setHighlightedCredGroup(groupKey);
      if (highlightGroupTimerRef.current) window.clearTimeout(highlightGroupTimerRef.current);
      highlightGroupTimerRef.current = window.setTimeout(() => {
        setHighlightedCredGroup((cur) => (cur === groupKey ? null : cur));
      }, 1800);
    });
  }, []);

  const jumpToCredentialSourceSession = useCallback(
    (src: { node_id: string; task_id: string; task_name?: string }) => {
      setTab('chat');
      setExpandedMachines((prev) => ({ ...prev, [src.node_id]: true }));
      if (nodeFilter && nodeFilter !== src.node_id) {
        setNodeFilter('');
      }
      setActiveTask({
        nodeId: src.node_id,
        taskId: src.task_id,
        taskName: src.task_name,
      });
      setTaskViewTab('chat');
    },
    [nodeFilter],
  );
  const [credProviderFilter, setCredProviderFilter] = useState<string>('all');
  const [credReadFilter, setCredReadFilter] = useState<'all' | 'unread' | 'read'>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_read_filter');
      if (saved === 'unread' || saved === 'read' || saved === 'all') return saved;
    } catch {
      // ignore storage access issues
    }
    return 'all';
  });
  const [autoMarkReadOnCopy, setAutoMarkReadOnCopy] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_auto_mark_read_v1');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore storage access issues
    }
    return true;
  });
  const [hideMockCredentials, setHideMockCredentials] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_hide_mock_v1');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore storage access issues
    }
    return true;
  });
  const [hideInvalidCredentials, setHideInvalidCredentials] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('artex_cred_hide_invalid_v1');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore storage access issues
    }
    return true;
  });
  const [credTierFilter, setCredTierFilter] = useState<'all' | 'paid' | 'free' | 'unverified' | 'invalid'>('all');
  const [aiClassifyStatus, setAiClassifyStatus] = useState<ClusterHighlightsResponse['credential_ai_status'] | null>(
    null,
  );
  const [triggeringAiClassify, setTriggeringAiClassify] = useState<boolean>(false);
  const [credSelectMode, setCredSelectMode] = useState<boolean>(false);
  const [credCopyWithHeaders, setCredCopyWithHeaders] = useState<boolean>(false);
  const [selectedCredIds, setSelectedCredIds] = useState<Record<string, boolean>>({});
  const [dragSelectedCredIds, setDragSelectedCredIds] = useState<string[]>([]);
  const [lastAutoMarked, setLastAutoMarked] = useState<{
    label: string;
    secrets: string[];
  } | null>(null);
  const [markingHarvested, setMarkingHarvested] = useState<boolean>(false);
  const plaintextBoxRef = useRef<HTMLDivElement | null>(null);

  // Multi-select checkboxes on the left task pane (drives Broadcast Mode & Batch Archive)
  const [checkedTargets, setCheckedTargets] = useState<
    Record<string, { nodeId: string; taskId: string; label: string }>
  >({});

  // Selected active task on the right conversation pane + isolated view tab
  const [activeTask, setActiveTask] = useState<{
    nodeId: string;
    taskId: string;
    taskName?: string;
    initialSession?: SessionChannel;
  } | null>(null);
  const [taskViewTab, setTaskViewTab] = useState<TaskViewTab>('chat');
  const activeTaskKey = activeTask ? `${activeTask.nodeId}:${activeTask.taskId}` : '';

  // Monotonic request epochs prevent stale async responses from leaking across tasks
  const activeTaskRef = useRef(activeTask);
  const [directoryOwner, setDirectoryOwner] = useState<typeof activeTask>(null);
  const archiveReqRef = useRef(0);
  const hubReqRef = useRef(0);
  const dirReqRef = useRef(0);
  const histReqRef = useRef(0);
  const llmReqRef = useRef(0);
  const llmRecReqRef = useRef(0);
  const taskIntelReqRef = useRef(0);

  // Per-task directory + conversation stream state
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

  // Per-task isolated drafts (switching tasks never carries unsent text/attachments to another task!)
  const [draftTextByTask, setDraftTextByTask] = useState<Record<string, string>>({});
  const [draftAttsByTask, setDraftAttsByTask] = useState<
    Record<string, Array<{ name: string; path: string; size: number }>>
  >({});
  const [broadcastText, setBroadcastText] = useState('');
  const [broadcastAttachments, setBroadcastAttachments] = useState<TemplateAttachmentRecord[]>([]);
  const [uploadingChat, setUploadingChat] = useState(false);
  const [sendingTasks, setSendingTasks] = useState<Record<string, boolean>>({});
  const sendingChat = Boolean(sendingTasks[activeTaskKey]);
  const [broadcastSending, setBroadcastSending] = useState(false);
  const [broadcastResults, setBroadcastResults] = useState<BroadcastResultItem[] | null>(null);
  const [broadcastModalOpen, setBroadcastModalOpen] = useState(false);
  const [broadcastTemplates, setBroadcastTemplates] = useState<BroadcastTemplateRecord[]>([]);
  const [selectedBroadcastTplId, setSelectedBroadcastTplId] = useState('');
  const [broadcastTplNameInput, setBroadcastTplNameInput] = useState('');
  const [broadcastTplIsDefault, setBroadcastTplIsDefault] = useState(false);
  const [editingBroadcastTpl, setEditingBroadcastTpl] = useState(false);
  const [savingBroadcastTpl, setSavingBroadcastTpl] = useState(false);

  // Task Status Transition Auto-Prompt Hooks state
  const [statusHooksModalOpen, setStatusHooksModalOpen] = useState(false);
  const [statusHookRules, setStatusHookRules] = useState<StatusHookRuleRecord[]>([]);
  const [statusHookLogs, setStatusHookLogs] = useState<StatusHookLogRecord[]>([]);
  const [selectedHookId, setSelectedHookId] = useState<string>('hook-running-to-done');
  const [hookDraftName, setHookDraftName] = useState('');
  const [hookDraftFrom, setHookDraftFrom] = useState<CanonicalTaskStatus>('running');
  const [hookDraftTo, setHookDraftTo] = useState<Exclude<CanonicalTaskStatus, 'any'>>('done');
  const [hookDraftEnabled, setHookDraftEnabled] = useState(false);
  const [hookDraftPrompt, setHookDraftPrompt] = useState('');
  const [hookDraftAutoCollect, setHookDraftAutoCollect] = useState(true);
  const [hookDraftSkipManual, setHookDraftSkipManual] = useState(true);
  const [savingHookRule, setSavingHookRule] = useState(false);
  const [creatingCustomHook, setCreatingCustomHook] = useState(false);
  const chatFileRef = useRef<HTMLInputElement>(null);
  const broadcastFileRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  // Per-task isolated LLM config & raw LLM call records
  const [taskLlm, setTaskLlm] = useState<TaskLLMStateResponse | null>(null);
  const [taskLlmLoading, setTaskLlmLoading] = useState(false);
  const [taskLlmError, setTaskLlmError] = useState('');
  const [editProfileIds, setEditProfileIds] = useState<number[]>([]);
  const [editActiveProfileId, setEditActiveProfileId] = useState<number>(0);
  const [editRotate, setEditRotate] = useState(true);
  const [selectedFleetTplIds, setSelectedFleetTplIds] = useState<string[]>([]);
  const [savingTaskLlm, setSavingTaskLlm] = useState(false);

  const [llmRecords, setLlmRecords] = useState<TaskLLMRecordItem[]>([]);
  const [llmRecordsTotal, setLlmRecordsTotal] = useState(0);
  const [llmRecLoading, setLlmRecLoading] = useState(false);
  const [llmRecError, setLlmRecError] = useState('');
  const [llmRecSessionFilter, setLlmRecSessionFilter] = useState('');
  const [llmRecModelFilter, setLlmRecModelFilter] = useState('');
  const [llmRecPage, setLlmRecPage] = useState(0);
  const [expandedLlmRecords, setExpandedLlmRecords] = useState<
    Record<number, { open: boolean; loading?: boolean; detail?: TaskLLMRecordItem; error?: string }>
  >({});
  const [clearLlmRecConfirmOpen, setClearLlmRecConfirmOpen] = useState(false);
  const [clearingLlmRecs, setClearingLlmRecs] = useState(false);

  // Per-task isolated intel (outcomes + credentials)
  const [taskIntel, setTaskIntel] = useState<ClusterHighlightsResponse | null>(null);
  const [taskIntelLoading, setTaskIntelLoading] = useState(false);

  // Archive Search
  const [archiveQuery, setArchiveQuery] = useState('');
  const [onlyActiveTaskArchive, setOnlyActiveTaskArchive] = useState(false);
  const [archiveResults, setArchiveResults] = useState<ArchivedSearchItem[]>([]);
  const [searchingArchive, setSearchingArchive] = useState(false);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const chatText = activeTaskKey ? draftTextByTask[activeTaskKey] || '' : '';
  const chatAttachments = useMemo(
    () => (activeTaskKey ? draftAttsByTask[activeTaskKey] || [] : []),
    [activeTaskKey, draftAttsByTask],
  );

  const setActiveChatText = (value: string) => {
    if (!activeTaskKey) return;
    setDraftTextByTask((prev) => ({ ...prev, [activeTaskKey]: value }));
  };

  const indexReq = useRef(0);
  const refreshIndex = useCallback(async () => {
    const req = ++indexReq.current;
    try {
      const result = await apiFetch<{ sessions: SessionIndexRecord[] }>('/api/sessions/index?summary=1');
      if (indexReq.current === req) setSessionsIndex(result.sessions || []);
    } catch {
      // Preserve the last successful snapshot while the panel is unavailable.
    }
  }, []);

  useEffect(() => {
    void refreshIndex();
    void apiFetch<{ templates: BroadcastTemplateRecord[] }>('/api/sessions/broadcast-templates')
      .then((res) => {
        const list = res.templates || [];
        setBroadcastTemplates(list);
        const def = list.find((t) => t.is_default) || list[0];
        if (def) {
          setSelectedBroadcastTplId(def.id);
          setBroadcastText((cur) => cur || def.content);
        }
      })
      .catch(() => {});
    void apiFetch<{ rules: StatusHookRuleRecord[]; logs: StatusHookLogRecord[] }>('/api/sessions/status-hooks')
      .then((res) => {
        const list = res.rules || [];
        setStatusHookRules(list);
        setStatusHookLogs(res.logs || []);
      })
      .catch(() => {});
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (!document.hidden) void refreshIndex();
    }, 15000);
    return () => {
      window.clearInterval(timer);
      indexReq.current++;
    };
  }, [refreshIndex]);

  const loadHubData = useCallback(async () => {
    const reqId = ++hubReqRef.current;
    setLoadingIntel(true);
    try {
      const qs = nodeFilter ? `?node_id=${encodeURIComponent(nodeFilter)}` : '';
      const hlRes = await apiFetch<ClusterHighlightsResponse>(`/api/sessions/highlights${qs}`);
      if (hubReqRef.current !== reqId) return;
      setIntel(hlRes);
      if (hlRes.credential_ai_status) {
        setAiClassifyStatus(hlRes.credential_ai_status);
      }
    } catch {
      // preserve existing state on transient error
    } finally {
      if (hubReqRef.current === reqId) setLoadingIntel(false);
    }
  }, [nodeFilter]);

  const refreshHub = useRef(loadHubData);
  useEffect(() => {
    refreshHub.current = loadHubData;
    void loadHubData();
    return () => {
      hubReqRef.current++;
    };
  }, [loadHubData]);

  useEffect(() => {
    if (!focusTarget) return;
    setNodeFilter(focusTarget.taskId ? '' : focusTarget.nodeId);
    if (focusTarget.taskId) {
      setActiveTask({ nodeId: focusTarget.nodeId, taskId: focusTarget.taskId });
      setTaskViewTab('chat');
    }
    setTab('chat');
    onClearFocusTarget();
  }, [focusTarget, onClearFocusTarget]);

  const snapshots = useMemo(() => new Map(cluster?.snapshots.map((s) => [s.node_id, s])), [cluster]);
  // A node snapshot may arrive before the next session collection. Use the
  // freshest status consistently in the header, task list and machine strip.
  const taskSummaries = useMemo(() => {
    const index = new Map(indexRows.map((s) => [`${s.node_id}:${s.task_id}`, s]));
    const summaries = new Map<string, TaskSummary>(index);
    for (const task of cluster?.tasks || []) {
      const nodeId = String(task._node_id || '');
      const taskId = String(task.id ?? task.task_id ?? '');
      if (!taskId || !nodeId) continue;
      const key = `${nodeId}:${taskId}`;
      const session = index.get(key);
      const snapshot = snapshots.get(nodeId);
      if (session && (!snapshot || snapshot.sync_error || Date.parse(snapshot.synced_at) <= Date.parse(session.collected_at))) continue;
      const status = String(task.status || session?.task_status || 'unknown').toLowerCase();
      const tokens = task.tokens as { input_tokens?: number; output_tokens?: number } | undefined;
      summaries.set(key, {
        node_id: nodeId,
        task_id: taskId,
        node_name: String(task._node_name || session?.node_name || nodeId),
        task_name: String(task.name || session?.task_name || task.description || '未命名任务'),
        task_status: status,
        task_created_at: String(task.task_created_at || task.created_at || session?.task_created_at || ''),
        task_started_at: String(task.task_started_at || task.started_at || session?.task_started_at || ''),
        task_finished_at: String(task.task_finished_at || task.finished_at || task.completed_at || task.updated_at || ''),
        runtime_seconds: Number(task.runtime_seconds ?? session?.runtime_seconds ?? 0),
        input_tokens: Number(tokens?.input_tokens ?? task.input_tokens ?? session?.input_tokens ?? 0),
        output_tokens: Number(tokens?.output_tokens ?? task.output_tokens ?? session?.output_tokens ?? 0),
        needs_human_decision: Boolean(session?.needs_human_decision && ['running', 'paused'].includes(status)),
      });
    }
    return summaries;
  }, [cluster, snapshots, indexRows]);

  const sessionsIndex = useMemo(() => indexRows.map((s) => ({
    ...s, ...taskSummaries.get(`${s.node_id}:${s.task_id}`),
  })), [indexRows, taskSummaries]);

  const hasTaskAttention = useCallback((s: {
    task_status?: string;
    needs_human_decision?: boolean;
    last_activity_summary?: string;
  }): boolean => {
    if (canonicalTaskStatus(s.task_status || '') === 'failed') return true;
    if (s.needs_human_decision) return true;
    const sum = s.last_activity_summary || '';
    return /验收失败|没有落地成果|无落地成果|基本都没有|主 Agent 出错|error:\s*status\s*[45]\d\d/i.test(sum);
  }, []);

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    const rows = sessionsIndex.filter((s) => {
      if (nodeFilter && s.node_id !== nodeFilter) return false;
      if (statusFilter && canonicalTaskStatus(s.task_status) !== statusFilter) return false;
      if (!q) return true;
      return (
        s.node_name.toLowerCase().includes(q) ||
        s.task_name.toLowerCase().includes(q) ||
        s.task_id.toLowerCase().includes(q) ||
        s.last_activity_summary.toLowerCase().includes(q)
      );
    });
    const effectiveSort = sort === 'node' ? 'created-desc' : sort;
    const direction = effectiveSort.endsWith('asc') ? 1 : -1;
    return rows.map((row) => ({
      row,
      value: effectiveSort.startsWith('created') ? Date.parse(row.task_created_at || '') : taskRuntimeSeconds(row, now),
    })).sort(({ value: a }, { value: b }) => {
      if (!Number.isFinite(a)) return Number.isFinite(b) ? 1 : 0;
      if (!Number.isFinite(b)) return -1;
      return direction * (a - b);
    }).map(({ row }) => row);
  }, [sessionsIndex, nodeFilter, statusFilter, search, sort, now]);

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
      await Promise.all([refreshIndex(), refreshHub.current()]);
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

  const loadDirectory = useCallback(async (nodeId: string, taskId: string) => {
    const reqId = ++dirReqRef.current;

    setDirLoading(true);
    setDirError('');
    try {
      const res = await apiFetch<{
        main_sessions: Array<{ seq: number; created_at: string }>;
        current_main_seg: number;
        intents: TaskIntentItem[];
        chat_running: boolean;
      }>(`/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/sessions`);
      if (dirReqRef.current !== reqId) return;
      setMainSegments(res.main_sessions || []);
      const curSeg = Number(res.current_main_seg || 0);
      setCurrentMainSeg(curSeg);
      setIntents(res.intents || []);
      setChatRunning(Boolean(res.chat_running));
    } catch (err) {
      if (dirReqRef.current !== reqId) return;
      setDirError(err instanceof Error ? err.message : String(err));
      setMainSegments([]);
      setIntents([]);
    } finally {
      if (dirReqRef.current === reqId) {
        setDirLoading(false);
        setDirectoryOwner(activeTaskRef.current);
      }
    }
  }, []);

  const loadTaskLlm = useCallback(async (nodeId: string, taskId: string) => {
    const reqId = ++llmReqRef.current;

    setTaskLlmLoading(true);
    setTaskLlmError('');
    try {
      const res = await apiFetch<TaskLLMStateResponse>(
        `/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/llm`,
      );
      if (llmReqRef.current !== reqId) return;
      setTaskLlm(res);
      setEditProfileIds(res.llm_profile_ids || []);
      setEditActiveProfileId(res.active_llm_profile_id || 0);
      setEditRotate(res.llm_rotate);
    } catch (err) {
      if (llmReqRef.current !== reqId) return;
      setTaskLlmError(err instanceof Error ? err.message : String(err));
      setTaskLlm(null);
    } finally {
      if (llmReqRef.current === reqId) {
        setTaskLlmLoading(false);
      }
    }
  }, []);

  const loadLlmRecords = useCallback(
    async (
      nodeId: string,
      taskId: string,
    ) => {
      const reqId = ++llmRecReqRef.current;

      const s = llmRecSessionFilter;
      const m = llmRecModelFilter;
      const p = llmRecPage;
      setLlmRecLoading(true);
      setLlmRecError('');
      try {
        const qs = new URLSearchParams({ page: String(p), size: '30' });
        if (s.trim()) qs.set('session', s.trim());
        if (m.trim()) qs.set('model', m.trim());
        const res = await apiFetch<{ records: TaskLLMRecordItem[]; total: number }>(
          `/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/llm-records?${qs.toString()}`,
        );
        if (llmRecReqRef.current !== reqId) return;
        setLlmRecords(res.records || []);
        setLlmRecordsTotal(res.total || 0);
      } catch (err) {
        if (llmRecReqRef.current !== reqId) return;
        setLlmRecError(err instanceof Error ? err.message : String(err));
        setLlmRecords([]);
        setLlmRecordsTotal(0);
      } finally {
        if (llmRecReqRef.current === reqId) {
          setLlmRecLoading(false);
        }
      }
    },
    [llmRecSessionFilter, llmRecModelFilter, llmRecPage],
  );

  const loadTaskIntel = useCallback(async (nodeId: string, taskId: string) => {
    const reqId = ++taskIntelReqRef.current;

    setTaskIntelLoading(true);
    try {
      const res = await apiFetch<ClusterHighlightsResponse>(
        `/api/sessions/highlights?node_id=${encodeURIComponent(nodeId)}&task_id=${encodeURIComponent(taskId)}`,
      );
      if (taskIntelReqRef.current !== reqId) return;
      setTaskIntel(res);
    } catch {
      if (taskIntelReqRef.current !== reqId) return;
      setTaskIntel(null);
    } finally {
      if (taskIntelReqRef.current === reqId) {
        setTaskIntelLoading(false);
      }
    }
  }, []);

  useLayoutEffect(() => {
    if (!activeTask) return;
    activeTaskRef.current = activeTask;
    setDirectoryOwner(null);
    setTaskViewTab('chat');
    setConfirmStop(false);
    setActiveSession(activeTask.initialSession ?? { kind: 'main' });
    setActivities([]);
    setMainSegments([]);
    setCurrentMainSeg(0);
    setIntents([]);
    setChatRunning(false);
    setDirError('');
    setSnapshotCursor(0);
    setEarliestCursor(0);
    setHasMore(false);
    setExpandedTools({});

    setTaskLlm(null);
    setTaskLlmError('');
    setEditProfileIds([]);
    setEditActiveProfileId(0);
    setSelectedFleetTplIds([]);
    setLlmRecords([]);
    setLlmRecordsTotal(0);
    setLlmRecError('');
    setLlmRecSessionFilter('');
    setLlmRecModelFilter('');
    setLlmRecPage(0);
    setExpandedLlmRecords({});
    setSavingTaskLlm(false);
    setClearingLlmRecs(false);
    setClearLlmRecConfirmOpen(false);
    setRevealSecrets(false);
    setLlmRecLoading(false);
    setTaskIntelLoading(false);
    setTaskIntel(null);

    void loadDirectory(activeTask.nodeId, activeTask.taskId);
    void loadTaskLlm(activeTask.nodeId, activeTask.taskId);
    return () => {
      activeTaskRef.current = null;
      dirReqRef.current++;
      llmReqRef.current++;
      llmRecReqRef.current++;
      taskIntelReqRef.current++;
    };
  }, [activeTask, loadDirectory, loadTaskLlm]);

  const sessionQueryKey = useMemo(() => {
    if (activeSession.kind === 'plan') return 'plan';
    if (activeSession.kind === 'audit') return 'audit';
    if (activeSession.kind === 'intent') return `intent:${activeSession.intentId}`;
    return `main:${activeSession.seg ?? currentMainSeg}`;
  }, [activeSession, currentMainSeg]);

  // Identity changes even on A → B → A. Late actions cannot start a history
  // reload for a previous view or subscribe with another task's cursor.
  const historyView = useMemo(() => {
    if (!activeTask || directoryOwner !== activeTask || tab !== 'chat') return null;
    return { task: activeTask, session: sessionQueryKey, source: dataSource };
  }, [activeTask, directoryOwner, tab, sessionQueryKey, dataSource]);
  const currentView = useRef(historyView);
  const [loadedView, setLoadedView] = useState<typeof historyView>(null);

  const loadHistory = useCallback(
    async (before = 0, appendOlder = false) => {
      if (!historyView || currentView.current !== historyView) return;
      const { task: activeTask } = historyView;
      const reqId = ++histReqRef.current;
      if (!appendOlder) {
        setLoadedView(null);
        setHasMore(false);
        setActivities([]);
        setSnapshotCursor(0);
        setEarliestCursor(0);
      }
      setHistLoading(true);
      try {
        const qs = new URLSearchParams({
          session: historyView.session,
          limit: '200',
          source: historyView.source,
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
        if (histReqRef.current !== reqId) return;
        setHistSource(res.source);
        setHasMore(Boolean(res.has_more));
        setEarliestCursor(res.earliest_cursor || 0);
        if (!appendOlder) {
          setSnapshotCursor(res.snapshot_cursor || 0);
          setActivities(res.items || []);
          setLoadedView(historyView);
          window.setTimeout(() => {
            if (currentView.current === historyView) streamEndRef.current?.scrollIntoView({ behavior: 'smooth' });
          }, 60);
        } else {
          setActivities((prev) => {
            const seen = new Set(prev.map((a) => a.seq));
            const older = (res.items || []).filter((a) => !seen.has(a.seq));
            return [...older, ...prev];
          });
        }
      } catch (err) {
        if (histReqRef.current !== reqId) return;
        if (!appendOlder) {
          setActivities([]);
        }
        notify('error', err instanceof Error ? err.message : String(err));
      } finally {
        if (histReqRef.current === reqId) {
          setHistLoading(false);
        }
      }
    },
    [historyView, notify],
  );

  useLayoutEffect(() => {
    currentView.current = historyView;
    setExpandedTools({});
    setLoadedView(null);
    if (historyView) void loadHistory();
    return () => {
      currentView.current = null;
      histReqRef.current++;
    };
  }, [historyView, loadHistory]);

  useEffect(() => {
    if (!activeTask) return;
    if (taskViewTab === 'llm_records') {
      void loadLlmRecords(activeTask.nodeId, activeTask.taskId);
    } else if (taskViewTab === 'task_intel') {
      void loadTaskIntel(activeTask.nodeId, activeTask.taskId);
    }
  }, [activeTask, taskViewTab, loadLlmRecords, loadTaskIntel]);

  useEffect(() => {
    if (!historyView || loadedView !== historyView || !liveStreamEnabled || histSource !== 'live') return;
    let closed = false;
    const { nodeId, taskId } = historyView.task;
    const close = openNodeSessionStream(nodeId, taskId, snapshotCursor, (incoming) => {
      if (closed || currentView.current !== historyView) return;
      if (incoming.task_id != null && String(incoming.task_id) !== taskId) return;
      if (!belongsToChannel(incoming, activeSession, currentMainSeg)) return;
      setActivities((prev) => (prev.some((a) => a.seq === incoming.seq) ? prev : [...prev, incoming]));
    });
    return () => {
      closed = true;
      close();
    };
  }, [historyView, loadedView, liveStreamEnabled, histSource, snapshotCursor, activeSession, currentMainSeg]);

  const toggleToolDetail = async (act: AgentActivityItem) => {
    const cur = expandedTools[act.seq];
    if (cur?.open) {
      setExpandedTools((prev) => ({ ...prev, [act.seq]: { ...cur, open: false } }));
      return;
    }
    if (cur?.loading) {
      setExpandedTools((prev) => ({ ...prev, [act.seq]: { ...cur, open: true } }));
      return;
    }
    if (act.detail || cur?.detail !== undefined || !activeTask) {
      setExpandedTools((prev) => ({
        ...prev,
        [act.seq]: { open: true, detail: cur?.detail ?? act.detail ?? '' },
      }));
      return;
    }
    setExpandedTools((prev) => ({ ...prev, [act.seq]: { open: true, loading: true } }));
    let detail: string;
    try {
      const res = await apiFetch<{ detail: string }>(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/activity/${act.seq}`,
      );
      detail = res.detail || '(无详情)';
    } catch {
      detail = '(详情加载失败)';
    }
    if (currentView.current !== historyView) return;
    setExpandedTools((prev) => ({ ...prev, [act.seq]: { open: prev[act.seq]?.open ?? false, detail } }));
  };

  const toggleLlmRecordDetail = async (rec: TaskLLMRecordItem) => {
    const cur = expandedLlmRecords[rec.id];
    if (cur?.open) {
      setExpandedLlmRecords((prev) => ({ ...prev, [rec.id]: { ...cur, open: false } }));
      return;
    }
    if (cur?.loading) {
      setExpandedLlmRecords((prev) => ({ ...prev, [rec.id]: { ...cur, open: true } }));
      return;
    }
    if (cur?.detail || !activeTask) {
      setExpandedLlmRecords((prev) => ({ ...prev, [rec.id]: { open: true, detail: cur?.detail ?? rec } }));
      return;
    }
    setExpandedLlmRecords((prev) => ({ ...prev, [rec.id]: { open: true, loading: true } }));
    let result: { detail?: TaskLLMRecordItem; error?: string };
    try {
      const res = await apiFetch<{ record: TaskLLMRecordItem }>(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/llm-records/${rec.id}`,
      );
      result = { detail: res.record };
    } catch (err) {
      result = { error: err instanceof Error ? err.message : String(err) };
    }
    if (activeTaskRef.current !== activeTask) return;
    setExpandedLlmRecords((prev) => {
      const entry = prev[rec.id];
      if (!entry?.loading) return prev;
      return { ...prev, [rec.id]: { open: entry.open, ...result } };
    });
  };

  const handleSaveTaskLlm = async (opts: { resetDefault?: boolean; useFleetTemplates?: boolean } = {}) => {
    if (!activeTask) return;
    const targetTaskId = activeTask.taskId;
    setSavingTaskLlm(true);
    try {
      const body: Record<string, unknown> = opts.resetDefault
        ? { llm_profile_ids: [], llm_rotate: editRotate }
        : opts.useFleetTemplates
          ? {
              llm_template_ids: selectedFleetTplIds,
              llm_rotate: editRotate,
              auto_sync_missing_llm: true,
            }
          : {
              llm_profile_ids: editProfileIds,
              active_llm_profile_id: editActiveProfileId > 0 ? editActiveProfileId : undefined,
              llm_rotate: editRotate,
            };
      const updated = await apiFetch<TaskLLMStateResponse>(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(targetTaskId)}/llm`,
        { method: 'PUT', body: JSON.stringify(body) },
      );
      if (activeTaskRef.current !== activeTask) return;
      llmReqRef.current++;
      setTaskLlmLoading(false);
      setTaskLlmError('');
      setTaskLlm(updated);
      setEditProfileIds(updated.llm_profile_ids || []);
      setEditActiveProfileId(updated.active_llm_profile_id || 0);
      setEditRotate(updated.llm_rotate);
      if (opts.useFleetTemplates) setSelectedFleetTplIds([]);
      notify(
        'success',
        opts.resetDefault
          ? `任务 #${targetTaskId} 已恢复使用节点默认 LLM 池`
          : `已更新任务 #${targetTaskId} 独立 LLM 模型配置`,
      );
    } catch (err) {
      if (activeTaskRef.current === activeTask) {
        notify('error', err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeTaskRef.current === activeTask) setSavingTaskLlm(false);
    }
  };

  const handleClearTaskLlmRecords = async () => {
    if (!activeTask) return;
    const targetTaskId = activeTask.taskId;
    setClearingLlmRecs(true);
    try {
      const res = await apiFetch<{ deleted: number }>(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(targetTaskId)}/llm-records`,
        { method: 'DELETE' },
      );
      if (activeTaskRef.current !== activeTask) return;
      llmRecReqRef.current++;
      setLlmRecLoading(false);
      setLlmRecPage(0);
      setClearLlmRecConfirmOpen(false);
      setLlmRecords([]);
      setLlmRecordsTotal(0);
      setExpandedLlmRecords({});
      notify('success', `已清空任务 #${targetTaskId} 的 ${res.deleted} 条 LLM 会话记录`);
    } catch (err) {
      if (activeTaskRef.current === activeTask) {
        notify('error', err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeTaskRef.current === activeTask) setClearingLlmRecs(false);
    }
  };

  const handleUploadChatFiles = async (files: FileList | null) => {
    if (!files || files.length === 0 || !activeTask) return;
    const key = `${activeTask.nodeId}:${activeTask.taskId}`;
    setUploadingChat(true);
    try {
      const selectedFiles = Array.from(files);
      for (const f of selectedFiles) {
        const res = await apiUploadRawFile<{ attachments: Array<{ name: string; path: string; size: number }> }>(
          `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/chat/upload`,
          f,
        );
        setDraftAttsByTask((prev) => ({
          ...prev,
          [key]: [...(prev[key] || []), ...(res.attachments || [])],
        }));
      }
      notify('success', `任务 #${activeTask.taskId} 已上传 ${selectedFiles.length} 个文件`);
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
      const selectedFiles = Array.from(files);
      for (const f of selectedFiles) {
        const res = await apiUploadRawFile<{ attachment: TemplateAttachmentRecord }>(
          '/api/attachments/upload',
          f,
        );
        setBroadcastAttachments((prev) => [...prev, res.attachment]);
      }
      notify('success', `已上传 ${selectedFiles.length} 个群发公共附件`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingChat(false);
      if (broadcastFileRef.current) broadcastFileRef.current.value = '';
    }
  };

  const handleSendSingleChat = async () => {
    if (!activeTask || !historyView || sendingChat || uploadingChat || (!chatText.trim() && !chatAttachments.length)) return;
    const sendKey = activeTaskKey;
    setSendingTasks((prev) => ({ ...prev, [sendKey]: true }));
    try {
      const seg = activeSession.kind === 'main' ? activeSession.seg ?? currentMainSeg : undefined;
      await apiFetch(
        `/api/nodes/${encodeURIComponent(activeTask.nodeId)}/tasks/${encodeURIComponent(activeTask.taskId)}/chat`,
        {
          method: 'POST',
          body: JSON.stringify({ message: chatText.trim(), attachments: chatAttachments, seg }),
        },
      );
      setDraftTextByTask((prev) => prev[sendKey] === chatText ? { ...prev, [sendKey]: '' } : prev);
      setDraftAttsByTask((prev) => ({
        ...prev,
        [sendKey]: (prev[sendKey] || []).filter((file) => !chatAttachments.includes(file)),
      }));
      void loadHistory();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSendingTasks((prev) => ({ ...prev, [sendKey]: false }));
    }
  };

  const checkedList = Object.values(checkedTargets);

  const handleSendBroadcast = async () => {
    if (checkedList.length === 0 || broadcastSending || uploadingChat) return;
    if (!broadcastText.trim() && broadcastAttachments.length === 0) {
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
          message: broadcastText.trim(),
          attachment_ids: broadcastAttachments.map((a) => a.id),
        }),
      });
      setBroadcastResults(res.results || []);
      const okCount = res.results.filter((r) => r.ok).length;
      const allSent = okCount === checkedList.length;
      if (allSent) {
        setBroadcastText((prev) => prev === broadcastText ? '' : prev);
        setBroadcastAttachments((prev) => prev.filter((file) => !broadcastAttachments.includes(file)));
      }
      notify(allSent ? 'success' : 'error', `群发完成：${okCount}/${checkedList.length} 个主 Agent 已接收指令`);
      if (checkedTargets[activeTaskKey]) void loadHistory();
      void apiFetch('/api/sessions/collect', { method: 'POST', body: '{}' })
        .then(() => Promise.all([refreshIndex(), refreshHub.current()]))
        .catch(() => notify('error', '群发后的会话索引刷新失败'));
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
      if (activeTaskRef.current !== activeTask) return;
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
      if (activeTaskRef.current !== activeTask) return;
      notify('success', `已新建主 Agent 会话段 #${out.seq}`);
      if (currentView.current === historyView) setActiveSession({ kind: 'main', seg: out.current ?? out.seq });
      await loadDirectory(activeTask.nodeId, activeTask.taskId);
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
      await Promise.all([refreshIndex(), refreshHub.current()]);
      const failures = res.results.filter((r) => r.error);
      notify(failures.length ? 'error' : 'success',
        `归档新增 ${totalNew} 条记录${failures.length ? `，${failures.length} 个任务失败：${failures[0].error}` : ''}`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setArchiving(false);
    }
  };

  const selectBroadcastPool = (mode: 'running' | 'active' | 'all') => {
    const pool =
      mode === 'running'
        ? filteredSessions.filter((s) => s.task_status.toLowerCase() === 'running')
        : mode === 'active'
          ? filteredSessions.filter((s) => ['running', 'paused', 'queued'].includes(s.task_status.toLowerCase()))
          : filteredSessions;
    const next: typeof checkedTargets = {};
    for (const s of pool) {
      next[`${s.node_id}:${s.task_id}`] = {
        nodeId: s.node_id,
        taskId: s.task_id,
        label: `${s.node_name} · ${s.task_name || `#${s.task_id}`}`,
      };
    }
    setCheckedTargets(next);
  };

  const openBroadcastModal = () => {
    if (sessionsIndex.length === 0) {
      notify('error', '请先点击「收集全集群会话」获取远端节点任务列表');
      return;
    }
    if (Object.keys(checkedTargets).length === 0) {
      const runningOnly = filteredSessions.filter((s) => s.task_status.toLowerCase() === 'running');
      if (runningOnly.length > 0) {
        selectBroadcastPool('running');
      } else {
        selectBroadcastPool('active');
      }
    }
    const def =
      broadcastTemplates.find((t) => t.id === selectedBroadcastTplId) ||
      broadcastTemplates.find((t) => t.is_default) ||
      broadcastTemplates[0];
    if (!broadcastText.trim()) {
      setBroadcastText(def?.content || DEFAULT_REPORT_PROMPT);
    }
    setBroadcastModalOpen(true);
  };

  const applyBroadcastTemplate = (tpl: BroadcastTemplateRecord) => {
    setSelectedBroadcastTplId(tpl.id);
    setBroadcastText(tpl.content);
    setBroadcastTplNameInput(tpl.name);
    setBroadcastTplIsDefault(tpl.is_default);
  };

  const handleSaveBroadcastTemplate = async (asNew: boolean) => {
    const name = broadcastTplNameInput.trim();
    const content = broadcastText.trim();
    if (!name || !content) {
      notify('error', '请填写模板名称并在下方输入群发信息内容');
      return;
    }
    setSavingBroadcastTpl(true);
    try {
      const res = await apiFetch<{ template: BroadcastTemplateRecord; templates: BroadcastTemplateRecord[] }>(
        '/api/sessions/broadcast-templates',
        {
          method: 'POST',
          body: JSON.stringify({
            id: asNew ? undefined : selectedBroadcastTplId || undefined,
            name,
            content,
            is_default: broadcastTplIsDefault,
          }),
        },
      );
      setBroadcastTemplates(res.templates || []);
      setSelectedBroadcastTplId(res.template.id);
      setEditingBroadcastTpl(false);
      notify('success', `已保存群发模板「${res.template.name}」`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingBroadcastTpl(false);
    }
  };

  const handleDeleteBroadcastTemplate = async (id: string) => {
    try {
      const res = await apiFetch<{ templates: BroadcastTemplateRecord[] }>(
        `/api/sessions/broadcast-templates/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      );
      const list = res.templates || [];
      setBroadcastTemplates(list);
      const nextDef = list.find((t) => t.is_default) || list[0];
      setSelectedBroadcastTplId(nextDef?.id || '');
      notify('success', '已删除群发模板');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  useLayoutEffect(() => {
    archiveReqRef.current++;
    setArchiveResults([]);
    setSearchingArchive(false);
  }, [activeTaskKey, nodeFilter]);

  const handleArchiveSearch = async (overrideOnlyActive?: boolean) => {
    const scopeOnlyActive = overrideOnlyActive !== undefined ? overrideOnlyActive : onlyActiveTaskArchive;
    const request = ++archiveReqRef.current;
    setArchiveResults([]);
    if (scopeOnlyActive && !activeTask) {
      setSearchingArchive(false);
      notify('error', '请先选择任务');
      return;
    }
    setSearchingArchive(true);
    try {
      const qs = new URLSearchParams();
      if (archiveQuery.trim()) qs.set('q', archiveQuery.trim());
      if (scopeOnlyActive && activeTask) {
        qs.set('node_id', activeTask.nodeId);
        qs.set('task_id', activeTask.taskId);
      } else if (nodeFilter) {
        qs.set('node_id', nodeFilter);
      }
      const res = await apiFetch<{ items: ArchivedSearchItem[] }>(`/api/sessions/archive/search?${qs.toString()}`);
      if (archiveReqRef.current === request) setArchiveResults(res.items || []);
    } catch (err) {
      if (archiveReqRef.current === request) notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (archiveReqRef.current === request) setSearchingArchive(false);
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

  const inferProviderKey = (c: { provider_group?: string; kind: string; secret: string }): string => {
    if (c.provider_group) return c.provider_group;
    const s = c.secret || '';
    if (c.kind === 'openai_key' || s.startsWith('sk-proj-') || s.startsWith('sk-svcacct-')) return 'oai';
    if (c.kind === 'anthropic_key' || s.startsWith('sk-ant-')) return 'ant';
    if (c.kind === 'openrouter_key' || s.startsWith('sk-or-v1-')) return 'or';
    if (c.kind === 'gemini_key' || s.startsWith('AIza')) return 'gemini';
    if (c.kind === 'groq_key' || s.startsWith('gsk_')) return 'groq';
    if (c.kind === 'generic_sk' || s.startsWith('sk-')) return 'sk';
    return 'other';
  };

  const PROVIDER_ORDER = ['oai', 'ant', 'gemini', 'or', 'groq', 'sk', 'other'] as const;
  const PROVIDER_LABELS: Record<string, string> = {
    all: '全部',
    oai: 'oai (OpenAI)',
    ant: 'ant (Anthropic)',
    gemini: 'gemini',
    or: 'or (OpenRouter)',
    groq: 'groq',
    sk: 'sk (通用/中转)',
    other: '其他凭据',
  };

  const updateCredReadFilter = (next: 'all' | 'unread' | 'read') => {
    setCredReadFilter(next);
    try {
      window.localStorage.setItem('artex_cred_read_filter', next);
    } catch {
      // ignore storage access issues
    }
  };

  const updateAutoMarkReadOnCopy = (next: boolean) => {
    setAutoMarkReadOnCopy(next);
    try {
      window.localStorage.setItem('artex_cred_auto_mark_read_v1', next ? '1' : '0');
    } catch {
      // ignore storage access issues
    }
  };

  const updateHideMockCredentials = (next: boolean) => {
    setHideMockCredentials(next);
    try {
      window.localStorage.setItem('artex_cred_hide_mock_v1', next ? '1' : '0');
    } catch {
      // ignore storage access issues
    }
  };

  const isLikelyMockCredential = useCallback((rawSecret: string): boolean => {
    const s = (rawSecret || '').trim();
    if (!s) return true;
    const lower = s.toLowerCase();
    if (
      lower.includes('notarealkey') ||
      lower.includes('mocktest') ||
      lower.includes('your-api-key') ||
      lower.includes('your_api_key') ||
      lower.includes('1234567890abcdef') ||
      lower.includes('verysecretlongkey') ||
      lower.includes('setup-token-value') ||
      lower.includes('placeholder') ||
      lower.includes('fake-key') ||
      lower.includes('fake_key') ||
      lower.endsWith('-test') ||
      lower.endsWith('_test') ||
      lower.endsWith('-mock') ||
      lower.endsWith('_mock')
    ) {
      return true;
    }
    const antMatch = /^sk-ant-(?:api\d+|oat\d+|usr|sid\d+)-(.+)$/.exec(s);
    if (antMatch) {
      const body = antMatch[1];
      if (!/[A-Z]/.test(body) && /^[a-z0-9]+(?:-[a-z0-9]+){1,8}$/.test(body)) {
        return true;
      }
    }
    return false;
  }, []);

  const updateHideInvalidCredentials = (next: boolean) => {
    setHideInvalidCredentials(next);
    try {
      window.localStorage.setItem('artex_cred_hide_invalid_v1', next ? '1' : '0');
    } catch {
      // ignore storage access issues
    }
  };

  useEffect(() => {
    if (!aiClassifyStatus?.running) return;
    const t = window.setInterval(async () => {
      try {
        const qs = nodeFilter ? `?node_id=${encodeURIComponent(nodeFilter)}` : '';
        const res = await apiFetch<{ status: NonNullable<ClusterHighlightsResponse['credential_ai_status']> }>(
          `/api/sessions/credentials/ai-status${qs}`,
        );
        setAiClassifyStatus(res.status);
        if (!res.status.running) {
          void loadHubData();
        }
      } catch {
        // ignore transient poll errors
      }
    }, 2200);
    return () => window.clearInterval(t);
  }, [aiClassifyStatus?.running, loadHubData, nodeFilter]);

  const handleRunAiClassify = async (opts?: { force?: boolean; autoEnabled?: boolean }) => {
    setTriggeringAiClassify(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        started?: boolean;
        completed?: boolean;
        status: NonNullable<ClusterHighlightsResponse['credential_ai_status']>;
      }>('/api/sessions/credentials/ai-classify', {
        method: 'POST',
        body: JSON.stringify({
          force: opts?.force,
          auto_enabled: opts?.autoEnabled,
          node_id: nodeFilter || undefined,
        }),
      });
      setAiClassifyStatus(res.status);
      if (opts?.autoEnabled !== undefined && opts.force === undefined) {
        notify('success', opts.autoEnabled ? '已开启新凭据自动 AI 识别归类' : '已关闭自动 AI 识别归类');
      } else if (res.completed) {
        notify('success', `AI 识别归类已完成（共更新 ${res.status.classified} 条）`);
        await loadHubData();
      } else if (res.started) {
        notify('success', `已启动后台 AI 批量识别（共 ${res.status.total} 条），完成后将自动刷新`);
      } else {
        notify('success', '当前所有凭据均已完成归类');
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setTriggeringAiClassify(false);
    }
  };

  const rawSearchMatchedCredentials = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (intel?.credentials || []).filter((c) => {
      if (!q) return true;
      return (
        c.secret.toLowerCase().includes(q) ||
        c.label.toLowerCase().includes(q) ||
        (c.ai_tag?.sub_provider || '').toLowerCase().includes(q) ||
        (c.ai_tag?.summary || '').toLowerCase().includes(q) ||
        (c.ai_tag?.base_url || '').toLowerCase().includes(q) ||
        c.domain.toLowerCase().includes(q) ||
        c.username.toLowerCase().includes(q) ||
        c.sources.some((s) => s.node_name.toLowerCase().includes(q) || (s.task_name || '').toLowerCase().includes(q))
      );
    });
  }, [intel?.credentials, search]);

  const isMockCredItem = useCallback(
    (c: NonNullable<ClusterHighlightsResponse['credentials']>[number]) =>
      isLikelyMockCredential(c.secret) || c.ai_tag?.tier === 'mock',
    [isLikelyMockCredential],
  );

  const getEffectiveCredTier = useCallback(
    (c: NonNullable<ClusterHighlightsResponse['credentials']>[number]): 'paid' | 'free' | 'invalid' | 'unverified' => {
      const t = c.ai_tag?.tier;
      if (t === 'paid' || t === 'free' || t === 'invalid') return t;
      return 'unverified';
    },
    [],
  );

  const hiddenMockCredCount = useMemo(
    () => rawSearchMatchedCredentials.filter((c) => isMockCredItem(c)).length,
    [rawSearchMatchedCredentials, isMockCredItem],
  );

  const mockFilteredCredentials = useMemo(
    () =>
      hideMockCredentials
        ? rawSearchMatchedCredentials.filter((c) => !isMockCredItem(c))
        : rawSearchMatchedCredentials,
    [rawSearchMatchedCredentials, hideMockCredentials, isMockCredItem],
  );

  const hiddenInvalidCredCount = useMemo(
    () => mockFilteredCredentials.filter((c) => getEffectiveCredTier(c) === 'invalid').length,
    [mockFilteredCredentials, getEffectiveCredTier],
  );

  const credTierCounts = useMemo(() => {
    const scoped = mockFilteredCredentials.filter((c) => {
      if (credProviderFilter !== 'all' && inferProviderKey(c) !== credProviderFilter) return false;
      if (credReadFilter === 'unread' && c.is_harvested) return false;
      if (credReadFilter === 'read' && !c.is_harvested) return false;
      return true;
    });
    const counts = { all: 0, paid: 0, free: 0, unverified: 0, invalid: 0 };
    for (const c of scoped) {
      const tier = getEffectiveCredTier(c);
      counts[tier]++;
      if (!hideInvalidCredentials || tier !== 'invalid') {
        counts.all++;
      }
    }
    return counts;
  }, [mockFilteredCredentials, credProviderFilter, credReadFilter, getEffectiveCredTier, hideInvalidCredentials]);

  const queryFilteredCredentials = useMemo(() => {
    if (credTierFilter === 'invalid') {
      return mockFilteredCredentials.filter((c) => getEffectiveCredTier(c) === 'invalid');
    }
    let list = hideInvalidCredentials
      ? mockFilteredCredentials.filter((c) => getEffectiveCredTier(c) !== 'invalid')
      : mockFilteredCredentials;
    if (credTierFilter !== 'all') {
      list = list.filter((c) => getEffectiveCredTier(c) === credTierFilter);
    }
    return list;
  }, [mockFilteredCredentials, hideInvalidCredentials, credTierFilter, getEffectiveCredTier]);

  const totalProviderCounts = useMemo(() => {
    const counts: Record<string, number> = { all: queryFilteredCredentials.length };
    for (const p of PROVIDER_ORDER) counts[p] = 0;
    for (const c of queryFilteredCredentials) {
      const k = inferProviderKey(c);
      counts[k] = (counts[k] || 0) + 1;
    }
    return counts;
  }, [queryFilteredCredentials]);

  const readStatusCounts = useMemo(() => {
    const scoped =
      credProviderFilter === 'all'
        ? queryFilteredCredentials
        : queryFilteredCredentials.filter((c) => inferProviderKey(c) === credProviderFilter);
    let unread = 0;
    let read = 0;
    for (const c of scoped) {
      if (c.is_harvested) read++;
      else unread++;
    }
    return { all: scoped.length, unread, read };
  }, [queryFilteredCredentials, credProviderFilter]);

  const baseCredentials = useMemo(() => {
    if (credReadFilter === 'unread') return queryFilteredCredentials.filter((c) => !c.is_harvested);
    if (credReadFilter === 'read') return queryFilteredCredentials.filter((c) => Boolean(c.is_harvested));
    return queryFilteredCredentials;
  }, [queryFilteredCredentials, credReadFilter]);

  const providerCounts = useMemo(() => {
    const counts: Record<string, number> = { all: baseCredentials.length };
    for (const p of PROVIDER_ORDER) counts[p] = 0;
    for (const c of baseCredentials) {
      const k = inferProviderKey(c);
      counts[k] = (counts[k] || 0) + 1;
    }
    return counts;
  }, [baseCredentials]);

  const visibleCredentials = useMemo(
    () =>
      credProviderFilter === 'all'
        ? baseCredentials
        : baseCredentials.filter((c) => inferProviderKey(c) === credProviderFilter),
    [baseCredentials, credProviderFilter],
  );

  const visibleCredById = useMemo(
    () => new Map(visibleCredentials.map((c) => [c.id, c])),
    [visibleCredentials],
  );

  const groupedCredentials = useMemo(() => {
    const map = new Map<string, typeof visibleCredentials>();
    for (const p of PROVIDER_ORDER) map.set(p, []);
    for (const c of visibleCredentials) {
      const g = inferProviderKey(c);
      const list = map.get(g) || [];
      list.push(c);
      map.set(g, list);
    }
    return PROVIDER_ORDER.map((group) => ({
      group,
      items: map.get(group) || [],
    })).filter((g) => g.items.length > 0);
  }, [visibleCredentials]);

  const formatCredentialLine = (
    c: { secret: string; domain: string; username: string },
    forcePlain = false,
  ) => {
    const val = forcePlain || revealSecrets ? c.secret : maskSecretValue(c.secret);
    if (c.domain || c.username) {
      return `${c.domain ? `${c.domain} ` : ''}${c.username ? `${c.username}:` : ''}${val}`.trim();
    }
    return val;
  };

  const writeTextToClipboard = async (text: string): Promise<boolean> => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below for plain HTTP origins (e.g. http://192.3.1.47:9090)
    }
    const sel = window.getSelection();
    const savedRanges: Range[] = [];
    if (sel && sel.rangeCount > 0) {
      for (let i = 0; i < sel.rangeCount; i++) {
        savedRanges.push(sel.getRangeAt(i).cloneRange());
      }
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'true');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    } finally {
      if (sel && savedRanges.length > 0) {
        try {
          sel.removeAllRanges();
          for (const r of savedRanges) sel.addRange(r);
        } catch {
          // ignore selection restoration issues
        }
      }
    }
  };

  const copyCredentialsBatch = async (
    items: NonNullable<ClusterHighlightsResponse['credentials']>,
    label: string,
    opts?: { withGroupHeaders?: boolean },
  ) => {
    if (items.length === 0) {
      notify('error', '当前无可复制内容');
      return;
    }
    let text = '';
    if (opts?.withGroupHeaders) {
      const byGroup = new Map<string, typeof items>();
      for (const p of PROVIDER_ORDER) byGroup.set(p, []);
      for (const item of items) {
        const g = inferProviderKey(item);
        byGroup.get(g)!.push(item);
      }
      text = PROVIDER_ORDER.filter((g) => (byGroup.get(g)?.length || 0) > 0)
        .map((g) => `${g}:\n${byGroup.get(g)!.map((c) => formatCredentialLine(c, true)).join('\n')}`)
        .join('\n\n');
    } else {
      text = items
        .map((c) => (c.secret ? c.secret : formatCredentialLine(c, true)))
        .filter(Boolean)
        .join('\n');
    }
    if (!text.trim()) {
      notify('error', '当前无可复制内容');
      return;
    }
    const ok = await writeTextToClipboard(text);
    if (!ok) {
      notify('error', '浏览器剪贴板写入失败，请用鼠标框选后按 Ctrl+C 复制');
      return;
    }
    const unreadSecrets = Array.from(
      new Set(items.filter((c) => !c.is_harvested && c.secret?.trim()).map((c) => c.secret.trim())),
    );
    if (autoMarkReadOnCopy && unreadSecrets.length > 0) {
      setLastAutoMarked({ label, secrets: unreadSecrets });
      await setCredentialsHarvestState(
        unreadSecrets,
        true,
        `已复制 ${label}，并自动标为已读 (${unreadSecrets.length} 条)`,
      );
    } else {
      notify('success', `已复制 ${label}`);
    }
  };

  const setCredentialsHarvestState = async (
    secrets: string[],
    harvested: boolean,
    customSuccessMsg?: string,
  ) => {
    const cleanSecrets = Array.from(new Set(secrets.map((s) => (s || '').trim()).filter(Boolean)));
    if (cleanSecrets.length === 0) return;
    setMarkingHarvested(true);
    const secretSet = new Set(cleanSecrets);
    setIntel((prev) =>
      prev
        ? {
            ...prev,
            credentials: prev.credentials.map((c) =>
              secretSet.has((c.secret || '').trim()) ? { ...c, is_harvested: harvested } : c,
            ),
          }
        : prev,
    );
    try {
      await apiFetch(
        harvested ? '/api/sessions/credentials/harvest' : '/api/sessions/credentials/unharvest',
        {
          method: 'POST',
          body: JSON.stringify({ secrets: cleanSecrets }),
        },
      );
      notify(
        'success',
        customSuccessMsg ||
          (harvested
            ? `已将 ${cleanSecrets.length} 条记录设为已读`
            : `已将 ${cleanSecrets.length} 条记录恢复为未读`),
      );
      void loadHubData();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
      await loadHubData();
    } finally {
      setMarkingHarvested(false);
    }
  };

  const handleResetHarvested = async () => {
    setMarkingHarvested(true);
    setIntel((prev) =>
      prev
        ? {
            ...prev,
            credentials: prev.credentials.map((c) => ({ ...c, is_harvested: false })),
          }
        : prev,
    );
    try {
      await apiFetch('/api/sessions/credentials/harvest', { method: 'DELETE' });
      setLastAutoMarked(null);
      notify('success', '已重置全部已读标记');
      await loadHubData();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
      await loadHubData();
    } finally {
      setMarkingHarvested(false);
    }
  };

  const computeSelectedCredIds = useCallback((): string[] => {
    const container = plaintextBoxRef.current;
    const sel = window.getSelection();
    if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) return [];
    const range = sel.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer) && !range.intersectsNode(container)) {
      return [];
    }
    const ids: string[] = [];
    const rows = container.querySelectorAll<HTMLElement>('[data-cred-id]');
    rows.forEach((row) => {
      const textSpan = row.querySelector<HTMLElement>('[data-cred-text]');
      if (!textSpan || !sel.containsNode(textSpan, true)) return;
      const sub = document.createRange();
      sub.selectNodeContents(textSpan);
      const endsBeforeOrAtStart = range.compareBoundaryPoints(Range.START_TO_END, sub) <= 0;
      const startsAfterOrAtEnd = range.compareBoundaryPoints(Range.END_TO_START, sub) >= 0;
      if (!endsBeforeOrAtStart && !startsAfterOrAtEnd) {
        const id = row.getAttribute('data-cred-id');
        if (id) ids.push(id);
      }
    });
    return ids;
  }, []);

  useEffect(() => {
    if (tab !== 'credentials' || credSelectMode) {
      setDragSelectedCredIds((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    let timer = 0;
    const syncSelection = () => {
      const next = computeSelectedCredIds();
      setDragSelectedCredIds((prev) =>
        prev.length === next.length && prev.every((v, idx) => v === next[idx]) ? prev : next,
      );
    };
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        if (timer) window.clearTimeout(timer);
        setDragSelectedCredIds((prev) => (prev.length === 0 ? prev : []));
        return;
      }
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(syncSelection, 80);
    };
    window.addEventListener('mouseup', syncSelection);
    window.addEventListener('keyup', syncSelection);
    document.addEventListener('selectionchange', onSelectionChange);
    return () => {
      if (timer) window.clearTimeout(timer);
      window.removeEventListener('mouseup', syncSelection);
      window.removeEventListener('keyup', syncSelection);
      document.removeEventListener('selectionchange', onSelectionChange);
    };
  }, [tab, credSelectMode, computeSelectedCredIds]);

  const dragSelectedCredentials = useMemo(
    () =>
      dragSelectedCredIds
        .map((id) => visibleCredById.get(id))
        .filter((x): x is NonNullable<typeof x> => Boolean(x)),
    [dragSelectedCredIds, visibleCredById],
  );

  const handlePlaintextNativeCopy = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const ids = computeSelectedCredIds();
    if (ids.length === 0) return;
    const picked = ids
      .map((id) => visibleCredById.get(id))
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    if (picked.length === 0) return;
    // If masked preview is active during multi-row drag copy, substitute real plaintext automatically
    if (!revealSecrets && picked.length >= 1) {
      const plain = picked.map((c) => formatCredentialLine(c, true)).join('\n');
      if (plain && e.clipboardData) {
        e.preventDefault();
        e.clipboardData.setData('text/plain', plain);
      }
    }
    const unreadSecrets = Array.from(
      new Set(picked.filter((c) => !c.is_harvested && c.secret?.trim()).map((c) => c.secret.trim())),
    );
    if (autoMarkReadOnCopy && unreadSecrets.length > 0) {
      setLastAutoMarked({ label: `鼠标框选 (${picked.length} 条)`, secrets: unreadSecrets });
      void setCredentialsHarvestState(
        unreadSecrets,
        true,
        `已按 Ctrl+C 复制 ${picked.length} 条并自动标为已读`,
      );
    }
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

  const effectiveMainSeg = activeSession.kind === 'main' ? (activeSession.seg ?? currentMainSeg) : 0;

  const visibleActivities = useMemo(
    () => activities.filter((a) => a.kind !== 'usage' && belongsToChannel(a, activeSession, currentMainSeg)),
    [activities, activeSession, currentMainSeg],
  );

  const activeIndex = taskSummaries.get(activeTaskKey);

  const activeNodeName = activeTask
    ? activeIndex?.node_name || nodeMap.get(activeTask.nodeId)?.name || activeTask.nodeId
    : '';

  const activeModelSummary = useMemo(() => {
    if (!taskLlm) return '';
    const byId = new Map(taskLlm.available_profiles.map((p) => [p.id, p]));
    const hit =
      (taskLlm.active_llm_profile_id ? byId.get(taskLlm.active_llm_profile_id) : undefined) ||
      (taskLlm.llm_profile_ids[0] ? byId.get(taskLlm.llm_profile_ids[0]) : undefined) ||
      taskLlm.available_profiles.find((p) => p.is_default);
    if (hit) return `${hit.name} (${hit.model})`;
    if (taskLlm.llm_profile_ids.length > 0) return `专属链 [${taskLlm.llm_profile_ids.join('→')}]`;
    return '节点默认 LLM 池';
  }, [taskLlm]);

  const broadcastMode = checkedList.length > 0;

  const changeTaskState = async (action: TaskAction) => {
    if (!activeTask || pendingAction) return;
    const { nodeId, taskId } = activeTask;
    setPendingAction(action);
    try {
      await apiFetch(`/api/nodes/${encodeURIComponent(nodeId)}/tasks/${encodeURIComponent(taskId)}/action`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      notify('success', `${activeNodeName} · ${activeIndex?.task_name || taskId} 已${actionLabels[action]}`);
      setConfirmStop(false);
      await Promise.all([refreshIndex(), onRefresh()]);
    } catch (error) {
      notify('error', error instanceof Error ? error.message : String(error));
    } finally {
      setPendingAction(null);
    }
  };

  const machineSlots = useMemo(() => {
    const activeByNode = new Map<string, TaskSummary[]>();
    const allByNode = new Map<string, TaskSummary[]>();
    for (const task of taskSummaries.values()) {
      const allList = allByNode.get(task.node_id) || [];
      allList.push(task);
      allByNode.set(task.node_id, allList);
      if (canonicalTaskStatus(task.task_status) === 'running' || task.needs_human_decision) {
        const list = activeByNode.get(task.node_id) || [];
        list.push(task);
        activeByNode.set(task.node_id, list);
      }
    }

    const customIdx = new Map<string, number>();
    machineCustomOrder.forEach((id, idx) => customIdx.set(id, idx));

    const rawSlots = nodes.map((node, defaultIdx) => {
      const snapshot = snapshots.get(node.id);
      const online = node.status === 'online' || node.status === 'running';
      const known = Boolean(online && snapshot && !snapshot.sync_error);
      const allTasks = allByNode.get(node.id) || [];
      const tasks = activeByNode.get(node.id) || [];
      const runningCount = allTasks.filter((t) => canonicalTaskStatus(t.task_status) === 'running').length;
      const pausedCount = allTasks.filter((t) => canonicalTaskStatus(t.task_status) === 'paused').length;
      const doneCount = allTasks.filter((t) => canonicalTaskStatus(t.task_status) === 'done').length;
      const failedCount = allTasks.filter((t) => canonicalTaskStatus(t.task_status) === 'failed').length;
      const decisionCount = allTasks.filter((t) => t.needs_human_decision).length;
      const baseRank = customIdx.has(node.id) ? customIdx.get(node.id)! : 1000 + defaultIdx;
      return {
        node,
        snapshot,
        online,
        known,
        tasks,
        allTasks,
        runningCount,
        pausedCount,
        doneCount,
        failedCount,
        decisionCount,
        baseRank,
      };
    });

    return [...rawSlots].sort((a, b) => {
      if (machineSortMode === 'running-first') {
        const score = (x: typeof a) => {
          if (x.runningCount > 0) return 0;
          if (x.decisionCount > 0 || x.pausedCount > 0) return 1;
          if (x.online) return 2;
          return 3;
        };
        const diff = score(a) - score(b);
        if (diff !== 0) return diff;
        if (b.runningCount !== a.runningCount) return b.runningCount - a.runningCount;
      } else if (machineSortMode === 'idle-first') {
        const score = (x: typeof a) => {
          if (x.online && x.known && x.runningCount === 0 && x.pausedCount === 0) return 0;
          if (x.online && x.runningCount === 0) return 1;
          if (x.runningCount > 0) return 2;
          return 3;
        };
        const diff = score(a) - score(b);
        if (diff !== 0) return diff;
      }
      return a.baseRank - b.baseRank;
    });
  }, [taskSummaries, snapshots, nodes, machineCustomOrder, machineSortMode]);

  const groupedByNode = useMemo(() => {
    const map = new Map<
      string,
      { nodeId: string; nodeName: string; items: SessionIndexRecord[]; online: boolean }
    >();
    const onlineByNode = new Map<string, boolean>();
    machineSlots.forEach((slot) => onlineByNode.set(slot.node.id, slot.online));

    for (const s of filteredSessions) {
      let grp = map.get(s.node_id);
      if (!grp) {
        grp = {
          nodeId: s.node_id,
          nodeName: s.node_name || s.node_id,
          items: [],
          online: onlineByNode.get(s.node_id) ?? true,
        };
        map.set(s.node_id, grp);
      }
      grp.items.push(s);
    }

    // Include 0-task machines (e.g. newly onboarded idle nodes) when not filtering by task status or keyword
    if (!statusFilter && !search.trim()) {
      for (const slot of machineSlots) {
        if (nodeFilter && slot.node.id !== nodeFilter) continue;
        if (!map.has(slot.node.id)) {
          map.set(slot.node.id, {
            nodeId: slot.node.id,
            nodeName: slot.node.name || slot.node.id,
            items: [],
            online: slot.online,
          });
        }
      }
    }

    const slotRank = new Map<string, number>();
    machineSlots.forEach((slot, idx) => slotRank.set(slot.node.id, idx));
    return Array.from(map.values()).sort((a, b) => {
      const ra = slotRank.has(a.nodeId) ? slotRank.get(a.nodeId)! : 999;
      const rb = slotRank.has(b.nodeId) ? slotRank.get(b.nodeId)! : 999;
      return ra - rb;
    });
  }, [filteredSessions, machineSlots, nodeFilter, search, statusFilter]);

  const handleDropMachineCard = useCallback(
    (targetNodeId: string, sourceNodeIdOverride?: string) => {
      const srcId = sourceNodeIdOverride || draggingNodeId;
      setDraggingNodeId(null);
      setDragOverNodeId(null);
      if (!srcId || srcId === targetNodeId) return;
      const currentIds = machineSlots.map((s) => s.node.id);
      const fromIdx = currentIds.indexOf(srcId);
      const toIdx = currentIds.indexOf(targetNodeId);
      if (fromIdx < 0 || toIdx < 0) return;
      const next = [...currentIds];
      next.splice(fromIdx, 1);
      next.splice(toIdx, 0, srcId);
      saveMachineCustomOrder(next);
      updateMachineSortMode('custom');
    },
    [draggingNodeId, machineSlots, saveMachineCustomOrder, updateMachineSortMode],
  );

  const enabledStatusHooksCount = useMemo(
    () => statusHookRules.filter((r) => r.enabled).length,
    [statusHookRules],
  );

  const selectHookIntoDraft = useCallback((rule: StatusHookRuleRecord) => {
    setCreatingCustomHook(false);
    setSelectedHookId(rule.id);
    setHookDraftName(rule.name);
    setHookDraftFrom(rule.from_status);
    setHookDraftTo(rule.to_status);
    setHookDraftEnabled(rule.enabled);
    setHookDraftPrompt(rule.prompt);
    setHookDraftAutoCollect(rule.auto_collect_after);
    setHookDraftSkipManual(rule.skip_manual_action);
  }, []);

  const loadStatusHooksData = useCallback(
    async (preserveSelection = true) => {
      try {
        const res = await apiFetch<{ rules: StatusHookRuleRecord[]; logs: StatusHookLogRecord[] }>(
          '/api/sessions/status-hooks',
        );
        const list = res.rules || [];
        setStatusHookRules(list);
        setStatusHookLogs(res.logs || []);
        if (list.length > 0 && !creatingCustomHook) {
          const hit = preserveSelection ? list.find((r) => r.id === selectedHookId) || list[0] : list[0];
          if (hit) selectHookIntoDraft(hit);
        }
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err));
      }
    },
    [creatingCustomHook, notify, selectHookIntoDraft, selectedHookId],
  );

  const openStatusHooksModal = async () => {
    setStatusHooksModalOpen(true);
    await loadStatusHooksData(true);
  };

  const handleToggleHookRuleQuick = async (rule: StatusHookRuleRecord, nextEnabled: boolean) => {
    try {
      const res = await apiFetch<{ rule: StatusHookRuleRecord; rules: StatusHookRuleRecord[] }>(
        '/api/sessions/status-hooks',
        {
          method: 'POST',
          body: JSON.stringify({
            id: rule.id,
            name: rule.name,
            from_status: rule.from_status,
            to_status: rule.to_status,
            enabled: nextEnabled,
            prompt: rule.prompt,
            auto_collect_after: rule.auto_collect_after,
            skip_manual_action: rule.skip_manual_action,
          }),
        },
      );
      setStatusHookRules(res.rules || []);
      if (selectedHookId === rule.id && !creatingCustomHook) {
        setHookDraftEnabled(nextEnabled);
      }
      notify('success', `${nextEnabled ? '已启用' : '已关闭'}规则「${rule.name}」`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveHookDraft = async () => {
    if (!hookDraftPrompt.trim()) {
      notify('error', '请填写状态切换后自动发送给主 Agent 的提示词');
      return;
    }
    setSavingHookRule(true);
    try {
      const res = await apiFetch<{ rule: StatusHookRuleRecord; rules: StatusHookRuleRecord[] }>(
        '/api/sessions/status-hooks',
        {
          method: 'POST',
          body: JSON.stringify({
            id: creatingCustomHook ? undefined : selectedHookId,
            name: hookDraftName.trim() || `${statusLabels[hookDraftFrom] || hookDraftFrom} → ${statusLabels[hookDraftTo] || hookDraftTo}`,
            from_status: hookDraftFrom,
            to_status: hookDraftTo,
            enabled: hookDraftEnabled,
            prompt: hookDraftPrompt.trim(),
            auto_collect_after: hookDraftAutoCollect,
            skip_manual_action: hookDraftSkipManual,
          }),
        },
      );
      setStatusHookRules(res.rules || []);
      selectHookIntoDraft(res.rule);
      notify('success', `已保存规则「${res.rule.name}」`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingHookRule(false);
    }
  };

  const handleDeleteCustomHook = async (id: string) => {
    try {
      const res = await apiFetch<{ rules: StatusHookRuleRecord[] }>(
        `/api/sessions/status-hooks/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
      );
      const list = res.rules || [];
      setStatusHookRules(list);
      if (list.length > 0) selectHookIntoDraft(list[0]);
      notify('success', '已删除自定义状态触发规则');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveHookPromptAsTemplate = async () => {
    if (!hookDraftPrompt.trim()) {
      notify('error', '当前提示词为空');
      return;
    }
    const tplName = (hookDraftName.trim() || '状态自动指令模板').slice(0, 40);
    try {
      const res = await apiFetch<{ templates: BroadcastTemplateRecord[] }>(
        '/api/sessions/broadcast-templates',
        {
          method: 'POST',
          body: JSON.stringify({
            name: tplName,
            content: hookDraftPrompt.trim(),
            is_default: false,
          }),
        },
      );
      setBroadcastTemplates(res.templates || []);
      notify('success', `已将当前提示词保存至模板库「${tplName}」`);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearHookLogs = async () => {
    try {
      await apiFetch('/api/sessions/status-hooks-logs', { method: 'DELETE' });
      setStatusHookLogs([]);
      notify('success', '已清空自动触发历史记录');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const nodePicker = (
    <select aria-label="节点筛选" value={nodeFilter} onChange={(e) => setNodeFilter(e.target.value)}
      className={`${SELECT_CLS} min-w-0 h-8 px-1.5 text-xs`}>
      <option value="">全部节点</option>
      {nodes.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
    </select>
  );
  const searchInput = (
    <div className="relative min-w-0 flex-1">
      <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
      <input type="search" aria-label="搜索任务名、节点或关键词" value={search}
        onChange={(e) => setSearch(e.target.value)} placeholder="搜索任务名、节点或关键词"
        className={`${INPUT_CLS} h-8 pl-8 text-xs`} />
    </div>
  );

  return (
    <div className="space-y-4">
      {/* Top Header & Global Cluster Actions */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-ink">Agent 会话</h2>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs shrink-0">
          <button
            type="button"
            onClick={() => void openStatusHooksModal()}
            className={`px-3.5 py-2 flex items-center gap-1.5 ${
              enabledStatusHooksCount > 0 ? BTN_ACCENT : BTN_SECONDARY
            }`}
            title="配置任务状态变更（如 运行中 → 已完成）时自动下发给主 Agent 的提示词规则"
          >
            <Zap className="w-3.5 h-3.5" />
            <span>状态自动指令</span>
            {enabledStatusHooksCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full text-[10px] font-mono bg-emerald-500/20 text-emerald-700 dark:text-emerald-300">
                {enabledStatusHooksCount}
              </span>
            )}
          </button>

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
            onClick={openBroadcastModal}
            className={`px-3.5 py-2 flex items-center gap-1.5 ${BTN_ACCENT}`}
          >
            <Megaphone className="w-3.5 h-3.5" /> 群发信息
          </button>
        </div>
      </div>

      {/* Shared views */}
      <div className="bg-surface border border-line rounded-xl p-2.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          {[
            { id: 'chat' as HubTab, label: '单任务工作台 & 群发', count: sessionsIndex.length },
            { id: 'highlights' as HubTab, label: '全集群战果汇总', count: intel?.highlights.length },
            { id: 'credentials' as HubTab, label: '全集群凭据池', count: intel ? queryFilteredCredentials.length : undefined },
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

        {tab === 'chat' ? (
          <div className="flex items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => toggleWideFocus()}
              className={`px-3 py-1.5 inline-flex items-center gap-1.5 ${
                wideFocus ? BTN_ACCENT : BTN_SECONDARY
              }`}
              title={wideFocus ? '展开左侧机器任务栏' : '收起左侧栏，单独放大右侧会话界面'}
            >
              {wideFocus ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
              <span>{wideFocus ? '显示机器任务栏' : '宽屏放大会话'}</span>
            </button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div className="w-40">{nodePicker}</div>
            {tab !== 'archive' && <div className="w-56">{searchInput}</div>}
          </div>
        )}
      </div>

      {/* Tab 1 (Default): Machine Accordion Sidebar + Wide Right Conversation Pane */}
      {tab === 'chat' && (
        <div className="bg-surface border border-line rounded-xl overflow-hidden flex flex-col md:flex-row md:h-[calc(100vh-190px)] md:min-h-[560px]">
          {/* Left Pane: Collapsible Machine Dropdowns (Default Collapsed) */}
          {!wideFocus && (
          <div className="w-full md:w-[276px] xl:w-[296px] shrink-0 border-b md:border-b-0 md:border-r border-line flex flex-col min-h-0">
            <div className="p-2.5 border-b border-line bg-subtle/40 space-y-2 shrink-0 text-xs">
              <div className="grid grid-cols-3 gap-1">
                {nodePicker}
                <select aria-label="状态筛选" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}
                  className={`${SELECT_CLS} min-w-0 h-8 px-1 text-xs`}>
                  <option value="">全部状态</option>
                  {(
                    [
                      { value: 'running', label: '运行中' },
                      { value: 'done', label: '已完成' },
                      { value: 'paused', label: '已暂停' },
                      { value: 'stopped', label: '已停止' },
                      { value: 'failed', label: '失败 / 超时' },
                      { value: 'queued', label: '排队中' },
                    ] as const
                  ).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <select aria-label="任务排序" value={sort === 'node' ? 'created-desc' : sort} onChange={(e) => setSort(e.target.value)}
                  className={`${SELECT_CLS} min-w-0 h-8 px-1 text-xs`}>
                  <option value="created-desc">创建时间 ↓</option>
                  <option value="created-asc">创建时间 ↑</option>
                  <option value="runtime-desc">运行时长 ↓</option>
                  <option value="runtime-asc">运行时长 ↑</option>
                </select>
              </div>
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex-1 min-w-0">{searchInput}</div>
              </div>
              <div className="flex items-center justify-between gap-1 text-[10px]">
                <span className="text-ink-muted shrink-0">机器排位：</span>
                <div className="inline-flex items-center rounded-md bg-surface border border-line p-0.5">
                  {(
                    [
                      { id: 'running-first', label: '运行优先' },
                      { id: 'idle-first', label: '空闲优先' },
                      { id: 'custom', label: '拖拽' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => updateMachineSortMode(m.id)}
                      className={`px-1.5 py-0.5 rounded transition-colors ${
                        machineSortMode === m.id
                          ? 'bg-primary text-primary-ink font-medium'
                          : 'text-ink-secondary hover:text-ink'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px]">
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
                  <span>全选群发 ({filteredSessions.length})</span>
                </label>

                {!nodeFilter && groupedByNode.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const allOpen = groupedByNode.every((g) => expandedMachines[g.nodeId]);
                      if (allOpen) {
                        setExpandedMachines({});
                      } else {
                        const next: Record<string, boolean> = {};
                        for (const g of groupedByNode) next[g.nodeId] = true;
                        setExpandedMachines(next);
                      }
                    }}
                    className="text-brand-fg hover:underline shrink-0"
                  >
                    {groupedByNode.every((g) => expandedMachines[g.nodeId]) ? '全部收起' : '展开全部'}
                  </button>
                )}
              </div>

              {broadcastMode && (
                <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1 border-t border-line/70">
                  <span className="text-[11px] font-medium text-brand-fg">
                    已勾选 {checkedList.length} 个任务
                  </span>
                  <div className="flex items-center gap-1.5">
                    <label
                      className="inline-flex items-center gap-1 text-[11px] text-ink-muted cursor-pointer"
                      title="归档含 Workers"
                    >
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

            <div className="flex-1 overflow-y-auto divide-y divide-line max-h-80 md:max-h-none">
              {groupedByNode.length === 0 ? (
                <div className="py-14 px-4 text-center text-xs text-ink-muted space-y-2">
                  <div>{sessionsIndex.length ? '没有符合筛选条件的任务' : '暂无任务会话记录'}</div>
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
                groupedByNode.map((group) => {
                  const hasItems = group.items.length > 0;
                  const allNodeChecked =
                    hasItems &&
                    group.items.every((s) => Boolean(checkedTargets[`${s.node_id}:${s.task_id}`]));
                  const forceOpen = Boolean(nodeFilter) || Boolean(search.trim());
                  const isOpen = forceOpen || Boolean(expandedMachines[group.nodeId]);
                  const grpRunning = group.items.filter(
                    (s) => canonicalTaskStatus(s.task_status) === 'running',
                  ).length;
                  const grpAlert = group.items.filter((s) => hasTaskAttention(s)).length;
                  const containsActive = group.items.some(
                    (s) => activeTask?.nodeId === s.node_id && activeTask?.taskId === s.task_id,
                  );
                  const isDraggingRow = draggingNodeId === group.nodeId;
                  const isDragOverRow = dragOverNodeId === group.nodeId && draggingNodeId !== group.nodeId;

                  return (
                    <div key={group.nodeId}>
                      <div
                        role="button"
                        tabIndex={0}
                        draggable
                        onDragStart={(e) => {
                          setDraggingNodeId(group.nodeId);
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', group.nodeId);
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'move';
                          if (dragOverNodeId !== group.nodeId) setDragOverNodeId(group.nodeId);
                        }}
                        onDragLeave={() => {
                          if (dragOverNodeId === group.nodeId) setDragOverNodeId(null);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const fromData = e.dataTransfer.getData('text/plain');
                          handleDropMachineCard(group.nodeId, fromData || undefined);
                        }}
                        onDragEnd={() => {
                          setDraggingNodeId(null);
                          setDragOverNodeId(null);
                        }}
                        onClick={() => {
                          if (forceOpen) return;
                          setExpandedMachines((prev) => ({
                            ...prev,
                            [group.nodeId]: !prev[group.nodeId],
                          }));
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            if (!forceOpen) {
                              setExpandedMachines((prev) => ({
                                ...prev,
                                [group.nodeId]: !prev[group.nodeId],
                              }));
                            }
                          }
                        }}
                        className={`px-2 py-2 flex items-center justify-between gap-1.5 text-xs cursor-pointer select-none transition-colors ${
                          isDragOverRow
                            ? 'bg-brand-soft/40 border-y border-dashed border-brand'
                            : containsActive && !isOpen
                              ? 'bg-brand-soft/45 hover:bg-brand-soft/60'
                              : 'bg-subtle/50 hover:bg-subtle'
                        } ${isDraggingRow ? 'opacity-50' : ''}`}
                      >
                        <div className="flex items-center gap-1 min-w-0">
                          <GripVertical className="w-3 h-3 text-ink-muted/60 shrink-0 cursor-grab active:cursor-grabbing" />
                          <input
                            type="checkbox"
                            disabled={!hasItems}
                            checked={allNodeChecked}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setCheckedTargets((prev) => {
                                const next = { ...prev };
                                for (const s of group.items) {
                                  const k = `${s.node_id}:${s.task_id}`;
                                  if (checked) {
                                    next[k] = {
                                      nodeId: s.node_id,
                                      taskId: s.task_id,
                                      label: `${s.node_name} #${s.task_id}`,
                                    };
                                  } else {
                                    delete next[k];
                                  }
                                }
                                return next;
                              });
                            }}
                            className="shrink-0 cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                            title={hasItems ? `全选 ${group.nodeName} 下的任务` : `${group.nodeName} 暂无任务`}
                          />
                          {isOpen ? (
                            <ChevronDown className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                          )}
                          <span className="font-semibold text-ink truncate" title={group.nodeName}>
                            {group.nodeName}
                          </span>
                        </div>

                        <div className="flex items-center gap-1 shrink-0 text-[10px] tabular-nums">
                          {!group.online ? (
                            <span className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-600 dark:text-rose-300 font-medium">
                              离线
                            </span>
                          ) : grpRunning > 0 ? (
                            <span className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-600 dark:text-sky-300 font-medium">
                              运行 {grpRunning}
                            </span>
                          ) : !hasItems ? (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-medium">
                              空闲
                            </span>
                          ) : null}
                          {grpAlert > 0 && (
                            <span
                              className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium inline-flex items-center gap-0.5"
                              title="该机器下存在待拍板、失败或无落地成果/验收异常任务"
                            >
                              <AlertTriangle className="w-2.5 h-2.5" /> {grpAlert}
                            </span>
                          )}
                          <span className="px-1.5 py-0.5 rounded bg-surface border border-line font-mono text-ink-muted">
                            {group.items.length}
                          </span>
                        </div>
                      </div>

                      {isOpen && (
                        <div className="divide-y divide-line/60 border-t border-line/60 bg-surface">
                          {!hasItems ? (
                            <div className="pl-6 pr-2.5 py-2.5 flex items-center justify-between gap-2 text-[11px] text-ink-muted">
                              <span>暂无历史任务 · 空闲待命</span>
                              {group.online && onQuickCreateTask && (
                                <button
                                  type="button"
                                  onClick={() => onQuickCreateTask()}
                                  className={`px-2 py-0.5 text-[11px] inline-flex items-center gap-0.5 shrink-0 ${BTN_SECONDARY}`}
                                >
                                  <Plus className="w-3 h-3" /> 新建任务
                                </button>
                              )}
                            </div>
                          ) : (
                          group.items.map((s) => {
                            const key = `${s.node_id}:${s.task_id}`;
                            const isActive =
                              activeTask?.nodeId === s.node_id && activeTask?.taskId === s.task_id;
                            const isChecked = Boolean(checkedTargets[key]);
                            const hasDraft = Boolean((draftTextByTask[key] || '').trim());
                            const flagged = hasTaskAttention(s);
                            return (
                              <div
                                key={key}
                                onClick={() =>
                                  !isActive &&
                                  setActiveTask({
                                    nodeId: s.node_id,
                                    taskId: s.task_id,
                                    taskName: s.task_name,
                                  })
                                }
                                title={`机器: ${s.node_name} · 任务 #${s.task_id} · 入 ${fmtTokens(s.input_tokens)} / 缓 ${fmtTokens(s.cache_read_tokens)} / 出 ${fmtTokens(s.output_tokens)} · W ${s.active_worker_count}/${s.worker_count}`}
                                className={`pl-5 pr-2.5 py-2.5 cursor-pointer transition-colors flex items-start gap-2 text-xs ${
                                  isActive
                                    ? 'bg-brand-soft/60 border-l-2 border-l-brand'
                                    : 'hover:bg-subtle/60 border-l-2 border-l-transparent'
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  aria-label={`选择 ${s.node_name} · ${s.task_name} #${s.task_id}`}
                                  className="mt-0.5 shrink-0 cursor-pointer"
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
                                    <div className="flex items-center gap-1 min-w-0">
                                      <span className="truncate font-semibold text-ink">
                                        {s.task_name || '未命名任务'}
                                      </span>
                                      {hasDraft && (
                                        <span className="px-1 rounded bg-amber-500/15 text-amber-600 dark:text-amber-300 text-[10px] shrink-0">
                                          草稿
                                        </span>
                                      )}
                                      {flagged && (
                                        <span className="px-1 rounded bg-rose-500/15 text-rose-600 dark:text-rose-300 text-[10px] shrink-0">
                                          {s.needs_human_decision ? '待拍板' : '需关注'}
                                        </span>
                                      )}
                                    </div>
                                    <StatusBadge status={s.task_status || 'unknown'} label={statusLabels[s.task_status]} />
                                  </div>
                                  <div className="flex items-center justify-between gap-1.5 text-[11px] text-ink-secondary tabular-nums">
                                    <span className="truncate font-mono text-brand-fg/85 max-w-[110px]">
                                      {s.node_name}
                                    </span>
                                    <span className="shrink-0 text-ink-muted">
                                      {formatTaskCreatedAt(s.task_created_at)} · {formatTaskRuntime(taskRuntimeSeconds(s, now))}
                                    </span>
                                  </div>
                                  {s.last_activity_summary && (
                                    <div
                                      className={`text-[11px] truncate ${
                                        flagged ? 'text-amber-700 dark:text-amber-300 font-medium' : 'text-ink-muted'
                                      }`}
                                    >
                                      {s.last_activity_summary}
                                    </div>
                                  )}
                                </div>
                              </div>
                            );
                          })
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
          )}

          {/* Right Pane: Strictly Isolated Single-Task Workspace (Expanded Ratio + Standalone Zoom) */}
          <div className="flex-1 flex flex-col min-w-0 min-h-0 max-md:h-[78vh] bg-canvas/30">
            {!activeTask ? (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center text-xs text-ink-muted space-y-2">
                <MessageSquare className="w-8 h-8 opacity-40" />
                <div>从左侧展开机器下拉栏选择任务查看其 Agent 会话、LLM 调用记录与专属模型配置</div>
                {wideFocus && (
                  <button
                    type="button"
                    onClick={() => toggleWideFocus(false)}
                    className={`mt-2 px-3 py-1.5 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  >
                    <Minimize2 className="w-3.5 h-3.5" /> 显示左侧机器任务栏
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="px-3 py-2 border-b border-line bg-surface space-y-2 shrink-0 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => toggleWideFocus()}
                      className={`px-2 py-1 inline-flex items-center gap-1 ${
                        wideFocus ? BTN_ACCENT : BTN_SECONDARY
                      }`}
                      title={wideFocus ? '显示左侧机器下拉任务栏' : '收起左侧栏以单独放大右侧会话界面'}
                    >
                      {wideFocus ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
                      <span className="hidden sm:inline">{wideFocus ? '显示侧栏' : '宽屏放大'}</span>
                    </button>
                    <span className="px-2 py-0.5 rounded bg-brand-soft/60 text-brand-fg font-mono font-medium truncate max-w-40" title={activeNodeName}>
                      {activeNodeName}
                    </span>
                    <strong className="min-w-20 flex-1 truncate text-ink"
                      title={`${activeIndex?.task_name || activeTask.taskName || '未命名任务'} · #${activeTask.taskId}`}>
                      {activeIndex?.task_name || activeTask.taskName || '未命名任务'}
                    </strong>
                    {activeIndex && (
                      <>
                        <StatusBadge status={activeIndex.task_status} label={statusLabels[activeIndex.task_status]} />
                        <span className="text-ink-muted tabular-nums" title="创建时间">{formatTaskCreatedAt(activeIndex.task_created_at)}</span>
                        <span className="text-ink-muted tabular-nums" title="运行时长">{formatTaskRuntime(taskRuntimeSeconds(activeIndex, now))}</span>
                      </>
                    )}
                    <button type="button" onClick={() => {
                      setTaskViewTab('llm_config');
                      void loadTaskLlm(activeTask.nodeId, activeTask.taskId);
                    }} className="inline-flex items-center gap-1 max-w-40 px-2 py-1 rounded-full bg-subtle border border-line text-ink-secondary hover:border-brand"
                      title={`管理任务模型 ${activeModelSummary}`}>
                      <Cpu className="w-3 h-3 shrink-0" /><span className="truncate">{activeModelSummary || '任务模型'}</span>
                    </button>
                    {activeIndex?.task_status === 'running' && (
                      <button type="button" disabled={Boolean(pendingAction)}
                        onClick={() => void changeTaskState('pause')} className={`px-2 py-1 ${BTN_SECONDARY}`}>
                        {pendingAction === 'pause' ? '暂停中…' : '暂停'}
                      </button>
                    )}
                    {activeIndex?.task_status === 'paused' && (
                      <button type="button" disabled={Boolean(pendingAction)}
                        onClick={() => void changeTaskState('resume')} className={`px-2 py-1 ${BTN_SECONDARY}`}>
                        {pendingAction === 'resume' ? '恢复中…' : '继续'}
                      </button>
                    )}
                    {activeIndex && ['running', 'paused', 'queued', 'pending'].includes(activeIndex.task_status) && (
                      <button type="button" disabled={Boolean(pendingAction)} onClick={() => setConfirmStop(true)}
                        className={`px-2 py-1 text-rose-600 dark:text-rose-400 ${BTN_SECONDARY}`}>停止</button>
                    )}
                    <button type="button" onClick={() => jumpNativeTaskPanel(activeTask.nodeId, activeTask.taskId)}
                      className={`px-2 py-1 inline-flex items-center gap-1 ${BTN_PRIMARY}`}>
                      <ExternalLink className="w-3.5 h-3.5" /> 进入子面板
                    </button>
                    <details className="relative" onBlur={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false;
                    }}>
                      <summary aria-label="更多任务操作" className={`cursor-pointer list-none px-2 py-1 ${BTN_SECONDARY}`}>更多 ▾</summary>
                      <div className="absolute z-10 right-0 mt-1 w-36 rounded-lg border border-line bg-surface shadow-lg p-1 text-ink"
                        onClick={(e) => e.currentTarget.closest('details')?.removeAttribute('open')}>
                        <button type="button" className="block w-full text-left px-3 py-2 hover:bg-subtle"
                          onClick={() => setTaskViewTab('llm_records')}>模型调用记录</button>
                        <button type="button" className="block w-full text-left px-3 py-2 hover:bg-subtle"
                          onClick={() => setTaskViewTab('task_intel')}>任务战果</button>
                        <a className="block px-3 py-2 hover:bg-subtle"
                          href={withTokenQuery(`/api/sessions/archive/export?node_id=${encodeURIComponent(activeTask.nodeId)}&task_id=${encodeURIComponent(activeTask.taskId)}&format=md`)}>
                          导出 Markdown
                        </a>
                      </div>
                    </details>
                  </div>

                  {/* Agent Chat Sub-Channel Switcher (Main segments, Planner, System Audit, Workers) */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(mainSegments.length > 0 ? mainSegments : [{ seq: currentMainSeg, created_at: '' }]).map(
                        (seg) => {
                          const active = activeSession.kind === 'main' && seg.seq === effectiveMainSeg;
                          return (
                            <button
                              key={seg.seq}
                              type="button"
                              onClick={() => setActiveSession({ kind: 'main', seg: seg.seq })}
                              className={`px-2.5 py-1 rounded-md border transition-colors whitespace-nowrap ${
                                active
                                  ? 'bg-brand text-white border-brand'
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
                        disabled={dirLoading || Boolean(dirError)}
                        className={`px-2 py-1 text-xs inline-flex items-center gap-1 whitespace-nowrap ${BTN_SECONDARY}`}
                      >
                        <Plus className="w-3 h-3" /> 新段
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveSession({ kind: 'plan' })}
                        className={`px-2.5 py-1 rounded-md border whitespace-nowrap ${
                          activeSession.kind === 'plan'
                            ? 'bg-brand text-white border-brand'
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
                            ? 'bg-brand text-white border-brand'
                            : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                        }`}
                      >
                        系统审计
                      </button>
                      {intents.length > 0 && (
                        <div className="w-48 shrink-0">
                          <select
                            value={activeSession.kind === 'intent' ? activeSession.intentId : ''}
                            onChange={(e) => {
                              const iid = e.target.value;
                              if (!iid) {
                                setActiveSession({ kind: 'main', seg: currentMainSeg });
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
                      <div className="ml-auto flex items-center gap-1.5">
                        {hasMore && (
                          <button type="button" disabled={histLoading} onClick={() => void loadHistory(earliestCursor, true)}
                            className="text-brand-fg hover:underline">更早历史</button>
                        )}
                        <select aria-label="会话来源" value={dataSource}
                          onChange={(e) => setDataSource(e.target.value as 'auto' | 'archive')}
                          className={`${SELECT_CLS} h-7 w-auto text-xs px-2`}>
                          <option value="auto">直连优先</option>
                          <option value="archive">本地归档</option>
                        </select>
                        <button type="button" disabled={histSource === 'archive'}
                          onClick={() => setLiveStreamEnabled((v) => !v)}
                          className={`px-2 py-1 ${BTN_SECONDARY}`} title="切换会话实时更新">
                          {histSource === 'archive' ? '只读' : liveStreamEnabled ? '● 实时' : '更新已暂停'}
                        </button>
                      </div>
                    </div>
                </div>

                {/* Keep the conversation mounted while inspecting task details. */}
                  <>
                    <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3 min-h-0">
                      {histLoading && visibleActivities.length === 0 ? (
                        <div className="py-14 text-center text-xs text-ink-muted">正在加载任务会话记录...</div>
                      ) : visibleActivities.length === 0 ? (
                        <div className="py-14 text-center text-xs text-ink-muted border border-dashed border-line rounded-xl bg-surface/50">
                          当前任务通道暂无活动记录。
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
                                {act.worker && <span className="font-mono text-ink-muted">{act.worker}</span>}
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

                    {/* Unified Composer (Broadcast uses isolated broadcastText; Single chat uses draftTextByTask[activeTaskKey]) */}
                    <div className="px-4 py-3 border-t border-line bg-surface space-y-2 shrink-0 text-xs">
                      {broadcastMode ? (
                        <>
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
                                onClick={openBroadcastModal}
                                className="text-brand-fg hover:underline font-medium"
                              >
                                管理群发模板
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

                          {broadcastTemplates.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {broadcastTemplates.map((tpl) => (
                                <button
                                  key={tpl.id}
                                  type="button"
                                  onClick={() => {
                                    applyBroadcastTemplate(tpl);
                                    composerRef.current?.focus();
                                  }}
                                  className={`px-2.5 py-0.5 rounded-full border text-[11px] transition-colors ${
                                    selectedBroadcastTplId === tpl.id
                                      ? 'bg-brand-soft border-brand/40 text-brand-fg font-medium'
                                      : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                                  }`}
                                  title={tpl.content}
                                >
                                  {tpl.name}
                                </button>
                              ))}
                            </div>
                          )}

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
                              value={broadcastText}
                              onChange={(e) => setBroadcastText(e.target.value)}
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
                              disabled={broadcastSending || uploadingChat || (!broadcastText.trim() && broadcastAttachments.length === 0)}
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
                                    onClick={() =>
                                      setDraftAttsByTask((prev) => ({
                                        ...prev,
                                        [activeTaskKey]: (prev[activeTaskKey] || []).filter((_, idx) => idx !== i),
                                      }))
                                    }
                                  >
                                    <X className="w-3 h-3" />
                                  </button>
                                </span>
                              ))}
                            </div>
                          )}
                          <div className="flex flex-wrap items-center gap-1.5">
                            {quickPhrases.map((phrase, idx) => (
                              <span
                                key={`${idx}-${phrase}`}
                                className="inline-flex items-center rounded-full bg-subtle border border-line text-[11px] text-ink-secondary hover:border-brand/50"
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    setActiveChatText(phrase);
                                    composerRef.current?.focus();
                                  }}
                                  className="px-2.5 py-0.5 max-w-[240px] truncate hover:text-ink"
                                  title={phrase}
                                >
                                  {phrase}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => saveQuickPhrases(quickPhrases.filter((_, i) => i !== idx))}
                                  className="pr-2 pl-0.5 text-ink-muted hover:text-rose-500"
                                  title="删除快捷短语"
                                >
                                  ×
                                </button>
                              </span>
                            ))}
                            {addingPhrase ? (
                              <div className="inline-flex items-center gap-1">
                                <input
                                  value={newPhraseInput}
                                  onChange={(e) => setNewPhraseInput(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' && newPhraseInput.trim()) {
                                      e.preventDefault();
                                      saveQuickPhrases([...quickPhrases, newPhraseInput.trim()]);
                                      setNewPhraseInput('');
                                      setAddingPhrase(false);
                                    } else if (e.key === 'Escape') {
                                      setAddingPhrase(false);
                                    }
                                  }}
                                  placeholder="输入新短语回车保存..."
                                  className={`${INPUT_CLS} h-6 text-[11px] w-48 px-2`}
                                />
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (newPhraseInput.trim()) {
                                      saveQuickPhrases([...quickPhrases, newPhraseInput.trim()]);
                                      setNewPhraseInput('');
                                    }
                                    setAddingPhrase(false);
                                  }}
                                  className={`px-2 h-6 text-[11px] ${BTN_SECONDARY}`}
                                >
                                  保存
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setAddingPhrase(true)}
                                className="px-2 py-0.5 rounded-full border border-dashed border-line text-[11px] text-ink-muted hover:text-ink hover:border-line-strong inline-flex items-center gap-1"
                              >
                                <Plus className="w-3 h-3" /> 快捷短语
                              </button>
                            )}
                          </div>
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
                              onChange={(e) => setActiveChatText(e.target.value)}
                              onKeyDown={(e) => {
                                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleSendSingleChat();
                                }
                              }}
                              placeholder={`给 ${activeNodeName} · #${activeTask.taskId}（段 #${effectiveMainSeg}）主 Agent 发消息（草稿仅属本任务）...`}
                              className={`${TEXTAREA_CLS} text-xs resize-none min-h-[38px]`}
                            />
                            {chatRunning && (
                              <button
                                type="button"
                                onClick={() => void handleStopChat()}
                                className="h-9 px-3 rounded-lg border border-rose-500/40 bg-rose-500/10 text-rose-500 text-xs flex items-center gap-1 whitespace-nowrap"
                              >
                              <Square className="w-3.5 h-3.5" /> 停止回复
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={!historyView || sendingChat || uploadingChat || (!chatText.trim() && chatAttachments.length === 0)}
                              onClick={() => void handleSendSingleChat()}
                              className={`h-9 px-4 text-xs flex items-center gap-1.5 whitespace-nowrap ${BTN_PRIMARY}`}
                            >
                              <Send className="w-3.5 h-3.5" /> 发送
                            </button>
                          </div>
                        </>
                      ) : (
                        <div className="flex flex-wrap items-center justify-between gap-2 py-1 text-xs text-ink-muted">
                          <span>当前正在查看只读历史 / 子通道视图（左侧勾选复选框可随时开启多任务群发）</span>
                          <button
                            type="button"
                            onClick={() => {
                              setDataSource('auto');
                              setActiveSession({ kind: 'main', seg: currentMainSeg });
                            }}
                            className={`px-3 py-1.5 ${BTN_PRIMARY}`}
                          >
                            切回主 Agent 实时对话
                          </button>
                        </div>
                      )}
                    </div>
                  </>
                <Modal open={taskViewTab !== 'chat'} onClose={() => setTaskViewTab('chat')} maxWidth="max-w-5xl"
                  title={taskViewTab === 'llm_config' ? '任务模型' : taskViewTab === 'llm_records' ? '模型调用记录' : '任务战果'}
                  subtitle={`${activeNodeName} · ${activeIndex?.task_name || activeTask.taskName || '未命名任务'}`}>
                {taskViewTab === 'llm_records' && (
                  <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          value={llmRecSessionFilter}
                          onChange={(e) => {
                            const val = e.target.value;
                            setLlmRecSessionFilter(val);
                            setLlmRecPage(0);
                          }}
                          className={`${SELECT_CLS} h-8 text-xs w-40`}
                        >
                          <option value="">全部 Agent 通道</option>
                          <option value="main">仅主 Agent (main)</option>
                          <option value="planner">仅 Planner</option>
                          <option value="work#">仅 Workers (work#)</option>
                        </select>
                        <input
                          value={llmRecModelFilter}
                          onChange={(e) => {
                            setLlmRecModelFilter(e.target.value);
                            setLlmRecPage(0);
                          }}
                          placeholder="按完整模型名过滤..."
                          className={`${INPUT_CLS} h-8 w-52 font-mono text-xs`}
                        />
                        <button
                          type="button"
                          onClick={() => void loadLlmRecords(activeTask.nodeId, activeTask.taskId)}
                          className={`px-3 h-8 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${llmRecLoading ? 'animate-spin' : ''}`} /> 查询
                        </button>
                      </div>

                      <div className="flex items-center gap-2">
                        <span className="font-mono text-ink-muted">共 {llmRecordsTotal} 条（仅限 #{activeTask.taskId}）</span>
                        <button
                          type="button"
                          disabled={llmRecordsTotal === 0}
                          onClick={() => setClearLlmRecConfirmOpen(true)}
                          className={`px-2.5 h-8 inline-flex items-center gap-1 text-rose-500 ${BTN_SECONDARY}`}
                        >
                          <Trash2 className="w-3.5 h-3.5" /> 清空本任务记录
                        </button>
                      </div>
                    </div>

                    {llmRecError ? (
                      <div className="p-4 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-500">
                        {llmRecError}
                      </div>
                    ) : llmRecLoading && llmRecords.length === 0 ? (
                      <div className="py-12 text-center text-ink-muted">正在加载任务 #{activeTask.taskId} 的 LLM 请求记录...</div>
                    ) : llmRecords.length === 0 ? (
                      <div className="py-12 text-center text-ink-muted border border-dashed border-line rounded-xl bg-surface/50">
                        任务 #{activeTask.taskId} 暂无匹配的 LLM 调用记录。
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {llmRecords.map((rec) => {
                          const exp = expandedLlmRecords[rec.id];
                          return (
                            <div key={rec.id} className="bg-surface border border-line rounded-xl overflow-hidden">
                              <button
                                type="button"
                                onClick={() => void toggleLlmRecordDetail(rec)}
                                className="w-full px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-left hover:bg-subtle/50"
                              >
                                <div className="flex flex-wrap items-center gap-2 min-w-0">
                                  {exp?.open ? (
                                    <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                                  ) : (
                                    <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                                  )}
                                  <span className="font-mono text-ink-muted">#{rec.id}</span>
                                  <span className="px-1.5 py-0.5 rounded bg-subtle border border-line font-mono text-ink">
                                    {rec.worker || rec.session_id || 'main'}
                                  </span>
                                  <span className="font-mono font-medium text-brand-fg">
                                    {rec.profile_name ? `${rec.profile_name} · ` : ''}
                                    {rec.model}
                                  </span>
                                  <StatusBadge
                                    status={rec.status === 'ok' || rec.status === 'success' ? 'success' : 'error'}
                                    label={rec.status || 'ok'}
                                  />
                                </div>
                                <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-ink-muted tabular-nums">
                                  <span>{rec.latency_ms}ms</span>
                                  <span>
                                    in {fmtTokens(rec.input_tokens)} / cache {fmtTokens(rec.cache_read)} / out{' '}
                                    {fmtTokens(rec.output_tokens)}
                                  </span>
                                  <span>{rec.ts ? new Date(rec.ts).toLocaleString() : ''}</span>
                                </div>
                              </button>

                              {exp?.open && (
                                <div className="border-t border-line p-3.5 space-y-3 bg-canvas/50">
                                  {exp.loading ? (
                                    <div className="text-ink-muted">正在加载请求/响应全文...</div>
                                  ) : exp.error ? (
                                    <div className="text-rose-500">{exp.error}</div>
                                  ) : exp.detail ? (
                                    <>
                                      {exp.detail.error && (
                                        <div className="p-2.5 rounded bg-rose-500/10 border border-rose-500/30 text-rose-500 font-mono">
                                          {exp.detail.error}
                                        </div>
                                      )}
                                      {[
                                        ['原始请求', exp.detail.raw_request],
                                        ['原始响应', exp.detail.raw_response],
                                        ['请求正文', exp.detail.request_body],
                                        ['响应正文', exp.detail.response_body],
                                      ].map(([label, body]) => body && (
                                        <div key={label}>
                                          <div className="flex items-center justify-between mb-1">
                                            <span className="font-semibold text-ink-secondary">{label}</span>
                                            <CopyButton text={body} label="复制" />
                                          </div>
                                          <pre className="bg-terminal border border-line rounded-lg p-3 text-[11px] font-mono text-emerald-300 max-h-64 overflow-y-auto whitespace-pre-wrap break-all">
                                            {prettyMaybeJson(body)}
                                          </pre>
                                        </div>
                                      ))}
                                      {!exp.detail.raw_request && !exp.detail.raw_response && !exp.detail.request_body && !exp.detail.response_body && (
                                        <div className="text-ink-muted">该条记录未留存请求/响应正文。</div>
                                      )}
                                    </>
                                  ) : null}
                                </div>
                              )}
                            </div>
                          );
                        })}

                        {llmRecordsTotal > 30 && (
                          <div className="flex items-center justify-between pt-2">
                            <span className="text-ink-muted">
                              第 {llmRecPage + 1} / {Math.ceil(llmRecordsTotal / 30)} 页
                            </span>
                            <div className="flex gap-2">
                              <button
                                type="button"
                                disabled={llmRecPage <= 0}
                                onClick={() => {
                                  const next = Math.max(0, llmRecPage - 1);
                                  setLlmRecPage(next);
                                }}
                                className={`px-3 py-1 ${BTN_SECONDARY}`}
                              >
                                上一页
                              </button>
                              <button
                                type="button"
                                disabled={(llmRecPage + 1) * 30 >= llmRecordsTotal}
                                onClick={() => {
                                  const next = llmRecPage + 1;
                                  setLlmRecPage(next);
                                }}
                                className={`px-3 py-1 ${BTN_SECONDARY}`}
                              >
                                下一页
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {taskViewTab === 'llm_config' && (
                  <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-sm text-ink">
                        任务 #{activeTask.taskId} 专属模型链与 Token 统计（仅作用于当前任务）
                      </span>
                      <button
                        type="button"
                        onClick={() => void loadTaskLlm(activeTask.nodeId, activeTask.taskId)}
                        className={`px-3 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${taskLlmLoading ? 'animate-spin' : ''}`} /> 刷新状态
                      </button>
                    </div>

                    {taskLlmError ? (
                      <div className="p-4 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-500">
                        {taskLlmError}
                      </div>
                    ) : !taskLlm ? (
                      <div className="py-10 text-center text-ink-muted">正在加载任务 LLM 配置...</div>
                    ) : (
                      <>
                        {/* Current Status Card */}
                        <div className="bg-surface border border-line rounded-xl p-4 space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-ink-muted">当前生效：</span>
                              <span className="font-mono font-semibold text-brand-fg">{activeModelSummary}</span>
                              {taskLlm.llm_failover_state && (
                                <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-600 dark:text-amber-300 font-mono">
                                  Failover: {taskLlm.llm_failover_state}
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              disabled={savingTaskLlm || editProfileIds.length === 0}
                              onClick={() => void handleSaveTaskLlm({ resetDefault: true })}
                              className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                            >
                              <RotateCcw className="w-3 h-3" /> 恢复节点默认池
                            </button>
                          </div>
                          {taskLlm.llm_failover_reason && (
                            <div className="text-amber-600 dark:text-amber-400 font-mono text-[11px]">
                              {taskLlm.llm_failover_reason}
                            </div>
                          )}

                          {/* Node-Local Profile Picker */}
                          <div className="space-y-2 pt-2 border-t border-line">
                            <div className="font-medium text-ink-secondary">
                              方式 A：直接从该节点已有的 LLM Profile 热切换（按点击顺序组成主/备链）：
                            </div>
                            {taskLlm.available_profiles.length === 0 ? (
                              <div className="text-ink-muted">该节点暂未配置远程 LLM Profile，请使用下方总控模板下发。</div>
                            ) : (
                              <div className="flex flex-wrap gap-2">
                                {taskLlm.available_profiles.map((p) => {
                                  const idx = editProfileIds.indexOf(p.id);
                                  const active = idx >= 0;
                                  const isCurrentActive = editActiveProfileId === p.id;
                                  return (
                                    <div key={p.id} className="inline-flex items-center rounded-lg border border-line bg-subtle/50 overflow-hidden">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setEditProfileIds((prev) => {
                                            const next = prev.includes(p.id)
                                              ? prev.filter((id) => id !== p.id)
                                              : [...prev, p.id];
                                            if (editActiveProfileId === p.id && !next.includes(p.id)) {
                                              setEditActiveProfileId(next[0] || 0);
                                            }
                                            return next;
                                          });
                                        }}
                                        className={`px-2.5 py-1.5 font-mono transition-colors ${
                                          active ? 'bg-primary text-primary-ink' : 'text-ink-secondary hover:text-ink'
                                        }`}
                                      >
                                        {active && <span className="mr-1 opacity-80">#{idx + 1}</span>}
                                        {p.name} ({p.model})
                                      </button>
                                      {active && (
                                        <button
                                          type="button"
                                          onClick={() => setEditActiveProfileId(p.id)}
                                          className={`px-2 py-1.5 border-l border-line text-[11px] ${
                                            isCurrentActive
                                              ? 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-300 font-semibold'
                                              : 'text-ink-muted hover:text-ink'
                                          }`}
                                          title="设为主生效模型"
                                        >
                                          {isCurrentActive ? '★ 主用' : '设为主用'}
                                        </button>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}

                            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                              <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={editRotate}
                                  onChange={(e) => setEditRotate(e.target.checked)}
                                />
                                允许该任务在主模型报错/限流时自动 Failover 轮转备选链
                              </label>
                              <button
                                type="button"
                                disabled={savingTaskLlm}
                                onClick={() => void handleSaveTaskLlm()}
                                className={`px-4 py-1.5 inline-flex items-center gap-1.5 ${BTN_PRIMARY}`}
                              >
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                {savingTaskLlm ? '应用中...' : `保存并热切换任务 #${activeTask.taskId}`}
                              </button>
                            </div>
                          </div>

                          {/* Optional Fleet Template Direct Push & Bind */}
                          {llmTemplates.length > 0 && (
                            <div className="space-y-2 pt-3 border-t border-line">
                              <div className="font-medium text-ink-secondary">
                                方式 B：从总控模型库勾选套模板并自动同步+绑定到本任务（节点缺啥自动补啥）：
                              </div>
                              <div className="flex flex-wrap gap-2">
                                {llmTemplates.map((lt) => {
                                  const idx = selectedFleetTplIds.indexOf(lt.id);
                                  const active = idx >= 0;
                                  return (
                                    <button
                                      key={lt.id}
                                      type="button"
                                      onClick={() =>
                                        setSelectedFleetTplIds((prev) =>
                                          prev.includes(lt.id) ? prev.filter((id) => id !== lt.id) : [...prev, lt.id],
                                        )
                                      }
                                      className={`px-2.5 py-1 rounded-lg border transition-colors ${
                                        active
                                          ? 'bg-brand text-white border-brand'
                                          : 'bg-subtle border-line text-ink-secondary hover:border-line-strong'
                                      }`}
                                    >
                                      {active && <span className="mr-1 font-mono opacity-80">#{idx + 1}</span>}
                                      {lt.name} ({lt.model})
                                    </button>
                                  );
                                })}
                              </div>
                              {selectedFleetTplIds.length > 0 && (
                                <div className="flex justify-end">
                                  <button
                                    type="button"
                                    disabled={savingTaskLlm}
                                    onClick={() => void handleSaveTaskLlm({ useFleetTemplates: true })}
                                    className={`px-4 py-1.5 inline-flex items-center gap-1.5 ${BTN_ACCENT}`}
                                  >
                                    同步并应用到任务 #{activeTask.taskId} ({selectedFleetTplIds.length})
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>

                        {/* Per-Task By-Model Token Ledger */}
                        <div className="bg-surface border border-line rounded-xl overflow-hidden">
                          <div className="px-4 py-2.5 border-b border-line bg-subtle/50 font-semibold text-ink">
                            任务 #{activeTask.taskId} 按模型独立消耗统计
                          </div>
                          {taskLlm.by_model.length === 0 ? (
                            <div className="p-6 text-center text-ink-muted">本任务暂无按模型计量数据。</div>
                          ) : (
                            <table className="w-full text-left border-collapse">
                              <thead className="bg-subtle text-ink-muted border-b border-line">
                                <tr>
                                  <th className="p-2.5">Model</th>
                                  <th className="p-2.5">调用次数</th>
                                  <th className="p-2.5">Input</th>
                                  <th className="p-2.5">Cache Read</th>
                                  <th className="p-2.5">Cache Write</th>
                                  <th className="p-2.5">Output</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-line font-mono tabular-nums">
                                {taskLlm.by_model.map((m) => (
                                  <tr key={m.model}>
                                    <td className="p-2.5 font-medium text-ink">{m.model}</td>
                                    <td className="p-2.5">{m.calls}</td>
                                    <td className="p-2.5">{m.input_tokens.toLocaleString()}</td>
                                    <td className="p-2.5">{m.cache_read_tokens.toLocaleString()}</td>
                                    <td className="p-2.5">{m.cache_write_tokens.toLocaleString()}</td>
                                    <td className="p-2.5">{m.output_tokens.toLocaleString()}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                )}

                {taskViewTab === 'task_intel' && (
                  <div className="flex-1 overflow-y-auto p-4 space-y-4 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-sm text-ink">
                        任务 #{activeTask.taskId} 独立战果与提取凭据（不含同节点其他任务）
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        <a
                          href={withTokenQuery(
                            `/api/sessions/credentials/export?node_id=${encodeURIComponent(activeTask.nodeId)}&task_id=${encodeURIComponent(activeTask.taskId)}&format=csv`,
                          )}
                          className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                        >
                          <Download className="w-3.5 h-3.5" /> 导出本任务凭据 CSV
                        </a>
                        <button
                          type="button"
                          onClick={() => void loadTaskIntel(activeTask.nodeId, activeTask.taskId)}
                          className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${taskIntelLoading ? 'animate-spin' : ''}`} /> 刷新
                        </button>
                      </div>
                    </div>

                    {taskIntelLoading && !taskIntel ? (
                      <div className="py-12 text-center text-ink-muted">正在加载本任务聚合情报...</div>
                    ) : (
                      <>
                        {taskIntel && taskIntel.credentials.length > 0 && (
                          <div className="bg-surface border border-line rounded-xl overflow-hidden">
                            <div className="px-4 py-2.5 border-b border-line bg-subtle/50 flex items-center justify-between">
                              <span className="font-semibold text-ink">
                                本任务凭据与 Key ({taskIntel.credentials.length})
                              </span>
                              <button
                                type="button"
                                onClick={() => setRevealSecrets((v) => !v)}
                                className="text-brand-fg hover:underline inline-flex items-center gap-1"
                              >
                                {revealSecrets ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                                {revealSecrets ? '脱敏' : '显示明文'}
                              </button>
                            </div>
                            <table className="w-full text-left border-collapse">
                              <thead className="bg-subtle text-ink-muted border-b border-line">
                                <tr>
                                  <th className="p-2.5">类型</th>
                                  <th className="p-2.5">域名 / 用户</th>
                                  <th className="p-2.5">Secret / Key</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-line font-mono">
                                {taskIntel.credentials.map((c) => (
                                  <tr key={c.id}>
                                    <td className="p-2.5 text-ink">{c.label}</td>
                                    <td className="p-2.5 text-ink-secondary">
                                      {c.domain || '-'} / {c.username || '-'}
                                    </td>
                                    <td className="p-2.5 flex items-center gap-2">
                                      <span>{revealSecrets ? c.secret : maskSecretValue(c.secret)}</span>
                                      {c.secret && <CopyButton text={c.secret} label="复制" />}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}

                        {taskIntel && taskIntel.highlights.length > 0 ? (
                          <div className="space-y-3">
                            {taskIntel.highlights.map((hl) => (
                              <div key={hl.id} className="bg-surface border border-line rounded-xl overflow-hidden">
                                <div className="px-4 py-2 border-b border-line bg-subtle/50 flex items-center justify-between">
                                  <span className="font-semibold text-ink">{hl.title}</span>
                                  <CopyButton text={hl.content} label="复制 MD" />
                                </div>
                                <div className="p-4">
                                  <MarkdownContent content={hl.content} />
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          (!taskIntel || taskIntel.credentials.length === 0) && (
                            <div className="py-12 text-center text-ink-muted border border-dashed border-line rounded-xl bg-surface/50">
                              本任务暂无已提取战果或凭据（可点击右上角「收集全集群会话」更新索引）。
                            </div>
                          )
                        )}
                      </>
                    )}
                  </div>
                )}
                </Modal>
              </>
            )}
          </div>
        </div>
      )}

      {/* Tab 2: Global Important Highlights Aggregation */}
      {tab === 'highlights' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <label className="inline-flex items-center gap-2 text-ink-secondary cursor-pointer">
              <input type="checkbox" checked={onlyTables} onChange={(e) => setOnlyTables(e.target.checked)} />
              仅显示包含结构化 Markdown 表格的汇总成果
            </label>
            <span className="text-ink-muted">当前展示 {filteredHighlights.length} 条主 Agent 汇总成果</span>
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
                          setTaskViewTab('chat');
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

      {/* Tab 3: Grouped Plaintext Credential Pool (oai: / ant: / gemini: / or:) */}
      {tab === 'credentials' && (
        <div className="space-y-3 text-xs">
          {/* Compact Top Filter Card (Provider Pills + AI Tier Filter + 3-State Read Filter + Utilities) */}
          <div className="bg-surface border border-line rounded-xl p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {(['all', ...PROVIDER_ORDER] as const).map((p) => {
                  const cnt = providerCounts[p] || 0;
                  const totalCnt = totalProviderCounts[p] || 0;
                  if (p !== 'all' && p !== 'oai' && p !== 'ant' && totalCnt === 0 && credProviderFilter !== p) {
                    return null;
                  }
                  const active = credProviderFilter === p;
                  return (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setCredProviderFilter(p)}
                      className={`px-2.5 py-1 rounded-lg border font-medium transition-colors tabular-nums ${
                        active
                          ? 'bg-primary text-primary-ink border-primary'
                          : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                      }`}
                    >
                      {PROVIDER_LABELS[p]} ({cnt})
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {/* 3-State Read/Unread Segmented Capsule */}
                <div className="inline-flex items-center rounded-lg bg-subtle border border-line p-0.5">
                  {(
                    [
                      { key: 'unread', label: '未读', cnt: readStatusCounts.unread },
                      { key: 'all', label: '全部', cnt: readStatusCounts.all },
                      { key: 'read', label: '已读', cnt: readStatusCounts.read },
                    ] as const
                  ).map((opt) => {
                    const active = credReadFilter === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => updateCredReadFilter(opt.key)}
                        className={`px-2.5 py-1 rounded-md font-medium transition-colors tabular-nums ${
                          active
                            ? 'bg-surface text-ink shadow-sm border border-line/80'
                            : 'text-ink-secondary hover:text-ink'
                        }`}
                      >
                        {opt.label} ({opt.cnt})
                      </button>
                    );
                  })}
                </div>

                <label
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] cursor-pointer select-none ${
                    hideMockCredentials
                      ? 'bg-subtle border-line text-ink'
                      : 'bg-amber-500/10 border-amber-500/30 text-amber-700 dark:text-amber-300'
                  }`}
                  title="自动隐藏目标源码中的单元测试假词（如 -test、MockTest、1234567890abcdef 等占位符）"
                >
                  <input
                    type="checkbox"
                    checked={hideMockCredentials}
                    onChange={(e) => updateHideMockCredentials(e.target.checked)}
                  />
                  <span>
                    过滤假 Key{hiddenMockCredCount > 0 ? ` (${hiddenMockCredCount})` : ''}
                  </span>
                </label>

                <label
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] cursor-pointer select-none ${
                    hideInvalidCredentials
                      ? 'bg-subtle border-line text-ink'
                      : 'bg-rose-500/10 border-rose-500/30 text-rose-600 dark:text-rose-300'
                  }`}
                  title="勾选后，在列表与一键复制时自动排除会话中已确认 401/吊销失效的废 Key"
                >
                  <input
                    type="checkbox"
                    checked={hideInvalidCredentials}
                    onChange={(e) => updateHideInvalidCredentials(e.target.checked)}
                  />
                  <span>
                    隐藏已失效{hiddenInvalidCredCount > 0 ? ` (${hiddenInvalidCredCount})` : ''}
                  </span>
                </label>

                <button
                  type="button"
                  onClick={() => setCredSelectMode((v) => !v)}
                  className={`px-2.5 py-1 ${credSelectMode ? BTN_ACCENT : BTN_SECONDARY}`}
                >
                  {credSelectMode ? '返回纯文本划选' : '手动点选挑拣'}
                </button>

                <button
                  type="button"
                  onClick={() => updateRevealSecrets()}
                  className={`px-2.5 py-1 inline-flex items-center gap-1 ${
                    revealSecrets ? BTN_SECONDARY : BTN_ACCENT
                  }`}
                >
                  {revealSecrets ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  {revealSecrets ? '打码预览' : '恢复明文'}
                </button>

                <button
                  type="button"
                  disabled={markingHarvested || queryFilteredCredentials.every((c) => !c.is_harvested)}
                  onClick={() => void handleResetHarvested()}
                  className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                  title="清空全部已读标记，恢复为未读状态"
                >
                  <RotateCcw className="w-3.5 h-3.5" /> 重置已读
                </button>

                <a
                  href={withTokenQuery(
                    `/api/sessions/credentials/export?format=csv${hideInvalidCredentials ? '&exclude_invalid=1' : ''}${nodeFilter ? `&node_id=${encodeURIComponent(nodeFilter)}` : ''}`,
                  )}
                  className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <Download className="w-3.5 h-3.5" /> 导出 CSV
                </a>
              </div>
            </div>

            {/* Row 2: AI Tier Classification Pills + Auto/Manual AI Classify Trigger */}
            <div className="pt-2 border-t border-line/70 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium text-ink-secondary mr-0.5">AI 价值分级：</span>
                {(
                  [
                    {
                      id: 'all',
                      label: hideInvalidCredentials ? '全部可用/待验' : '全部等级',
                      cnt: credTierCounts.all,
                      activeCls: 'bg-primary text-primary-ink border-primary',
                    },
                    {
                      id: 'paid',
                      label: '💎 付费/可用',
                      cnt: credTierCounts.paid,
                      activeCls: 'bg-emerald-600 text-white border-emerald-600',
                    },
                    {
                      id: 'free',
                      label: '🆓 免费/受限',
                      cnt: credTierCounts.free,
                      activeCls: 'bg-amber-600 text-white border-amber-600',
                    },
                    {
                      id: 'unverified',
                      label: '❓ 待核验',
                      cnt: credTierCounts.unverified,
                      activeCls: 'bg-slate-600 text-white border-slate-600',
                    },
                    {
                      id: 'invalid',
                      label: '💀 已失效',
                      cnt: credTierCounts.invalid,
                      activeCls: 'bg-rose-600 text-white border-rose-600',
                    },
                  ] as const
                ).map((t) => {
                  const active = credTierFilter === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setCredTierFilter(t.id)}
                      className={`px-2.5 py-0.5 rounded-full border text-[11px] font-medium transition-colors tabular-nums ${
                        active ? t.activeCls : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                      }`}
                    >
                      {t.label} ({t.cnt})
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <label
                  className="inline-flex items-center gap-1.5 text-[11px] text-ink-secondary cursor-pointer select-none"
                  title="开启后，每次收集到新凭据会自动调用管理面板预设 AI 模型读取原会话上下文进行类型与免费/付费判定"
                >
                  <input
                    type="checkbox"
                    checked={aiClassifyStatus?.auto_enabled !== false}
                    onChange={(e) => void handleRunAiClassify({ autoEnabled: e.target.checked })}
                  />
                  <span>新凭据自动 AI 归类</span>
                </label>

                <button
                  type="button"
                  disabled={Boolean(aiClassifyStatus?.running) || triggeringAiClassify || (intel?.credentials.length || 0) === 0}
                  onClick={() =>
                    void handleRunAiClassify({
                      force: (aiClassifyStatus?.pending_unclassified || 0) === 0,
                    })
                  }
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_ACCENT}`}
                  title="调用管理面板预设模型（结合子 Agent 原会话上下文）批量识别付费/免费/失效等级与中转接口地址"
                >
                  {aiClassifyStatus?.running || triggeringAiClassify ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {aiClassifyStatus?.running
                      ? `AI 识别中 (${aiClassifyStatus.processed}/${aiClassifyStatus.total})…`
                      : (aiClassifyStatus?.pending_unclassified || 0) > 0
                        ? `AI 识别新凭据 (${aiClassifyStatus?.pending_unclassified})`
                        : '重新全量 AI 归类'}
                  </span>
                </button>
              </div>
            </div>
          </div>

          {/* Main Credential Display Area */}
          {groupedCredentials.length === 0 ? (
            <div className="bg-surface border border-dashed border-line rounded-xl py-14 text-center text-ink-muted space-y-2">
              <div>
                {loadingIntel
                  ? '正在加载全集群凭据池数据...'
                  : credReadFilter === 'read' && readStatusCounts.all > 0
                    ? '当前还没有标记为「已读」的记录。'
                    : credReadFilter === 'unread' && readStatusCounts.all > 0
                      ? `当前筛选下的 ${readStatusCounts.all} 条记录已全部读完！`
                      : '当前筛选条件下暂无记录（可点击右上角「收集全集群会话」同步最新会话内容）。'}
              </div>
              {!loadingIntel && credReadFilter !== 'all' && readStatusCounts.all > 0 && (
                <div>
                  <button
                    type="button"
                    onClick={() => updateCredReadFilter('all')}
                    className={`px-3 py-1 ${BTN_SECONDARY}`}
                  >
                    切换到「全部 ({readStatusCounts.all})」查看
                  </button>
                </div>
              )}
            </div>
          ) : !credSelectMode ? (
            <div className="bg-surface border border-line rounded-xl">
              {/* Sticky Single Consolidated Toolbar + Contextual Selection/Confirm Bars */}
              <div className="sticky top-0 z-20 bg-surface/95 backdrop-blur border-b border-line rounded-t-xl">
                <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-ink">
                      纯文本分组视图（可直接拖鼠标框选复制）
                    </span>
                    <span className="inline-flex items-center gap-1.5 text-[11px] text-ink-muted">
                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-500" /> 未读
                      <span className="ml-1">✓ 已读（左侧小点点击可单条切换，不进入鼠标选区）</span>
                    </span>
                  </div>

                  {/* Consolidated Top-Right Copy Bar + Post-Copy Mark Switch */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={visibleCredentials.length === 0}
                      onClick={() =>
                        void copyCredentialsBatch(
                          visibleCredentials,
                          `当前全部 (${visibleCredentials.length} 条)`,
                          { withGroupHeaders: credCopyWithHeaders },
                        )
                      }
                      className={`px-2.5 py-1 text-[11px] font-medium inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                    >
                      <Copy className="w-3 h-3" /> 复制全部 ({visibleCredentials.length})
                    </button>

                    {groupedCredentials.map(({ group, items }) => (
                      <button
                        key={group}
                        type="button"
                        onClick={() => {
                          scrollToCredentialGroup(group);
                          void copyCredentialsBatch(
                            items,
                            `${group} 组 (${items.length} 条)`,
                            { withGroupHeaders: credCopyWithHeaders },
                          );
                        }}
                        title={`复制 ${group} 组并自动跳转到页面中的 ${group}: 分组位置`}
                        className={`px-2 py-1 text-[11px] ${BTN_SECONDARY}`}
                      >
                        复制 {group} ({items.length})
                      </button>
                    ))}

                    <label className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-subtle border border-line text-[11px] text-ink-secondary cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={credCopyWithHeaders}
                        onChange={(e) => setCredCopyWithHeaders(e.target.checked)}
                      />
                      <span>带分组头</span>
                    </label>

                    <label
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer select-none transition-colors ${
                        autoMarkReadOnCopy
                          ? 'bg-brand-soft/60 border-brand-fg/30 text-brand-fg'
                          : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                      }`}
                      title="开启后，点击复制按钮或框选按 Ctrl+C 复制时，直接静默标为已读（不再弹窗打断）"
                    >
                      <input
                        type="checkbox"
                        checked={autoMarkReadOnCopy}
                        onChange={(e) => updateAutoMarkReadOnCopy(e.target.checked)}
                      />
                      <span>复制即标已读</span>
                    </label>

                    {lastAutoMarked && (
                      <button
                        type="button"
                        disabled={markingHarvested}
                        onClick={() => {
                          const undoSecrets = lastAutoMarked.secrets;
                          setLastAutoMarked(null);
                          void setCredentialsHarvestState(
                            undoSecrets,
                            false,
                            `已撤销刚才自动标为已读的 ${undoSecrets.length} 条记录`,
                          );
                        }}
                        className={`px-2 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                        title={`撤销刚才对「${lastAutoMarked.label}」的自动已读标记`}
                      >
                        <RotateCcw className="w-3 h-3" /> 撤销已读 ({lastAutoMarked.secrets.length})
                      </button>
                    )}
                  </div>
                </div>

                {/* Masked Mode Warning Banner */}
                {!revealSecrets && (
                  <div className="px-4 py-1.5 border-t border-amber-500/30 bg-amber-500/10 flex flex-wrap items-center justify-between gap-2 text-[11px] text-amber-700 dark:text-amber-300">
                    <span>
                      当前处于打码预览模式（右上角复制按钮与 Ctrl+C 仍会自动复制真实明文，但屏幕显示为掩码）。
                    </span>
                    <button
                      type="button"
                      onClick={() => updateRevealSecrets(true)}
                      className="font-semibold underline hover:opacity-80"
                    >
                      立即切换为明文显示
                    </button>
                  </div>
                )}

                {/* Mouse Box-Selection Action Bar (no nagging post-copy banner) */}
                {dragSelectedCredentials.length > 0 && (
                  <div
                    onMouseDown={(e) => e.preventDefault()}
                    className="px-4 py-2 border-t border-brand-fg/25 bg-brand-soft/45 flex flex-wrap items-center justify-between gap-2"
                  >
                    <div className="flex items-center gap-2 text-ink">
                      <span className="font-semibold text-brand-fg">
                        已鼠标框选 {dragSelectedCredentials.length} 条
                      </span>
                      <span className="text-[11px] text-ink-secondary">
                        （未读 {dragSelectedCredentials.filter((c) => !c.is_harvested).length} · 已读{' '}
                        {dragSelectedCredentials.filter((c) => c.is_harvested).length}）
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          void copyCredentialsBatch(
                            dragSelectedCredentials,
                            `框选记录 (${dragSelectedCredentials.length} 条)`,
                            { withGroupHeaders: credCopyWithHeaders },
                          )
                        }
                        className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                      >
                        <Copy className="w-3 h-3" /> 复制框选 ({dragSelectedCredentials.length})
                      </button>
                      <button
                        type="button"
                        disabled={markingHarvested}
                        onClick={() => {
                          const secrets = dragSelectedCredentials.map((c) => c.secret).filter(Boolean);
                          void setCredentialsHarvestState(
                            secrets,
                            true,
                            `已将框选的 ${secrets.length} 条记录设为已读`,
                          );
                          window.getSelection()?.removeAllRanges();
                          setDragSelectedCredIds([]);
                        }}
                        className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_ACCENT}`}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" /> 框选设为已读
                      </button>
                      {dragSelectedCredentials.some((c) => c.is_harvested) && (
                        <button
                          type="button"
                          disabled={markingHarvested}
                          onClick={() => {
                            const secrets = dragSelectedCredentials
                              .filter((c) => c.is_harvested)
                              .map((c) => c.secret)
                              .filter(Boolean);
                            void setCredentialsHarvestState(
                              secrets,
                              false,
                              `已将框选的 ${secrets.length} 条记录恢复为未读`,
                            );
                            window.getSelection()?.removeAllRanges();
                            setDragSelectedCredIds([]);
                          }}
                          className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                        >
                          <RotateCcw className="w-3 h-3" /> 恢复未读
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          window.getSelection()?.removeAllRanges();
                          setDragSelectedCredIds([]);
                        }}
                        className="px-2 py-1 text-[11px] text-ink-muted hover:text-ink"
                      >
                        取消框选
                      </button>
                    </div>
                  </div>
                )}

                {/* Removed nagging post-copy confirmation banner; handled silently via autoMarkReadOnCopy + inline Undo */}
              </div>

              {/* Drag-Selectable Pure Text Stream with Non-Selectable Visual Read Markers */}
              <div
                ref={plaintextBoxRef}
                onCopy={handlePlaintextNativeCopy}
                className="p-4 text-xs leading-6 overflow-x-auto rounded-b-xl"
              >
                {groupedCredentials.map(({ group, items }, groupIdx) => {
                  const unreadInGroup = items.filter((c) => !c.is_harvested).length;
                  const isGroupCollapsed = Boolean(collapsedCredGroups[group]);
                  const isHighlighted = highlightedCredGroup === group;
                  return (
                    <div
                      key={group}
                      id={`cred-group-${group}`}
                      className={`${groupIdx > 0 ? 'mt-4' : ''} scroll-mt-24 rounded-lg transition-all duration-300 ${
                        isHighlighted ? 'ring-1 ring-brand/60 bg-brand-soft/25 p-1.5 -mx-1.5' : ''
                      }`}
                    >
                      <div className="leading-6 flex flex-wrap items-center justify-between gap-2 py-0.5">
                        <div className="inline-flex items-center">
                          <span
                            role="button"
                            tabIndex={-1}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() =>
                              setCollapsedCredGroups((prev) => ({ ...prev, [group]: !prev[group] }))
                            }
                            title={isGroupCollapsed ? `展开 ${group} 分组` : `折叠收起 ${group} 分组`}
                            className="select-none inline-flex items-center justify-center w-4 mr-1.5 cursor-pointer text-ink-muted hover:text-ink"
                            style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                          >
                            {isGroupCollapsed ? (
                              <ChevronRight className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5" />
                            )}
                          </span>
                          <span className="select-text font-mono font-semibold text-ink">{group}:</span>
                          <span
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() =>
                              setCollapsedCredGroups((prev) => ({ ...prev, [group]: !prev[group] }))
                            }
                            className="select-none ml-2 text-[11px] font-sans text-ink-muted cursor-pointer hover:text-ink"
                            style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                          >
                            ({items.length} 条 · 未读 {unreadInGroup}{isGroupCollapsed ? ' · 已折叠' : ''})
                          </span>
                        </div>

                        <div
                          onMouseDown={(e) => e.preventDefault()}
                          className="select-none inline-flex items-center gap-1.5 text-[11px] font-sans"
                          style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              void copyCredentialsBatch(items, `${group} 组 (${items.length} 条)`, {
                                withGroupHeaders: credCopyWithHeaders,
                              })
                            }
                            className="px-2 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary hover:text-ink inline-flex items-center gap-1"
                          >
                            <Copy className="w-2.5 h-2.5" /> 复制本组 ({items.length})
                          </button>
                          {unreadInGroup > 0 && (
                            <button
                              type="button"
                              disabled={markingHarvested}
                              onClick={() =>
                                void setCredentialsHarvestState(
                                  items.filter((x) => !x.is_harvested).map((x) => x.secret),
                                  true,
                                  `已将 ${group} 组的 ${unreadInGroup} 条未读项标为已读`,
                                )
                              }
                              className="px-2 py-0.5 rounded border border-line bg-subtle hover:bg-muted-bg text-ink-secondary hover:text-ink"
                            >
                              本组标已读
                            </button>
                          )}
                        </div>
                      </div>

                      {!isGroupCollapsed &&
                        items.map((c) => (
                        <div
                          key={c.id}
                          data-cred-id={c.id}
                          className="group px-1 -mx-1 rounded leading-6 hover:bg-subtle/60 transition-colors"
                        >
                          {/* Non-selectable per-row status toggle */}
                          <span
                            role="button"
                            tabIndex={-1}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() =>
                              void setCredentialsHarvestState(
                                [c.secret],
                                !c.is_harvested,
                                !c.is_harvested ? '已设为已读' : '已恢复为未读',
                              )
                            }
                            title={
                              c.is_harvested
                                ? '已读（点击恢复为未读）'
                                : '未读（点击设为已读）'
                            }
                            className="select-none inline-flex items-center justify-center w-4 mr-1.5 cursor-pointer align-middle"
                            style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                          >
                            {c.is_harvested ? (
                              <span className="text-[11px] text-ink-muted font-sans">✓</span>
                            ) : (
                              <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-500" />
                            )}
                          </span>

                          {/* ONLY this pure credential text participates in mouse drag selection */}
                          <span
                            data-cred-text="1"
                            className={`select-text font-mono break-all ${
                              c.ai_tag?.tier === 'invalid'
                                ? 'text-ink-muted line-through opacity-50'
                                : c.is_harvested
                                  ? 'text-ink-muted opacity-50'
                                  : 'text-ink'
                            }`}
                          >
                            {formatCredentialLine(c)}
                          </span>

                          {/* Non-selectable subtle right-side read badge, AI tier tag, gateway hint & hover quick actions */}
                          {c.is_harvested && (
                            <span
                              className="select-none ml-2 px-1.5 py-0.5 rounded bg-subtle text-[10px] font-sans text-ink-muted/80 align-middle"
                              style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                            >
                              已读
                            </span>
                          )}
                          {c.ai_tag && (
                            <span
                              onMouseDown={(e) => e.preventDefault()}
                              className="select-none ml-1.5 inline-flex items-center gap-1 align-middle font-sans"
                              style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                            >
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                                  c.ai_tag.tier === 'paid'
                                    ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                                    : c.ai_tag.tier === 'free'
                                      ? 'bg-amber-500/15 border-amber-500/30 text-amber-700 dark:text-amber-300'
                                      : c.ai_tag.tier === 'invalid'
                                        ? 'bg-rose-500/15 border-rose-500/30 text-rose-600 dark:text-rose-300'
                                        : 'bg-subtle border-line text-ink-muted'
                                }`}
                                title={c.ai_tag.summary || ''}
                              >
                                {c.ai_tag.tier === 'paid'
                                  ? '💎 付费'
                                  : c.ai_tag.tier === 'free'
                                    ? '🆓 免费/受限'
                                    : c.ai_tag.tier === 'invalid'
                                      ? '💀 已失效'
                                      : c.ai_tag.tier === 'mock'
                                        ? '🧪 假Key'
                                        : '待核验'}
                                {c.ai_tag.sub_provider &&
                                (group === 'sk' ||
                                  group === 'other' ||
                                  !['OpenAI', 'Anthropic', 'Gemini', 'OpenRouter', 'Groq'].includes(
                                    c.ai_tag.sub_provider,
                                  ))
                                  ? ` · ${c.ai_tag.sub_provider}`
                                  : ''}
                              </span>
                              {c.ai_tag.summary && c.ai_tag.tier !== 'unverified' && (
                                <span className="text-[10px] text-ink-muted max-w-[180px] truncate">
                                  {c.ai_tag.summary}
                                </span>
                              )}
                              {c.ai_tag.base_url && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    void writeTextToClipboard(c.ai_tag!.base_url).then((ok) => {
                                      if (ok) notify('success', `已复制接口地址：${c.ai_tag!.base_url}`);
                                    });
                                  }}
                                  title={`点击复制配对接口地址：${c.ai_tag.base_url}`}
                                  className="px-1.5 py-0.5 rounded bg-brand-soft/40 border border-brand/30 text-[10px] font-mono text-brand-fg hover:bg-brand-soft/70"
                                >
                                  {c.ai_tag.base_url}
                                </button>
                              )}
                            </span>
                          )}
                          {group === 'sk' && c.domain && !c.ai_tag?.base_url && (
                            <span
                              className="select-none ml-1.5 px-1.5 py-0.5 rounded bg-brand-soft/40 text-[10px] font-mono text-brand-fg align-middle"
                              style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                              title="提取时关联的来源站点域名"
                            >
                              {c.domain}
                            </span>
                          )}
                          <span
                            onMouseDown={(e) => e.preventDefault()}
                            className="select-none ml-2 inline-flex items-center gap-1.5 text-[10px] font-sans text-ink-muted opacity-0 group-hover:opacity-100 transition-opacity align-middle"
                            style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
                          >
                            {c.secret && (
                              <button
                                type="button"
                                onClick={() => void copyCredentialsBatch([c], '单条记录')}
                                className="px-1.5 py-0.5 rounded border border-line bg-surface hover:text-ink"
                              >
                                复制单条
                              </button>
                            )}
                            {c.sources[0] && (
                              <button
                                type="button"
                                onClick={() => jumpToCredentialSourceSession(c.sources[0])}
                                title="跳转回产出该记录的原节点会话查看网关地址与上下文"
                                className="px-1.5 py-0.5 rounded border border-line bg-surface text-brand-fg hover:underline inline-flex items-center gap-0.5"
                              >
                                <span>
                                  {c.sources[0].node_name} · {c.sources[0].task_name || `#${c.sources[0].task_id}`}
                                </span>
                                <ExternalLink className="w-2.5 h-2.5" />
                              </button>
                            )}
                          </span>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {/* Manual Pick Mode Toolbar */}
              <div className="sticky top-0 z-20 bg-surface/95 backdrop-blur border border-line rounded-xl p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-ink">
                      手动点选挑拣（已勾选 {visibleCredentials.filter((c) => selectedCredIds[c.id]).length} /{' '}
                      {visibleCredentials.length}）
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const next: Record<string, boolean> = { ...selectedCredIds };
                        for (const c of visibleCredentials) next[c.id] = true;
                        setSelectedCredIds(next);
                      }}
                      className={`px-2 py-0.5 text-[11px] ${BTN_SECONDARY}`}
                    >
                      全选当前
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedCredIds({})}
                      className={`px-2 py-0.5 text-[11px] ${BTN_SECONDARY}`}
                    >
                      清空勾选
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={visibleCredentials.filter((c) => selectedCredIds[c.id]).length === 0}
                      onClick={() => {
                        const picked = visibleCredentials.filter((c) => selectedCredIds[c.id]);
                        void copyCredentialsBatch(picked, `已勾选记录 (${picked.length} 条)`, {
                          withGroupHeaders: credCopyWithHeaders,
                        });
                      }}
                      className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_PRIMARY}`}
                    >
                      <Copy className="w-3 h-3" /> 复制已勾选 (
                      {visibleCredentials.filter((c) => selectedCredIds[c.id]).length})
                    </button>

                    <button
                      type="button"
                      disabled={
                        markingHarvested || visibleCredentials.filter((c) => selectedCredIds[c.id]).length === 0
                      }
                      onClick={() => {
                        const secrets = visibleCredentials
                          .filter((c) => selectedCredIds[c.id])
                          .map((c) => c.secret)
                          .filter(Boolean);
                        void setCredentialsHarvestState(secrets, true);
                      }}
                      className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_ACCENT}`}
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" /> 设为已读
                    </button>

                    <button
                      type="button"
                      disabled={
                        markingHarvested ||
                        visibleCredentials.filter((c) => selectedCredIds[c.id] && c.is_harvested).length === 0
                      }
                      onClick={() => {
                        const secrets = visibleCredentials
                          .filter((c) => selectedCredIds[c.id] && c.is_harvested)
                          .map((c) => c.secret)
                          .filter(Boolean);
                        void setCredentialsHarvestState(secrets, false);
                      }}
                      className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                    >
                      <RotateCcw className="w-3 h-3" /> 恢复未读
                    </button>

                    <label
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer select-none ${
                        autoMarkReadOnCopy
                          ? 'bg-brand-soft/60 border-brand-fg/30 text-brand-fg'
                          : 'bg-subtle border-line text-ink-secondary'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={autoMarkReadOnCopy}
                        onChange={(e) => updateAutoMarkReadOnCopy(e.target.checked)}
                      />
                      <span>复制即标已读</span>
                    </label>
                  </div>
                </div>
              </div>

              {groupedCredentials.map(({ group, items }) => (
                <div key={group} className="bg-surface border border-line rounded-xl overflow-hidden">
                  <div className="px-4 py-2 border-b border-line bg-subtle/50 flex items-center justify-between">
                    <span className="font-mono font-semibold text-ink">
                      {group}: ({items.length} 条 · 未读 {items.filter((x) => !x.is_harvested).length})
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        void copyCredentialsBatch(items, `${group} 组 (${items.length} 条)`, {
                          withGroupHeaders: credCopyWithHeaders,
                        })
                      }
                      className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY}`}
                    >
                      复制本组 ({items.length})
                    </button>
                  </div>
                  <div className="divide-y divide-line">
                    {items.map((c) => {
                      const checked = Boolean(selectedCredIds[c.id]);
                      return (
                        <label
                          key={c.id}
                          className={`px-4 py-2 flex items-center justify-between gap-3 cursor-pointer ${
                            checked ? 'bg-brand-soft/40' : 'hover:bg-subtle/50'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                setSelectedCredIds((prev) => ({ ...prev, [c.id]: e.target.checked }))
                              }
                            />
                            <span
                              className={`font-mono break-all ${
                                c.is_harvested ? 'text-ink-muted opacity-55' : 'text-ink'
                              }`}
                            >
                              {formatCredentialLine(c)}
                            </span>
                            {c.is_harvested && (
                              <span className="px-1.5 py-0.5 rounded bg-subtle border border-line text-[10px] text-ink-muted shrink-0">
                                已读
                              </span>
                            )}
                            {c.ai_tag && (
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] font-medium border shrink-0 ${
                                  c.ai_tag.tier === 'paid'
                                    ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                                    : c.ai_tag.tier === 'free'
                                      ? 'bg-amber-500/15 border-amber-500/30 text-amber-700 dark:text-amber-300'
                                      : c.ai_tag.tier === 'invalid'
                                        ? 'bg-rose-500/15 border-rose-500/30 text-rose-600 dark:text-rose-300'
                                        : 'bg-subtle border-line text-ink-muted'
                                }`}
                              >
                                {c.ai_tag.tier === 'paid'
                                  ? '💎 付费'
                                  : c.ai_tag.tier === 'free'
                                    ? '🆓 免费/受限'
                                    : c.ai_tag.tier === 'invalid'
                                      ? '💀 已失效'
                                      : '待核验'}
                                {c.ai_tag.sub_provider && (group === 'sk' || group === 'other')
                                  ? ` · ${c.ai_tag.sub_provider}`
                                  : ''}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {c.sources.slice(0, 2).map((src, i) => (
                              <span
                                key={i}
                                className="px-1.5 py-0.5 rounded bg-subtle border border-line text-[10px] text-ink-muted"
                              >
                                {src.node_name} · {src.task_name || `#${src.task_id}`}
                              </span>
                            ))}
                            {c.secret && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.preventDefault();
                                  void copyCredentialsBatch([c], '单条记录');
                                }}
                                className={`px-2 py-0.5 text-[11px] ${BTN_SECONDARY}`}
                              >
                                复制
                              </button>
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 4: Archive Full-Text Search (with optional Task Isolation filter) */}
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
                placeholder="检索已归档对话、任务结论或工具输出..."
                className={`${INPUT_CLS} pl-9 text-xs`}
              />
            </div>
            {activeTask && (
              <label className="inline-flex items-center gap-1.5 text-xs text-ink-secondary cursor-pointer">
                <input
                  type="checkbox"
                  checked={onlyActiveTaskArchive}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setOnlyActiveTaskArchive(checked);
                    void handleArchiveSearch(checked);
                  }}
                />
                <span>仅限当前任务 (#{activeTask.taskId})</span>
              </label>
            )}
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
                          setActiveTask({ nodeId: item.node_id, taskId: item.task_id, initialSession: archivedChannel(item) });
                          setTaskViewTab('chat');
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

      <ConfirmModal
        open={confirmStop}
        onClose={() => setConfirmStop(false)}
        onConfirm={() => void changeTaskState('stop')}
        busy={pendingAction === 'stop'}
        title="停止任务"
        message={`确定停止 ${activeNodeName} 上的任务「${activeIndex?.task_name || activeTask?.taskName || activeTask?.taskId}」？`}
        confirmLabel="停止任务"
      />
      <ConfirmModal
        open={clearLlmRecConfirmOpen}
        onClose={() => setClearLlmRecConfirmOpen(false)}
        onConfirm={() => void handleClearTaskLlmRecords()}
        busy={clearingLlmRecs}
        title="清空当前任务的 LLM 调用记录"
        message={`确定只删除节点「${activeNodeName}」任务 #${activeTask?.taskId || ''} 的 LLM 原始请求记录吗？同节点其他任务的记录不受任何影响。`}
        confirmLabel="确认删除"
      />

      {/* Dedicated Broadcast Message & Custom Templates Modal */}
      <Modal
        open={broadcastModalOpen}
        onClose={() => setBroadcastModalOpen(false)}
        maxWidth="max-w-3xl"
        title="群发信息与模板管理"
        subtitle="选择接收任务与可自定义的群发信息模板，一键向多台节点任务主 Agent 并发发送指令"
      >
        <div className="p-5 space-y-4 text-xs">
          {/* 1. Target Tasks Quick Selector */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-ink">
                1. 接收群发的任务（已选 {checkedList.length} / {filteredSessions.length}）
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => selectBroadcastPool('running')}
                  className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY}`}
                >
                  仅选运行中 ({filteredSessions.filter((s) => s.task_status.toLowerCase() === 'running').length})
                </button>
                <button
                  type="button"
                  onClick={() => selectBroadcastPool('active')}
                  className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY}`}
                >
                  运行中 + 已暂停 (
                  {filteredSessions.filter((s) => ['running', 'paused', 'queued'].includes(s.task_status.toLowerCase())).length}
                  )
                </button>
                <button
                  type="button"
                  onClick={() => selectBroadcastPool('all')}
                  className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY}`}
                >
                  全选 ({filteredSessions.length})
                </button>
                <button
                  type="button"
                  onClick={() => setCheckedTargets({})}
                  className="px-2 py-1 text-[11px] text-ink-muted hover:text-ink"
                >
                  清空
                </button>
              </div>
            </div>

            <div className="rounded-lg border border-line bg-subtle/40 p-2.5 max-h-28 overflow-y-auto flex flex-wrap gap-1.5">
              {checkedList.length === 0 ? (
                <span className="text-ink-muted">尚未勾选接收任务，可点击上方按钮快速选择或在左侧会话列表勾选。</span>
              ) : (
                checkedList.map((t) => (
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
                      className="text-ink-muted hover:text-rose-500"
                    >
                      ×
                    </button>
                  </span>
                ))
              )}
            </div>
          </div>

          {/* 2. Customizable Broadcast Message Templates */}
          <div className="space-y-2 pt-2 border-t border-line">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-ink">2. 选择或自定义群发信息模板</span>
              <button
                type="button"
                onClick={() => {
                  const cur = broadcastTemplates.find((t) => t.id === selectedBroadcastTplId);
                  setBroadcastTplNameInput(cur?.name || '');
                  setBroadcastTplIsDefault(Boolean(cur?.is_default));
                  setEditingBroadcastTpl((v) => !v);
                }}
                className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
              >
                <Plus className="w-3 h-3" />
                {editingBroadcastTpl ? '收起模板保存栏' : '新建 / 保存模板'}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {broadcastTemplates.map((tpl) => {
                const active = selectedBroadcastTplId === tpl.id;
                return (
                  <span
                    key={tpl.id}
                    className={`inline-flex items-center rounded-lg border text-xs transition-colors ${
                      active
                        ? 'bg-brand-soft border-brand text-brand-fg font-semibold'
                        : 'bg-subtle border-line text-ink-secondary hover:text-ink'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => applyBroadcastTemplate(tpl)}
                      className="px-3 py-1.5 text-left"
                    >
                      {tpl.name}
                      {tpl.is_default ? ' [默认]' : ''}
                    </button>
                    {broadcastTemplates.length > 1 && (
                      <button
                        type="button"
                        onClick={() => void handleDeleteBroadcastTemplate(tpl.id)}
                        className="pr-2 pl-0.5 text-ink-muted hover:text-rose-500"
                        title="删除该群发模板"
                      >
                        ×
                      </button>
                    )}
                  </span>
                );
              })}
            </div>

            {editingBroadcastTpl && (
              <div className="rounded-lg border border-line bg-subtle/40 p-3 flex flex-wrap items-center gap-2">
                <input
                  value={broadcastTplNameInput}
                  onChange={(e) => setBroadcastTplNameInput(e.target.value)}
                  placeholder="输入群发模板名称（如：催收尾出报告）..."
                  className={`${INPUT_CLS} h-8 text-xs flex-1 min-w-[180px]`}
                />
                <label className="inline-flex items-center gap-1.5 text-ink-secondary cursor-pointer">
                  <input
                    type="checkbox"
                    checked={broadcastTplIsDefault}
                    onChange={(e) => setBroadcastTplIsDefault(e.target.checked)}
                  />
                  <span>设为默认</span>
                </label>
                {selectedBroadcastTplId && (
                  <button
                    type="button"
                    disabled={savingBroadcastTpl}
                    onClick={() => void handleSaveBroadcastTemplate(false)}
                    className={`px-3 h-8 text-xs ${BTN_SECONDARY}`}
                  >
                    覆盖更新当前模板
                  </button>
                )}
                <button
                  type="button"
                  disabled={savingBroadcastTpl}
                  onClick={() => void handleSaveBroadcastTemplate(true)}
                  className={`px-3 h-8 text-xs ${BTN_PRIMARY}`}
                >
                  另存为新模板
                </button>
              </div>
            )}
          </div>

          {/* 3. Message Body & Attachments */}
          <div className="space-y-2 pt-2 border-t border-line">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-ink">3. 群发信息正文</span>
              <button
                type="button"
                disabled={uploadingChat}
                onClick={() => broadcastFileRef.current?.click()}
                className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
              >
                <Paperclip className="w-3 h-3" />
                {uploadingChat ? '上传中…' : '添加群发公共附件'}
              </button>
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
                      onClick={() => setBroadcastAttachments((prev) => prev.filter((x) => x.id !== att.id))}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <textarea
              rows={5}
              value={broadcastText}
              onChange={(e) => setBroadcastText(e.target.value)}
              placeholder="输入要并发发送给所选任务主 Agent 的消息内容..."
              className={`${TEXTAREA_CLS} text-xs`}
            />
          </div>

          {/* Results feedback inside modal */}
          {broadcastResults && (
            <div className="rounded-lg border border-line bg-subtle/30 max-h-36 overflow-y-auto divide-y divide-line">
              {broadcastResults.map((r, i) => (
                <div key={i} className="px-3 py-2 flex items-center justify-between gap-2">
                  <span className="truncate text-ink">
                    {r.node_name} · #{r.task_id} {r.error ? `— ${r.error}` : ''}
                  </span>
                  <StatusBadge status={r.ok ? 'success' : 'failed'} label={r.ok ? '已送达' : '失败'} />
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-line">
            <button
              type="button"
              onClick={() => setBroadcastModalOpen(false)}
              className={`px-3.5 py-2 ${BTN_SECONDARY}`}
            >
              关闭
            </button>
            <button
              type="button"
              disabled={
                broadcastSending ||
                uploadingChat ||
                checkedList.length === 0 ||
                (!broadcastText.trim() && broadcastAttachments.length === 0)
              }
              onClick={() => void handleSendBroadcast()}
              className={`px-4 py-2 inline-flex items-center gap-1.5 font-semibold ${BTN_ACCENT}`}
            >
              <Megaphone className="w-3.5 h-3.5" />
              {broadcastSending ? '正在并发群发…' : `立即群发 (${checkedList.length} 个任务)`}
            </button>
          </div>
        </div>
      </Modal>
      {/* Status Transition Auto-Prompt Rules Modal */}
      <Modal
        open={statusHooksModalOpen}
        onClose={() => setStatusHooksModalOpen(false)}
        maxWidth="max-w-4xl"
        title="任务状态变更自动指令（生命周期自动会话）"
        subtitle="当检测到子节点任务发生指定状态切换（如 运行中 → 已完成）时，自动向该任务主 Agent 下发可自定义的模板指令，并在回复完成后自动归集最新战果与凭据。首次开启不误触历史存量任务。"
      >
        <div className="p-5 space-y-4 text-xs">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            {/* Left Column: Transition Rules List */}
            <div className="lg:col-span-5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-ink">1. 状态流转触发规则</span>
                <button
                  type="button"
                  onClick={() => {
                    setCreatingCustomHook(true);
                    setHookDraftName('');
                    setHookDraftFrom('running');
                    setHookDraftTo('done');
                    setHookDraftEnabled(true);
                    setHookDraftPrompt('');
                    setHookDraftAutoCollect(true);
                    setHookDraftSkipManual(true);
                  }}
                  className={`px-2.5 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <Plus className="w-3 h-3" /> 自定义流转规则
                </button>
              </div>

              <div className="space-y-2 max-h-80 overflow-y-auto pr-0.5">
                {statusHookRules.map((rule) => {
                  const selected = !creatingCustomHook && selectedHookId === rule.id;
                  return (
                    <div
                      key={rule.id}
                      onClick={() => selectHookIntoDraft(rule)}
                      className={`rounded-xl border p-3 cursor-pointer transition-colors space-y-1.5 ${
                        selected
                          ? 'border-brand bg-brand-soft/40'
                          : 'border-line bg-subtle/30 hover:bg-subtle/70'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-ink truncate">{rule.name}</span>
                        <div className="flex items-center gap-2 shrink-0" onClick={(e) => e.stopPropagation()}>
                          <label className="inline-flex items-center gap-1 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={rule.enabled}
                              onChange={(e) => void handleToggleHookRuleQuick(rule, e.target.checked)}
                            />
                            <span
                              className={`text-[11px] font-semibold ${
                                rule.enabled ? 'text-emerald-600 dark:text-emerald-400' : 'text-ink-muted'
                              }`}
                            >
                              {rule.enabled ? '已开启' : '未启用'}
                            </span>
                          </label>
                          {!rule.is_builtin && (
                            <button
                              type="button"
                              onClick={() => void handleDeleteCustomHook(rule.id)}
                              className="text-ink-muted hover:text-rose-500"
                              title="删除此自定义规则"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 text-[11px]">
                        <span className="px-2 py-0.5 rounded bg-surface border border-line font-medium text-ink-secondary">
                          {statusLabels[rule.from_status] || rule.from_status}
                        </span>
                        <span className="text-ink-muted">→</span>
                        <span className="px-2 py-0.5 rounded bg-surface border border-line font-medium text-brand-fg">
                          {statusLabels[rule.to_status] || rule.to_status}
                        </span>
                      </div>

                      <p className="text-[11px] text-ink-muted line-clamp-2">{rule.prompt}</p>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Right Column: Rule Prompt & Template Editor */}
            <div className="lg:col-span-7 rounded-xl border border-line bg-subtle/20 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
                <span className="font-semibold text-ink">
                  {creatingCustomHook ? '新建自定义状态流转规则' : `2. 编辑规则：${hookDraftName || '未命名规则'}`}
                </span>
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-surface border border-line cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={hookDraftEnabled}
                    onChange={(e) => setHookDraftEnabled(e.target.checked)}
                  />
                  <span className="font-semibold text-ink">保存时启用此规则</span>
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-secondary">规则名称</label>
                  <input
                    value={hookDraftName}
                    onChange={(e) => setHookDraftName(e.target.value)}
                    placeholder="例如：运行完成自动复核收口"
                    className={`${INPUT_CLS} h-8 text-xs`}
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-secondary">切换前状态</label>
                  <select
                    value={hookDraftFrom}
                    disabled={!creatingCustomHook && Boolean(statusHookRules.find((r) => r.id === selectedHookId)?.is_builtin)}
                    onChange={(e) => setHookDraftFrom(e.target.value as CanonicalTaskStatus)}
                    className={`${SELECT_CLS} h-8 text-xs`}
                  >
                    <option value="running">运行中</option>
                    <option value="paused">已暂停</option>
                    <option value="queued">排队中</option>
                    <option value="any">任意前置状态</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-ink-secondary">切换后目标状态</label>
                  <select
                    value={hookDraftTo}
                    disabled={!creatingCustomHook && Boolean(statusHookRules.find((r) => r.id === selectedHookId)?.is_builtin)}
                    onChange={(e) => setHookDraftTo(e.target.value as Exclude<CanonicalTaskStatus, 'any'>)}
                    className={`${SELECT_CLS} h-8 text-xs`}
                  >
                    <option value="done">已完成</option>
                    <option value="paused">已暂停</option>
                    <option value="failed">失败 / 超时</option>
                    <option value="stopped">已停止</option>
                    <option value="running">运行中</option>
                  </select>
                </div>
              </div>

              {/* Template Quick-Apply Bar */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] text-ink-secondary">快速套用自定义信息模板（点击填入下方输入框）：</span>
                  <button
                    type="button"
                    onClick={() => void handleSaveHookPromptAsTemplate()}
                    className="text-[11px] text-brand-fg hover:underline"
                  >
                    + 将当前提示词沉淀到模板库
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {broadcastTemplates.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => setHookDraftPrompt(tpl.content)}
                      className={`px-2.5 py-1 text-[11px] ${BTN_SECONDARY}`}
                    >
                      {tpl.name}
                    </button>
                  ))}
                </div>
              </div>

              {/* Prompt Body */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="font-medium text-ink">自动发送给主 Agent 的提示词内容 *</label>
                  <div className="flex flex-wrap items-center gap-1 text-[10px] text-ink-muted">
                    <span>可用变量：</span>
                    {['{task_name}', '{node_name}', '{from_status}', '{to_status}'].map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setHookDraftPrompt((cur) => `${cur}${cur ? ' ' : ''}${v}`)}
                        className="px-1.5 py-0.5 rounded bg-surface border border-line font-mono hover:text-ink"
                      >
                        {v}
                      </button>
                    ))}
                  </div>
                </div>
                <textarea
                  rows={5}
                  value={hookDraftPrompt}
                  onChange={(e) => setHookDraftPrompt(e.target.value)}
                  placeholder="输入状态切换后自动发给该任务主 Agent 的指令..."
                  className={`${TEXTAREA_CLS} text-xs`}
                />
              </div>

              <div className="space-y-1.5 pt-1">
                <label className="flex items-center gap-2 text-ink-secondary cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={hookDraftAutoCollect}
                    onChange={(e) => setHookDraftAutoCollect(e.target.checked)}
                  />
                  <span>Agent 回复结束后，自动同步该任务最新战果汇总与凭据池数据</span>
                </label>
                <label className="flex items-center gap-2 text-ink-secondary cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={hookDraftSkipManual}
                    onChange={(e) => setHookDraftSkipManual(e.target.checked)}
                  />
                  <span>人工在控制面板手动点击「暂停 / 停止」时不触发（仅任务自行切换状态时触发）</span>
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-2 border-t border-line">
                <button
                  type="button"
                  disabled={savingHookRule}
                  onClick={() => void handleSaveHookDraft()}
                  className={`px-4 py-1.5 font-semibold ${BTN_PRIMARY}`}
                >
                  {savingHookRule ? '保存中…' : '保存当前规则配置'}
                </button>
              </div>
            </div>
          </div>

          {/* Recent Auto-Trigger Execution Logs */}
          <div className="pt-3 border-t border-line space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-ink">最近自动触发下发记录 ({statusHookLogs.length})</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void loadStatusHooksData(true)}
                  className={`px-2 py-1 text-[11px] inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <RefreshCw className="w-3 h-3" /> 刷新记录
                </button>
                {statusHookLogs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleClearHookLogs()}
                    className={`px-2 py-1 text-[11px] ${BTN_SECONDARY}`}
                  >
                    清空记录
                  </button>
                )}
              </div>
            </div>

            {statusHookLogs.length === 0 ? (
              <div className="rounded-lg border border-dashed border-line py-5 text-center text-ink-muted">
                暂无自动触发记录（启用上方规则后，后台每 30s 巡检发现状态跳变即会自动向对应任务主 Agent 发送指令）。
              </div>
            ) : (
              <div className="rounded-lg border border-line max-h-40 overflow-y-auto divide-y divide-line">
                {statusHookLogs.map((log) => (
                  <div key={log.id} className="px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-ink">{log.node_name}</span>
                        <span className="font-mono text-brand-fg">{log.task_name}</span>
                        <span className="text-[11px] text-ink-muted">
                          ({statusLabels[log.from_status] || log.from_status} →{' '}
                          {statusLabels[log.to_status] || log.to_status})
                        </span>
                        <span className="text-[11px] text-ink-muted">· {log.rule_name}</span>
                      </div>
                      <div className="text-[11px] text-ink-muted truncate">
                        {log.error ? `异常：${log.error}` : log.prompt_preview}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-[11px] text-ink-muted tabular-nums">
                        {new Date(log.triggered_at).toLocaleTimeString()}
                      </span>
                      <StatusBadge
                        status={
                          log.status === 'sent'
                            ? 'success'
                            : log.status === 'failed'
                              ? 'failed'
                              : 'deploying'
                        }
                        label={
                          log.status === 'sent'
                            ? '已送达'
                            : log.status === 'retrying'
                              ? '忙碌重试中'
                              : log.status === 'failed'
                                ? '失败'
                                : '发送中'
                        }
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </Modal>
    </div>
  );
};
