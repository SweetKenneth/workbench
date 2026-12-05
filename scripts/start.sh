#!/usr/bin/env bash
# Starts the engine (loopback only) and the gateway in the foreground. Ctrl+C stops both.
# For an always-on machine, use the launchd or systemd files in deploy/ instead.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$ROOT/data/logs"
set -a
# shellcheck disable=SC1091
[ -f "$ROOT/workbench.env" ] && source "$ROOT/workbench.env"
set +a
# Skills installed from the app (Settings > Skills), loaded into agent runs as a local plugin
export WORKBENCH_AGENT_PLUGIN_DIR="${WORKBENCH_AGENT_PLUGIN_DIR:-$ROOT/data/agent-plugin}"

ENGINE_PORT="$(node -e 'console.log(new URL(process.env.WORKBENCH_ENGINE_URL || "http://127.0.0.1:3000").port || 3000)')"

# The engine must never carry API keys: they would switch the CLIs from your subscription to API billing.
unset ANTHROPIC_API_KEY OPENAI_API_KEY

cd "$ROOT/engine/claudable"
env -u WORKBENCH_SECRET_KEY -u WORKBENCH_API_TOKEN_SHA256 NEXT_TELEMETRY_DISABLED=1 npx next start -H 127.0.0.1 -p "$ENGINE_PORT" >>"$ROOT/data/logs/engine.log" 2>&1 &
ENGINE_PID=$!
trap 'kill $ENGINE_PID 2>/dev/null || true' EXIT INT TERM

for _ in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:$ENGINE_PORT/api/workbench/health" >/dev/null 2>&1 && break
  sleep 1
done

cd "$ROOT/gateway"
echo "Engine on 127.0.0.1:$ENGINE_PORT (logs: data/logs/engine.log). Gateway starting…"
node dist/src/server.js
