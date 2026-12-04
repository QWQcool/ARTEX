import { SSHConnection, shellQuote } from './ssh.js';
import type { DockerInfo, NodePublic, NodeSecrets, NodeStatus, OsInfo } from './types.js';

export interface PreflightResult {
  os_info: OsInfo;
  docker_info: DockerInfo;
  derived_status: NodeStatus;
  artex_version: string;
  raw_output: string;
}

export function parseArtexHealthJson(raw: string): { ok: boolean; version: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, version: '' };
  try {
    const obj = JSON.parse(trimmed) as { ok?: unknown; service?: unknown; version?: unknown };
    if (obj && obj.ok === true && obj.service === 'artex') {
      return {
        ok: true,
        version: typeof obj.version === 'string' ? obj.version.trim() : '',
      };
    }
    return { ok: false, version: '' };
  } catch {
    return { ok: false, version: '' };
  }
}

function parseKvLines(output: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const rawLine of output.replace(/\r/g, '').split('\n')) {
    const idx = rawLine.indexOf('=');
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim();
    const val = rawLine.slice(idx + 1).trim();
    map[key] = val;
  }
  return map;
}

export async function runPreflight(
  conn: SSHConnection,
  node: NodePublic,
  secrets: NodeSecrets,
): Promise<PreflightResult> {
  const deployDirQ = shellQuote(node.deploy_dir || '/opt/artex');
  const port = node.artex_port || 8787;
  const useSudo = Boolean(node.use_sudo && node.ssh_user !== 'root');

  const probeScript = `
OS_ID="unknown"
OS_PRETTY="unknown"
if [ -r /etc/os-release ]; then
  . /etc/os-release
  OS_ID="\${ID:-unknown}"
  OS_PRETTY="\${PRETTY_NAME:-$OS_ID}"
fi
ARCH="$(uname -m 2>/dev/null || echo unknown)"
CPUS="$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null || echo 1)"
MEM_TOTAL="$(awk '/MemTotal:/ {printf "%.0f", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)"
MEM_AVAIL="$(awk '/MemAvailable:/ {printf "%.0f", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)"
TARGET_CHECK=${deployDirQ}
while [ ! -e "$TARGET_CHECK" ] && [ "$TARGET_CHECK" != "/" ]; do
  TARGET_CHECK="$(dirname "$TARGET_CHECK")"
done
DISK_FREE_GB="$(df -Pm "$TARGET_CHECK" 2>/dev/null | awk 'NR==2 {printf "%.1f", $4/1024}' || echo 0)"
SELINUX="Disabled"
if command -v getenforce >/dev/null 2>&1; then
  SELINUX="$(getenforce 2>/dev/null || echo Disabled)"
fi

DOCKER_INSTALLED=0
DOCKER_RUNNING=0
DOCKER_VER=""
COMPOSE_V2=0
BUILDX=0
IS_PODMAN=0
DOCKER_SOCK="/var/run/docker.sock"

if command -v docker >/dev/null 2>&1; then
  DOCKER_INSTALLED=1
  DOCKER_VER="$(docker --version 2>/dev/null | head -n1 || true)"
  if docker info >/dev/null 2>&1; then
    DOCKER_RUNNING=1
    PLAT="$(docker version --format '{{.Server.Platform.Name}}' 2>/dev/null || true)"
    case "$PLAT" in *[Pp]odman*) IS_PODMAN=1 ;; esac
  fi
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_V2=1
  fi
  if docker buildx version >/dev/null 2>&1; then
    BUILDX=1
  fi
fi

if [ "$IS_PODMAN" = "1" ] && command -v podman >/dev/null 2>&1; then
  PSOCK="$(podman info --format '{{.Host.RemoteSocket.Path}}' 2>/dev/null || true)"
  [ -n "$PSOCK" ] && DOCKER_SOCK="$PSOCK"
fi

PORT_BUSY=0
if command -v ss >/dev/null 2>&1; then
  ss -ltn 2>/dev/null | grep -qE ":${port}[[:space:]]" && PORT_BUSY=1 || true
elif command -v netstat >/dev/null 2>&1; then
  netstat -ltn 2>/dev/null | grep -qE ":${port}[[:space:]]" && PORT_BUSY=1 || true
fi

EXISTING_DEPLOY=0
RUNNING_CONTAINERS=0
if [ -f "${node.deploy_dir}/docker-compose.yml" ]; then
  EXISTING_DEPLOY=1
  if [ "$DOCKER_RUNNING" = "1" ] && [ "$COMPOSE_V2" = "1" ]; then
    RUNNING_CONTAINERS="$(cd ${deployDirQ} && docker compose ps --status running -q 2>/dev/null | wc -l | tr -d ' ')"
  fi
fi

ARTEX_HEALTH_JSON=""
if command -v curl >/dev/null 2>&1; then
  ARTEX_HEALTH_JSON="$(curl -fsS -m 3 "http://127.0.0.1:${port}/api/health" 2>/dev/null | tr -d '\r\n' || true)"
elif command -v wget >/dev/null 2>&1; then
  ARTEX_HEALTH_JSON="$(wget -qO- -T 3 "http://127.0.0.1:${port}/api/health" 2>/dev/null | tr -d '\r\n' || true)"
fi

echo "OS_ID=$OS_ID"
echo "OS_PRETTY=$OS_PRETTY"
echo "ARCH=$ARCH"
echo "CPUS=$CPUS"
echo "MEM_TOTAL=$MEM_TOTAL"
echo "MEM_AVAIL=$MEM_AVAIL"
echo "DISK_FREE_GB=$DISK_FREE_GB"
echo "SELINUX=$SELINUX"
echo "DOCKER_INSTALLED=$DOCKER_INSTALLED"
echo "DOCKER_RUNNING=$DOCKER_RUNNING"
echo "DOCKER_VER=$DOCKER_VER"
echo "COMPOSE_V2=$COMPOSE_V2"
echo "BUILDX=$BUILDX"
echo "IS_PODMAN=$IS_PODMAN"
echo "DOCKER_SOCK=$DOCKER_SOCK"
echo "PORT_BUSY=$PORT_BUSY"
echo "EXISTING_DEPLOY=$EXISTING_DEPLOY"
echo "RUNNING_CONTAINERS=$RUNNING_CONTAINERS"
echo "ARTEX_HEALTH_JSON=$ARTEX_HEALTH_JSON"
`;

  const res = await conn.execChecked(probeScript, {
    sudo: useSudo,
    sudoPassword: secrets.sudo_password,
    timeoutMs: 30000,
  });

  const kv = parseKvLines(res.stdout);

  const os_info: OsInfo = {
    id: kv.OS_ID || 'unknown',
    prettyName: kv.OS_PRETTY || 'unknown',
    arch: kv.ARCH || 'unknown',
    cpus: Number.parseInt(kv.CPUS || '0', 10) || 0,
    memTotalMb: Number.parseInt(kv.MEM_TOTAL || '0', 10) || 0,
    memFreeMb: Number.parseInt(kv.MEM_AVAIL || '0', 10) || 0,
    diskFreeGb: Number.parseFloat(kv.DISK_FREE_GB || '0') || 0,
    selinux: kv.SELINUX || 'Disabled',
  };

  const existingDeploy = kv.EXISTING_DEPLOY === '1';
  const runningContainers = Number.parseInt(kv.RUNNING_CONTAINERS || '0', 10) || 0;
  const health = parseArtexHealthJson(kv.ARTEX_HEALTH_JSON || '');

  const docker_info: DockerInfo = {
    installed: kv.DOCKER_INSTALLED === '1',
    running: kv.DOCKER_RUNNING === '1',
    version: kv.DOCKER_VER || '',
    composeV2: kv.COMPOSE_V2 === '1',
    buildx: kv.BUILDX === '1',
    isPodman: kv.IS_PODMAN === '1',
    dockerSock: kv.DOCKER_SOCK || '/var/run/docker.sock',
    portBusy: kv.PORT_BUSY === '1',
    existingDeploy,
    runningContainers,
  };

  let derived_status: NodeStatus = 'online';
  if (health.ok) {
    derived_status = 'running';
  } else if (existingDeploy) {
    derived_status = runningContainers > 0 ? 'running' : 'stopped';
  }

  return {
    os_info,
    docker_info,
    derived_status,
    artex_version: health.version,
    raw_output: res.stdout,
  };
}
