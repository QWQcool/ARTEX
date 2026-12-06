import type { FleetDB } from './db.js';
import type { FleetOrchestrator } from './deployer.js';
import type { ReconForgeManager } from './recon-forge.js';

export interface AutoSyncStatus {
  enabled: boolean;
  interval_sec: number;
  webhook_configured: boolean;
  running: boolean;
  last_run_at: string;
  last_error: string;
  auto_watch_batches: number;
  last_file_watch_at: string;
}

export class AutoSyncScheduler {
  private readonly db: FleetDB;
  private readonly orchestrator: FleetOrchestrator;
  private readonly reconForge?: ReconForgeManager;
  private timer: NodeJS.Timeout | null = null;
  private fileWatchTimer: NodeJS.Timeout | null = null;
  private running = false;
  private fileWatchRunning = false;
  private lastRunAt = '';
  private lastError = '';
  private lastFileWatchAt = '';
  private readonly seenInterceptKeys = new Set<string>();

  constructor(db: FleetDB, orchestrator: FleetOrchestrator, reconForge?: ReconForgeManager) {
    this.db = db;
    this.orchestrator = orchestrator;
    this.reconForge = reconForge;
  }

  start(): void {
    this.reconfigure();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.fileWatchTimer) {
      clearInterval(this.fileWatchTimer);
      this.fileWatchTimer = null;
    }
  }

  private hasBackgroundPipelineEnabled(): boolean {
    const settings = this.db.getFleetSettings();
    if (settings.auto_sync_enabled) return true;
    const activeWatch = this.db
      .listFileDispatchBatches({ status: 'active' })
      .some((b) => b.auto_watch && b.counts.pending > 0);
    if (activeWatch) return true;
    if (this.db.getAutoFeederConfig().enabled) return true;
    if (this.db.getReconConfig().auto_forge_enabled) return true;
    return false;
  }

  reconfigure(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.fileWatchTimer) {
      clearInterval(this.fileWatchTimer);
      this.fileWatchTimer = null;
    }
    const settings = this.db.getFleetSettings();
    const hasEnabledHooks = this.db.listStatusHookRules().some((r) => r.enabled);
    if (settings.auto_sync_enabled || hasEnabledHooks) {
      const intervalMs = Math.max(10, settings.auto_sync_interval_sec || 30) * 1000;
      this.timer = setInterval(() => {
        void this.tick();
      }, intervalMs);
      this.timer.unref();
    }
    if (this.hasBackgroundPipelineEnabled()) {
      this.fileWatchTimer = setInterval(() => {
        void this.tickFileWatch();
      }, 20_000);
      this.fileWatchTimer.unref();
    }
  }

  getStatus(): AutoSyncStatus {
    const settings = this.db.getFleetSettings();
    const activeWatch = this.db
      .listFileDispatchBatches({ status: 'active' })
      .filter((b) => b.auto_watch && b.counts.pending > 0).length;
    return {
      enabled: settings.auto_sync_enabled,
      interval_sec: settings.auto_sync_interval_sec,
      webhook_configured: settings.notify_webhook_url !== '',
      running: this.running,
      last_run_at: this.lastRunAt,
      last_error: this.lastError,
      auto_watch_batches: activeWatch,
      last_file_watch_at: this.lastFileWatchAt,
    };
  }

  async tickFileWatch(): Promise<number> {
    if (this.fileWatchRunning) return 0;
    this.fileWatchRunning = true;
    try {
      this.reconForge?.maybeTriggerAutoForge();
      const batchDispatched = await this.orchestrator.tickAutoWatchFileBatches();
      const stackDispatched = await this.orchestrator.tickAutoFeeder();
      if (stackDispatched > 0) {
        this.reconForge?.maybeTriggerAutoForge();
      }
      this.lastFileWatchAt = new Date().toISOString();
      return batchDispatched + stackDispatched;
    } catch {
      return 0;
    } finally {
      this.fileWatchRunning = false;
    }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.orchestrator.syncClusterQuiet();
      this.lastRunAt = new Date().toISOString();
      this.lastError = '';
      await this.checkAndNotifyPendingIntercepts();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.db.addLog({
        level: 'warn',
        category: 'sync',
        title: '集群定时巡检异常',
        detail: this.lastError,
      });
    } finally {
      this.running = false;
    }
  }

  private async checkAndNotifyPendingIntercepts(): Promise<void> {
    const settings = this.db.getFleetSettings();
    if (settings.enabled_modules?.command === false) return;
    const nodes = this.db.listNodes();
    const nodeNames = new Map(nodes.map((n) => [n.id, n.name]));
    const snapshots = this.db.listSnapshots();

    const newItems: Array<Record<string, unknown>> = [];
    for (const snap of snapshots) {
      for (const item of snap.pending_intercepts || []) {
        const key = `${snap.node_id}:${String(item.id ?? '')}`;
        if (!this.seenInterceptKeys.has(key)) {
          this.seenInterceptKeys.add(key);
          newItems.push({
            node_id: snap.node_id,
            node_name: nodeNames.get(snap.node_id) || snap.node_id,
            ...item,
          });
        }
      }
    }

    if (newItems.length === 0 || !settings.notify_webhook_url) return;

    try {
      await fetch(settings.notify_webhook_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'artex_pending_intercepts',
          count: newItems.length,
          timestamp: new Date().toISOString(),
          items: newItems,
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      // Non-blocking webhook delivery
    }
  }
}
