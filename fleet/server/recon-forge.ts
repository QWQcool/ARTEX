import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import type { FleetConfig } from './config.js';
import type { FleetDB } from './db.js';
import { runWithConcurrency } from './deployer.js';
import type {
  ReconAssetTemplateRecord,
  ReconAssetTemplateSheetSpec,
  ReconCandidateItem,
  ReconConfigPublic,
  ReconDomainSummaryItem,
  ReconExcludedItem,
  ReconFunnelStats,
  ReconInstanceItem,
  ReconPresetDefinition,
  ReconPresetId,
  ReconQueryItem,
  ReconRunRecord,
  ReconRunRequest,
  ReconRunSummary,
} from './types.js';
import { buildMultiSheetXlsxBuffer, decodeXmlEntities } from './xlsx-scope.js';

export const RECON_PRESETS: Record<ReconPresetId, ReconPresetDefinition> = {
  n8n: {
    id: 'n8n',
    label: 'n8n 工作流引擎（同款指纹）',
    description: '复刻 n8n 资产测绘报表：Favicon -831756631 + Editor UI + product:n8n + 5678 端口 + 15 个常用子域 + /rest/settings 版本与 SAML/OIDC 识别',
    queries: [
      { tag: 'favicon', query: 'http.favicon.hash:-831756631' },
      { tag: 'editor_marker', query: 'http.html:"n8n-editor-ui"' },
      { tag: 'product', query: 'product:"n8n"' },
      { tag: 'html_5678', query: 'port:5678 http.title:"n8n"' },
    ],
    subdomain_prefixes: [
      'n8n', 'auto', 'automate', 'automation', 'flow',
      'flows', 'workflow', 'workflows', 'hooks', 'webhook',
      'webhooks', 'bot', 'ai', 'app', 'api',
    ],
    probe_ports: [443, 80, 5678],
    probe_path: '/rest/settings',
    match_keywords: ['n8n', 'n8n-editor-ui', 'workflow automation', 'versioncli'],
    default_exclude_tlds: [],
  },
  dify: {
    id: 'dify',
    label: 'Dify LLM 应用平台',
    description: '检索 Dify 控制台与 API 特征，识别系统特性接口与常用 AI/Studio 子域名',
    queries: [
      { tag: 'title_dify', query: 'http.title:"Dify"' },
      { tag: 'html_dify', query: 'http.html:"dify-ai" OR http.html:"console/api/setup"' },
    ],
    subdomain_prefixes: ['dify', 'ai', 'chat', 'app', 'llm', 'agent', 'api', 'studio', 'bot'],
    probe_ports: [443, 80, 5001],
    probe_path: '/console/api/system-features',
    match_keywords: ['dify', 'langgenius', 'sso_enforced'],
    default_exclude_tlds: [],
  },
  openwebui: {
    id: 'openwebui',
    label: 'Open WebUI',
    description: '检索 Open WebUI 与 Ollama Web 入口，探测 /api/config 配置与版本',
    queries: [
      { tag: 'title_owui', query: 'http.title:"Open WebUI"' },
      { tag: 'html_owui', query: 'http.html:"open-webui" OR http.html:"webui/api/config"' },
    ],
    subdomain_prefixes: ['chat', 'ai', 'webui', 'openwebui', 'llm', 'gpt', 'ollama', 'app'],
    probe_ports: [443, 80, 8080, 3000],
    probe_path: '/api/config',
    match_keywords: ['open webui', 'open-webui', 'ollama'],
    default_exclude_tlds: [],
  },
  grafana: {
    id: 'grafana',
    label: 'Grafana 监控面板',
    description: '检索 Grafana 面板指纹与 /api/health 节点版本信息',
    queries: [
      { tag: 'title_grafana', query: 'http.title:"Grafana"' },
      { tag: 'app_grafana', query: 'product:"Grafana" OR (port:3000 http.html:"grafana-app")' },
    ],
    subdomain_prefixes: ['grafana', 'monitor', 'metrics', 'obs', 'status', 'dash', 'logs'],
    probe_ports: [443, 80, 3000],
    probe_path: '/api/health',
    match_keywords: ['grafana', 'database', 'commit'],
    default_exclude_tlds: [],
  },
  custom: {
    id: 'custom',
    label: '自定义指纹 / 纯域名批探',
    description: '自由填入 Shodan 检索式或直接导入待测主域名清单，自定义子域字典与验证路径',
    queries: [],
    subdomain_prefixes: ['app', 'api', 'admin', 'portal', 'auth', 'sso', 'dev'],
    probe_ports: [443, 80],
    probe_path: '/',
    match_keywords: [],
    default_exclude_tlds: [],
  },
};

const TWO_LEVEL_TLDS = new Set([
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'com.cn', 'net.cn', 'org.cn',
  'gov.cn', 'edu.cn', 'co.jp', 'ne.jp', 'or.jp', 'com.au', 'net.au',
  'com.hk', 'com.tw', 'co.kr', 'com.br', 'com.sg', 'co.nz', 'com.mx',
]);

const FREE_DDNS_DOMAINS = new Set([
  'duckdns.org', 'ddns.net', 'no-ip.org', 'no-ip.com', 'no-ip.biz',
  'dynu.net', 'afraid.org', 'ngrok-free.app', 'ngrok.io', 'trycloudflare.com',
  'nip.io', 'sslip.io', 'xip.io', 'hopto.org', 'zapto.org', 'sytes.net',
  'serveo.net', 'loca.lt', 'localtunnel.me', 'myftp.org', 'ddnsfree.com',
  'traefik.me', 'lvh.me', 'localtest.me',
]);

const SHARED_CLOUD_INFRA_DOMAINS = new Set([
  'amazonaws.com', 'amazonaws.com.cn', 'googleusercontent.com', '1e100.net',
  'your-server.de', 'hetzner.de', 'hetzner.company', 'hetzner.cloud',
  'contaboserver.net', 'hostry.com', 'digitalocean.com', 'ondigitalocean.app',
  'linodeusercontent.com', 'linode.com', 'akamai.com', 'akamaitechnologies.com',
  'vultrusercontent.com', 'choopa.net', 'ovh.net', 'ovh.ca', 'ovh.us',
  'kimsufi.com', 'soyoustart.com', 'scaleway.com', 'online.net', 'scw.cloud',
  'colocrossing.com', '16clouds.com', 'hostwindsdns.com', 'secureserver.net',
  'cloudflare.com', 'cloudfront.net', 'pages.dev', 'workers.dev',
  'azure.com', 'cloudapp.net', 'trafficmanager.net', 'azurewebsites.net',
  'railway.app', 'onrender.com', 'render.com', 'vercel.app', 'netlify.app',
  'herokuapp.com', 'fly.dev', 'run.app', 'appspot.com', 'myqcloud.com',
  'aliyuncs.com', 'huaweicloud.com', 'amazonaws-us-gov.com', 'oraclecloud.com',
  'vultur.com', 'timeweb.ru', 'reg.ru', 'beget.com', 'aeza.network',
]);

interface InferredPromptSignals {
  queries: ReconQueryItem[];
  subdomain_prefixes: string[];
  probe_ports: number[];
  probe_path: string;
  match_keywords: string[];
}

function inferReconSignalsFromPrompt(promptText: string): InferredPromptSignals {
  const lower = (promptText || '').toLowerCase();
  const queries: ReconQueryItem[] = [];
  const prefixes = new Set<string>(['app', 'ai', 'api']);
  const ports = new Set<number>([443, 80]);
  const keywords = new Set<string>();
  let probePath = '/';

  const addRule = (
    matched: boolean,
    qs: ReconQueryItem[],
    subs: string[],
    ps: number[],
    kws: string[],
    pPath?: string,
  ) => {
    if (!matched) return;
    for (const q of qs) {
      if (!queries.some((x) => x.query === q.query)) queries.push(q);
    }
    subs.forEach((s) => prefixes.add(s));
    ps.forEach((p) => ports.add(p));
    kws.forEach((k) => keywords.add(k));
    if (pPath && probePath === '/') probePath = pPath;
  };

  addRule(
    /\bn8n\b/.test(lower),
    [
      { tag: 'n8n_favicon', query: 'http.favicon.hash:-831756631' },
      { tag: 'n8n_editor', query: 'http.html:"n8n-editor-ui"' },
    ],
    ['n8n', 'auto', 'automate', 'automation', 'flow', 'flows', 'workflow', 'workflows', 'webhook'],
    [5678],
    ['n8n', 'n8n-editor-ui', 'workflow automation', 'versioncli'],
    '/rest/settings',
  );
  addRule(
    /\blitellm\b/.test(lower),
    [{ tag: 'litellm', query: 'http.title:"LiteLLM" OR http.html:"litellm"' }],
    ['litellm', 'llm', 'proxy', 'gateway', 'openai'],
    [4000],
    ['litellm', 'swagger', 'openai'],
  );
  addRule(
    /\blangflow\b/.test(lower),
    [{ tag: 'langflow', query: 'http.title:"Langflow" OR http.html:"langflow"' }],
    ['langflow', 'flow', 'agent', 'rag'],
    [7860],
    ['langflow'],
  );
  addRule(
    /\bdify\b/.test(lower),
    [{ tag: 'dify', query: 'http.title:"Dify" OR http.html:"dify-ai"' }],
    ['dify', 'chat', 'studio', 'agent', 'bot'],
    [5001],
    ['dify', 'langgenius', 'sso_enforced'],
    '/console/api/system-features',
  );
  addRule(
    /open[\s-]?webui|\bollama\b/.test(lower),
    [{ tag: 'openwebui', query: 'http.title:"Open WebUI" OR http.html:"open-webui"' }],
    ['webui', 'openwebui', 'chat', 'ollama', 'gpt', 'llm'],
    [8080, 3000],
    ['open webui', 'open-webui', 'ollama'],
    '/api/config',
  );
  addRule(
    /\bgrafana\b/.test(lower),
    [{ tag: 'grafana', query: 'http.title:"Grafana" OR product:"Grafana"' }],
    ['grafana', 'monitor', 'metrics', 'dash', 'status'],
    [3000],
    ['grafana', 'database'],
    '/api/health',
  );
  addRule(
    /\bflowise\b/.test(lower),
    [{ tag: 'flowise', query: 'http.title:"Flowise" OR http.html:"flowise"' }],
    ['flowise', 'flow', 'ai'],
    [3000],
    ['flowise'],
  );
  addRule(
    /\bvllm\b|\bcomfyui\b|\bmlflow\b|\bray\b/.test(lower),
    [{ tag: 'ai_infra', query: 'http.title:"MLflow" OR http.title:"ComfyUI" OR http.title:"Ray Dashboard"' }],
    ['mlflow', 'comfy', 'ray', 'vllm', 'gpu', 'inference'],
    [8000, 8188, 8265, 5000],
    ['mlflow', 'comfyui', 'ray', 'vllm'],
  );
  addRule(
    /\bdokploy\b|\bcoolify\b/.test(lower),
    [{ tag: 'paas_panel', query: 'http.title:"Dokploy" OR http.title:"Coolify"' }],
    ['dokploy', 'coolify', 'deploy', 'panel', 'ops'],
    [3000, 8000],
    ['dokploy', 'coolify'],
  );

  if (queries.length === 0) {
    return {
      queries: RECON_PRESETS.n8n.queries,
      subdomain_prefixes: RECON_PRESETS.n8n.subdomain_prefixes,
      probe_ports: RECON_PRESETS.n8n.probe_ports,
      probe_path: RECON_PRESETS.n8n.probe_path,
      match_keywords: RECON_PRESETS.n8n.match_keywords,
    };
  }

  return {
    queries,
    subdomain_prefixes: Array.from(prefixes),
    probe_ports: Array.from(ports),
    probe_path: probePath,
    match_keywords: Array.from(keywords),
  };
}

const CN_COUNTRY_CODES = new Set(['CN', 'HK', 'MO', 'TW']);

export interface ReconHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  finalUrl: string;
}

export interface ReconHttpOptions {
  timeoutMs?: number;
  maxBytes?: number;
  proxyUrl?: string;
  insecureTls?: boolean;
  signal?: AbortSignal;
  redirectsLeft?: number;
  resolvedIp?: string;
}

export interface ReconForgeDeps {
  httpRequest?: (url: string, opts?: ReconHttpOptions) => Promise<ReconHttpResponse>;
  dnsResolve4?: (hostname: string) => Promise<string[]>;
  llmChat?: (systemPrompt: string, userPrompt: string, modelOverride?: string) => Promise<string>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function sanitizeAttachmentFilePart(raw: string): string {
  const cleaned = (raw || '')
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 80);
  return cleaned || 'recon_assets';
}

function extractApexDomain(rawHost: string): string {
  let host = rawHost.trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return '';
  if (host.startsWith('[') || net.isIP(host) !== 0) return '';
  if (host.includes(':')) host = host.split(':')[0];
  if (host.endsWith('.in-addr.arpa') || host.endsWith('.ip6.arpa') || host === 'localhost') return '';
  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) return '';
  const tld = labels[labels.length - 1];
  if (!/^[a-z]{2,15}$/.test(tld)) return '';
  const lastTwo = `${labels[labels.length - 2]}.${tld}`;
  if (TWO_LEVEL_TLDS.has(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

function normalizeHostToken(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (!s) return '';
  if (/^[a-z]+:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = u.hostname.toLowerCase();
    } catch {
      return '';
    }
  } else {
    s = s.split('/')[0].split(':')[0];
  }
  s = s.replace(/^\*\./, '').replace(/\.+$/, '');
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(s)
    ? s
    : '';
}

function parseSeedDomains(text: string): Array<{ apex: string; host: string }> {
  const out: Array<{ apex: string; host: string }> = [];
  const seen = new Set<string>();
  const tokens = (text || '').split(/[\s,;]+/);
  for (const tok of tokens) {
    const clean = tok.trim();
    if (!clean || clean.startsWith('#')) continue;
    const host = normalizeHostToken(clean);
    if (!host) continue;
    const apex = extractApexDomain(host);
    if (!apex) continue;
    const k = `${apex}::${host}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ apex, host });
  }
  return out;
}

function matchesTldList(domain: string, tlds: string[]): boolean {
  const lower = domain.toLowerCase();
  for (const raw of tlds) {
    const clean = raw.trim().toLowerCase().replace(/^\.+/, '');
    if (!clean) continue;
    if (lower === clean || lower.endsWith(`.${clean}`)) return true;
  }
  return false;
}

function hasChineseEntitySignal(text: string): boolean {
  if (!text) return false;
  if (/[\u4e00-\u9fff]{3,}/.test(text)) return true;
  if (/(?:ICP备|公网安备|版权所有|有限公司|股份有限公司|科技公司)/i.test(text)) return true;
  return false;
}

function stripHtmlAndCountWords(html: string): { title: string; wordCount: number } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeXmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim() : '';
  const bodyNoScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!bodyNoScripts) return { title, wordCount: 0 };
  const words = bodyNoScripts.split(/\s+/).filter(Boolean);
  return { title, wordCount: words.length };
}

function connectViaHttpProxy(
  proxyUrlStr: string,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  const p = new URL(proxyUrlStr);
  const proxyHost = p.hostname;
  const proxyPort = Number(p.port || (p.protocol === 'https:' ? 443 : 80));

  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, proxyHost);
    let settled = false;
    let buf = Buffer.alloc(0);

    const cleanup = () => {
      sock.removeListener('data', onData);
      sock.removeListener('error', onErr);
      sock.removeListener('timeout', onTimeout);
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(err);
    };
    const onAbort = () => fail(new Error('Aborted'));
    const onErr = (e: Error) => fail(e);
    const onTimeout = () => fail(new Error('Proxy CONNECT timeout'));
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) {
        if (buf.length > 16384) fail(new Error('Proxy CONNECT header too large'));
        return;
      }
      const head = buf.slice(0, idx).toString('utf8');
      if (!/^HTTP\/1\.[01]\s+200\b/i.test(head)) {
        fail(new Error(`Proxy CONNECT failed: ${head.split('\r\n')[0]}`));
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      sock.setTimeout(0);
      const rest = buf.slice(idx + 4);
      if (rest.length > 0) sock.unshift(rest);
      resolve(sock);
    };

    if (signal?.aborted) {
      fail(new Error('Aborted'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    sock.setTimeout(timeoutMs);
    sock.on('timeout', onTimeout);
    sock.on('error', onErr);
    sock.on('data', onData);
    sock.on('connect', () => {
      const authHeader =
        p.username || p.password
          ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}\r\n`
          : '';
      sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${authHeader}\r\n`);
    });
  });
}

export async function defaultReconHttpRequest(
  rawUrl: string,
  opts: ReconHttpOptions = {},
): Promise<ReconHttpResponse> {
  const timeoutMs = opts.timeoutMs ?? 6000;
  const maxBytes = opts.maxBytes ?? 512 * 1024;
  const redirectsLeft = opts.redirectsLeft ?? 3;
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === 'https:';
  const port = Number(parsed.port || (isHttps ? 443 : 80));

  let tunnelSocket: net.Socket | undefined;
  if (opts.proxyUrl) {
    tunnelSocket = await connectViaHttpProxy(opts.proxyUrl, parsed.hostname, port, timeoutMs, opts.signal);
  }

  return new Promise<ReconHttpResponse>((resolve, reject) => {
    let finished = false;
    let wallTimer: NodeJS.Timeout | null = null;
    const done = (err: Error | null, resVal?: ReconHttpResponse) => {
      if (finished) return;
      finished = true;
      if (wallTimer) clearTimeout(wallTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else if (resVal) resolve(resVal);
    };

    const isShodanApi = /(?:^|\.)shodan\.io$/i.test(parsed.hostname);
    const reqHeaders: Record<string, string> = isShodanApi
      ? {
          Accept: 'application/json',
          'Accept-Encoding': 'gzip, deflate',
        }
      : {
          'User-Agent': 'Mozilla/5.0 (compatible; ArtexFleet-Recon/1.0)',
          Accept: 'application/json, text/html;q=0.9, */*;q=0.8',
          Connection: 'close',
        };

    const customLookup =
      opts.resolvedIp && !tunnelSocket && net.isIPv4(opts.resolvedIp)
        ? ((_hostname: string, lookupOpts: unknown, cb: (...args: unknown[]) => void) => {
            const wantAll = Boolean(
              lookupOpts && typeof lookupOpts === 'object' && (lookupOpts as { all?: boolean }).all,
            );
            if (wantAll) {
              cb(null, [{ address: opts.resolvedIp!, family: 4 }]);
            } else {
              cb(null, opts.resolvedIp!, 4);
            }
          })
        : undefined;

    const reqOpts: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port,
      path: `${parsed.pathname || '/'}${parsed.search || ''}`,
      method: 'GET',
      headers: reqHeaders,
      timeout: timeoutMs,
      ...(isShodanApi ? {} : { agent: false }),
      ...(customLookup ? { lookup: customLookup as https.RequestOptions['lookup'] } : {}),
      ...(tunnelSocket ? { createConnection: () => tunnelSocket! } : {}),
      ...(isHttps ? { servername: parsed.hostname, rejectUnauthorized: !opts.insecureTls } : {}),
    };

    const decodeResponseBody = (rawBuf: Buffer, encodingHeader?: string): string => {
      const enc = (encodingHeader || '').toLowerCase();
      try {
        if (enc.includes('gzip')) {
          return zlib.gunzipSync(rawBuf, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8');
        }
        if (enc.includes('deflate')) {
          return zlib.inflateSync(rawBuf, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8');
        }
      } catch {
        // fallback to raw utf8 if server misreported encoding
      }
      return rawBuf.toString('utf8');
    };

    const transport = isHttps ? https : http;
    const req = transport.request(reqOpts, (res) => {
      const status = res.statusCode ?? 0;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (typeof v === 'string') headers[k.toLowerCase()] = v;
        else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(', ');
      }

      if (status >= 300 && status < 400 && headers.location && redirectsLeft > 0) {
        res.resume();
        let nextUrl = '';
        try {
          nextUrl = new URL(headers.location, rawUrl).toString();
        } catch {
          nextUrl = '';
        }
        if (nextUrl) {
          defaultReconHttpRequest(nextUrl, { ...opts, redirectsLeft: redirectsLeft - 1 })
            .then((r) => done(null, r))
            .catch((e) => done(e instanceof Error ? e : new Error(String(e))));
          return;
        }
      }

      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (chunk: Buffer) => {
        if (total < maxBytes) {
          const slice = total + chunk.length > maxBytes ? chunk.subarray(0, maxBytes - total) : chunk;
          chunks.push(slice);
          total += slice.length;
        }
        if (total >= maxBytes) {
          res.destroy();
        }
      });
      res.on('end', () => {
        done(null, {
          status,
          headers,
          body: decodeResponseBody(Buffer.concat(chunks), headers['content-encoding']),
          finalUrl: rawUrl,
        });
      });
      res.on('close', () => {
        done(null, {
          status,
          headers,
          body: decodeResponseBody(Buffer.concat(chunks), headers['content-encoding']),
          finalUrl: rawUrl,
        });
      });
      res.on('error', (err) => done(err));
    });

    const onAbort = () => {
      req.destroy(new Error('Aborted'));
      done(new Error('Aborted'));
    };

    wallTimer = setTimeout(() => {
      req.destroy(new Error('Wall-clock request timeout'));
      done(new Error('Wall-clock request timeout'));
    }, timeoutMs + 500);

    if (opts.signal?.aborted) {
      req.destroy(new Error('Aborted'));
      done(new Error('Aborted'));
      return;
    }
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => {
      req.destroy(new Error('Request timeout'));
      done(new Error('Request timeout'));
    });
    req.on('error', (err) => done(err));
    req.end();
  });
}

async function defaultDnsResolve4(hostname: string, timeoutMs = 2500): Promise<string[]> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      dns.resolve4(hostname),
      new Promise<string[]>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS timeout')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function testShodanConnection(
  apiKey: string,
  opts: { baseUrl?: string; proxyUrl?: string } = {},
  httpFn: (url: string, o?: ReconHttpOptions) => Promise<ReconHttpResponse> = defaultReconHttpRequest,
): Promise<{
  ok: boolean;
  plan?: string;
  query_credits?: number;
  scan_credits?: number;
  unlocked?: boolean;
  error?: string;
}> {
  const key = apiKey.trim();
  if (!key) return { ok: false, error: '请先填写 Shodan API Key' };
  const baseUrl = (opts.baseUrl || 'https://api.shodan.io').trim().replace(/\/+$/, '');
  const url = `${baseUrl}/api-info?key=${encodeURIComponent(key)}`;
  try {
    const res = await httpFn(url, { timeoutMs: 10000, maxBytes: 1024 * 1024, proxyUrl: opts.proxyUrl });
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(res.body) as Record<string, unknown>;
    } catch {
      // ignore non-json
    }
    if (res.status >= 400) {
      const msg = typeof data.error === 'string' ? data.error : `HTTP ${res.status}`;
      return { ok: false, error: `Shodan 接口返回错误：${msg}` };
    }
    return {
      ok: true,
      plan: String(data.plan || 'unknown'),
      query_credits: Number(data.query_credits ?? 0),
      scan_credits: Number(data.scan_credits ?? 0),
      unlocked: Boolean(data.unlocked),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

interface CandidateBucket {
  domain: string;
  shodanHosts: number;
  querySources: Set<string>;
  countries: Map<string, number>;
  hostnames: Set<string>;
  directTargets: Array<{ ip: string; port: number }>;
  seedPriority: number;
}

export class ReconForgeManager {
  private readonly db: FleetDB;
  private readonly config: FleetConfig;
  private readonly httpRequest: (url: string, opts?: ReconHttpOptions) => Promise<ReconHttpResponse>;
  private readonly dnsResolve4: (hostname: string) => Promise<string[]>;
  private readonly llmChat?: ReconForgeDeps['llmChat'];
  private readonly controllers = new Map<string, AbortController>();

  constructor(db: FleetDB, config: FleetConfig, deps: ReconForgeDeps = {}) {
    this.db = db;
    this.config = config;
    this.httpRequest = deps.httpRequest ?? defaultReconHttpRequest;
    this.dnsResolve4 = deps.dnsResolve4 ?? ((h) => defaultDnsResolve4(h, 4000));
    this.llmChat = deps.llmChat;
  }

  getPresets(): ReconPresetDefinition[] {
    return Object.values(RECON_PRESETS);
  }

  getConfig(): ReconConfigPublic {
    return this.db.getReconConfig();
  }

  hasActiveRun(): boolean {
    return this.controllers.size > 0 || this.db.listReconRuns(5).some((r) => r.status === 'running');
  }

  maybeTriggerAutoForge(): { triggered: boolean; reason: string; run?: ReconRunRecord } {
    const secrets = this.db.getReconSecrets();
    if (!secrets.auto_forge_enabled) {
      return { triggered: false, reason: '自动补仓未开启' };
    }
    const ready = this.db.countReadyAmmoStack();
    const cap = Math.max(1, secrets.stack_capacity || 10);
    if (ready >= cap) {
      return { triggered: false, reason: `堆栈已满 (${ready}/${cap})，自动暂停休眠` };
    }
    if (this.hasActiveRun()) {
      return { triggered: false, reason: '已有正在执行的生成任务' };
    }
    if (!secrets.shodan_api_key) {
      return { triggered: false, reason: '尚未配置 Shodan API Key' };
    }
    const prompt =
      (secrets.default_prompt_id ? this.db.getReconPrompt(secrets.default_prompt_id) : null) ||
      this.db.listReconPrompts()[0] ||
      null;
    const tag = nowIso().slice(5, 10).replace('-', '');
    const seqNum = ready + 1;
    const run = this.startRun({
      title: `auto_assets_${tag}_b${seqNum}`,
      preset: 'n8n',
      prompt_id: prompt?.id || '',
      prompt_text: prompt?.prompt_text || '',
      queries: prompt?.queries && prompt.queries.length > 0 ? prompt.queries : undefined,
      asset_template_id: secrets.default_asset_template_id || 'builtin-n8n-6sheet',
      llm_model: secrets.llm_model || '',
      use_llm_scoring: secrets.use_llm_scoring,
      target_domains_per_bullet: secrets.target_domains_per_bullet,
      top_n: secrets.top_n,
      max_candidates: secrets.max_candidates,
      shodan_pages: secrets.shodan_pages,
      probe_concurrency: secrets.probe_concurrency,
      dedup_with_pool: true,
      push_to_stack: true,
    });
    return { triggered: true, reason: `当前堆栈 ${ready}/${cap}，已自动启动补仓：${run.title}`, run };
  }

  private resolveNewApiEndpoint(modelOverride?: string): { baseUrl: string; apiKey: string; model: string } | null {
    const sub = this.db.getSub2ApiSecrets();
    const tpls = this.db.listLLMTemplates();
    const newApiOrigin = (sub.base_url || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
    const newApiTpls = tpls.filter((t) => {
      if (newApiOrigin && t.base_url.toLowerCase().startsWith(newApiOrigin.toLowerCase())) return true;
      return t.name.toLowerCase().startsWith('new-api/') || t.name.toLowerCase().startsWith('newapi/') || t.name.toLowerCase().startsWith('sub2api/');
    });
    const pickedTpl =
      (modelOverride
        ? newApiTpls.find((t) => t.model.toLowerCase() === modelOverride.toLowerCase()) ||
          tpls.find((t) => t.model.toLowerCase() === modelOverride.toLowerCase())
        : null) ||
      newApiTpls.find((t) => t.is_default) ||
      tpls.find((t) => t.is_default) ||
      newApiTpls[0] ||
      tpls[0] ||
      null;

    if (pickedTpl) {
      const full = this.db.getLLMTemplate(pickedTpl.id);
      if (full && full.base_url && full.api_key) {
        const cleanBase = full.base_url.replace(/\/+$/, '');
        return {
          baseUrl: cleanBase.endsWith('/v1') ? cleanBase : `${cleanBase}/v1`,
          apiKey: full.api_key,
          model: modelOverride || full.model,
        };
      }
    }
    if (newApiOrigin && (sub.client_api_key || sub.admin_api_key)) {
      return {
        baseUrl: `${newApiOrigin}/v1`,
        apiKey: sub.client_api_key || sub.admin_api_key,
        model: modelOverride || 'deepseek-v4.1-flash',
      };
    }
    return null;
  }

  private async callNewApiLlm(systemPrompt: string, userPrompt: string, modelOverride?: string): Promise<string | null> {
    if (this.llmChat) {
      try {
        return await this.llmChat(systemPrompt, userPrompt, modelOverride);
      } catch {
        return null;
      }
    }
    const epPrimary = this.resolveNewApiEndpoint(modelOverride);
    const fallbackTpls = this.db
      .listLLMTemplates()
      .map((t) => this.db.getLLMTemplate(t.id))
      .filter((f): f is NonNullable<typeof f> => Boolean(f && f.base_url && f.api_key))
      .map((f) => {
        const cleanBase = f.base_url.replace(/\/+$/, '');
        return {
          baseUrl: cleanBase.endsWith('/v1') ? cleanBase : `${cleanBase}/v1`,
          apiKey: f.api_key,
          model: f.model,
        };
      });
    const candidates = epPrimary ? [epPrimary, ...fallbackTpls] : fallbackTpls;
    if (candidates.length === 0) return null;

    for (const ep of candidates) {
      if (/\/anthropic/i.test(ep.baseUrl)) continue;
      try {
        const url = `${ep.baseUrl}/chat/completions`;
        const parsed = new URL(url);
        const isHttps = parsed.protocol === 'https:';
        const payload = JSON.stringify({
          model: ep.model,
          temperature: 0.2,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        });
        const body = await new Promise<string>((resolve, reject) => {
          const reqFn = isHttps ? https.request : http.request;
          const r = reqFn(
            {
              hostname: parsed.hostname,
              port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
              path: `${parsed.pathname}${parsed.search}`,
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${ep.apiKey}`,
                'Content-Length': Buffer.byteLength(payload),
              },
              timeout: 25_000,
              rejectUnauthorized: false,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => {
                const txt = Buffer.concat(chunks).toString('utf8');
                if ((res.statusCode || 500) >= 400) {
                  reject(new Error(`HTTP ${res.statusCode}: ${txt.slice(0, 200)}`));
                } else {
                  resolve(txt);
                }
              });
            },
          );
          r.on('timeout', () => r.destroy(new Error('New API LLM timeout')));
          r.on('error', reject);
          r.write(payload);
          r.end();
        });
        const json = JSON.parse(body) as { choices?: Array<{ message?: { content?: string } }> };
        const text = json.choices?.[0]?.message?.content?.trim() || null;
        if (text) return text;
      } catch {
        // try next fallback LLM template
      }
    }
    return null;
  }

  startRun(rawReq: ReconRunRequest): ReconRunRecord {
    const secrets = this.db.getReconSecrets();
    const presetId: ReconPresetId =
      rawReq.preset && rawReq.preset in RECON_PRESETS ? rawReq.preset : 'custom';
    const presetDef = RECON_PRESETS[presetId];
    const promptRec =
      (rawReq.prompt_id ? this.db.getReconPrompt(rawReq.prompt_id) : null) ||
      (!rawReq.preset && !rawReq.queries?.length && !rawReq.seed_domains_text
        ? (secrets.default_prompt_id ? this.db.getReconPrompt(secrets.default_prompt_id) : null) ||
          this.db.listReconPrompts()[0] ||
          null
        : null);
    const effectivePromptText = (rawReq.prompt_text ?? promptRec?.prompt_text ?? '').trim();
    const promptSignals = inferReconSignalsFromPrompt(effectivePromptText);

    const tplId = rawReq.asset_template_id || secrets.default_asset_template_id || 'builtin-n8n-6sheet';
    const tplRec =
      this.db.getReconAssetTemplate(tplId) ||
      this.db.listReconAssetTemplates()[0] ||
      null;

    const baseQueries =
      rawReq.queries && rawReq.queries.length > 0
        ? rawReq.queries
        : effectivePromptText && (!promptRec || effectivePromptText !== promptRec.prompt_text)
          ? promptSignals.queries
          : promptRec && promptRec.queries.length > 0
            ? promptRec.queries
            : effectivePromptText
              ? promptSignals.queries
              : presetDef.queries;

    const queries: ReconQueryItem[] = baseQueries
      .map((q, idx) => ({
        tag: (q.tag || `q${idx + 1}`).trim(),
        query: (q.query || '').trim(),
      }))
      .filter((q) => q.query !== '');

    const prefixes = (rawReq.subdomain_prefixes && rawReq.subdomain_prefixes.length > 0
      ? rawReq.subdomain_prefixes
      : effectivePromptText
        ? promptSignals.subdomain_prefixes
        : presetDef.subdomain_prefixes
    )
      .map((s) => s.trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
      .filter(Boolean);

    const probePorts = (rawReq.probe_ports && rawReq.probe_ports.length > 0
      ? rawReq.probe_ports
      : effectivePromptText
        ? promptSignals.probe_ports
        : presetDef.probe_ports
    )
      .map((n) => Math.round(Number(n)))
      .filter((n) => Number.isFinite(n) && n >= 1 && n <= 65535);

    const seedText = (rawReq.seed_domains_text || '').trim();

    if (queries.length === 0 && !seedText && !effectivePromptText) {
      throw new Error('请填写生成提示词模板或 Shodan 检索条件');
    }
    if (!secrets.shodan_api_key && !seedText) {
      throw new Error('尚未配置 Shodan API Key：请先在上方粘贴 Shodan API Key');
    }

    const effectiveMatchKeywords = (
      rawReq.match_keywords && rawReq.match_keywords.length > 0
        ? rawReq.match_keywords
        : effectivePromptText
          ? promptSignals.match_keywords
          : presetDef.match_keywords
    )
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);

    const sanitizedReq: ReconRunRequest = {
      title: (rawReq.title || `${promptRec?.name || tplRec?.name || presetDef.label.split('（')[0]} ${nowIso().slice(0, 10)}`).trim(),
      preset: presetId,
      queries,
      seed_domains_text: seedText,
      subdomain_prefixes: prefixes,
      probe_ports: probePorts.length > 0 ? probePorts : [443, 80],
      probe_path: (rawReq.probe_path ?? (effectivePromptText ? promptSignals.probe_path : presetDef.probe_path) ?? '/').trim() || '/',
      match_keywords: effectiveMatchKeywords,
      exclude_cn_region: rawReq.exclude_cn_region ?? secrets.default_exclude_cn,
      exclude_ddns: rawReq.exclude_ddns ?? secrets.default_exclude_ddns,
      exclude_cn_entities: rawReq.exclude_cn_entities ?? secrets.default_exclude_cn_entities,
      exclude_tlds: (rawReq.exclude_tlds ?? presetDef.default_exclude_tlds)
        .map((t) => t.trim().toLowerCase().replace(/^\.+/, ''))
        .filter(Boolean),
      include_tlds: (rawReq.include_tlds ?? [])
        .map((t) => t.trim().toLowerCase().replace(/^\.+/, ''))
        .filter(Boolean),
      dedup_with_pool: rawReq.dedup_with_pool ?? secrets.default_dedup_pool,
      max_candidates: Math.max(
        10,
        Math.min(
          5000,
          Math.round(Number(rawReq.max_candidates) || tplRec?.default_max_candidates || secrets.max_candidates || 2231),
        ),
      ),
      shodan_pages: Math.max(0, Math.min(10, Math.round(Number(rawReq.shodan_pages ?? secrets.shodan_pages ?? 2)))),
      prompt_id: rawReq.prompt_id || promptRec?.id || '',
      prompt_text: effectivePromptText,
      asset_template_id: tplRec?.id || tplId,
      llm_model: rawReq.llm_model ?? secrets.llm_model ?? '',
      use_llm_scoring: rawReq.use_llm_scoring ?? secrets.use_llm_scoring,
      target_domains_per_bullet: Math.max(
        10,
        Math.min(
          2000,
          Math.round(
            Number(rawReq.target_domains_per_bullet) ||
              tplRec?.default_target_domains ||
              secrets.target_domains_per_bullet ||
              573,
          ),
        ),
      ),
      top_n: Math.max(
        5,
        Math.min(100, Math.round(Number(rawReq.top_n) || tplRec?.default_top_n || secrets.top_n || 20)),
      ),
      probe_concurrency: Math.max(4, Math.min(64, Math.round(Number(rawReq.probe_concurrency) || secrets.probe_concurrency || 16))),
      push_to_stack: rawReq.push_to_stack !== false,
    };

    const run = this.db.createReconRun({
      title: sanitizedReq.title!,
      preset: presetId,
      config: sanitizedReq,
      progress_note: '排队启动中…',
    });

    const controller = new AbortController();
    this.controllers.set(run.id, controller);

    void this.executeRun(run.id, sanitizedReq, controller.signal).finally(() => {
      this.controllers.delete(run.id);
    });

    return run;
  }

  cancelRun(runId: string): ReconRunRecord | null {
    const existing = this.db.getReconRun(runId);
    if (!existing) return null;
    const ctrl = this.controllers.get(runId);
    if (ctrl) ctrl.abort();
    if (existing.status === 'running') {
      return this.db.updateReconRun(runId, {
        status: 'cancelled',
        stage: 'cancelled',
        progress_note: '任务已被操作员手动中止',
        finished_at: nowIso(),
      });
    }
    return existing;
  }

  private assertNotAborted(signal: AbortSignal): void {
    if (signal.aborted) {
      throw new Error('Recon run cancelled');
    }
  }

  private async executeRun(runId: string, req: ReconRunRequest, signal: AbortSignal): Promise<void> {
    const secrets = this.db.getReconSecrets();
    const funnel: ReconFunnelStats = {
      shodan_queries_run: 0,
      raw_shodan_candidates: 0,
      seed_candidates: 0,
      dedup_skipped_count: 0,
      excluded_cn_region_count: 0,
      excluded_ddns_count: 0,
      excluded_cn_entities_count: 0,
      excluded_tld_count: 0,
      candidate_domains_total: 0,
      subdomain_queries: 0,
      resolved_hosts: 0,
      probed_endpoints: 0,
      verified_instances: 0,
      verified_domains: 0,
    };
    const warnings: string[] = [];
    const excluded: ReconExcludedItem[] = [];

    const checkCancelled = () => this.assertNotAborted(signal);

    try {
      // ── Stage 1: Discover Candidates ──────────────────────────────────────
      this.db.updateReconRun(runId, {
        stage: 'discover',
        progress_note: '阶段 1/5：正在从 Shodan 与种子清单收集候选域名...',
        funnel,
      });

      const candidatesMap = new Map<string, CandidateBucket>();
      const getOrCreateBucket = (domain: string): CandidateBucket => {
        let b = candidatesMap.get(domain);
        if (!b) {
          b = {
            domain,
            shodanHosts: 0,
            querySources: new Set<string>(),
            countries: new Map<string, number>(),
            hostnames: new Set<string>(),
            directTargets: [],
            seedPriority: 0,
          };
          candidatesMap.set(domain, b);
        }
        return b;
      };

      const shodanKey = secrets.shodan_api_key;
      const shodanBase = secrets.shodan_base_url;
      const proxyUrl = secrets.proxy_url || undefined;
      let queries = [...(req.queries || [])];

      if (req.use_llm_scoring !== false && req.prompt_text && shodanKey) {
        const llmRaw = await this.callNewApiLlm(
          'You generate concise Shodan search queries as JSON array [{"tag":"short_tag","query":"shodan_query"}]. Return JSON array only, max 4 items.',
          `Task description:\n${req.prompt_text}\nExisting queries: ${JSON.stringify(queries)}`,
          req.llm_model || undefined,
        );
        if (llmRaw) {
          try {
            const matchJson = /\[[\s\S]*\]/.exec(llmRaw);
            const parsed = JSON.parse(matchJson ? matchJson[0] : llmRaw) as Array<{ tag?: string; query?: string }>;
            if (Array.isArray(parsed) && parsed.length > 0) {
              const valid = parsed
                .map((x, idx) => ({ tag: String(x.tag || `llm_${idx + 1}`).trim(), query: String(x.query || '').trim() }))
                .filter((x) => x.query.length > 2)
                .slice(0, 5);
              if (valid.length > 0) queries = valid;
            }
          } catch {
            // fallback to preset queries cleanly
          }
        }
      }

      if (shodanKey && queries.length > 0) {
        let searchDisabledWarned = false;
        for (const qItem of queries) {
          checkCancelled();
          let effectiveQuery = qItem.query;
          if (req.exclude_cn_region !== false && !/-country:cn\b/i.test(effectiveQuery)) {
            effectiveQuery = `${effectiveQuery} -country:CN -country:HK -country:MO -country:TW`;
          }
          funnel.shodan_queries_run++;
          this.db.updateReconRun(runId, {
            stage: 'discover',
            progress_note: `阶段 1/5：执行 Shodan 查询 [${qItem.tag}] (${funnel.shodan_queries_run}/${queries.length})...`,
            funnel,
          });

          try {
            const countUrl = `${shodanBase}/shodan/host/count?key=${encodeURIComponent(shodanKey)}&query=${encodeURIComponent(effectiveQuery)}&facets=domain:100`;
            const countRes = await this.httpRequest(countUrl, {
              timeoutMs: 12000,
              maxBytes: 8 * 1024 * 1024,
              proxyUrl,
              signal,
            });
            if (countRes.status >= 400) {
              warnings.push(`Shodan count [${qItem.tag}] 返回 HTTP ${countRes.status}`);
            } else {
              const json = JSON.parse(countRes.body) as {
                facets?: { domain?: Array<{ value?: string; count?: number }> };
              };
              const domainFacets = json.facets?.domain || [];
              for (const f of domainFacets) {
                const rawDom = String(f.value || '').trim().toLowerCase();
                const apex = extractApexDomain(rawDom);
                if (!apex || SHARED_CLOUD_INFRA_DOMAINS.has(apex)) continue;
                const bucket = getOrCreateBucket(apex);
                bucket.shodanHosts += Number(f.count || 1);
                bucket.querySources.add(qItem.tag);
                if (rawDom !== apex) bucket.hostnames.add(rawDom);
              }
            }
          } catch (err) {
            if (signal.aborted) throw err;
            warnings.push(`Shodan count [${qItem.tag}] 失败：${err instanceof Error ? err.message : String(err)}`);
          }

          const pages = Math.max(0, Math.min(10, req.shodan_pages ?? 2));
          for (let page = 1; page <= pages; page++) {
            checkCancelled();
            try {
              const searchUrl = `${shodanBase}/shodan/host/search?key=${encodeURIComponent(shodanKey)}&query=${encodeURIComponent(effectiveQuery)}&page=${page}`;
              const searchRes = await this.httpRequest(searchUrl, {
                timeoutMs: 18000,
                maxBytes: 16 * 1024 * 1024,
                proxyUrl,
                signal,
              });
              if (searchRes.status === 401 || searchRes.status === 402 || searchRes.status === 403) {
                if (!searchDisabledWarned) {
                  searchDisabledWarned = true;
                  warnings.push('Shodan /host/search 额度或套餐受限，已自动降级为 facets 域名聚合 + 子域探活');
                }
                break;
              }
              if (searchRes.status >= 400) {
                warnings.push(`Shodan search [${qItem.tag}] p${page} 返回 HTTP ${searchRes.status}`);
                break;
              }
              const sJson = JSON.parse(searchRes.body) as {
                matches?: Array<{
                  ip_str?: string;
                  port?: number;
                  hostnames?: string[];
                  domains?: string[];
                  http?: { host?: string };
                  ssl?: { cert?: { subject?: { CN?: string } } };
                  location?: { country_code?: string };
                }>;
              };
              const matches = sJson.matches || [];
              if (matches.length === 0) break;
              for (const m of matches) {
                const cc = String(m.location?.country_code || '').toUpperCase();
                const rawHostCandidates: string[] = [...(m.hostnames || []), ...(m.domains || [])];
                if (typeof m.http?.host === 'string' && m.http.host.trim()) {
                  rawHostCandidates.push(m.http.host.trim().split(':')[0]);
                }
                if (typeof m.ssl?.cert?.subject?.CN === 'string') {
                  const cn = m.ssl.cert.subject.CN.trim().replace(/^\*\./, '');
                  if (cn.includes('.')) rawHostCandidates.push(cn);
                }
                for (const h of rawHostCandidates) {
                  const apex = extractApexDomain(h);
                  if (!apex || SHARED_CLOUD_INFRA_DOMAINS.has(apex)) continue;
                  const bucket = getOrCreateBucket(apex);
                  bucket.querySources.add(qItem.tag);
                  if (bucket.shodanHosts === 0) bucket.shodanHosts = 1;
                  const cleanH = normalizeHostToken(h);
                  if (cleanH) bucket.hostnames.add(cleanH);
                  if (cc) bucket.countries.set(cc, (bucket.countries.get(cc) ?? 0) + 1);
                  if (m.ip_str && m.port) {
                    if (bucket.directTargets.length < 10) {
                      bucket.directTargets.push({ ip: m.ip_str, port: Number(m.port) });
                    }
                  }
                }
              }
            } catch (err) {
              if (signal.aborted) throw err;
              warnings.push(`Shodan search [${qItem.tag}] 异常：${err instanceof Error ? err.message : String(err)}`);
              break;
            }
          }
        }
      } else if (!shodanKey && queries.length > 0 && req.seed_domains_text) {
        warnings.push('未配置 Shodan API Key，本次仅基于导入种子域名列表执行子域枚举与实机探活');
      }

      funnel.raw_shodan_candidates = candidatesMap.size;

      // Combine manual seed domains
      const seeds = parseSeedDomains(req.seed_domains_text || '');
      let seedAdded = 0;
      for (const s of seeds) {
        const existed = candidatesMap.has(s.apex);
        const bucket = getOrCreateBucket(s.apex);
        if (!existed) seedAdded++;
        bucket.seedPriority = Math.max(bucket.seedPriority, 1);
        bucket.querySources.add('seed');
        if (s.host !== s.apex) bucket.hostnames.add(s.host);
      }
      funnel.seed_candidates = seedAdded;
      funnel.candidate_domains_total = candidatesMap.size;

      // ── Stage 2: Dedup & Exclusion Filtering ──────────────────────────────
      this.db.updateReconRun(runId, {
        stage: 'filter',
        progress_note: `阶段 2/5：正在过滤历史去重池、大中华区及免费 DDNS（共 ${candidatesMap.size} 个候选域名）...`,
        funnel,
      });

      const allBuckets = Array.from(candidatesMap.values()).sort(
        (a, b) => b.shodanHosts - a.shodanHosts || b.seedPriority - a.seedPriority || a.domain.localeCompare(b.domain),
      );

      const poolKeys = req.dedup_with_pool !== false
        ? this.db.findExistingAssetTargets(allBuckets.map((b) => `domain:${b.domain}`))
        : new Set<string>();

      const keptBuckets: CandidateBucket[] = [];
      const excludeTlds = req.exclude_tlds || [];
      const includeTlds = req.include_tlds || [];

      const dominantCountry = (b: CandidateBucket): string => {
        let best = '';
        let max = 0;
        for (const [cc, cnt] of b.countries.entries()) {
          if (cnt > max) {
            max = cnt;
            best = cc;
          }
        }
        return best;
      };

      for (const b of allBuckets) {
        checkCancelled();
        const cc = dominantCountry(b);

        if (poolKeys.has(`domain:${b.domain}`)) {
          funnel.dedup_skipped_count++;
          continue;
        }
        if (excludeTlds.length > 0 && matchesTldList(b.domain, excludeTlds)) {
          funnel.excluded_tld_count++;
          continue;
        }
        if (includeTlds.length > 0 && !matchesTldList(b.domain, includeTlds)) {
          funnel.excluded_tld_count++;
          continue;
        }
        if (
          req.exclude_ddns !== false &&
          (FREE_DDNS_DOMAINS.has(b.domain) || SHARED_CLOUD_INFRA_DOMAINS.has(b.domain))
        ) {
          funnel.excluded_ddns_count++;
          excluded.push({
            domain: b.domain,
            reason: SHARED_CLOUD_INFRA_DOMAINS.has(b.domain) ? '云基础设施泛解析后缀' : '免费 DDNS 域名',
            country: cc || '未知',
            note: '共享基础设施或动态域名，自动排除噪音',
          });
          continue;
        }
        if (
          req.exclude_cn_region !== false &&
          (CN_COUNTRY_CODES.has(cc) || /\.(?:cn|hk|mo|tw)$/i.test(b.domain))
        ) {
          funnel.excluded_cn_region_count++;
          excluded.push({
            domain: b.domain,
            reason: '大中华区托管/后缀',
            country: cc || 'CN/HK/MO/TW',
            note: '符合排除 CN/HK/MO/TW 规则',
          });
          continue;
        }
        keptBuckets.push(b);
      }

      const maxCandidates = req.max_candidates || 300;
      const activeBuckets = keptBuckets.slice(0, maxCandidates);
      if (keptBuckets.length > maxCandidates) {
        warnings.push(`过滤后共 ${keptBuckets.length} 个候选域名，已按权重截取 Top ${maxCandidates} 进行子域与实机探活`);
      }

      // ── Stage 3: Concurrent Subdomain DNS Enumeration ─────────────────────
      this.db.updateReconRun(runId, {
        stage: 'dns',
        progress_note: `阶段 3/5：正在对 ${activeBuckets.length} 个域名执行并发子域 DNS 解析...`,
        funnel,
      });

      const prefixes = (req.subdomain_prefixes || []).slice(0, 8);
      const shodanKnownHosts = new Set<string>();
      const dnsTargets: Array<{ domain: string; host: string; fromShodan: boolean }> = [];
      const seenHosts = new Set<string>();
      for (const b of activeBuckets) {
        for (const sh of b.hostnames) shodanKnownHosts.add(sh);
        const hostList: Array<{ host: string; fromShodan: boolean }> = [
          { host: b.domain, fromShodan: true },
          ...Array.from(b.hostnames).map((h) => ({ host: h, fromShodan: true })),
          ...prefixes.map((p) => ({ host: `${p}.${b.domain}`, fromShodan: false })),
        ];
        for (const item of hostList) {
          if (seenHosts.has(item.host)) continue;
          seenHosts.add(item.host);
          dnsTargets.push({ domain: b.domain, host: item.host, fromShodan: item.fromShodan });
        }
      }

      funnel.subdomain_queries = dnsTargets.length;
      const rawResolvedHosts: Array<{ domain: string; host: string; ips: string[]; fromShodan: boolean }> = [];

      await runWithConcurrency(dnsTargets, 64, async (item) => {
        checkCancelled();
        try {
          const ips = await this.dnsResolve4(item.host);
          if (Array.isArray(ips) && ips.length > 0) {
            rawResolvedHosts.push({
              domain: item.domain,
              host: item.host,
              ips: [...new Set(ips)].sort(),
              fromShodan: item.fromShodan,
            });
          }
        } catch {
          // NXDOMAIN / timeout
        }
      });

      // Collapse wildcard DNS duplicates per (domain, IP set) while keeping Shodan-confirmed hosts
      const syntheticPerIpKey = new Map<string, number>();
      const resolvedHosts: Array<{ domain: string; host: string; ips: string[] }> = [];
      const apexIpMap = new Map<string, string>();
      for (const rh of rawResolvedHosts) {
        if (rh.host === rh.domain && rh.ips[0]) {
          apexIpMap.set(rh.domain, rh.ips[0]);
        }
        if (rh.fromShodan || shodanKnownHosts.has(rh.host)) {
          resolvedHosts.push({ domain: rh.domain, host: rh.host, ips: rh.ips });
          continue;
        }
        const ipKey = `${rh.domain}|${rh.ips.join(',')}`;
        const seenCnt = syntheticPerIpKey.get(ipKey) ?? 0;
        if (seenCnt >= 1) continue;
        syntheticPerIpKey.set(ipKey, seenCnt + 1);
        resolvedHosts.push({ domain: rh.domain, host: rh.host, ips: rh.ips });
      }

      funnel.resolved_hosts = resolvedHosts.length;

      // ── Stage 4: Live HTTP/API Fingerprinting + Apex Business Site Check ──
      this.db.updateReconRun(runId, {
        stage: 'probe',
        progress_note: `阶段 4/5：已去重泛解析并锁定 ${resolvedHosts.length} 个候选主机，正在并发测活...`,
        funnel,
      });

      const probePorts = req.probe_ports || [443, 80, 5678];
      const probePath = req.probe_path || '/';
      const matchKeywords = req.match_keywords || [];
      const isN8nPreset = req.preset === 'n8n' || probePath === '/rest/settings';

      const verifiedInstances: ReconInstanceItem[] = [];
      const liveVerifiedDomains = new Set<string>();
      const probeEndpoint = async (
        scheme: 'http' | 'https',
        host: string,
        port: number,
        resolvedIp?: string,
      ): Promise<ReconInstanceItem | null> => {
        const portPart = (scheme === 'https' && port === 443) || (scheme === 'http' && port === 80) ? '' : `:${port}`;
        const origin = `${scheme}://${host}${portPart}`;
        funnel.probed_endpoints++;
        try {
          const homeRes = await this.httpRequest(`${origin}/`, {
            timeoutMs: 3200,
            maxBytes: 192 * 1024,
            insecureTls: true,
            resolvedIp,
            signal,
          });
          if (homeRes.status === 0 || homeRes.status >= 500) return null;

          let settingsObj: Record<string, unknown> | null = null;
          let settingsBody = '';
          if (probePath && probePath !== '/') {
            const pathUrl = `${origin}${probePath.startsWith('/') ? probePath : `/${probePath}`}`;
            try {
              const sRes = await this.httpRequest(pathUrl, {
                timeoutMs: 2500,
                maxBytes: 128 * 1024,
                insecureTls: true,
                resolvedIp,
                signal,
              });
              if (sRes.status >= 200 && sRes.status < 400) {
                settingsBody = sRes.body;
                try {
                  const parsed = JSON.parse(sRes.body) as Record<string, unknown>;
                  settingsObj = (parsed.data && typeof parsed.data === 'object'
                    ? (parsed.data as Record<string, unknown>)
                    : parsed);
                } catch {
                  // non-json endpoint
                }
              }
            } catch {
              // ignore secondary endpoint timeout
            }
          }

          const combinedText = `${homeRes.body}\n${settingsBody}`.toLowerCase();
          const hasSettingsSignal = Boolean(
            settingsObj &&
              (settingsObj.versionCli !== undefined ||
                settingsObj.userManagement !== undefined ||
                settingsObj.sso_enforced !== undefined),
          );
          const matchedKeyword =
            matchKeywords.length === 0
              ? homeRes.status >= 200 && homeRes.status < 400
              : matchKeywords.some((kw) => combinedText.includes(kw));

          if (!hasSettingsSignal && !matchedKeyword) return null;

          const { title } = stripHtmlAndCountWords(homeRes.body);
          let pageVersion = '';
          const sentryVer = /\bn8n@(\d+\.\d+\.\d+)\b/i.exec(homeRes.body) || /\bversion["':\s=]+v?(\d+\.\d+\.\d+)\b/i.exec(homeRes.body);
          if (sentryVer?.[1]) pageVersion = sentryVer[1];

          let settingsVersion = '';
          let authMethod = 'email';
          if (settingsObj) {
            if (typeof settingsObj.versionCli === 'string') settingsVersion = settingsObj.versionCli;
            else if (typeof settingsObj.version === 'string') settingsVersion = settingsObj.version;

            const um = settingsObj.userManagement as Record<string, unknown> | undefined;
            const rawAuth = String(
              um?.authenticationMethod || settingsObj.authenticationMethod || settingsObj.authMethod || '',
            ).toLowerCase();
            if (rawAuth.includes('saml')) authMethod = 'saml';
            else if (rawAuth.includes('oidc')) authMethod = 'oidc';
            else if (rawAuth.includes('ldap')) authMethod = 'ldap';
            else if (rawAuth.includes('email')) authMethod = 'email';
            else if (rawAuth) authMethod = rawAuth;
          }

          if (authMethod === 'email') {
            if (/\bsaml\b/i.test(combinedText) && (isN8nPreset || /sso/i.test(combinedText))) authMethod = 'saml';
            else if (/\boidc\b/i.test(combinedText) && /sso/i.test(combinedText)) authMethod = 'oidc';
          }

          const sso: '是' | '否' = authMethod === 'saml' || authMethod === 'oidc' ? '是' : '否';
          const effectiveTitle = title || (isN8nPreset ? 'n8n.io - Workflow Automation' : host);

          return {
            domain: '',
            host,
            url: `${origin}/`,
            ips: [],
            port,
            page_version: pageVersion,
            settings_version: settingsVersion,
            auth_method: authMethod,
            sso,
            title: effectiveTitle,
            status_code: homeRes.status,
          };
        } catch {
          return null;
        }
      };

      const probeConcurrency = Math.max(8, Math.min(64, req.probe_concurrency ? Math.max(28, req.probe_concurrency) : 32));
      const stdPorts = probePorts.filter((p) => p === 443 || p === 80);
      const altPorts = probePorts.filter((p) => p !== 443 && p !== 80).slice(0, 1);
      const orderedPorts = [...new Set([...stdPorts, ...altPorts])];
      let completedHosts = 0;

      await runWithConcurrency(resolvedHosts, probeConcurrency, async (rh) => {
        checkCancelled();
        let matchedHost = false;
        const primaryIp = rh.ips[0];
        for (const port of orderedPorts) {
          if (matchedHost) break;
          const schemes: Array<'https' | 'http'> =
            port === 443 ? ['https'] : ['http'];
          for (const scheme of schemes) {
            checkCancelled();
            const hit = await probeEndpoint(scheme, rh.host, port, primaryIp);
            if (hit) {
              hit.domain = rh.domain;
              hit.ips = rh.ips;
              verifiedInstances.push(hit);
              liveVerifiedDomains.add(rh.domain);
              matchedHost = true;
              break;
            }
          }
        }
        completedHosts++;
        if (completedHosts % 20 === 0 || completedHosts === resolvedHosts.length) {
          funnel.verified_instances = verifiedInstances.length;
          funnel.verified_domains = liveVerifiedDomains.size;
          this.db.updateReconRun(runId, {
            stage: 'probe',
            progress_note: `阶段 4/5：已探测 ${completedHosts}/${resolvedHosts.length} 主机，当前命中 ${liveVerifiedDomains.size} 个有效域名...`,
            funnel,
          });
        }
      });

      // Group instances by domain and probe apex homepages for business positioning & CJK entity filter
      const byDomain = new Map<string, ReconInstanceItem[]>();
      for (const inst of verifiedInstances) {
        const arr = byDomain.get(inst.domain) || [];
        arr.push(inst);
        byDomain.set(inst.domain, arr);
      }

      const siteInfoByDomain = new Map<string, { title: string; wordCount: number }>();
      const verifiedDomainsRaw = Array.from(byDomain.keys());

      await runWithConcurrency(verifiedDomainsRaw, 24, async (dom) => {
        checkCancelled();
        const domIp = apexIpMap.get(dom);
        for (const scheme of ['https', 'http'] as const) {
          try {
            const res = await this.httpRequest(`${scheme}://${dom}/`, {
              timeoutMs: 2800,
              maxBytes: 160 * 1024,
              insecureTls: true,
              resolvedIp: domIp,
              signal,
            });
            if (res.status > 0 && res.status < 500) {
              const info = stripHtmlAndCountWords(res.body);
              siteInfoByDomain.set(dom, info);
              return;
            }
          } catch {
            // try fallback scheme
          }
        }
      });

      const finalInstances: ReconInstanceItem[] = [];
      const domainSummaries: ReconDomainSummaryItem[] = [];
      const verifiedDomainSet = new Set<string>();
      const bucketByDomain = new Map(activeBuckets.map((b) => [b.domain, b]));

      for (const dom of verifiedDomainsRaw) {
        const insts = byDomain.get(dom) || [];
        const bucket = bucketByDomain.get(dom);
        const cc = bucket ? dominantCountry(bucket) || '未知' : '未知';
        const site = siteInfoByDomain.get(dom) || { title: insts[0]?.title || '', wordCount: 0 };

        if (req.exclude_cn_entities !== false && hasChineseEntitySignal(site.title)) {
          funnel.excluded_cn_entities_count++;
          excluded.push({
            domain: dom,
            reason: '中文站点/中国市场主体',
            country: cc,
            note: site.title.slice(0, 80),
          });
          continue;
        }

        verifiedDomainSet.add(dom);
        finalInstances.push(...insts);

        const uniqueIps = new Set(insts.flatMap((i) => i.ips));
        const hasSso = insts.some((i) => i.sso === '是');
        const authSet = Array.from(new Set(insts.map((i) => i.auth_method || 'email')));
        const version =
          insts.map((i) => i.settings_version || i.page_version).find(Boolean) || '未知';
        const primaryHost = insts[0]?.host || dom;

        let score = 35;
        if (hasSso) score += 25;
        score += Math.min(15, uniqueIps.size * 4);
        score += Math.min(10, Math.max(0, insts.length - 1) * 5);
        if (site.wordCount >= 500) score += 10;
        else if (site.wordCount >= 100) score += 5;
        if (site.title && site.title.length >= 6) score += 5;
        score = Math.max(10, Math.min(99, score));

        domainSummaries.push({
          rank: 0,
          domain: dom,
          country: cc,
          primary_host: primaryHost,
          instance_count: insts.length,
          unique_ips: uniqueIps.size,
          version,
          auth_summary: authSet.join('/'),
          sso: hasSso ? '是' : '否',
          site_title: site.title || primaryHost,
          word_count: site.wordCount,
          score,
          business_note: site.title || primaryHost,
        });
      }

      domainSummaries.sort((a, b) => b.score - a.score || b.unique_ips - a.unique_ips || a.domain.localeCompare(b.domain));
      domainSummaries.forEach((d, idx) => {
        d.rank = idx + 1;
      });

      funnel.verified_instances = finalInstances.length;
      funnel.verified_domains = domainSummaries.length;

      // ── Stage 5: Statistics & 6-Sheet OpenXML .xlsx Generation ────────────
      this.db.updateReconRun(runId, {
        stage: 'build_xlsx',
        progress_note: `阶段 5/5：正在生成 6-Sheet 资产测绘 .xlsx（验证 ${finalInstances.length} 个实例 / ${domainSummaries.length} 个域名）...`,
        funnel,
      });

      const authBreakdown: Record<string, number> = {};
      const versionCounts = new Map<string, number>();
      const countryCounts = new Map<string, number>();

      for (const inst of finalInstances) {
        const a = inst.auth_method || 'email';
        authBreakdown[a] = (authBreakdown[a] ?? 0) + 1;
        const v = inst.settings_version || inst.page_version || '未知';
        versionCounts.set(v, (versionCounts.get(v) ?? 0) + 1);
      }
      for (const dom of domainSummaries) {
        const c = dom.country || '未知';
        countryCounts.set(c, (countryCounts.get(c) ?? 0) + 1);
      }

      const topVersions = Array.from(versionCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([version, count]) => ({ version, count }));
      const topCountries = Array.from(countryCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([country, count]) => ({ country, count }));

      const topNLimit = Math.max(5, Math.min(100, Number(req.top_n) || 20));
      const targetDomainsCap = Math.max(10, Math.min(2000, Number(req.target_domains_per_bullet) || 573));

      const cappedDomainSummaries = domainSummaries.slice(0, targetDomainsCap);
      const top20 = cappedDomainSummaries.slice(0, topNLimit);
      const allCandidates: ReconCandidateItem[] = allBuckets.map((b) => ({
        domain: b.domain,
        shodan_hosts: b.shodanHosts,
        query_sources: Array.from(b.querySources).join(','),
        verified_live: verifiedDomainSet.has(b.domain) ? '是' : '否',
        country: dominantCountry(b) || '未知',
      }));

      const todayStr = nowIso().slice(0, 10);
      const overviewRows: Array<Array<string | number>> = [
        ['批次标题', req.title || 'ArtexFleet 资产测绘报表'],
        ['生成日期', todayStr],
        ['测绘指纹', (req.queries || []).map((q) => `${q.tag}: ${q.query}`).join(' ／ ') || '种子域名直接测绘'],
        [
          '漏斗统计',
          `Shodan候选 ${funnel.raw_shodan_candidates} + 种子新增 ${funnel.seed_candidates} → 过滤后探测 ${activeBuckets.length} 域名 → ${funnel.subdomain_queries} 次子域解析 → ${funnel.resolved_hosts} 个解析主机 → 在线验证 ${funnel.verified_instances} 个实例 → ${funnel.verified_domains} 个有效域名`,
        ],
        [
          '实例认证分布',
          Object.entries(authBreakdown)
            .map(([k, v]) => `${k} ${v}`)
            .join(' ／ ') || '无在线实例',
        ],
        ['版本分布 Top5', topVersions.map((v) => `${v.version}(${v.count})`).join(', ') || '无'],
        ['托管国家 Top6', topCountries.map((c) => `${c.country} ${c.count}`).join(', ') || '无'],
        [
          '排除与去重',
          `历史去重跳过 ${funnel.dedup_skipped_count} ／ 大中华区托管 ${funnel.excluded_cn_region_count} ／ 中文主体 ${funnel.excluded_cn_entities_count} ／ 免费 DDNS ${funnel.excluded_ddns_count} ／ 后缀过滤 ${funnel.excluded_tld_count}`,
        ],
        [
          '局限与说明',
          warnings.length > 0
            ? warnings.join('；')
            : '单时点在线探活快照；本文件由 ArtexFleet 造弹工坊自动生成，可直接导入「大表智能拆弹」自动忽略概览/排除清单/全量候选域名表。',
        ],
      ];

      const tplForExport: ReconAssetTemplateRecord | null =
        (req.asset_template_id ? this.db.getReconAssetTemplate(req.asset_template_id) : null) ||
        this.db.listReconAssetTemplates()[0] ||
        null;

      const firstInstByDomain = new Map<string, ReconInstanceItem>();
      for (const inst of finalInstances) {
        if (!firstInstByDomain.has(inst.domain)) firstInstByDomain.set(inst.domain, inst);
      }

      const mapDomainRowToHeaders = (
        d: ReconDomainSummaryItem,
        headers: string[],
      ): Array<string | number> => {
        const firstInst = firstInstByDomain.get(d.domain);
        return headers.map((rawH, colIdx) => {
          const h = rawH.trim().toLowerCase();
          if (h === '#' || /^(?:序号|排名|rank|no\.?|id)$/.test(h)) return d.rank;
          if (/访问地址|url|链接|link|endpoint/.test(h)) {
            return firstInst?.url || `https://${d.primary_host}/`;
          }
          if (/主实例|实例主机|n8n\s*实例|n8n\s*主机|主机|子域|host|primary/.test(h)) {
            return d.primary_host;
          }
          if (/域名|主域|根域|domain/.test(h)) return d.domain;
          if (/托管|国家|地区|country|region/.test(h)) return d.country;
          if (/业务定位|站点标题|标题|title/.test(h)) return d.site_title;
          if (/版本|version/.test(h)) return d.version;
          if (/认证|鉴权|auth/.test(h)) return d.auth_summary;
          if (/sso|单点/.test(h)) return d.sso;
          if (/实例数|instances/.test(h)) return d.instance_count;
          if (/独立\s*ip|unique/.test(h)) return d.unique_ips;
          if (/\bip\b/.test(h)) return firstInst?.ips.join(', ') || d.unique_ips;
          if (/词数|字数|word/.test(h)) return d.word_count;
          if (/量化分|评分|得分|权重|score/.test(h)) return d.score;
          if (colIdx === 0) return d.domain;
          return '';
        });
      };

      const mapInstanceRowToHeaders = (
        inst: ReconInstanceItem,
        rowIdx: number,
        headers: string[],
      ): Array<string | number> =>
        headers.map((rawH, colIdx) => {
          const h = rawH.trim().toLowerCase();
          if (h === '#' || /^(?:序号|rank|no\.?)$/.test(h)) return rowIdx + 1;
          if (/访问地址|地址|url|链接|link|endpoint/.test(h)) return inst.url;
          if (/实例主机|n8n\s*主机|n8n\s*实例|主机|子域|host/.test(h)) return inst.host;
          if (/域名|主域|根域|domain/.test(h)) return inst.domain;
          if (/端口|port/.test(h)) return inst.port;
          if (/\bip\b/.test(h)) return inst.ips.join(', ');
          if (/settings\s*版本|接口版本/.test(h)) return inst.settings_version;
          if (/页面版本|前端版本/.test(h)) return inst.page_version;
          if (/版本|version/.test(h)) return inst.settings_version || inst.page_version;
          if (/认证|鉴权|auth/.test(h)) return inst.auth_method;
          if (/sso|单点/.test(h)) return inst.sso;
          if (/状态码|status/.test(h)) return inst.status_code;
          if (/标题|title/.test(h)) return inst.title;
          if (colIdx === 0) return inst.domain;
          if (colIdx === 1) return inst.url;
          return '';
        });

      const defaultSheetSpecs: ReconAssetTemplateSheetSpec[] = [
        { name: '概览', headers: ['维度', '详情与指标'], sample_row_count: 10 },
        {
          name: 'Top20新资产',
          headers: ['#', '域名', '托管', '业务定位（站点标题）', '主实例', '版本', '认证', '独立IP', '站点词数', '量化分'],
          sample_row_count: topNLimit,
        },
        {
          name: '域名汇总_新批',
          headers: ['#', '域名', '托管', '主实例主机', '实例数', '独立IP', '版本', '认证', 'SSO', '站点标题', '词数', '量化分'],
          sample_row_count: targetDomainsCap,
        },
        {
          name: '实例明细_新批',
          headers: ['域名', '实例主机', 'IP', '页面版本', 'settings版本', '认证', 'SSO', '访问地址', '标题'],
        },
        { name: '排除清单', headers: ['域名', '排除原因', '托管', '备注'] },
        { name: '全量候选域名', headers: ['域名', 'Shodan佐证主机数', '查询来源', '是否在线验证'] },
      ];

      const activeSpecs =
        tplForExport && Array.isArray(tplForExport.sheets) && tplForExport.sheets.length > 0
          ? tplForExport.sheets
          : defaultSheetSpecs;

      const renderedSheets = activeSpecs.map((spec) => {
        const sName = spec.name.trim() || 'Sheet1';
        const lowerName = sName.toLowerCase();
        const headers =
          spec.headers && spec.headers.length > 0
            ? spec.headers
            : ['域名', '主实例主机', '访问地址', '版本', '认证', '站点标题'];

        if (/(?:概览|overview|summary|说明|统计|readme)/i.test(lowerName)) {
          return {
            name: sName,
            headers,
            rows: overviewRows.map((pair) => {
              if (headers.length <= 1) return [`${pair[0]}: ${pair[1]}`];
              const padded: Array<string | number> = [pair[0], pair[1]];
              while (padded.length < headers.length) padded.push('');
              return padded.slice(0, headers.length);
            }),
          };
        }

        if (/(?:排除|exclude|blacklist|ignore|skip)/i.test(lowerName)) {
          return {
            name: sName,
            headers,
            rows: excluded.map((e) =>
              headers.map((rawH, idx) => {
                const h = rawH.trim().toLowerCase();
                if (/域名|domain/.test(h)) return e.domain;
                if (/原因|reason/.test(h)) return e.reason;
                if (/托管|国家|country/.test(h)) return e.country;
                if (/备注|说明|note/.test(h)) return e.note;
                return [e.domain, e.reason, e.country, e.note][idx] ?? '';
              }),
            ),
          };
        }

        if (/(?:全量候选|候选|candidate)/i.test(lowerName)) {
          return {
            name: sName,
            headers,
            rows: allCandidates.map((c) =>
              headers.map((rawH, idx) => {
                const h = rawH.trim().toLowerCase();
                if (/域名|domain/.test(h)) return c.domain;
                if (/主机数|shodan|count/.test(h)) return c.shodan_hosts;
                if (/来源|source|query/.test(h)) return c.query_sources;
                if (/在线|验证|verified|live/.test(h)) return c.verified_live;
                if (/托管|国家|country/.test(h)) return c.country;
                return [c.domain, c.shodan_hosts, c.query_sources, c.verified_live][idx] ?? '';
              }),
            ),
          };
        }

        if (/top\s*\d*|精选/i.test(lowerName)) {
          const cap = spec.sample_row_count && spec.sample_row_count >= 3 ? spec.sample_row_count : topNLimit;
          const topSlice = domainSummaries.slice(0, cap);
          return {
            name: sName,
            headers,
            rows: topSlice.map((d) => mapDomainRowToHeaders(d, headers)),
          };
        }

        const headerJoined = headers.join('|').toLowerCase();
        const looksLikeInstances =
          /(?:实例|明细|detail|instance|endpoint)/i.test(lowerName) ||
          (/settings|页面版本|端口|port/.test(headerJoined) && !/实例数|量化分/.test(headerJoined));

        if (looksLikeInstances) {
          return {
            name: sName,
            headers,
            rows: finalInstances.map((inst, idx) => mapInstanceRowToHeaders(inst, idx, headers)),
          };
        }

        const domCap =
          spec.sample_row_count && spec.sample_row_count >= 10
            ? Math.min(cappedDomainSummaries.length, spec.sample_row_count)
            : cappedDomainSummaries.length;
        return {
          name: sName,
          headers,
          rows: cappedDomainSummaries.slice(0, domCap).map((d) => mapDomainRowToHeaders(d, headers)),
        };
      });

      const xlsxBuf = buildMultiSheetXlsxBuffer(renderedSheets);

      const attId = crypto.randomUUID();
      const basePart = sanitizeAttachmentFilePart(`${req.preset || 'recon'}_${req.title || 'assets'}_${todayStr}`);
      const fileName = `${basePart}.xlsx`;
      const attDir = path.join(this.config.attachmentsDir, attId);
      fs.mkdirSync(attDir, { recursive: true });
      const storedPath = path.join(attDir, fileName);
      fs.writeFileSync(storedPath, xlsxBuf);
      const sha256 = crypto.createHash('sha256').update(xlsxBuf).digest('hex');

      const att = this.db.addAttachment({
        id: attId,
        template_id: '',
        original_name: fileName,
        stored_path: storedPath,
        mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        size_bytes: xlsxBuf.length,
        sha256,
      });

      const summary: ReconRunSummary = {
        warnings,
        auth_breakdown: authBreakdown,
        top_versions: topVersions,
        top_countries: topCountries,
        top20,
        excluded_sample: excluded.slice(0, 50),
      };

      if (cappedDomainSummaries.length > 0) {
        this.db.recordAssetTargets(
          cappedDomainSummaries.map((d) => ({
            target_key: `domain:${d.domain.toLowerCase()}`,
            display_value: d.domain,
            scope_kind: 'root_domain',
            source_file: att.original_name,
            batch_id: `recon:${runId}`,
            item_id: att.id,
          })),
        );
      }

      if (req.push_to_stack !== false && cappedDomainSummaries.length > 0) {
        const promptRec = req.prompt_id ? this.db.getReconPrompt(req.prompt_id) : null;
        const tplRec = req.asset_template_id ? this.db.getReconAssetTemplate(req.asset_template_id) : null;
        this.db.pushAmmoStackItem({
          file_name: att.original_name,
          attachment_id: att.id,
          run_id: runId,
          prompt_id: promptRec?.id || req.prompt_id || '',
          prompt_name: promptRec?.name || '自定义配置',
          template_name: tplRec?.name || '标准 6-Sheet 资产模板',
          domain_count: cappedDomainSummaries.length,
          instance_count: finalInstances.length,
          top_preview: top20.slice(0, 5).map((d) => d.domain),
        });
      }

      this.db.updateReconRun(runId, {
        status: 'completed',
        stage: 'completed',
        progress_note: `已完成：验证 ${funnel.verified_instances} 个在线实例（${cappedDomainSummaries.length} 个新域名），已登记去重并压入工作表栈顶`,
        funnel,
        summary,
        attachment_id: att.id,
        file_name: att.original_name,
        finished_at: nowIso(),
      });

      this.db.addLog({
        level: 'info',
        category: 'recon',
        title: `造弹工坊完成测绘「${req.title}」`,
        detail: `file=${att.original_name} verified_domains=${funnel.verified_domains} verified_instances=${funnel.verified_instances}`,
      });
    } catch (err) {
      const cancelled = signal.aborted;
      const errMsg = cancelled ? '任务已被中止' : err instanceof Error ? err.message : String(err);
      this.db.updateReconRun(runId, {
        status: cancelled ? 'cancelled' : 'failed',
        stage: cancelled ? 'cancelled' : 'failed',
        progress_note: errMsg,
        funnel,
        summary: {
          warnings,
          auth_breakdown: {},
          top_versions: [],
          top_countries: [],
          top20: [],
          excluded_sample: excluded.slice(0, 50),
        },
        error: cancelled ? '' : errMsg,
        finished_at: nowIso(),
      });
      this.db.addLog({
        level: cancelled ? 'warn' : 'error',
        category: 'recon',
        title: `造弹工坊测绘${cancelled ? '已取消' : '失败'}「${req.title}」`,
        detail: errMsg,
      });
    }
  }
}
