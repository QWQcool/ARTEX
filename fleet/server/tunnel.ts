import net from 'node:net';
import type { FleetDB } from './db.js';
import { SSHConnection } from './ssh.js';
import type { TunnelInfo } from './types.js';

interface ActiveTunnel {
  info: TunnelInfo;
  server: net.Server;
  conn: SSHConnection;
}

export class TunnelManager {
  private readonly db: FleetDB;
  private readonly active = new Map<string, ActiveTunnel>();
  private readonly pending = new Map<string, Promise<TunnelInfo>>();

  constructor(db: FleetDB) {
    this.db = db;
  }

  listTunnels(): TunnelInfo[] {
    return Array.from(this.active.values()).map((t) => t.info);
  }

  async ensureTunnel(nodeId: string): Promise<TunnelInfo> {
    const existing = this.active.get(nodeId);
    if (existing && !existing.conn.isClosed() && existing.server.listening) {
      return existing.info;
    }
    if (existing) {
      this.closeTunnel(nodeId);
    }

    const inflight = this.pending.get(nodeId);
    if (inflight) return inflight;

    const promise = this.createTunnel(nodeId).finally(() => {
      this.pending.delete(nodeId);
    });
    this.pending.set(nodeId, promise);
    return promise;
  }

  private async createTunnel(nodeId: string): Promise<TunnelInfo> {
    const node = this.db.getNode(nodeId);
    const secrets = this.db.getNodeSecrets(nodeId);
    if (!node || !secrets) {
      throw new Error(`节点不存在: ${nodeId}`);
    }

    const conn = await SSHConnection.connect(node, secrets);

    const server = net.createServer((socket) => {
      conn
        .forwardOut('127.0.0.1', socket.remotePort || 0, '127.0.0.1', node.artex_port)
        .then((channel) => {
          socket.pipe(channel);
          channel.pipe(socket);

          const cleanup = () => {
            if (!socket.destroyed) socket.destroy();
            try {
              channel.close();
            } catch {
              // ignore
            }
          };

          socket.on('error', cleanup);
          channel.on('error', cleanup);
          socket.on('close', cleanup);
          channel.on('close', cleanup);
        })
        .catch(() => {
          if (!socket.destroyed) socket.destroy();
        });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      conn.close();
      throw new Error('无法分配本地隧道端口');
    }

    const info: TunnelInfo = {
      nodeId: node.id,
      nodeName: node.name,
      localPort: addr.port,
      remoteHost: node.host,
      remotePort: node.artex_port,
      url: `http://127.0.0.1:${addr.port}`,
      createdAt: new Date().toISOString(),
    };

    const entry: ActiveTunnel = { info, server, conn };
    this.active.set(nodeId, entry);

    const teardown = () => {
      if (this.active.get(nodeId) === entry) {
        this.active.delete(nodeId);
      }
      try {
        server.close();
      } catch {
        // ignore
      }
    };

    conn.onClose(teardown);
    server.on('close', () => {
      if (this.active.get(nodeId) === entry) {
        this.active.delete(nodeId);
      }
      conn.close();
    });

    return info;
  }

  closeTunnel(nodeId: string): boolean {
    const entry = this.active.get(nodeId);
    if (!entry) return false;
    this.active.delete(nodeId);
    try {
      entry.server.close();
    } catch {
      // ignore
    }
    entry.conn.close();
    return true;
  }

  closeAll(): void {
    for (const nodeId of Array.from(this.active.keys())) {
      this.closeTunnel(nodeId);
    }
  }
}
