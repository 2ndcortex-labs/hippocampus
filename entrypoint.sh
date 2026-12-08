#!/usr/bin/env bash
set -euo pipefail

mkdir -p "$(dirname "${HIPPO_DB_PATH:-/data/hippocampus.db}")"

CF_PID=""
cleanup() {
  if [ -n "${CF_PID}" ] && kill -0 "${CF_PID}" 2>/dev/null; then
    kill "${CF_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT TERM INT

if [ -n "${CF_TUNNEL_TOKEN:-}" ] && command -v cloudflared >/dev/null 2>&1; then
  echo "[hippocampus] Starting embedded Cloudflare Tunnel..."
  cloudflared tunnel --no-autoupdate run --token "${CF_TUNNEL_TOKEN}" >/tmp/cloudflared.log 2>&1 &
  CF_PID=$!
fi

exec node --no-warnings /app/src/server.mjs
