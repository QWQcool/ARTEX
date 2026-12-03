#!/usr/bin/env bash
set -euo pipefail

ssh-keygen -A >/dev/null 2>&1 || true

# Start DinD daemon in background
dockerd-entrypoint.sh >/var/log/dockerd.log 2>&1 &

echo "[sim-node] Waiting for dockerd..."
for i in $(seq 1 30); do
  if docker info >/dev/null 2>&1; then
    echo "[sim-node] dockerd is ready"
    break
  fi
  sleep 1
done

exec /usr/sbin/sshd -D -e
