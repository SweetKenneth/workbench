#!/usr/bin/env bash
# Sets up the whole workspace on the dev machine (macOS or Linux):
#   1. fetches Claudable at the pinned commit and applies the workbench patches
#   2. installs and builds the engine, the gateway and the UI
#   3. creates workbench.env with a fresh secret key (only if it does not exist)
# Safe to run again: it updates what is already there.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENGINE="$ROOT/engine/claudable"
source "$ROOT/engine/UPSTREAM" 2>/dev/null || { echo "engine/UPSTREAM is missing"; exit 1; }

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
need() { command -v "$1" >/dev/null 2>&1 || { echo "Missing: $1. $2"; exit 1; }; }

need node "Install Node.js 20 or newer (https://nodejs.org or 'brew install node')."
need npm "npm comes with Node.js."
need git "Install git."
need openssl "Install openssl."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || { echo "Node.js 20 or newer is required (found $(node -v))."; exit 1; }

say "1/5 Engine: Claudable $version at ${commit:0:7} with the workbench patches"
if [ ! -d "$ENGINE/.git" ]; then
  git clone --quiet "$repository" "$ENGINE"
fi
cd "$ENGINE"
if git rev-parse --verify --quiet workbench >/dev/null; then
  echo "Patched branch already present."
else
  git fetch --quiet origin "$commit" 2>/dev/null || git fetch --quiet origin
  git checkout --quiet -b workbench "$commit"
  git -c user.name="Workbench setup" -c user.email="workbench@localhost" am --quiet "$ROOT"/engine/patches/*.patch
fi
git checkout --quiet workbench
grep -q "WORKBENCH_PATCH_LEVEL = '$patch_level'" lib/workbench/version.ts || { echo "Engine patch level mismatch."; exit 1; }

say "2/5 Engine: install and build (this takes a few minutes the first time)"
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install --no-audit --no-fund
npx prisma generate >/dev/null
npx prisma db push --skip-generate >/dev/null
NEXT_TELEMETRY_DISABLED=1 npx next build

say "3/5 Gateway: install and build"
cd "$ROOT/gateway"
npm install --no-audit --no-fund
npm run build

say "4/5 UI: install and build"
cd "$ROOT/web"
npm install --no-audit --no-fund
npm run build

say "5/5 Configuration"
if [ ! -f "$ROOT/workbench.env" ]; then
  cat > "$ROOT/workbench.env" <<EOF
# Workbench configuration. Keep this file private (it holds the key that encrypts stored tokens).
WORKBENCH_SECRET_KEY=$(openssl rand -base64 32)
# 127.0.0.1 for local use. For your phone, set your Tailscale address (100.x.y.z) or keep
# 127.0.0.1 and publish it with 'tailscale serve' (see docs/SETUP.md).
WORKBENCH_BIND_HOST=127.0.0.1
WORKBENCH_PORT=8787
WORKBENCH_PREVIEW_PROXY_PORTS=8790-8799
WORKBENCH_ENGINE_URL=http://127.0.0.1:3000
WORKBENCH_RUN_MAX_MINUTES=45
WORKBENCH_AUTO_REPAIR=1
# Git identity for commits made in the workspace (defaults to your GitHub account)
WORKBENCH_GIT_NAME=
WORKBENCH_GIT_EMAIL=
EOF
  chmod 600 "$ROOT/workbench.env"
  echo "Created workbench.env with a new secret key."
else
  echo "workbench.env already exists; left as is."
fi

if [ ! -f "$ROOT/data/gateway/owner.json" ]; then
  say "Set the owner passphrase now"
  cd "$ROOT/gateway" && npm run --silent set-passphrase
fi

say "Done."
cat <<EOF
Next:
  1. Sign the agents in once on this machine:  claude auth login   and   codex login --device-auth
     (or later from the workspace: Settings > Agents)
  2. Start everything:                           $ROOT/scripts/start.sh
  3. Open http://127.0.0.1:8787 here, or follow docs/SETUP.md to reach it from your iPhone over Tailscale.
EOF
