import type { FleetDB } from './db.js';
import type { FleetOrchestrator } from './deployer.js';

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
  private timer: NodeJS.Timeout | null = null;
  private fileWatchTimer: NodeJS.Timeout | null = null;
  private running = false;
  private fileWatchRunning = false;
  private lastRunAt = '';
  private lastError = '';
  private lastFileWatchAt = '';
  private readonly seenInterceptKeys = new Set<string>();

  constructor(db: FleetDB, orchestrator: FleetOrchestrator) {
    this.db = db;
    this.orchestrator = orchestrator;
  }

  start(): void {
    this.reconfigure();
    if (!this.fileWatchTimer) {
      this.fileWatchTimer = setInterval(() => {
        void this.tickFileWatch();
      }, 20_000);
      this.fileWatchTimer.unref();
    }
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

  reconfigure(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const settings = this.db.getFleetSettings();
    if (!settings.auto_sync_enabled) return;

    const intervalMs = Math.max(10, settings.auto_sync_interval_sec) * 1000;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref();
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
      const dispatched = await this.orchestrator.tickAutoWatchFileBatches();
      this.lastFileWatchAt = new Date().toISOString();
      if (dispatched > 0) {
        this.db.addLog({
          level: 'info',
          category: 'file_watch',
          title: `后台自动补发下发 ${dispatched} 个附件任务`,
        });
      }
      return dispatched;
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
