import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ExternalLink, KeyRound, RefreshCw, ShieldCheck } from 'lucide-react';
import type { NodePublic, SsoSessionInfo } from '../types';
import { BTN_PRIMARY, BTN_SECONDARY, SELECT_CLS } from './ui';

interface NodeConsoleWorkspaceProps {
  session: SsoSessionInfo;
  nodes: NodePublic[];
  taskId?: string;
  loading?: boolean;
  onExit: () => void;
  onSwitchNode: (nodeId: string, nextPath?: string) => void;
  onOpenCredsModal: (node: NodePublic) => void;
}

export const NodeConsoleWorkspace: React.FC<NodeConsoleWorkspaceProps> = ({
  session,
  nodes,
  taskId,
  loading = false,
  onExit,
  onSwitchNode,
  onOpenCredsModal,
}) => {
  const [currentPath, setCurrentPath] = useState(
    taskId ? `/function/tasks/detail/?id=${encodeURIComponent(taskId)}&tab=sessions` : '/function/tasks/',
  );
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [slowLoad, setSlowLoad] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const currentNode = nodes.find((n) => n.id === session.node_id) || null;

  useEffect(() => {
    setIframeLoaded(false);
    setSlowLoad(false);
  }, [session.sso_url]);

  useEffect(() => {
    if (loading || iframeLoaded) {
      setSlowLoad(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setSlowLoad(true);
    }, 10_000);
    return () => window.clearTimeout(timer);
  }, [loading, iframeLoaded, session.sso_url]);

  const handleIframeLoad = () => {
    try {
      const locPath = iframeRef.current?.contentWindow?.location?.pathname || '';
      if (locPath.startsWith('/__fleet_node_sso')) {
        // Keep the loading overlay active until the post-SSO target route finishes loading.
        return;
      }
    } catch {
      // Cross-origin fallback: treat load as ready.
    }
    setIframeLoaded(true);
    setSlowLoad(false);
  };

  const quickSections: Array<{ label: string; path: string }> = [
    ...(taskId
      ? [
          {
            label: `任务 #${taskId} 会话`,
            path: `/function/tasks/detail/?id=${encodeURIComponent(taskId)}&tab=sessions`,
          },
        ]
      : []),
    { label: '任务列表', path: '/function/tasks/' },
    { label: '漏洞发现', path: '/function/findings/' },
    { label: '拦截审批', path: '/system/intercept/approvals/' },
    { label: 'LLM 与配置', path: '/system/llm/' },
  ];

  return (
    <div className="fixed inset-0 z-40 bg-canvas text-ink flex flex-col">
      {/* Slim ArtexFleet Top Takeover Bar */}
      <header className="h-11 px-4 bg-surface border-b border-line flex items-center justify-between gap-3 shrink-0 text-xs">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onExit}
            className={`px-2.5 py-1 flex items-center gap-1.5 font-medium ${BTN_PRIMARY}`}
          >
            <ArrowLeft className="w-3.5 h-3.5" /> 返回总控
          </button>

          <span className="text-line-strong">|</span>

          <div className="flex items-center gap-1.5">
            <span className="text-ink-muted hidden sm:inline shrink-0">当前节点</span>
            <div className="w-48 shrink-0">
              <select
                value={session.node_id}
                onChange={(e) => {
                  setCurrentPath('/function/tasks/');
                  onSwitchNode(e.target.value, '/function/tasks/');
                }}
                disabled={loading}
                className={`${SELECT_CLS} h-7 text-xs px-2`}
              >
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name} ({n.host})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="hidden lg:flex items-center gap-1 ml-1">
            {quickSections.map((sec) => (
              <button
                key={sec.path}
                type="button"
                disabled={loading}
                onClick={() => {
                  setCurrentPath(sec.path);
                  onSwitchNode(session.node_id, sec.path);
                }}
                className="px-2 py-1 rounded-md text-ink-secondary hover:text-ink hover:bg-subtle transition-colors"
              >
                {sec.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span
            title={session.sso_error || `已通过同端口 :${session.proxy_port} 反代接入（无需额外放行高位端口）`}
            className={`hidden md:inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] ${
              session.auto_logged_in
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30'
                : 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30'
            }`}
          >
            <ShieldCheck className="w-3 h-3" />
            {session.auto_logged_in
              ? '免密 SSO 已注入'
              : session.has_saved_password
                ? '自动登录失败，请手动登录'
                : '未存密码，需手动登录'}
          </span>

          {currentNode && (
            <button
              type="button"
              onClick={() => onOpenCredsModal(currentNode)}
              className={`px-2.5 py-1 flex items-center gap-1 ${BTN_SECONDARY}`}
              title="查看 SSH 隧道地址与保存的登录密码"
            >
              <KeyRound className="w-3.5 h-3.5 text-brand-fg" /> 凭据
            </button>
          )}

          <button
            type="button"
            disabled={loading}
            onClick={() => onSwitchNode(session.node_id, currentPath)}
            className={`px-2 py-1 flex items-center gap-1 ${BTN_SECONDARY}`}
            title="重新签发凭据并重载当前子面板"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>

          <a
            href={session.direct_url}
            target="_blank"
            rel="noreferrer"
            className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
            title="在同源新标签页中打开此子节点原生面板"
          >
            <ExternalLink className="w-3.5 h-3.5" /> 新标签页
          </a>
        </div>
      </header>

      {/* Embedded Native ARTEX UI */}
      <div className="relative flex-1 min-h-0 bg-canvas">
        {(loading || !iframeLoaded) && (
          <div className="absolute inset-0 z-10 bg-canvas/85 backdrop-blur-[1px] flex flex-col items-center justify-center gap-3 px-4 text-xs text-ink-muted">
            <div>
              {loading ? '正在打通节点同端口反代并注入免密凭据...' : '正在加载子节点原生 WebUI 资源...'}
            </div>
            {slowLoad && !loading && (
              <div className="flex flex-wrap items-center justify-center gap-2 text-[11px] text-ink-secondary">
                <span>加载耗时较长（跨机转发中），可继续等待或尝试：</span>
                <button
                  type="button"
                  onClick={() => onSwitchNode(session.node_id, currentPath)}
                  className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <RefreshCw className="w-3 h-3" /> 重新加载
                </button>
                <a
                  href={session.direct_url}
                  target="_blank"
                  rel="noreferrer"
                  className={`px-2.5 py-1 inline-flex items-center gap-1 ${BTN_SECONDARY}`}
                >
                  <ExternalLink className="w-3 h-3" /> 新标签页打开
                </a>
              </div>
            )}
          </div>
        )}
        <iframe
          ref={iframeRef}
          key={`${session.node_id}:${session.sso_url}`}
          src={session.sso_url}
          onLoad={handleIframeLoad}
          title={`ARTEX 子面板 · ${session.node_name}`}
          className="w-full h-full border-0 bg-surface"
        />
      </div>
    </div>
  );
};