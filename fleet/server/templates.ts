import crypto from 'node:crypto';
import { isIPv6 } from 'node:net';
import { shellQuote } from './ssh.js';
import type { NodeInput } from './types.js';

export interface BulkParseError {
  line: number;
  raw: string;
  error: string;
}

export interface BulkParseResult {
  items: NodeInput[];
  errors: BulkParseError[];
}

function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function parseTags(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[;,\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

export function parseBulkNodesText(text: string): BulkParseResult {
  const items: NodeInput[] = [];
  const errors: BulkParseError[] = [];
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const raw = lines[idx].trim();
    if (!raw || raw.startsWith('#')) continue;

    // Identify the delimiter after the host. Passwords and tags can contain
    // both colons and commas, and IPv6 literals contain their own colons.
    const firstField = raw.match(/^(?:"[^"]*"|\[[^\]]+\]|[^\s,]+)/)?.[0] || '';
    const unquoted = firstField.replace(/^"|"$/g, '');
    const address = unquoted.replace(/^\[|\]$/g, '');
    const hostField = !unquoted.includes(':') || isIPv6(address);
    const rest = raw.slice(firstField.length);
    const isCsv = hostField && /^\s*,/.test(rest);
    const isWhitespace = hostField && /^\s/.test(rest);

    let host = '';
    let portRaw = '22';
    let user = 'root';
    let password = '';
    let name = '';
    let tagsRaw = '';

    if (isCsv) {
      const parts = splitCsvLine(raw);
      if (
        ['host', 'ip', 'server', 'address'].includes((parts[0] || '').toLowerCase()) &&
        ['port', 'ssh_port', ''].includes((parts[1] || '').toLowerCase())
      ) {
        continue;
      }
      host = (parts[0] || '').replace(/^\[|\]$/g, '');
      portRaw = parts[1] || '22';
      user = parts[2] || 'root';
      password = parts[3] || '';
      name = parts[4] || '';
      tagsRaw = parts[5] || '';
    } else if (raw.startsWith('[') && !isWhitespace) {
      const closeIdx = raw.indexOf(']');
      if (closeIdx === -1) {
        errors.push({ line: lineNo, raw, error: '无效的 IPv6 地址格式（缺少 ]）' });
        continue;
      }
      host = raw.slice(1, closeIdx).trim();
      const rest = raw.slice(closeIdx + 1).replace(/^:/, '');
      const parts = rest.split(':');
      portRaw = parts[0] || '22';
      user = parts[1] || 'root';
      password = parts[2] || '';
      name = parts[3] || '';
      tagsRaw = parts.slice(4).join(':');
    } else if (isWhitespace) {
      const parts = raw.split(/\s+/);
      if (
        ['host', 'ip', 'server', 'address'].includes((parts[0] || '').toLowerCase()) &&
        ['port', 'ssh_port'].includes((parts[1] || '').toLowerCase())
      ) {
        continue;
      }
      host = address;
      portRaw = (parts[1] || '22').trim();
      user = (parts[2] || 'root').trim();
      password = parts[3] ?? '';
      name = (parts[4] || '').trim();
      tagsRaw = parts.slice(5).join(' ').trim();
    } else if (isIPv6(raw)) {
      host = raw;
    } else {
      const parts = raw.split(':');
      host = (parts[0] || '').trim();
      portRaw = (parts[1] || '22').trim();
      user = (parts[2] || 'root').trim();
      password = parts[3] ?? '';
      name = (parts[4] || '').trim();
      tagsRaw = parts.slice(5).join(':').trim();
    }

    if (!host) {
      errors.push({ line: lineNo, raw, error: '主机地址不能为空' });
      continue;
    }

    const sshPort = /^\d+$/.test(portRaw) ? Number(portRaw) : NaN;
    if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
      errors.push({ line: lineNo, raw, error: `无效的 SSH 端口: ${portRaw}` });
      continue;
    }

    if (!user) {
      errors.push({ line: lineNo, raw, error: 'SSH 用户名不能为空' });
      continue;
    }

    const displayName = name || (sshPort === 22 ? host : `${host}:${sshPort}`);
    items.push({
      name: displayName,
      host,
      ssh_port: sshPort,
      ssh_user: user,
      auth_type: 'password',
      ssh_password: password,
      use_sudo: user !== 'root',
      sudo_password: user !== 'root' ? password : '',
      tags: parseTags(tagsRaw),
      deploy_dir: '/opt/artex',
      deploy_mode: 'image',
      artex_bind_addr: '127.0.0.1',
      artex_port: 8787,
      access_mode: 'tunnel',
    });
  }

  return { items, errors };
}

export interface RenderEnvOptions {
  postgresPassword: string;
  runnerToken: string;
  bindAddr?: string;
  artexPort?: number;
  artexProxyPort?: number;
  imageTag?: string;
  version?: string;
  revision?: string;
  dockerSock?: string;
  anthropicApiKey?: string;
  openaiApiKey?: string;
  llmProvider?: string;
  llmModel?: string;
  llmBaseUrl?: string;
  redactSecrets?: boolean;
}

function sanitizeEnvLine(v: string | undefined): string {
  if (!v) return '';
  // Compose treats $ as variable interpolation unless escaped as $$, and CR breaks .env parsing.
  return v.replace(/\r/g, '').replace(/\n/g, '').replace(/\$/g, () => '$$');
}

export function renderArtexEnv(opts: RenderEnvOptions): string {
  const mask = (v: string | undefined) => (opts.redactSecrets && v ? '<REDACTED>' : sanitizeEnvLine(v));
  const lines = [
    '# Generated by ArtexFleet (LF only)',
    `ARTEX_BIND_ADDR=${sanitizeEnvLine(opts.bindAddr || '127.0.0.1')}`,
    `ARTEX_PORT=${opts.artexPort ?? 8787}`,
    `ARTEX_PROXY_PORT=${opts.artexProxyPort ?? 8788}`,
    'ARTEX_TRUSTED_PROXIES=',
    'POSTGRES_USER=artex',
    `POSTGRES_PASSWORD=${mask(opts.postgresPassword)}`,
    'POSTGRES_DB=artex',
    `ARTEX_RUNNER_TOKEN=${mask(opts.runnerToken)}`,
    'ARTEX_SANDBOX=required',
    `ARTEX_IMAGE_TAG=${sanitizeEnvLine(opts.imageTag || 'latest')}`,
    `ARTEX_VERSION=${sanitizeEnvLine(opts.version || opts.imageTag || 'fleet')}`,
    `ARTEX_REVISION=${sanitizeEnvLine(opts.revision || '')}`,
    `ANTHROPIC_API_KEY=${mask(opts.anthropicApiKey)}`,
    `OPENAI_API_KEY=${mask(opts.openaiApiKey)}`,
    `ARTEX_LLM_PROVIDER=${sanitizeEnvLine(opts.llmProvider)}`,
    `ARTEX_LLM_MODEL=${sanitizeEnvLine(opts.llmModel)}`,
    `ARTEX_LLM_BASE_URL=${sanitizeEnvLine(opts.llmBaseUrl)}`,
    'ARTEX_LLM_PROXY=',
    'ARTEX_LLM_PRIVATE_ENDPOINTS=',
  ];
  if (opts.dockerSock && opts.dockerSock !== '/var/run/docker.sock') {
    lines.push(`ARTEX_DOCKER_SOCK=${sanitizeEnvLine(opts.dockerSock)}`);
  }
  return lines.join('\n') + '\n';
}

export interface RenderComposeOptions {
  imagePrefix: string;
  imageTag: string;
}

export function renderImageComposeYaml(opts: RenderComposeOptions): string {
  const prefix = opts.imagePrefix.replace(/\/+$/, '');
  const tag = opts.imageTag.trim() || 'latest';

  return `# Generated by ArtexFleet (pre-built image mode)
x-logging: &default-logging
  driver: json-file
  options:
    max-size: "10m"
    max-file: "3"

services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: \${POSTGRES_USER:-artex}
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?Please set POSTGRES_PASSWORD in .env}
      POSTGRES_DB: \${POSTGRES_DB:-artex}
      POSTGRES_HOST_AUTH_METHOD: scram-sha-256
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U \${POSTGRES_USER:-artex} -d \${POSTGRES_DB:-artex}"]
      interval: 5s
      timeout: 3s
      retries: 10
    logging: *default-logging
    restart: unless-stopped

  artex:
    image: ${prefix}:\${ARTEX_IMAGE_TAG:-${tag}}
    extra_hosts:
      - "host.docker.internal:host-gateway"
    security_opt:
      - "no-new-privileges:true"
    depends_on:
      postgres:
        condition: service_healthy
      artex-runner:
        condition: service_healthy
    networks:
      - default
      - runner-net
    environment:
      ARTEX_PG_HOST: postgres
      ARTEX_PG_PORT: "5432"
      ARTEX_PG_USER: \${POSTGRES_USER:-artex}
      ARTEX_PG_PASSWORD: \${POSTGRES_PASSWORD:?Please set POSTGRES_PASSWORD in .env}
      ARTEX_PG_DBNAME: \${POSTGRES_DB:-artex}
      ARTEX_PG_SSLMODE: disable
      ANTHROPIC_API_KEY: \${ANTHROPIC_API_KEY:-}
      OPENAI_API_KEY: \${OPENAI_API_KEY:-}
      ARTEX_LLM_PROVIDER: \${ARTEX_LLM_PROVIDER:-}
      ARTEX_LLM_MODEL: \${ARTEX_LLM_MODEL:-}
      ARTEX_LLM_BASE_URL: \${ARTEX_LLM_BASE_URL:-}
      ARTEX_LLM_PROXY: \${ARTEX_LLM_PROXY:-}
      ARTEX_LLM_PRIVATE_ENDPOINTS: \${ARTEX_LLM_PRIVATE_ENDPOINTS:-}
      ARTEX_JWT_KEY_DIR: /app/keys
      ARTEX_SECRET_KEY: \${ARTEX_SECRET_KEY:-}
      ARTEX_TRUSTED_PROXIES: \${ARTEX_TRUSTED_PROXIES:-}
      ARTEX_UNTRUSTED_BOUNDARY: \${ARTEX_UNTRUSTED_BOUNDARY:-}
      ARTEX_UPDATE_CHECK: \${ARTEX_UPDATE_CHECK:-}
      ARTEX_NOISE_PROFILE: \${ARTEX_NOISE_PROFILE:-}
      ARTEX_TARGET_USER_AGENT: \${ARTEX_TARGET_USER_AGENT:-}
      ARTEX_TASK_BUDGET_TOKENS: \${ARTEX_TASK_BUDGET_TOKENS:-}
      ARTEX_TASK_BUDGET_TURNS: \${ARTEX_TASK_BUDGET_TURNS:-}
      ARTEX_INTENT_BUDGET_TOKENS: \${ARTEX_INTENT_BUDGET_TOKENS:-}
      ARTEX_INTENT_BUDGET_TURNS: \${ARTEX_INTENT_BUDGET_TURNS:-}
      ARTEX_SANDBOX: \${ARTEX_SANDBOX:-required}
      ARTEX_RUNNER_URL: \${ARTEX_RUNNER_URL:-http://artex-runner:8789}
      ARTEX_RUNNER_TOKEN: \${ARTEX_RUNNER_TOKEN:?Please set ARTEX_RUNNER_TOKEN in .env}
    ports:
      - "\${ARTEX_BIND_ADDR:-127.0.0.1}:\${ARTEX_PORT:-8787}:8787"
      - "127.0.0.1:\${ARTEX_PROXY_PORT:-8788}:8788"
    volumes:
      - ./data:/app/data
      - ./keys:/app/keys
      - ./skills:/app/skills
    logging: *default-logging
    restart: unless-stopped

  artex-runner:
    image: ${prefix}-runner:\${ARTEX_IMAGE_TAG:-${tag}}
    networks:
      - runner-net
    volumes:
      - \${ARTEX_DOCKER_SOCK:-/var/run/docker.sock}:/var/run/docker.sock
      - ./data/tasks:/app/data/tasks
      - ./data/egress-audit:/app/data/egress-audit
    environment:
      DOCKER_SOCK: /var/run/docker.sock
      ARTEX_RUNNER_TOKEN: \${ARTEX_RUNNER_TOKEN:?Please set ARTEX_RUNNER_TOKEN in .env}
      ARTEX_WORKER_IMAGE: \${ARTEX_WORKER_IMAGE:-${prefix}-worker:\${ARTEX_IMAGE_TAG:-${tag}}}
      ARTEX_EGRESS_PROXY_IMAGE: \${ARTEX_EGRESS_PROXY_IMAGE:-${prefix}-egress-proxy:\${ARTEX_IMAGE_TAG:-${tag}}}
      ARTEX_WORKSPACE_ROOT: /app/data/tasks
      ARTEX_HOST_WORKSPACE_ROOT: \${ARTEX_HOST_WORKSPACE_ROOT:-./data/tasks}
      ARTEX_AUDIT_ROOT: /app/data/egress-audit
      ARTEX_HOST_AUDIT_ROOT: \${ARTEX_HOST_AUDIT_ROOT:-./data/egress-audit}
      ARTEX_TASK_NET_PREFIX: \${ARTEX_TASK_NET_PREFIX:-artex-task-}
      ARTEX_EGRESS_NET: \${ARTEX_EGRESS_NET:-egress-net}
      ARTEX_TASK_DNS: \${ARTEX_TASK_DNS:-}
    healthcheck:
      test: ["CMD-SHELL", "curl -fsS -H \\"Authorization: Bearer $$ARTEX_RUNNER_TOKEN\\" http://127.0.0.1:8789/v1/health"]
      interval: 5s
      timeout: 3s
      retries: 10
    logging: *default-logging
    restart: unless-stopped

  artex-worker:
    image: ${prefix}-worker:\${ARTEX_IMAGE_TAG:-${tag}}
    profiles: ["build-only"]

  artex-egress-proxy:
    image: ${prefix}-egress-proxy:\${ARTEX_IMAGE_TAG:-${tag}}
    profiles: ["build-only"]

networks:
  runner-net:
    internal: true
  egress-net:
    name: \${ARTEX_EGRESS_NET:-egress-net}
    driver: bridge

volumes:
  pgdata:
`;
}

export function renderSelinuxOverlayYaml(): string {
  return `services:
  artex:
    volumes: !override
      - ./data:/app/data:Z
      - ./keys:/app/keys:Z
      - ./skills:/app/skills:Z
`;
}

export function composeArgs(selinuxEnforcing: boolean): string {
  return selinuxEnforcing
    ? '-f docker-compose.yml -f docker-compose.selinux.yml'
    : '-f docker-compose.yml';
}

export function renderDockerInstallScript(): string {
  return `#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && docker buildx version >/dev/null 2>&1; then
  if command -v systemctl >/dev/null 2>&1; then
    systemctl enable --now docker >/dev/null 2>&1 || true
  fi
  echo "[fleet] Docker, Compose v2, and Buildx already installed"
  exit 0
fi

id=""
if [ -r /etc/os-release ]; then
  id="$(. /etc/os-release && echo "\${ID:-}")"
fi

install_via_apt_distro() {
  local f p
  for f in /etc/apt/sources.list.d/docker.list /etc/apt/sources.list.d/docker.sources; do
    if [ -n "$id" ] && [ -f "$f" ] && grep -qF "download.docker.com/linux/debian" "$f" 2>/dev/null && grep -qwF "$id" "$f" 2>/dev/null; then
      rm -f "$f"
    fi
  done
  apt-get update -y
  apt-get install -y ca-certificates curl docker.io
  for p in docker-compose-plugin docker-compose-v2 docker-compose; do
    if apt-cache madison "$p" 2>/dev/null | grep -q .; then
      apt-get install -y "$p" && break
    fi
  done
  for p in docker-buildx-plugin docker-buildx; do
    if apt-cache madison "$p" 2>/dev/null | grep -q .; then
      apt-get install -y "$p" && break
    fi
  done
}

if ! command -v docker >/dev/null 2>&1; then
  case "$id" in
    ubuntu|debian|raspbian|centos|fedora|rhel|sles)
      curl -fsSL https://get.docker.com | sh
      ;;
    *)
      if command -v apt-get >/dev/null 2>&1; then
        install_via_apt_distro
      else
        echo "Unsupported distro '$id' for automatic Docker install" >&2
        exit 1
      fi
      ;;
  esac
fi

if command -v apt-get >/dev/null 2>&1; then
  if ! docker compose version >/dev/null 2>&1; then
    apt-get update -y
    apt-get install -y docker-compose-plugin || apt-get install -y docker-compose-v2 || true
  fi
  if ! docker buildx version >/dev/null 2>&1; then
    apt-get install -y docker-buildx-plugin || apt-get install -y docker-buildx || true
  fi
elif command -v dnf >/dev/null 2>&1; then
  docker compose version >/dev/null 2>&1 || dnf install -y docker-compose-plugin || true
  docker buildx version >/dev/null 2>&1 || dnf install -y docker-buildx-plugin || true
fi

if command -v systemctl >/dev/null 2>&1; then
  systemctl enable --now docker || true
fi

TARGET_USER="\${SUDO_USER:-\${USER:-}}"
if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "root" ]; then
  usermod -aG docker "$TARGET_USER" >/dev/null 2>&1 || true
fi

docker --version
docker compose version
docker buildx version
`;
}

export function extractSetupToken(logs: string): string | null {
  // Strip ANSI escape codes first
  const clean = logs.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '');
  const re = /Setup token for the \/setup page:\s*([0-9a-fA-F]{16,128})/gi;
  let lastMatch: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    lastMatch = m[1];
  }
  return lastMatch;
}

export function renderBackupArchiveCommand(
  deployDir: string,
  remoteStage: string,
  remoteArchive: string,
): string {
  const deployQ = shellQuote(deployDir);
  const stageQ = shellQuote(remoteStage);
  const archiveQ = shellQuote(remoteArchive);
  return [
    'set -e',
    `cd ${deployQ}`,
    'ITEMS="postgres.sql"',
    'for d in data keys skills .env docker-compose.yml docker-compose.selinux.yml; do',
    `  if [ -e "$d" ]; then cp -a "$d" ${stageQ}/; ITEMS="$ITEMS $d"; fi`,
    'done',
    `tar -czf ${archiveQ} -C ${stageQ} $ITEMS`,
    `chmod 644 ${archiveQ}`,
  ].join('\n');
}

const RESERVED_NGINX_SUFFIXES = new Set([
  'api',
  '_next',
  'function',
  'system',
  'login',
  'setup',
  'dashboard',
  'chat',
]);

export function sanitizeNginxSuffix(raw?: string): string {
  const cleaned = (raw || '').trim().replace(/^\/+|\/+$/g, '');
  if (!/^[a-zA-Z0-9_-]+$/.test(cleaned) || RESERVED_NGINX_SUFFIXES.has(cleaned.toLowerCase())) {
    return '';
  }
  return cleaned;
}

export function generateNginxRandomSuffix(length = 14): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const len = Math.max(8, Math.min(32, Math.floor(length || 14)));
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

interface NginxOptions {
  suffix: string;
  artexPort: number;
  nginxPort?: number;
  listenIPv6?: boolean;
}

export function validateNginxOptions(opts: NginxOptions) {
  const safeSuffix = sanitizeNginxSuffix(opts.suffix);
  if (!safeSuffix) throw new Error('Nginx 后缀须为非保留的单段路径，仅支持字母、数字、下划线和短横线');
  const nginxPort = opts.nginxPort ?? 80;
  const artexPort = opts.artexPort;
  if (![nginxPort, artexPort].every((port) => Number.isInteger(port) && port >= 1 && port <= 65535)) {
    throw new Error('Nginx 和 ARTEX 端口须为 1 到 65535 的整数');
  }
  if (nginxPort === artexPort) throw new Error('Nginx 监听端口必须与 ARTEX 端口不同');
  return { safeSuffix, nginxPort, artexPort };
}

export function renderArtexNginxConfig(opts: NginxOptions): string {
  const { safeSuffix, nginxPort, artexPort } = validateNginxOptions(opts);

  return `# Generated by ArtexFleet (random-suffix public exposure)
# A browser can send the Fleet cookie to other ports on the same host.
map $http_cookie $artex_upstream_cookie {
    default $http_cookie;
    "~^(?<artex_before>(?:[^;]*;[ ]*)*)__fleet_proxy_node=[^;]*;?[ ]*(?<artex_after>.*)$" "$artex_before$artex_after";
}

server {
    listen ${nginxPort};${opts.listenIPv6 ? `\n    listen [::]:${nginxPort};` : ''}
    server_name _;
    client_max_body_size 64m;
    absolute_redirect off;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Cookie $artex_upstream_cookie;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 3600s;

    location = /${safeSuffix} {
        return 308 /${safeSuffix}/$is_args$args;
    }

    # The gate also covers root-relative Next.js routes, assets and API requests.
    # Pass HTML, scripts, JSON and streams through byte-for-byte.
    location /${safeSuffix}/ {
        add_header Set-Cookie "artex_gate=${safeSuffix}; Path=/; HttpOnly; SameSite=Lax" always;
        proxy_pass http://127.0.0.1:${artexPort}/;
        proxy_redirect "~^https?://(?:127[.]0[.]0[.]1|localhost)(?::[0-9]+)?(/${safeSuffix}(?:[/?#].*)?)$" $1;
        proxy_redirect "~^(?:https?://(?:127[.]0[.]0[.]1|localhost)(?::[0-9]+)?)?(/(?!/|${safeSuffix}(?:[/?#]|$)).*)$" /${safeSuffix}$1;
    }

    location / {
        if ($cookie_artex_gate != "${safeSuffix}") {
            return 404;
        }
        proxy_pass http://127.0.0.1:${artexPort};
    }
}
`;
}

export function renderNginxSetupScript(opts: NginxOptions): string {
  const conf = renderArtexNginxConfig(opts);
  const defaults = (opts.nginxPort ?? 80) === 80
    ? '/etc/nginx/sites-enabled/default /etc/nginx/conf.d/default.conf /etc/nginx/http.d/default.conf'
    : '';

  return [
    '#!/usr/bin/env sh',
    'set -eu',
    'if ! command -v nginx >/dev/null 2>&1; then',
    '  if command -v apt-get >/dev/null 2>&1; then',
    '    DEBIAN_FRONTEND=noninteractive apt-get update -y && DEBIAN_FRONTEND=noninteractive apt-get install -y nginx',
    '  elif command -v dnf >/dev/null 2>&1; then',
    '    dnf install -y nginx',
    '  elif command -v yum >/dev/null 2>&1; then',
    '    yum install -y nginx',
    '  elif command -v apk >/dev/null 2>&1; then',
    '    apk add --no-cache nginx',
    '  else',
    '    echo "nginx missing and no supported package manager found" >&2',
    '    exit 1',
    '  fi',
    'fi',
    'NGINX_CONF_DIR="/etc/nginx/conf.d"',
    'if [ -d /etc/nginx/http.d ] && ! grep -q "conf\\.d" /etc/nginx/nginx.conf 2>/dev/null; then',
    '  NGINX_CONF_DIR="/etc/nginx/http.d"',
    'fi',
    'mkdir -p "$NGINX_CONF_DIR"',
    'target="$NGINX_CONF_DIR/artex-fleet.conf"',
    'backup=$(mktemp -d /etc/nginx/.artex-backup.XXXXXXXX)',
    'installed=0',
    'rollback() {',
    '  if [ "$installed" = 1 ]; then mv "$target" "$backup/rejected.conf"; fi',
    `  for f in "$target" ${defaults}; do`,
    '    if [ -e "$backup$f" ] || [ -L "$backup$f" ]; then mv "$backup$f" "$f"; fi',
    '  done',
    '}',
    'trap rollback EXIT',
    'trap "exit 1" HUP INT TERM',
    'cat <<\'ARTEX_NGINX_EOF\' > "$backup/new.conf"',
    conf.trimEnd(),
    'ARTEX_NGINX_EOF',
    'chmod 600 "$backup/new.conf"',
    `for f in "$target" ${defaults}; do`,
    '  if [ -e "$f" ] || [ -L "$f" ]; then',
    '    mkdir -p "$backup$(dirname "$f")"',
    '    mv "$f" "$backup$f"',
    '  fi',
    'done',
    'mv "$backup/new.conf" "$target"',
    'installed=1',
    'nginx -t',
    'if command -v systemctl >/dev/null 2>&1; then',
    '  systemctl enable --now nginx >/dev/null 2>&1 || true',
    'fi',
    'if nginx -s reload >/dev/null 2>&1; then',
    '  true',
    'elif command -v service >/dev/null 2>&1 && service nginx reload >/dev/null 2>&1; then',
    '  true',
    'elif command -v service >/dev/null 2>&1 && service nginx start >/dev/null 2>&1; then',
    '  true',
    'else',
    '  nginx',
    'fi',
    'trap - EXIT HUP INT TERM',
    '',
  ].join('\n');
}
