import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

export const PROXY_NODE_COOKIE = '__fleet_proxy_node';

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

interface TargetEntry {
  targetBaseUrl: string;
  resolver?: () => Promise<string>;
}

const FLEET_EXCLUSIVE_API_PREFIXES = [
  '/api/panel-auth',
  '/api/nodes',
  '/api/tunnels',
  '/api/deploy',
  '/api/jobs',
  '/api/llm-templates',
  '/api/backups',
  '/api/settings/fleet',
  '/api/dispatch',
  '/api/intercepts',
  '/api/cluster',
  '/api/attachments',
  '/api/sessions',
  '/api/reports',
  '/api/sub2api',
  '/api/recon',
] as const;

const ARTEX_SUBPANEL_PREFIXES = [
  '/_next',
  '/function',
  '/system',
  '/dashboard',
  '/chat',
  '/login',
  '/setup',
] as const;

const ARTEX_SUBPANEL_EXACT_FILES = new Set([
  '/logo.png',
  '/logo.svg',
  '/logo.webp',
  '/icon.png',
  '/favicon.ico',
  '/robots.txt',
  '/manifest.json',
  '/manifest.webmanifest',
]);

function matchesSegmentPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeNextPath(raw?: string): string {
  const s = (raw || '').trim();
  if (!s.startsWith('/') || s.startsWith('//') || /[\\\x00-\x1f]/.test(s)) return '/';
  return s;
}

/** Normalize default subpanel entry route to skip ARTEX's blank redirect shell on `/`. */
export function normalizeSubpanelEntryPath(raw?: string): string {
  const sanitized = sanitizeNextPath(raw);
  return sanitized === '/' ? '/function/tasks/' : sanitized;
}

/** Join an upstream base pathname (e.g. `/lxr17ohs7de2f0`) with a request URL without double-prefixing. */
export function joinUpstreamPath(basePathname: string, reqUrl: string): string {
  const cleanBase = (basePathname || '').replace(/\/+$/, '');
  const cleanReq = reqUrl && reqUrl.startsWith('/') ? reqUrl : `/${reqUrl || ''}`;
  if (!cleanBase || cleanBase === '/') return cleanReq;
  if (cleanReq === cleanBase || cleanReq.startsWith(`${cleanBase}?`)) {
    return `${cleanBase}/${cleanReq.slice(cleanBase.length)}`;
  }
  if (cleanReq.startsWith(`${cleanBase}/`)) return cleanReq;
  return `${cleanBase}${cleanReq}`;
}

/** Strip internal loopback origin and upstream base pathname from Location headers so redirects stay inside proxy. */
export function rewriteUpstreamLocationHeader(location: string, upstreamUrl: URL): string {
  let path = location;
  if (/^(?:https?:)?\/\//i.test(location)) {
    let url: URL;
    try {
      url = new URL(location, upstreamUrl);
    } catch {
      return location;
    }
    if (url.origin !== upstreamUrl.origin && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      return location;
    }
    path = url.pathname + url.search + url.hash;
  }
  if (!path.startsWith('/')) return path;
  const base = upstreamUrl.pathname.replace(/\/+$/, '');
  const rest = path.slice(base.length);
  if (base && path.startsWith(base) && (!rest || /^[/?#]/.test(rest))) {
    path = rest.startsWith('/') ? rest : `/${rest}`;
  }
  // A second slash after stripping the mount must never become a new authority.
  return sanitizeNextPath(path);
}

/** Rewrite upstream Set-Cookie Path=/<suffix> to Path=/ when proxied through Fleet's root origin. */
export function rewriteUpstreamSetCookieHeaders(
  setCookies: string | string[] | undefined,
  basePathname: string,
): string | string[] | undefined {
  if (!setCookies) return setCookies;
  const cleanBase = (basePathname || '').replace(/\/+$/, '');
  const cookies = Array.isArray(setCookies) ? setCookies : [setCookies];
  const rewritten = cookies
    .filter((cookie) => ![PROXY_NODE_COOKIE, 'artex_gate'].includes(cookie.split('=', 1)[0].trim()))
    .map((cookie) => cookie
      .replace(/;\s*Domain\s*=[^;]*/gi, '')
      .replace(/(;\s*Path\s*=\s*)([^;]*)/i, (attr, prefix: string, path: string) => {
        if (path === cleanBase) return prefix + '/';
        return cleanBase && path.startsWith(cleanBase + '/') ? prefix + path.slice(cleanBase.length) : attr;
      }));
  return Array.isArray(setCookies) ? rewritten : rewritten[0];
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function stripCookieFromHeader(
  cookieHeader: string | undefined,
  cookieName: string,
): string | undefined {
  if (!cookieHeader) return undefined;
  const kept = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const idx = part.indexOf('=');
      const name = idx > 0 ? part.slice(0, idx).trim() : part;
      return name !== cookieName;
    });
  return kept.length > 0 ? kept.join('; ') : undefined;
}

function upstreamCookies(header?: string): string | undefined {
  return stripCookieFromHeader(stripCookieFromHeader(header, PROXY_NODE_COOKIE), 'artex_gate');
}

export function isFleetExclusiveApiPath(pathname: string): boolean {
  return FLEET_EXCLUSIVE_API_PREFIXES.some((prefix) => matchesSegmentPrefix(pathname, prefix));
}

export function isArtexSubpanelPath(pathname: string, secFetchDest?: string): boolean {
  if (pathname === '/' && secFetchDest === 'iframe') return true;
  if (ARTEX_SUBPANEL_EXACT_FILES.has(pathname)) return true;
  return ARTEX_SUBPANEL_PREFIXES.some((prefix) => matchesSegmentPrefix(pathname, prefix));
}

export function stripFramingHeaders(
  headers: http.IncomingHttpHeaders,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [rawKey, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (
      key === 'x-frame-options' ||
      key === 'transfer-encoding' ||
      key === 'connection' ||
      key === 'keep-alive'
    ) {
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

export function shouldCompressResponse(
  method: string,
  statusCode: number,
  clientAcceptEncoding: string | undefined,
  upstreamHeaders: http.IncomingHttpHeaders,
): boolean {
  if (method.toUpperCase() === 'HEAD' || statusCode !== 200) return false;
  if (!clientAcceptEncoding || !/\bgzip\b/i.test(clientAcceptEncoding)) return false;

  const contentEncoding = Array.isArray(upstreamHeaders['content-encoding'])
    ? upstreamHeaders['content-encoding'].join(', ')
    : String(upstreamHeaders['content-encoding'] || '');
  if (contentEncoding.trim() && contentEncoding.trim().toLowerCase() !== 'identity') {
    return false;
  }

  const rawType = Array.isArray(upstreamHeaders['content-type'])
    ? upstreamHeaders['content-type'][0] || ''
    : String(upstreamHeaders['content-type'] || '');
  const mime = rawType.split(';')[0].trim();
  if (!/^(text\/(?!event-stream)|application\/(x-)?javascript|application\/(json|xml|xhtml\+xml)|image\/svg\+xml)/i.test(mime)) {
    return false;
  }

  const rawLen = Array.isArray(upstreamHeaders['content-length'])
    ? upstreamHeaders['content-length'][0]
    : upstreamHeaders['content-length'];
  if (rawLen !== undefined) {
    const parsedLen = Number.parseInt(String(rawLen), 10);
    if (Number.isFinite(parsedLen) && parsedLen < 1024) {
      return false;
    }
  }
  return true;
}

export function renderProxyErrorHtml(message: string): string {
  const safeMsg = escapeHtml(message || '无法连接到目标 ARTEX 节点');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ARTEX 子面板连接失败</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: system-ui, -apple-system, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; background: #fafafa; color: #18181b; }
    .card { max-width: 460px; width: 100%; border: 1px solid #e4e4e7; border-radius: 12px; padding: 20px 24px; background: #ffffff; box-shadow: 0 4px 20px rgba(0, 0, 0, 0.06); }
    h1 { font-size: 15px; margin: 0 0 8px; }
    p { font-size: 13px; color: #52525b; margin: 0 0 16px; line-height: 1.5; word-break: break-word; }
    button { border: 0; border-radius: 8px; padding: 8px 14px; font-size: 13px; font-weight: 500; cursor: pointer; background: #18181b; color: #fafafa; }
    button:hover { opacity: 0.9; }
    @media (prefers-color-scheme: dark) {
      body { background: #09090b; color: #fafafa; }
      .card { background: #18181b; border-color: #27272a; box-shadow: none; }
      p { color: #a1a1aa; }
      button { background: #fafafa; color: #18181b; }
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>ARTEX 子面板连接暂时中断</h1>
    <p>${safeMsg}</p>
    <button type="button" onclick="window.location.reload()">重新加载</button>
  </div>
</body>
</html>`;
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
        var secure = window.location.protocol === "https:" ? "; Secure" : "";
        if (token) {
          localStorage.setItem("artex_token", token);
          document.cookie = "artex_token=1; path=/; max-age=604800; SameSite=Lax" + secure;
        } else {
          // Clear stale same-origin credentials from any previously viewed node.
          localStorage.removeItem("artex_token");
          document.cookie = "artex_token=; path=/; max-age=0; SameSite=Lax" + secure;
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
  private readonly cookieSecret: string;
  private readonly proxies = new Map<string, ActiveProxy>();
  private readonly pending = new Map<string, Promise<NodeProxyInfo>>();
  private readonly tickets = new Map<string, SsoTicketRecord>();
  private readonly targets = new Map<string, TargetEntry>();
  private readonly agent = new http.Agent({
    keepAlive: true,
    maxSockets: 24,
    maxFreeSockets: 8,
    timeout: 60_000,
  });
  private readonly httpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 24,
    maxFreeSockets: 8,
    timeout: 60_000,
  });
  private fallbackResolver?: (nodeId: string) => Promise<string | null>;

  constructor(bindHost = '127.0.0.1', cookieSecret?: string) {
    this.bindHost = bindHost || '127.0.0.1';
    this.cookieSecret = cookieSecret || crypto.randomBytes(32).toString('hex');
  }

  setFallbackResolver(fn: (nodeId: string) => Promise<string | null>): void {
    this.fallbackResolver = fn;
  }

  registerTarget(nodeId: string, targetBaseUrl: string, resolver?: () => Promise<string>): void {
    const cleanTarget = targetBaseUrl.replace(/\/+$/, '');
    this.targets.set(nodeId, { targetBaseUrl: cleanTarget, resolver });
  }

  unregisterTarget(nodeId: string): void {
    this.targets.delete(nodeId);
  }

  getTargetBasePath(nodeId: string): string | undefined {
    const entry = this.targets.get(nodeId);
    if (!entry?.targetBaseUrl) return undefined;
    try {
      const u = new URL(entry.targetBaseUrl);
      const p = (u.pathname || '').replace(/\/+$/, '');
      return p === '/' ? '' : p;
    } catch {
      return '';
    }
  }

  signProxyCookieValue(nodeId: string): string {
    const encodedId = encodeURIComponent(nodeId);
    const sig = crypto.createHmac('sha256', this.cookieSecret).update(nodeId).digest('base64url');
    return `${encodedId}.${sig}`;
  }

  buildProxySetCookieHeader(nodeId: string, secure = false): string {
    const value = this.signProxyCookieValue(nodeId);
    return `${PROXY_NODE_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  }

  verifyProxyCookie(cookieHeader?: string): string | null {
    const cookies = parseCookies(cookieHeader);
    const raw = cookies[PROXY_NODE_COOKIE];
    if (!raw) return null;
    const dot = raw.lastIndexOf('.');
    if (dot <= 0) return null;

    const encodedId = raw.slice(0, dot);
    const sig = raw.slice(dot + 1);
    let nodeId = '';
    try {
      nodeId = decodeURIComponent(encodedId);
    } catch {
      return null;
    }
    if (!nodeId) return null;

    const expected = crypto.createHmac('sha256', this.cookieSecret).update(nodeId).digest('base64url');
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    return nodeId;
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

  handleSsoBootstrap(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    nodeId: string,
    setProxyCookie = true,
  ): void {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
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

    const headers: http.OutgoingHttpHeaders = {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    };
    if (setProxyCookie) {
      const forwardedProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
      const isSecure = forwardedProto === 'https';
      headers['Set-Cookie'] = this.buildProxySetCookieHeader(nodeId, isSecure);
    }

    const html = renderSsoBootstrapHtml(record.jwt, record.nextPath);
    res.writeHead(200, headers);
    res.end(html);
  }

  async resolveTargetUrl(nodeId: string, forceRefresh = false): Promise<string | null> {
    const entry = this.targets.get(nodeId);
    if (entry && !forceRefresh && entry.targetBaseUrl) {
      return entry.targetBaseUrl;
    }
    if (entry?.resolver) {
      try {
        const refreshed = (await entry.resolver()).replace(/\/+$/, '');
        if (refreshed) {
          entry.targetBaseUrl = refreshed;
          return refreshed;
        }
      } catch {
        // Fall through to fallbackResolver or existing entry
      }
    }
    if (this.fallbackResolver) {
      try {
        const resolved = await this.fallbackResolver(nodeId);
        if (resolved) {
          const clean = resolved.replace(/\/+$/, '');
          this.registerTarget(nodeId, clean, entry?.resolver);
          return clean;
        }
      } catch {
        // Return null below
      }
    }
    return entry?.targetBaseUrl || null;
  }

  private sendProxyError(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    message: string,
  ): void {
    if (res.headersSent) {
      if (!res.destroyed) res.destroy();
      return;
    }
    const accept = Array.isArray(req.headers.accept)
      ? req.headers.accept.join(',')
      : String(req.headers.accept || '');
    if (accept.includes('text/html')) {
      res.writeHead(502, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(renderProxyErrorHtml(message));
      return;
    }
    res.writeHead(502, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ error: message }));
  }

  async proxyHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    nodeId: string,
    explicitTargetUrl?: string,
  ): Promise<void> {
    const initialTarget = explicitTargetUrl
      ? explicitTargetUrl.replace(/\/+$/, '')
      : await this.resolveTargetUrl(nodeId, false);
    if (!initialTarget) {
      this.sendProxyError(req, res, '节点尚未建立代理目标或节点不存在，请重新从总控进入子面板');
      return;
    }

    const method = (req.method || 'GET').toUpperCase();
    const canRetry = !explicitTargetUrl && (method === 'GET' || method === 'HEAD');
    let activeProxyReq: http.ClientRequest | null = null;

    const onAborted = () => {
      activeProxyReq?.destroy();
    };
    const onResClose = () => {
      if (!res.writableEnded) activeProxyReq?.destroy();
    };
    req.once('aborted', onAborted);
    res.once('close', onResClose);

    const attempt = (baseUrl: string, retried: boolean, rootFallback = false): void => {
      if (res.destroyed || res.writableEnded) return;
      const upstreamUrl = new URL(baseUrl);
      const rawReqUrl = req.url || '/';
      const upstreamBasePath = (upstreamUrl.pathname || '').replace(/\/+$/, '');
      const rootFallbackUrl =
        upstreamBasePath && rawReqUrl.startsWith(`${upstreamBasePath}/`)
          ? rawReqUrl.slice(upstreamBasePath.length)
          : rawReqUrl;
      const effectivePath = rootFallback
        ? rootFallbackUrl
        : joinUpstreamPath(upstreamBasePath, rawReqUrl);
      const forwardHeaders: http.OutgoingHttpHeaders = {
        ...req.headers,
        host: upstreamUrl.host,
        'accept-encoding': 'identity',
      };
      delete forwardHeaders['x-frame-options'];

      const cleanedCookie = upstreamCookies(req.headers.cookie);
      if (cleanedCookie) {
        forwardHeaders.cookie = cleanedCookie;
      } else {
        delete forwardHeaders.cookie;
      }

      const isHttps = upstreamUrl.protocol === 'https:';
      const requester = isHttps ? https.request : http.request;
      const proxyReq = requester(
        {
          agent: isHttps ? this.httpsAgent : this.agent,
          hostname: upstreamUrl.hostname.replace(/^\[|\]$/g, ''),
          port: upstreamUrl.port ? Number(upstreamUrl.port) : isHttps ? 443 : 80,
          method,
          path: effectivePath,
          headers: forwardHeaders,
        },
        (proxyRes) => {
          const statusCode = proxyRes.statusCode || 502;
          const reqPathOnly = rawReqUrl.split('?')[0] || '/';
          const strippedPath =
            upstreamBasePath && reqPathOnly.startsWith(`${upstreamBasePath}/`)
              ? reqPathOnly.slice(upstreamBasePath.length)
              : reqPathOnly;
          const isStaticAsset =
            strippedPath.startsWith('/_next/') || ARTEX_SUBPANEL_EXACT_FILES.has(strippedPath);

          if (
            statusCode === 404 &&
            !rootFallback &&
            upstreamBasePath !== '' &&
            effectivePath !== rootFallbackUrl &&
            (method === 'GET' || method === 'HEAD') &&
            isStaticAsset
          ) {
            proxyRes.resume();
            attempt(baseUrl, retried, true);
            return;
          }

          const cleanedHeaders = stripFramingHeaders(proxyRes.headers);

          if (typeof cleanedHeaders.location === 'string') {
            cleanedHeaders.location = rewriteUpstreamLocationHeader(
              cleanedHeaders.location,
              upstreamUrl,
            );
          }

          if (cleanedHeaders['set-cookie'] !== undefined) {
            cleanedHeaders['set-cookie'] = rewriteUpstreamSetCookieHeaders(
              cleanedHeaders['set-cookie'],
              upstreamBasePath,
            );
          }

          if (
            statusCode === 200 &&
            (reqPathOnly.startsWith('/_next/static/') || strippedPath.startsWith('/_next/static/')) &&
            !cleanedHeaders['cache-control']
          ) {
            cleanedHeaders['cache-control'] = 'public, max-age=31536000, immutable';
          }

          const contentType = Array.isArray(proxyRes.headers['content-type'])
            ? proxyRes.headers['content-type'].join('; ')
            : String(proxyRes.headers['content-type'] || '');
          const isSse = contentType.toLowerCase().includes('text/event-stream');
          if (isSse) {
            cleanedHeaders['x-accel-buffering'] = 'no';
            proxyReq.setTimeout(0);
            res.writeHead(statusCode, cleanedHeaders);
            res.flushHeaders?.();
            proxyRes.pipe(res);
            return;
          }

          const clientAcceptEncoding = Array.isArray(req.headers['accept-encoding'])
            ? req.headers['accept-encoding'].join(', ')
            : String(req.headers['accept-encoding'] || '');
          if (shouldCompressResponse(method, statusCode, clientAcceptEncoding, proxyRes.headers)) {
            delete cleanedHeaders['content-length'];
            cleanedHeaders['content-encoding'] = 'gzip';
            const prevVary = cleanedHeaders['vary'];
            const varyStr = Array.isArray(prevVary) ? prevVary.join(', ') : String(prevVary || '');
            if (!/\baccept-encoding\b/i.test(varyStr)) {
              cleanedHeaders['vary'] = varyStr ? `${varyStr}, Accept-Encoding` : 'Accept-Encoding';
            }
            res.writeHead(statusCode, cleanedHeaders);
            const gzip = zlib.createGzip({ level: 6 });
            gzip.on('error', () => {
              if (!res.destroyed) res.destroy();
            });
            proxyRes.on('error', () => {
              gzip.destroy();
              if (!res.destroyed) res.destroy();
            });
            proxyRes.pipe(gzip).pipe(res);
            return;
          }

          res.writeHead(statusCode, cleanedHeaders);
          proxyRes.pipe(res);
        },
      );
      activeProxyReq = proxyReq;

      proxyReq.on('error', (err) => {
        if (!res.headersSent && !retried && canRetry) {
          void this.resolveTargetUrl(nodeId, true).then((refreshed) => {
            if (refreshed) {
              attempt(refreshed, true);
              return;
            }
            this.sendProxyError(req, res, `ARTEX 节点反代连接失败: ${err.message}`);
          });
          return;
        }
        this.sendProxyError(req, res, `ARTEX 节点反代连接失败: ${err.message}`);
      });

      if (method === 'GET' || method === 'HEAD') {
        proxyReq.end();
      } else {
        req.pipe(proxyReq);
      }
    };

    attempt(initialTarget, false);
  }

  async proxyUpgradeRequest(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
    nodeId: string,
    explicitTargetUrl?: string,
  ): Promise<void> {
    const targetUrl = explicitTargetUrl
      ? explicitTargetUrl.replace(/\/+$/, '')
      : await this.resolveTargetUrl(nodeId, false);
    if (!targetUrl) {
      if (!clientSocket.destroyed) clientSocket.destroy();
      return;
    }

    const upstreamUrl = new URL(targetUrl);
    const isHttps = upstreamUrl.protocol === 'https:';
    const port = upstreamUrl.port ? Number(upstreamUrl.port) : isHttps ? 443 : 80;
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: upstreamUrl.host };
    const cookie = upstreamCookies(req.headers.cookie);
    if (cookie) headers.cookie = cookie;
    else delete headers.cookie;

    // Parse the handshake so reserved cookies cannot be set through a 101 response.
    const request = (isHttps ? https : http).request({
      hostname: upstreamUrl.hostname.replace(/^\[|\]$/g, ''),
      port,
      path: joinUpstreamPath(upstreamUrl.pathname, req.url || '/'),
      headers,
      agent: false,
    });
    const writeHeaders = (response: http.IncomingMessage) => {
      const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage}`];
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        const name = response.rawHeaders[i];
        let value = response.rawHeaders[i + 1];
        if (name.toLowerCase() === 'set-cookie') {
          const rewritten = rewriteUpstreamSetCookieHeaders(value, upstreamUrl.pathname);
          if (typeof rewritten !== 'string') continue;
          value = rewritten;
        } else if (name.toLowerCase() === 'location') {
          value = rewriteUpstreamLocationHeader(value, upstreamUrl);
        }
        if (name.toLowerCase() !== 'transfer-encoding') lines.push(`${name}: ${value}`);
      }
      clientSocket.write(lines.join('\r\n') + '\r\n\r\n', 'latin1');
    };
    request.on('upgrade', (response, upstream, initialData) => {
      if (clientSocket.destroyed) return upstream.destroy();
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.once('close', () => upstream.destroy());
      writeHeaders(response);
      if (head.length) upstream.write(head);
      if (initialData.length) clientSocket.write(initialData);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    request.on('response', (response) => {
      writeHeaders(response);
      response.on('error', () => clientSocket.destroy());
      response.pipe(clientSocket);
    });
    request.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => clientSocket.destroy());
    clientSocket.once('close', () => request.destroy());
    request.end();
  }

  attachUpgradeHandler(server: http.Server): void {
    server.on('upgrade', (req, clientSocket, head) => {
      const nodeId = this.verifyProxyCookie(req.headers.cookie);
      if (!nodeId) {
        if (!clientSocket.destroyed) clientSocket.destroy();
        return;
      }
      void this.proxyUpgradeRequest(req, clientSocket as net.Socket, head, nodeId);
    });
  }

  async ensureProxy(nodeId: string, targetBaseUrl: string): Promise<NodeProxyInfo> {
    const cleanTarget = targetBaseUrl.replace(/\/+$/, '');
    this.registerTarget(nodeId, cleanTarget);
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
        this.handleSsoBootstrap(req, res, nodeId, false);
        return;
      }
      void this.proxyHttpRequest(req, res, nodeId, activeRef.targetBaseUrl);
    });

    server.on('upgrade', (req, clientSocket, head) => {
      void this.proxyUpgradeRequest(
        req,
        clientSocket as net.Socket,
        head,
        nodeId,
        activeRef.targetBaseUrl,
      );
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
    this.unregisterTarget(nodeId);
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
    this.targets.clear();
    this.tickets.clear();
    this.agent.destroy();
    this.httpsAgent.destroy();
  }
}
