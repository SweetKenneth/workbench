#!/usr/bin/env bash
# Command Handler self-update. Runs as root through workbench-update.service when the app asks
# (Settings > Updates > Update now, after typing the confirmation phrase).
#
# A fixed job: pull this repository's source in /root/wbsrc and run the installer, exactly what
# you would type in the server console. Nothing the app sends is executed or even read: the
# request file only signals "please update" and is deleted unread. Progress is written to
# /var/lib/workbench-update, which only root can write and the app can read.
#
# Installed to /usr/local/sbin/workbench-self-update by scripts/server-bootstrap.sh, with its
# settings in /etc/workbench-update.conf. Run it by hand with: workbench update
set -uo pipefail

main() {
  # shellcheck disable=SC1091
  . /etc/workbench-update.conf || exit 1   # APP, WB_USER, SRC (root-owned, written by the installer)
  local state=/var/lib/workbench-update
  local request="$APP/data/update/request"
  local log="$state/update.log"

  install -d -m 0750 -o root -g "$WB_USER" "$state"
  exec 9>"$state/.lock"
  flock -n 9 || exit 0

  # The request is a signal only. rm on a symlink removes the link, never its target.
  rm -f "$request"
  export GIT_TERMINAL_PROMPT=0

  STARTED="$(date -u +%FT%TZ)"
  FROM="$(git -C "$APP" log -1 --format=%h 2>/dev/null || echo unknown)"
  TO=""
  : >"$log"
  chown root:"$WB_USER" "$log"
  chmod 0640 "$log"

  status() { # status PHASE MESSAGE
    local tmp
    tmp="$(mktemp "$state/.status.XXXXXX")"
    jq -n --arg phase "$1" --arg message "$2" --arg at "$(date -u +%FT%TZ)" --arg startedAt "$STARTED" --arg from "$FROM" --arg to "$TO" \
      '{phase: $phase, message: $message, at: $at, startedAt: $startedAt, from: $from, to: $to}' >"$tmp"
    chown root:"$WB_USER" "$tmp"
    chmod 0640 "$tmp"
    mv -f "$tmp" "$state/status.json"
  }
  fail() {
    status failed "$1"
    systemctl start workbench >/dev/null 2>&1 || true
    exit 1
  }

  status downloading "Getting the latest Command Handler from GitHub"
  if ! git -C "$SRC" diff --quiet 2>/dev/null; then
    fail "The copy in $SRC has local edits, so it was left alone. Update from the console once (see docs/SERVER.md)."
  fi
  git -C "$SRC" pull --ff-only >>"$log" 2>&1 || fail "Could not download the update from GitHub. Nothing was changed."

  status installing "Installing. The app goes offline while it builds (about 10 to 20 minutes) and comes back by itself."
  WB_YES=1 WB_FROM_SELF_UPDATE=1 nice -n 5 bash "$SRC/scripts/server-bootstrap.sh" >>"$log" 2>&1 \
    || fail "The install stopped part way. The last lines of the update log say why."

  TO="$(git -C "$APP" log -1 --format=%h 2>/dev/null || echo unknown)"
  status done "Updated to $(git -C "$APP" log -1 --format=%s 2>/dev/null | cut -c1-120)"
}

main "$@"
exit $?
