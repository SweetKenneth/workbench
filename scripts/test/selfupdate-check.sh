#!/usr/bin/env bash
# Checks scripts/self-update.sh against a stand-in installer. It writes /etc/workbench-update.conf
# and /var/lib/workbench-update, so run it only as root in a throwaway container:
#   WB_TEST_CONTAINER=1 bash scripts/test/selfupdate-check.sh
set -euo pipefail
[ "${WB_TEST_CONTAINER:-}" = 1 ] || { echo "Run only in a throwaway container (WB_TEST_CONTAINER=1)."; exit 2; }
[ "$(id -u)" = 0 ] || { echo "Run as root."; exit 2; }
[ ! -f /etc/workbench-update.conf ] || grep -q selfupdate-check /etc/workbench-update.conf || { echo "A real /etc/workbench-update.conf exists; refusing."; exit 2; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
T="$(mktemp -d /tmp/selfupdate-check.XXXXXX)"
USER_NAME=wbupdcheck
id "$USER_NAME" >/dev/null 2>&1 || useradd -M -s /usr/sbin/nologin "$USER_NAME"
pass() { echo "PASS $*"; }
cleanup() { rm -rf "$T" /etc/workbench-update.conf /var/lib/workbench-update; }
trap cleanup EXIT

git init -q --bare -b main "$T/src.git"
git clone -q "$T/src.git" "$T/seed" 2>/dev/null
git -C "$T/seed" config user.email t@t && git -C "$T/seed" config user.name t
mkdir -p "$T/seed/scripts"
cat > "$T/seed/scripts/server-bootstrap.sh" <<'STUB'
#!/usr/bin/env bash
echo "stand-in installer, WB_YES=$WB_YES"
git -C "$CHECK_APP" pull -q --ff-only origin main
[ -f "$CHECK_FAIL" ] && { echo boom; exit 3; }
exit 0
STUB
echo v1 > "$T/seed/VERSION" && git -C "$T/seed" add -A && git -C "$T/seed" commit -qm v1 && git -C "$T/seed" push -q origin HEAD:main
git clone -q "$T/src.git" "$T/wbsrc" && git clone -q "$T/src.git" "$T/app"
mkdir -p "$T/app/data/update" && chown -R "$USER_NAME" "$T/app/data"
echo v2 > "$T/seed/VERSION" && git -C "$T/seed" commit -qam "v2: new things" && git -C "$T/seed" push -q origin HEAD:main
printf '# selfupdate-check\nAPP=%q\nWB_USER=%q\nSRC=%q\n' "$T/app" "$USER_NAME" "$T/wbsrc" > /etc/workbench-update.conf
export CHECK_APP="$T/app" CHECK_FAIL="$T/fail"
state=/var/lib/workbench-update
phase() { jq -r .phase "$state/status.json"; }

cp /etc/passwd "$T/passwd.before"
ln -s /etc/passwd "$T/app/data/update/request"
bash "$HERE/scripts/self-update.sh"
[ ! -e "$T/app/data/update/request" ] && [ ! -L "$T/app/data/update/request" ] && cmp -s /etc/passwd "$T/passwd.before"
[ "$(phase)" = done ] && [ "$(git -C "$T/app" log -1 --format=%s)" = "v2: new things" ]
pass "update runs, the request is deleted unread (a planted symlink removes only the link)"

[ "$(stat -c '%U:%G %a' "$state")" = "root:$USER_NAME 750" ] && [ "$(stat -c '%U:%G %a' "$state/status.json")" = "root:$USER_NAME 640" ]
sudo -u "$USER_NAME" cat "$state/status.json" >/dev/null
! sudo -u "$USER_NAME" sh -c "echo x > $state/status.json" 2>/dev/null
pass "progress is readable by the app user and writable by root only"

touch "$T/fail"
! bash "$HERE/scripts/self-update.sh" && [ "$(phase)" = failed ]
rm -f "$T/fail"
pass "a failed install is reported as failed"

echo edit >> "$T/wbsrc/VERSION"
! bash "$HERE/scripts/self-update.sh" && grep -q "local edits" "$state/status.json"
git -C "$T/wbsrc" checkout -q -- VERSION
pass "local edits in the source copy are left alone"

(flock "$state/.lock" sleep 3 &)
sleep 0.5
before="$(cat "$state/status.json")"
bash "$HERE/scripts/self-update.sh"
[ "$(cat "$state/status.json")" = "$before" ]
pass "only one update runs at a time"
echo
echo "5 self-update checks passed"
