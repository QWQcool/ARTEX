import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';

export interface NodeProxyInfo {
  nodeId: string;
  port: number;
  targetBaseUrl: string;
  createdAt: string;
}

interface SsoTicketRecord {
  nodeId: string;
  jwt: string;
  nextPath: string;
  expiresAt: number;
}

interface ActiveProxy {
  nodeId: string;
  port: number;
  targetBaseUrl: string;
  createdAt: string;
  server: http.Server;
}

export function sanitizeNextPath(raw?: string): string {
  const s = (raw || '').trim();
  if (!s.startsWith('/') || s.startsWith('//')) return '/';
  return s;
}

export function stripFramingHeaders(
  headers: http.IncomingHttpHeaders,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [rawKey, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (key === 'x-frame-options' || key === 'transfer-encoding' || key === 'connection') {
      continue;
    }
    if (key === 'content-security-policy') {
      const joined = Array.isArray(value) ? value.join('; ') : String(value);
      const cleaned = joined
        .replace(/(?:^|;\s*)frame-ancestors\s+[^;]*(?=;|$)/gi, '')
        .replace(/^\s*;\s*|\s*;\s*$/g, '')
        .replace(/;\s*;/g, ';')
        .trim();
      if (cleaned) {
        out['content-security-policy'] = cleaned;
      }
      continue;
    }
    out[rawKey] = value;
  }
  return out;
}

export function renderSsoBootstrapHtml(jwt: string, nextPath: string): string {
  const safePath = sanitizeNextPath(nextPath);
  const safeJwtJson = JSON.stringify(jwt).replace(/</g, '\\u003c');
  const safePathJson = JSON.stringify(safePath).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ARTEX SSO 接入中...</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #fafafa; color: #18181b; font-size: 13px; }
    @media (prefers-color-scheme: dark) { body { background: #09090b; color: #fafafa; } }
  </style>
</head>
<body>
  <div>正在接入 ARTEX 控制台...</div>
  <script>
    (function () {
      var token = ${safeJwtJson};
      var nextPath = ${safePathJson};
      try {
        if (token) {
          localStorage.setItem("artex_token", token);
        }
      } catch (e) {}
      window.location.replace(nextPath);
    })();
  </script>
</body>
</html>`;
}

export class NodeProxyManager {
  private readonly bindHost: string;
  private readonly proxies = new Map<string, ActiveProxy>();
  private readonly pending = new Map<string, Promise<NodeProxyInfo>>();
  private readonly tickets = new Map<string, SsoTicketRecord>();

  constructor(bindHost = '127.0.0.1') {
    this.bindHost = bindHost || '127.0.0.1';
  }

  listProxies(): NodeProxyInfo[] {
    return Array.from(this.proxies.values()).map((p) => ({
      nodeId: p.nodeId,
      port: p.port,
      targetBaseUrl: p.targetBaseUrl,
      createdAt: p.createdAt,
    }));
  }

  issueSsoTicket(nodeId: string, jwt: string, nextPath = '/'): string {
    const now = Date.now();
    for (const [k, rec] of this.tickets.entries()) {
      if (rec.expiresAt <= now) this.tickets.delete(k);
    }
    const ticket = crypto.randomBytes(24).toString('base64url');
    this.tickets.set(ticket, {
      nodeId,
      jwt,
      nextPath: sanitizeNextPath(nextPath),
      expiresAt: now + 60_000,
    });
    return ticket;
  }

  async ensureProxy(nodeId: string, targetBaseUrl: string): Promise<NodeProxyInfo> {
    const cleanTarget = targetBaseUrl.replace(/\/+$/, '');
    const existing = this.proxies.get(nodeId);
    if (existing && existing.server.listening) {
      existing.targetBaseUrl = cleanTarget;
      return {
        nodeId: existing.nodeId,
        port: existing.port,
        targetBaseUrl: existing.targetBaseUrl,
        createdAt: existing.createdAt,
      };
    }
    if (existing) {
      this.closeProxy(nodeId);
    }

    const inflight = this.pending.get(nodeId);
    if (inflight) return inflight;

    const promise = this.createProxy(nodeId, cleanTarget).finally(() => {
      this.pending.delete(nodeId);
    });
    this.pending.set(nodeId, promise);
    return promise;
  }

  private async createProxy(nodeId: string, targetBaseUrl: string): Promise<NodeProxyInfo> {
    const activeRef: ActiveProxy = {
      nodeId,
      port: 0,
      targetBaseUrl,
      createdAt: new Date().toISOString(),
      server: null as unknown as http.Server,
    };

    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

      if (reqUrl.pathname === '/__fleet_sso') {
        const ticket = reqUrl.searchParams.get('ticket') || '';
        const record = this.tickets.get(ticket);
        if (record) this.tickets.delete(ticket);

        if (!record || record.nodeId !== nodeId || record.expiresAt <= Date.now()) {
          res.writeHead(410, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end('SSO ticket invalid or expired');
          return;
        }

        const html = renderSsoBootstrapHtml(record.jwt, record.nextPath);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      const upstreamUrl = new URL(activeRef.targetBaseUrl);
      const forwardHeaders: http.OutgoingHttpHeaders = {
        ...req.headers,
        host: upstreamUrl.host,
      };
      delete forwardHeaders['x-frame-options'];

      const proxyReq = http.request(
        {
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port ? Number(upstreamUrl.port) : 80,
          method: req.method || 'GET',
          path: req.url || '/',
          headers: forwardHeaders,
        },
        (proxyRes) => {
          const cleanedHeaders = stripFramingHeaders(proxyRes.headers);
          res.writeHead(proxyRes.statusCode || 502, cleanedHeaders);
          proxyRes.pipe(res);
        },
      );

      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: `ARTEX 节点反代连接失败: ${err.message}` }));
        } else if (!res.destroyed) {
          res.destroy();
        }
      });

      req.on('aborted', () => proxyReq.destroy());
      res.on('close', () => {
        if (!res.writableEnded) proxyReq.destroy();
      });

      req.pipe(proxyReq);
    });

    server.on('upgrade', (req, clientSocket, head) => {
      const upstreamUrl = new URL(activeRef.targetBaseUrl);
      const port = upstreamUrl.port ? Number(upstreamUrl.port) : 80;
      const upstreamSocket = net.connect(port, upstreamUrl.hostname, () => {
        const headerLines = [`${req.method || 'GET'} ${req.url || '/'} HTTP/${req.httpVersion}`];
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue;
          const val = k.toLowerCase() === 'host' ? upstreamUrl.host : Array.isArray(v) ? v.join(', ') : v;
          headerLines.push(`${k}: ${val}`);
        }
        headerLines.push('', '');
        upstreamSocket.write(headerLines.join('\r\n'));
        if (head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      });

      const cleanup = () => {
        if (!clientSocket.destroyed) clientSocket.destroy();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      };
      upstreamSocket.on('error', cleanup);
      clientSocket.on('error', cleanup);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, this.bindHost, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('无法分配子面板代理端口');
    }

    activeRef.port = addr.port;
    activeRef.server = server;
    this.proxies.set(nodeId, activeRef);

    server.on('close', () => {
      if (this.proxies.get(nodeId) === activeRef) {
        this.proxies.delete(nodeId);
      }
    });

    return {
      nodeId,
      port: addr.port,
      targetBaseUrl: activeRef.targetBaseUrl,
      createdAt: activeRef.createdAt,
    };
  }

  closeProxy(nodeId: string): boolean {
    const entry = this.proxies.get(nodeId);
    if (!entry) return false;
    this.proxies.delete(nodeId);
    try {
      entry.server.close();
      entry.server.closeAllConnections?.();
    } catch {
      // ignore
    }
    return true;
  }

  closeAll(): void {
    for (const nodeId of Array.from(this.proxies.keys())) {
      this.closeProxy(nodeId);
    }
    this.tickets.clear();
  }
}
