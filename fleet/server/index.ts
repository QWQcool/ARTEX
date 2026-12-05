import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ArtexClient } from './artex-client.js';
import { loadConfig } from './config.js';
import { loadOrCreateMasterKey } from './crypto.js';
import { FleetDB } from './db.js';
import { FleetOrchestrator } from './deployer.js';
import { ReconForgeManager } from './recon-forge.js';
import { createApiApp } from './routes.js';
import { AutoSyncScheduler } from './scheduler.js';
import { TunnelManager } from './tunnel.js';
import { NodeProxyManager } from './node-proxy.js';

function main(): void {
  const config = loadConfig();
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.backupsDir, { recursive: true });
  fs.mkdirSync(config.attachmentsDir, { recursive: true });

  const masterKey = loadOrCreateMasterKey(config.dataDir, config.masterKey);
  const dbPath = path.join(config.dataDir, 'fleet.db');
  const db = new FleetDB(dbPath, masterKey);
  const tunnels = new TunnelManager(db);
  const proxyCookieSecret = crypto
    .createHmac('sha256', masterKey)
    .update('artex-fleet-node-proxy-v1')
    .digest('hex');
  const nodeProxies = new NodeProxyManager(config.host, proxyCookieSecret);
  const artexClient = new ArtexClient(db, tunnels);
  const orchestrator = new FleetOrchestrator(db, config, tunnels, artexClient);
  const reconForge = new ReconForgeManager(db, config);
  const scheduler = new AutoSyncScheduler(db, orchestrator, reconForge);

  const app = createApiApp({
    config,
    db,
    masterKey,
    tunnels,
    nodeProxies,
    artexClient,
    orchestrator,
    scheduler,
    reconForge,
  });

  const server = app.listen(config.port, config.host, () => {
    const displayHost = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
    console.log(`[ArtexFleet] Console listening on http://${displayHost}:${config.port} (bind=${config.host})`);
    console.log(`[ArtexFleet] Data dir: ${config.dataDir}`);
    if (config.adminPassword) {
      console.log('[ArtexFleet] Panel admin password gate: ENABLED');
    }
    scheduler.start();
  });

  nodeProxies.attachUpgradeHandler(server);

  const shutdown = () => {
    console.log('\n[ArtexFleet] Shutting down...');
    scheduler.stop();
    nodeProxies.closeAll();
    tunnels.closeAll();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => {
      db.close();
      process.exit(0);
    }, 3000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
