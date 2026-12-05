import React, { useEffect, useState } from 'react';
import { Bell, Layers, Sliders, Sparkles, Webhook } from 'lucide-react';
import { apiFetch } from '../api';
import { Modal } from './Modal';
import { BTN_PRIMARY, BTN_SECONDARY, INPUT_CLS } from './ui';
import type { AutoSyncStatus, FleetEnabledModules, FleetSettings, FleetUiMode } from '../types';

export const DEFAULT_ENABLED_MODULES: FleetEnabledModules = {
  command: true,
  deploy: true,
  ops: true,
  sessions: true,
  reports: true,
  cluster: true,
  logs: true,
};

const MODULE_ITEMS: Array<{ key: keyof FleetEnabledModules; label: string; desc: string }> = [
  { key: 'command', label: '审批与监控', desc: '跨节点越界请求人工审批、Token 消耗遥测与 LLM 熔断池重置' },
  { key: 'logs', label: '日志中心', desc: '总控操作与自动调度事件、批量作业日志与节点容器日志' },
  { key: 'cluster', label: '漏洞与任务', desc: '全集群去重漏洞视图、任务列表与批量暂停 / 恢复控制' },
  { key: 'reports', label: '报告中心', desc: '批量拉取、预览并导出各节点原生渗透测试 Markdown 报告' },
  { key: 'sessions', label: 'Agent 会话', desc: '跨节点双栏会话工作台、批量群发指令与关键凭据抽取' },
  { key: 'deploy', label: '批量部署', desc: '通过 SSH 批量并发部署或构建 ARTEX 节点容器' },
  { key: 'ops', label: '运维与备份', desc: '节点容器启停升级、Skills 目录同步与数据快照备份' },
];

interface FleetSettingsModalProps {
  open: boolean;
  onClose: () => void;
  settings: FleetSettings;
  autoSync: AutoSyncStatus | null;
  onSaved: (next: FleetSettings) => void;
  notify: (type: 'success' | 'error', msg: string) => void;
}

export const FleetSettingsModal: React.FC<FleetSettingsModalProps> = ({
  open,
  onClose,
  settings,
  autoSync,
  onSaved,
  notify,
}) => {
  const [uiMode, setUiMode] = useState<FleetUiMode>(settings.ui_mode === 'pro' ? 'pro' : 'simple');
  const [modules, setModules] = useState<FleetEnabledModules>({
    ...DEFAULT_ENABLED_MODULES,
    ...(settings.enabled_modules || {}),
  });
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(settings.auto_sync_enabled);
  const [intervalSec, setIntervalSec] = useState(settings.auto_sync_interval_sec || 30);
  const [webhookUrl, setWebhookUrl] = useState(settings.notify_webhook_url || '');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setUiMode(settings.ui_mode === 'pro' ? 'pro' : 'simple');
    setModules({ ...DEFAULT_ENABLED_MODULES, ...(settings.enabled_modules || {}) });
    setAutoSyncEnabled(settings.auto_sync_enabled);
    setIntervalSec(settings.auto_sync_interval_sec || 30);
    setWebhookUrl(settings.notify_webhook_url || '');
  }, [open, settings]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await apiFetch<{ settings: FleetSettings }>('/api/settings/fleet', {
        method: 'PUT',
        body: JSON.stringify({
          ui_mode: uiMode,
          auto_sync_enabled: autoSyncEnabled,
          auto_sync_interval_sec: Math.max(10, Math.min(3600, Math.round(Number(intervalSec) || 30))),
          notify_webhook_url: webhookUrl.trim(),
          enabled_modules: modules,
        }),
      });
      notify('success', '系统设置与界面模式已保存');
      onSaved(res.settings);
      onClose();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="系统设置与界面模式"
      subtitle="切换极简傻瓜 / 专业完整界面，按需精简侧边栏模块，并管理自动巡检与告警 Webhook"
      maxWidth="max-w-2xl"
    >
      <div className="space-y-5 text-xs">
        {/* UI Mode Switcher */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-sm text-ink flex items-center gap-1.5">
              <Sparkles className="w-4 h-4 text-brand-fg" />
              界面使用模式
            </span>
            <span className="text-[11px] text-ink-muted">默认极简傻瓜式，需要完整功能可随时切回专业模式</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => setUiMode('simple')}
              className={`text-left p-3 rounded-xl border transition-colors ${
                uiMode === 'simple'
                  ? 'border-brand bg-brand-soft/35 text-ink'
                  : 'border-line bg-subtle/40 text-ink-secondary hover:border-line-strong'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-ink flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-brand-fg" />
                  极简傻瓜模式
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-500/15 text-emerald-600 dark:text-emerald-300">
                  默认推荐
                </span>
              </div>
              <p className="text-[11px] text-ink-muted leading-snug mt-1">
                侧栏仅常驻高频 6 项（其余收入「高级管理」折叠菜单）；一键开火首屏聚焦拖表/填目标与单选切模型，自动隐藏底层工程参数。
              </p>
            </button>

            <button
              type="button"
              onClick={() => setUiMode('pro')}
              className={`text-left p-3 rounded-xl border transition-colors ${
                uiMode === 'pro'
                  ? 'border-brand bg-brand-soft/35 text-ink'
                  : 'border-line bg-subtle/40 text-ink-secondary hover:border-line-strong'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-ink flex items-center gap-1.5">
                  <Layers className="w-3.5 h-3.5 text-brand-fg" />
                  专业完整模式
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-subtle border border-line text-ink-muted">
                  全功能展开
                </span>
              </div>
              <p className="text-[11px] text-ink-muted leading-snug mt-1">
                展开全部 3 组侧边栏导航、仪表盘全量快捷入口，适合多组并发编排、自定义模板库与精细化集群运维。
              </p>
            </button>
          </div>
        </div>

        {/* Module toggles */}
        <div className="space-y-2.5 border-t border-line pt-4">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-sm text-ink flex items-center gap-1.5">
              <Sliders className="w-4 h-4 text-brand-fg" />
              按需功能模块开关
            </span>
            <button
              type="button"
              onClick={() => setModules({ ...DEFAULT_ENABLED_MODULES })}
              className="text-[11px] text-brand-fg hover:underline"
            >
              全部开启
            </button>
          </div>
          <p className="text-[11px] text-ink-muted">
            关闭后对应菜单会从极简/专业两种模式的侧栏与快捷键中彻底隐藏；核心模块（总览 / 接入 / LLM / 模板库 / 任务分发 / 节点管理）常驻可用。
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {MODULE_ITEMS.map((item) => {
              const checked = modules[item.key];
              return (
                <label
                  key={item.key}
                  className={`flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer transition-colors ${
                    checked
                      ? 'bg-surface border-line-strong'
                      : 'bg-subtle/40 border-line text-ink-muted'
                  }`}
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 shrink-0"
                    checked={checked}
                    onChange={(e) => setModules((prev) => ({ ...prev, [item.key]: e.target.checked }))}
                  />
                  <span className="min-w-0">
                    <span className="font-medium text-ink block">{item.label}</span>
                    <span className="text-[11px] text-ink-muted leading-snug block mt-0.5">{item.desc}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        {/* Auto Sync & Webhook */}
        <div className="space-y-3 border-t border-line pt-4">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-sm text-ink flex items-center gap-1.5">
              <Bell className="w-4 h-4 text-brand-fg" />
              后台自动巡检与告警通知
            </span>
            {autoSync?.last_run_at && (
              <span className="text-[11px] font-mono text-ink-muted">
                上次巡检: {new Date(autoSync.last_run_at).toLocaleTimeString('zh-CN', { hour12: false })}
              </span>
            )}
          </div>

          <label className="flex items-center gap-2 text-ink cursor-pointer">
            <input
              type="checkbox"
              checked={autoSyncEnabled}
              onChange={(e) => setAutoSyncEnabled(e.target.checked)}
            />
            <span>启用后台定时巡检各节点任务、漏洞与熔断状态</span>
          </label>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-ink-secondary font-medium mb-1">巡检周期（秒）</label>
              <input
                type="number"
                min={10}
                max={3600}
                value={intervalSec}
                onChange={(e) => setIntervalSec(Number(e.target.value) || 30)}
                className={`${INPUT_CLS} text-xs`}
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-ink-secondary font-medium mb-1 flex items-center gap-1">
                <Webhook className="w-3 h-3" /> 拦截审批告警 Webhook URL（可选）
              </label>
              <input
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="https://oapi.dingtalk.com/robot/send?..."
                className={`${INPUT_CLS} font-mono text-xs`}
              />
            </div>
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-3 border-t border-line">
          <button type="button" onClick={onClose} className={`px-4 py-2 text-xs ${BTN_SECONDARY}`}>
            取消
          </button>
          <button type="button" disabled={saving} onClick={() => void handleSave()} className={`px-4 py-2 text-xs ${BTN_PRIMARY}`}>
            {saving ? '保存中...' : '保存设置'}
          </button>
        </div>
      </div>
    </Modal>
  );
};
