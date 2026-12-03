import React from 'react';

const STYLE_MAP: Record<string, string> = {
  running: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  completed: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  success: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  online: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  deploying: 'bg-violet-500/15 text-violet-300 border-violet-500/30 animate-pulse',
  partial: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  stopped: 'bg-slate-600/20 text-slate-300 border-slate-600/40',
  pending: 'bg-slate-700/30 text-slate-400 border-slate-700/60',
  unknown: 'bg-slate-700/30 text-slate-400 border-slate-700/60',
  skipped: 'bg-slate-700/30 text-slate-400 border-slate-700/60',
  error: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  failed: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  critical: 'bg-rose-600/20 text-rose-300 border-rose-500/40',
  high: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
  medium: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  low: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  info: 'bg-slate-600/20 text-slate-300 border-slate-600/40',
};

const LABEL_MAP: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  success: '成功',
  online: '在线就绪',
  deploying: '部署中',
  partial: '部分成功',
  stopped: '已停止',
  pending: '等待中',
  unknown: '未探测',
  skipped: '已跳过',
  error: '异常',
  failed: '失败',
};

export const StatusBadge: React.FC<{ status: string; label?: string }> = ({ status, label }) => {
  const key = status.toLowerCase();
  const cls = STYLE_MAP[key] || STYLE_MAP.unknown;
  const text = label || LABEL_MAP[key] || status;
  return (
    <span className={`inline-flex items-center px-2 py-0.5 text-xs font-medium rounded-md border ${cls}`}>
      {text}
    </span>
  );
};
