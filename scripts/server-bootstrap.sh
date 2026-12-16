#!/usr/bin/env bash
# Workbench server bootstrap for Ubuntu 22.04 / 24.04 (Debian 12 works too). Run as root.
#
# Built for a server that already does other work (for example a daily zone-file ingest):
#   - Workbench runs as its own unprivileged user, with its own Node.js in that user's home.
#     The system Node.js, if any, is left alone.
#   - The service is capped (memory, CPU, disk I/O) and is killed first under memory pressure,
#     so the existing work always wins.
#   - The service cannot see other users' homes, /root, /srv, /data, /mnt, /opt and database
#     directories (add more with WB_HIDE_PATHS).
#   - Firewall rules, SSH settings and existing Tailscale settings are not changed.
#     Nothing is exposed to the internet: Workbench listens on loopback and Tailscale
#     publishes it to your own devices only.
#
# First install (private repo): see docs/SERVER.md for the one command to paste.
# Update later: run this script again. It pulls, rebuilds and restarts.
#
# Options (environment variables):
#   WB_GITHUB_TOKEN   read-only token for cloning or pulling a private repo; used once, never stored
#   WB_REPO           default https://github.com/SweetKenneth/workbench.git
#   WB_BRANCH         default main
#   WB_USER           default workbench
#   WB_HOME           where the workbench user lives, default /home/workbench. Point it at an attached
#                     disk (for example a Hetzner Volume, /mnt/HC_Volume_12345/workbench) so Workbench
#                     can never fill the disk your other jobs use.
#   WB_MEMORY_MAX     hard memory cap for the service, e.g. 6G (default: 40% of RAM, at least 3G)
#   WB_CPU_WEIGHT     relative CPU share, default 30 (normal services are 100)
#   WB_HIDE_PATHS     extra paths the service must not see, space separated
#   WB_YES=1          skip the confirmation prompt
#   WB_SKIP_TAILSCALE=1, WB_SKIP_SERVICE=1   skip those steps
set -euo pipefail

WB_USER="${WB_USER:-workbench}"
WB_REPO="${WB_REPO:-https://github.com/SweetKenneth/workbench.git}"
WB_BRANCH="${WB_BRANCH:-main}"
WB_NODE_MAJOR="${WB_NODE_MAJOR:-22}"
WB_CPU_WEIGHT="${WB_CPU_WEIGHT:-30}"
WB_PORT=8787

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
note() { printf '  %s\n' "$*"; }
warn() { printf '  \033[33m! %s\033[0m\n' "$*"; }
die() { printf '\n\033[31mStopped: %s\033[0m\n' "$*" >&2; exit 1; }
as_user() { sudo -u "$WB_USER" -H bash -lc "$1"; }

[ "$(id -u)" -eq 0 ] || die "run this as root (sudo bash $0)."
command -v apt-get >/dev/null || die "this script is for Ubuntu or Debian."
command -v systemctl >/dev/null || die "systemd is required."

# ----------------------------------------------------------------------------- preflight
bold "Server check (nothing has been changed yet)"
. /etc/os-release
CPUS="$(nproc)"
MEM_TOTAL_KB="$(awk '/MemTotal/ {print $2}' /proc/meminfo)"
MEM_AVAIL_KB="$(awk '/MemAvailable/ {print $2}' /proc/meminfo)"
SWAP_KB="$(awk '/SwapTotal/ {print $2}' /proc/meminfo)"
# On a first install with no WB_HOME, use the attached Hetzner Volume if there is exactly one.
if [ -z "${WB_HOME:-}" ] && ! id "$WB_USER" >/dev/null 2>&1; then
  VOLS=()
  for v in /mnt/HC_Volume_*; do mountpoint -q "$v" 2>/dev/null && VOLS+=("$v"); done
  if [ "${#VOLS[@]}" -eq 1 ]; then
    WB_HOME="${VOLS[0]}/workbench"
    printf '  Found your Volume at %s: Workbench will live there.\n' "${VOLS[0]}"
  elif [ "${#VOLS[@]}" -gt 1 ]; then
    die "more than one Volume is attached; run again with WB_HOME=/mnt/HC_Volume_<id>/workbench to pick one."
  fi
fi
WB_HOME="${WB_HOME:-$(getent passwd "$WB_USER" | cut -d: -f6)}"
WB_HOME="${WB_HOME:-/home/$WB_USER}"
probe="$WB_HOME"; while [ ! -e "$probe" ]; do probe="$(dirname "$probe")"; done
DISK_FREE_GB="$(df -BG --output=avail "$probe" | tail -1 | tr -dc 0-9)"
ROOT_DEV="$(df --output=source / | tail -1)"; HOME_DEV="$(df --output=source "$probe" | tail -1)"
gb() { awk -v k="$1" 'BEGIN { printf "%.1f", k/1048576 }'; }
note "System:     $PRETTY_NAME, $(uname -m), $CPUS CPUs"
note "Memory:     $(gb "$MEM_TOTAL_KB") GB total, $(gb "$MEM_AVAIL_KB") GB available now, swap $(gb "$SWAP_KB") GB"
note "Disk:       ${DISK_FREE_GB} GB free where Workbench will live ($WB_HOME)"
note "Load:       $(cut -d' ' -f1-3 /proc/loadavg) (1, 5, 15 min)"
note "Biggest memory users right now:"
ps -eo user:12,rss,comm --sort=-rss | awk 'NR>1 && NR<=6 { printf "              %-12s %6.0f MB  %s\n", $1, $2/1024, $3 }'
command -v node >/dev/null && note "System Node.js $(node -v) found: left untouched (Workbench gets its own)."
if command -v ufw >/dev/null && [[ "$(ufw status 2>/dev/null || true)" == *"Status: active"* ]]; then
  note "Firewall:   ufw is active; its rules are left untouched (Workbench opens no ports)."
fi
PG_SERVERS="$(dpkg-query -W -f='${Status} ${Package}\n' 'postgresql-[0-9]*' 2>/dev/null | awk '/install ok installed/ {print $4}' | tr '\n' ' ' || true)"
if [ -n "$PG_SERVERS" ]; then
  note "PostgreSQL server here ($PG_SERVERS): left on its own packages; Workbench adds client tools only."
fi

[ "$MEM_AVAIL_KB" -lt 3145728 ] && warn "Less than 3 GB of memory is free right now. Workbench will work, but builds and previews will be slow while the other jobs run."
if [ "$HOME_DEV" = "$ROOT_DEV" ] && [ "$DISK_FREE_GB" -lt 40 ]; then
  warn "Workbench would share the system disk, which has ${DISK_FREE_GB} GB free. Workbench needs about 3 GB plus 0.5 to 2 GB per project, and a full disk would break your other jobs. Recommended: attach a Volume and run again with WB_HOME=/mnt/HC_Volume_<id>/workbench (docs/SERVER.md)."
fi
[ "$DISK_FREE_GB" -lt 10 ] && die "only ${DISK_FREE_GB} GB free for Workbench."
ADD_SWAP=0
SWAP_GB=4
if [ "$SWAP_KB" -eq 0 ]; then
  # A build (the engine's Next.js build especially) can briefly need more memory than a 4 GB
  # server has free next to other jobs. Swap turns that spike into slowness instead of a crash.
  if [ "$HOME_DEV" != "$ROOT_DEV" ] || [ "$DISK_FREE_GB" -ge 25 ]; then
    ADD_SWAP=1
  elif [ "$DISK_FREE_GB" -ge 14 ]; then
    ADD_SWAP=1
    SWAP_GB=2
  fi
  if [ "$ADD_SWAP" = 1 ]; then
    note "No swap: a ${SWAP_GB} GB swapfile will be added, so a build can't push your other jobs out of memory."
  else
    warn "No swap, and too little free disk to add one safely. Builds may run out of memory; attaching a Volume fixes this (docs/SERVER.md)."
  fi
fi

if [ -n "${WB_MEMORY_MAX:-}" ]; then
  MEM_MAX="$WB_MEMORY_MAX"
else
  cap_mb=$(( MEM_TOTAL_KB * 40 / 100 / 1024 ))
  [ "$cap_mb" -lt 3072 ] && cap_mb=3072
  [ "$cap_mb" -gt $(( MEM_TOTAL_KB / 1024 - 1024 )) ] && cap_mb=$(( MEM_TOTAL_KB / 1024 - 1024 ))
  MEM_MAX="${cap_mb}M"
fi
note "Workbench limits: memory $MEM_MAX hard cap, CPU weight $WB_CPU_WEIGHT of 100, low disk priority."

if [ "${WB_YES:-}" != "1" ]; then
  printf '\nContinue with the install? [y/N] '
  read -r answer
  [[ "$answer" =~ ^[Yy] ]] || die "nothing was changed."
fi

if [ "$ADD_SWAP" = 1 ]; then
  swap_mount="$(df --output=target "$probe" | tail -1)"
  SWAPFILE="${swap_mount%/}/swapfile"
  if [ ! -f "$SWAPFILE" ]; then
    fallocate -l "${SWAP_GB}G" "$SWAPFILE" && chmod 600 "$SWAPFILE" && mkswap -q "$SWAPFILE" >/dev/null
  fi
  swapon "$SWAPFILE" 2>/dev/null || true
  grep -q "^$SWAPFILE " /etc/fstab || echo "$SWAPFILE none swap sw,nofail 0 0" >> /etc/fstab
  note "Swapfile on at $SWAPFILE."
fi

# ----------------------------------------------------------------------------- packages
bold "1/7 System packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl ca-certificates openssl jq xz-utils unzip zip build-essential python3 sudo >/dev/null

# Design and media tools the agents can use: convert and resize images (ImageMagick), video and
# audio (ffmpeg), WebP, PNG and JPEG compression, SVG to PNG, bitmap to SVG tracing, image
# metadata, and fast code search. Each is optional: one missing package never stops the install.
missing=()
for pkg in imagemagick ffmpeg webp pngquant optipng jpegoptim librsvg2-bin potrace libimage-exiftool-perl ripgrep; do
  apt-get install -y -qq "$pkg" >/dev/null 2>&1 || missing+=("$pkg")
done
[ "${#missing[@]}" -eq 0 ] && note "Design and media tools ready (ImageMagick, ffmpeg, WebP, pngquant, optipng, jpegoptim, rsvg-convert, potrace, exiftool, ripgrep)." \
  || warn "Skipped tools this system does not offer: ${missing[*]}"

# PostgreSQL 17 client tools for database moves. pg_restore must be at least as new as the
# database that made the dump (Supabase projects run PostgreSQL 15 to 17). They come from the
# PostgreSQL project's repository, pinned low so it never upgrades anything else on this server.
. /etc/os-release
if [ ! -x /usr/lib/postgresql/17/bin/pg_restore ]; then
  install -d /usr/share/postgresql-common/pgdg
  curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
  if ! grep -rqs apt.postgresql.org /etc/apt/sources.list /etc/apt/sources.list.d/; then
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" > /etc/apt/sources.list.d/pgdg.list
  fi
  printf 'Package: *\nPin: origin apt.postgresql.org\nPin-Priority: 100\n' > /etc/apt/preferences.d/workbench-pgdg
  apt-get update -qq
  apt-get install -y -qq -t "${VERSION_CODENAME}-pgdg" postgresql-client-17 >/dev/null
fi
PG_BIN=/usr/lib/postgresql/17/bin
note "PostgreSQL client $("$PG_BIN/pg_restore" --version | awk '{print $3}') ready ($PG_BIN)."

# ----------------------------------------------------------------------------- user
bold "2/7 The $WB_USER user"
if id "$WB_USER" >/dev/null 2>&1; then
  note "User exists."
else
  mkdir -p "$(dirname "$WB_HOME")"
  useradd --create-home --home-dir "$WB_HOME" --shell /bin/bash "$WB_USER"
  note "Created user $WB_USER (no sudo, no password, no SSH login)."
fi
passwd -l "$WB_USER" >/dev/null 2>&1 || true
[ "$(getent passwd "$WB_USER" | cut -d: -f6)" = "$WB_HOME" ] || die "$WB_USER already exists with a different home ($(getent passwd "$WB_USER" | cut -d: -f6)); unset WB_HOME or move the user first."
chmod 700 "$WB_HOME"
for group in sudo admin wheel; do
  if id -nG "$WB_USER" | tr ' ' '\n' | grep -qx "$group"; then die "$WB_USER is in the $group group; remove it first (gpasswd -d $WB_USER $group)."; fi
done
APP="$WB_HOME/workbench"

# ----------------------------------------------------------------------------- node + CLIs
bold "3/7 Node.js $WB_NODE_MAJOR and the agent CLIs (inside $WB_HOME only)"
case "$(uname -m)" in
  x86_64) NODE_ARCH=x64 ;;
  aarch64|arm64) NODE_ARCH=arm64 ;;
  *) die "unsupported CPU architecture $(uname -m)." ;;
esac
NODE_BASE="https://nodejs.org/dist/latest-v${WB_NODE_MAJOR}.x"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL "$NODE_BASE/SHASUMS256.txt" -o "$TMP/SHASUMS256.txt"
NODE_FILE="$(grep -oE "node-v[0-9.]+-linux-${NODE_ARCH}\.tar\.xz" "$TMP/SHASUMS256.txt" | head -1)"
[ -n "$NODE_FILE" ] || die "could not find a Node.js $WB_NODE_MAJOR build for linux-$NODE_ARCH."
NODE_DIR="$WB_HOME/.local/${NODE_FILE%.tar.xz}"
if [ -x "$NODE_DIR/bin/node" ]; then
  note "${NODE_FILE%-linux-*} already installed."
else
  curl -fsSL "$NODE_BASE/$NODE_FILE" -o "$TMP/$NODE_FILE"
  (cd "$TMP" && grep " $NODE_FILE\$" SHASUMS256.txt | sha256sum -c --quiet -) || die "Node.js download failed its checksum."
  mkdir -p "$WB_HOME/.local"
  tar -xJf "$TMP/$NODE_FILE" -C "$WB_HOME/.local"
  note "Installed ${NODE_FILE%-linux-*} (checksum verified)."
fi
ln -sfn "$NODE_DIR" "$WB_HOME/.local/node"
mkdir -p "$WB_HOME/.npm-global"
PROFILE_LINE="export PATH=\"\$HOME/.local/node/bin:\$HOME/.npm-global/bin:$PG_BIN:\$PATH\""
grep -qxF "$PROFILE_LINE" "$WB_HOME/.profile" 2>/dev/null || {
  printf '\n# Workbench: private Node.js and agent CLIs\n%s\nexport NPM_CONFIG_PREFIX="$HOME/.npm-global"\n' "$PROFILE_LINE" >> "$WB_HOME/.profile"
}
chown -R "$WB_USER:$WB_USER" "$WB_HOME/.local" "$WB_HOME/.npm-global" "$WB_HOME/.profile"
as_user 'npm install -g --no-audit --no-fund --loglevel=error @anthropic-ai/claude-code @openai/codex >/dev/null'
note "Claude Code $(as_user 'claude --version 2>/dev/null' | head -1), Codex $(as_user 'codex --version 2>/dev/null' | head -1)"

# Codex keeps its edits inside the project with bubblewrap, which needs user namespaces.
# Ubuntu 24.04 blocks those for ordinary programs, so every Codex write was refused. Allow
# them for bubblewrap only (the system copy and the one bundled with Codex). If this can't be
# done, the engine notices and runs Codex inside the workspace's own isolation instead.
apt-get install -y -qq bubblewrap >/dev/null 2>&1 || true
if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = "1" ] && command -v apparmor_parser >/dev/null 2>&1; then
  cat > /etc/apparmor.d/workbench-bwrap <<'APPARMOR'
abi <abi/4.0>,
include <tunables/global>

# Written by Command Handler's installer: lets bubblewrap create the user namespaces
# Codex's sandbox needs. Nothing else is allowed or changed.
profile workbench-bwrap /{usr/bin/bwrap,**/codex-resources/bwrap} flags=(unconfined) {
  userns,
  include if exists <local/workbench-bwrap>
}
APPARMOR
  apparmor_parser -r /etc/apparmor.d/workbench-bwrap >/dev/null 2>&1 && note "Codex sandbox allowed by AppArmor." \
    || warn "Could not load the Codex sandbox rule; Codex will run inside the workspace isolation instead."
fi
if as_user 'd=$(mktemp -d) && cd "$d" && codex sandbox -c "sandbox_mode=\"workspace-write\"" -- /bin/sh -c "echo ok > p && cat p" >/dev/null 2>&1; r=$?; rm -rf "$d"; exit $r'; then
  note "Codex sandbox works."
else
  note "Codex sandbox isn't available here; Codex runs inside the workspace isolation instead."
fi

# ----------------------------------------------------------------------------- code
bold "4/7 Workbench code"
# No token given: borrow root's GitHub CLI sign-in (gh auth login), if there is one.
if [ -z "${WB_GITHUB_TOKEN:-}" ] && command -v gh >/dev/null; then
  WB_GITHUB_TOKEN="$(gh auth token -h github.com 2>/dev/null || awk '/oauth_token:/ {print $2; exit}' /root/.config/gh/hosts.yml 2>/dev/null || true)"
  [ -n "$WB_GITHUB_TOKEN" ] && note "Using your GitHub sign-in from gh to download the code (not copied to the $WB_USER user)."
fi
ASKPASS=""
if [ -n "${WB_GITHUB_TOKEN:-}" ]; then
  ASKPASS="$WB_HOME/.wb-askpass"
  # The token lives in this file only while git runs, readable by the workbench user alone.
  install -m 700 -o "$WB_USER" -g "$WB_USER" /dev/null "$ASKPASS"
  printf '#!/bin/sh\ncase "$1" in Username*) echo x-access-token ;; *) printf %%s "$WB_TOKEN" ;; esac\n' > "$ASKPASS"
fi
git_as_user() {
  if [ -n "$ASKPASS" ]; then
    sudo -u "$WB_USER" -H env WB_TOKEN="$WB_GITHUB_TOKEN" GIT_ASKPASS="$ASKPASS" GIT_TERMINAL_PROMPT=0 git "$@"
  else
    sudo -u "$WB_USER" -H env GIT_TERMINAL_PROMPT=0 git "$@"
  fi
}
if [ -d "$APP/.git" ]; then
  git_as_user -C "$APP" pull --ff-only origin "$WB_BRANCH" || { rm -f "$ASKPASS"; die "git pull failed. For a private repo, pass WB_GITHUB_TOKEN."; }
  note "Updated to $(git -C "$APP" log -1 --format='%h %s')"
else
  git_as_user clone --branch "$WB_BRANCH" "$WB_REPO" "$APP" || { rm -f "$ASKPASS"; die "git clone failed. For a private repo, pass WB_GITHUB_TOKEN (see docs/SERVER.md)."; }
  note "Cloned $(git -C "$APP" log -1 --format='%h %s')"
fi
rm -f "$ASKPASS"

bold "5/7 Build (a few minutes; runs at low priority so other jobs keep their speed)"
# Pause the running workspace so the build gets its memory, and so the old engine is not
# serving files the build is replacing. Step 7 starts it again.
if systemctl is-active --quiet workbench 2>/dev/null; then
  systemctl stop workbench
  note "Paused Workbench while it builds. It starts again at the end."
fi
as_user "cd '$APP' && nice -n 10 ionice -c2 -n7 ./scripts/setup.sh" \
  || die "the build failed, so Workbench is still paused. Send a photo of the lines above. To start the previous version: workbench start"

# ----------------------------------------------------------------------------- tailscale
set_env() { # set_env KEY VALUE in workbench.env
  local file="$APP/workbench.env"
  if grep -q "^$1=" "$file"; then sed -i "s|^$1=.*|$1=$2|" "$file"; else printf '%s=%s\n' "$1" "$2" >> "$file"; fi
  chown "$WB_USER:$WB_USER" "$file"; chmod 600 "$file"
}
URL="http://127.0.0.1:$WB_PORT (on the server only)"
if [ "${WB_SKIP_TAILSCALE:-}" != "1" ]; then
  bold "6/7 Tailscale (private access from your devices)"
  if ! command -v tailscale >/dev/null; then
    curl -fsSL https://tailscale.com/install.sh | sh >/dev/null
    note "Tailscale installed."
  fi
  if [ "$(tailscale status --json 2>/dev/null | jq -r '.BackendState')" != "Running" ]; then
    note "Sign this server into your Tailscale account: open the link below on your iPhone."
    tailscale up
  else
    note "Tailscale already running; its settings are left as they are."
  fi
  TS_NAME="$(tailscale status --json | jq -r '.Self.DNSName' | sed 's/\.$//')"
  TS_IP="$(tailscale ip -4 | head -1)"
  # Use 443 unless something else on this server already publishes it through Tailscale.
  HTTPS_PORT=443
  SERVE_JSON="$(tailscale serve status --json 2>/dev/null || echo '{}')"
  if echo "$SERVE_JSON" | jq -e '.TCP["443"]' >/dev/null 2>&1 \
     && ! echo "$SERVE_JSON" | jq -r '.. | .Proxy? // empty' | grep -q "127.0.0.1:$WB_PORT"; then
    HTTPS_PORT=8443
    note "Port 443 is already published by something else here; Workbench uses 8443."
  fi
  if tailscale serve --bg --https="$HTTPS_PORT" "http://127.0.0.1:$WB_PORT" >/dev/null 2>&1; then
    for p in $(seq 8790 8799); do tailscale serve --bg --https="$p" "http://127.0.0.1:$p" >/dev/null; done
    ORIGIN="https://$TS_NAME"; [ "$HTTPS_PORT" != 443 ] && ORIGIN="$ORIGIN:$HTTPS_PORT"
    set_env WORKBENCH_BIND_HOST 127.0.0.1
    set_env WORKBENCH_PUBLIC_ORIGIN "$ORIGIN"
    set_env WORKBENCH_PREVIEW_ORIGIN "https://$TS_NAME:{port}"
    set_env WORKBENCH_TRUST_PROXY 1
    URL="$ORIGIN"
  else
    warn "Tailscale HTTPS is off for your tailnet (turn on HTTPS Certificates in the Tailscale admin console, DNS page, then run this script again)."
    note "Meanwhile Workbench listens on the server's private Tailscale address."
    set_env WORKBENCH_BIND_HOST "$TS_IP"
    set_env WORKBENCH_PUBLIC_ORIGIN ""
    set_env WORKBENCH_PREVIEW_ORIGIN ""
    set_env WORKBENCH_TRUST_PROXY 0
    URL="http://$TS_IP:$WB_PORT"
  fi
fi

# ----------------------------------------------------------------------------- service
if [ "${WB_SKIP_SERVICE:-}" != "1" ]; then
  bold "7/7 Always-on service with resource limits"
  HIDE="-/srv -/data -/mnt -/media -/opt -/var/www -/var/lib/postgresql -/var/lib/mysql -/var/lib/docker -/var/lib/containerd"
  for p in ${WB_HIDE_PATHS:-}; do HIDE="$HIDE -$p"; done
  KEEP=""
  for h in $HIDE; do
    case "$WB_HOME/" in
      "${h#-}"/*) # Workbench lives under this path: hide everything beside it instead.
        for d in "${h#-}"/*; do
          [ -e "$d" ] || continue
          case "$WB_HOME/" in "$d"/*) ;; *) KEEP="$KEEP -$d" ;; esac
        done ;;
      *) KEEP="$KEEP $h" ;;
    esac
  done
  HIDE="${KEEP# }"
  cat > /etc/systemd/system/workbench.service <<EOF
# Written by scripts/server-bootstrap.sh. Re-run that script instead of editing by hand.
[Unit]
Description=Workbench private coding workspace
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
User=$WB_USER
WorkingDirectory=$APP
ExecStart=/bin/bash $APP/scripts/start.sh
Restart=on-failure
RestartSec=5
Environment=PATH=$WB_HOME/.local/node/bin:$WB_HOME/.npm-global/bin:$PG_BIN:/usr/local/bin:/usr/bin:/bin
Environment=NPM_CONFIG_PREFIX=$WB_HOME/.npm-global

# Sharing the server: the other jobs always come first.
MemoryHigh=$(( $(numfmt --from=iec "$MEM_MAX") * 85 / 100 / 1048576 ))M
MemoryMax=$MEM_MAX
MemorySwapMax=1G
CPUWeight=$WB_CPU_WEIGHT
IOWeight=$WB_CPU_WEIGHT
Nice=5
OOMScoreAdjust=600
TasksMax=4096

# Isolation: the agents only see this user's home and the system's programs.
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=tmpfs
BindPaths=$WB_HOME
InaccessiblePaths=$HIDE
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF
  # One-tap updates from the app (Settings > Updates). The app only drops a signal file; root runs
  # a fixed job (pull this source, run this installer) and writes progress where the app can read it.
  SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  printf 'APP=%q\nWB_USER=%q\nSRC=%q\n' "$APP" "$WB_USER" "$SRC_DIR" > /etc/workbench-update.conf
  chmod 0644 /etc/workbench-update.conf
  install -m 0755 "$SRC_DIR/scripts/self-update.sh" /usr/local/sbin/.workbench-self-update.new
  mv -f /usr/local/sbin/.workbench-self-update.new /usr/local/sbin/workbench-self-update   # new inode: a running copy is never edited
  install -d -m 0750 -o root -g "$WB_USER" /var/lib/workbench-update
  install -d -m 0700 -o "$WB_USER" -g "$WB_USER" "$APP/data" "$APP/data/update"
  cat > /etc/systemd/system/workbench-update.service <<UNIT
# Written by scripts/server-bootstrap.sh. Runs scripts/self-update.sh when the app asks for an update.
[Unit]
Description=Update Command Handler (asked for from the app)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/workbench-self-update
TimeoutStartSec=90min
Nice=5
UNIT
  cat > /etc/systemd/system/workbench-update.path <<UNIT
# Written by scripts/server-bootstrap.sh. Starts workbench-update.service when the app drops its signal file.
[Unit]
Description=Watch for update requests from Command Handler

[Path]
PathExists=$APP/data/update/request
Unit=workbench-update.service

[Install]
WantedBy=multi-user.target
UNIT
  set_env WORKBENCH_SELF_UPDATE 1

  systemctl daemon-reload
  systemctl enable --now workbench-update.path >/dev/null 2>&1 || warn "Could not turn on updates from the app (systemctl enable workbench-update.path)."
  systemctl enable workbench >/dev/null 2>&1
  systemctl restart workbench
  up=0
  for _ in $(seq 1 90); do
    if curl -s -o /dev/null "http://127.0.0.1:$WB_PORT/" 2>/dev/null || { [ -n "${TS_IP:-}" ] && curl -s -o /dev/null "http://$TS_IP:$WB_PORT/"; }; then up=1; break; fi
    sleep 1
  done
  [ "$up" = 1 ] && note "Workbench is running and starts by itself after a reboot." || warn "Workbench did not answer within 90 seconds. Check: journalctl -u workbench -n 50"

  cat > /usr/local/bin/workbench <<EOF
#!/usr/bin/env bash
# Shortcuts for the Workbench service. Written by scripts/server-bootstrap.sh.
case "\${1:-}" in
  status)  systemctl status workbench --no-pager; echo; systemd-cgtop -n1 --order=memory 2>/dev/null | grep -E 'Control|workbench' ;;
  logs)    journalctl -u workbench -n 100 --no-pager; tail -n 50 $APP/data/logs/engine.log 2>/dev/null ;;
  restart) sudo systemctl restart workbench && echo "Restarted." ;;
  stop)    sudo systemctl stop workbench && echo "Stopped until you run: workbench start" ;;
  start)   sudo systemctl start workbench && echo "Started." ;;
  signin)  sudo -u $WB_USER -H bash -lc 'claude auth login --claudeai; codex login --device-auth' ;;
  update)  sudo systemctl start --no-block workbench-update.service && echo "Updating in the background. Follow along: workbench update-log" ;;
  update-log) tail -n 40 -f /var/lib/workbench-update/update.log ;;
  passphrase)
    # Stopped first, so no open session can write itself back while the new passphrase is set
    sudo systemctl stop workbench
    sudo -u $WB_USER -H bash -lc "cd '$APP/gateway' && npm run --silent set-passphrase"
    sudo systemctl start workbench && echo "Started. Sign in with the new passphrase on every device." ;;
  *)       echo "workbench status | logs | restart | stop | start | signin | passphrase | update | update-log" ;;
esac
EOF
  chmod 755 /usr/local/bin/workbench
fi

# ----------------------------------------------------------------------------- done
bold "Done"
cat <<EOF
  Open on your iPhone:   $URL
                         (Tailscale app on, then Safari > Share > Add to Home Screen)
  Sign in the agents:    workbench signin
                         (each prints a link and a code; finish both on your phone)
                         or later inside Workbench: Settings > Agents
  Everyday commands:     workbench status | logs | restart | stop | start
  Forgot the passphrase: workbench passphrase
  Update later:          in the app (Settings > Updates), or here: workbench update
EOF
