#!/usr/bin/env bash
# Ensure the long-lived async scheduler loop is running.
# Primary: transient systemd user unit `screeps-scheduler.service` (Restart=always).
# Fallback: if the user manager is unreachable, run a single scheduler tick so due
# workers still get launched by whatever watchdog invoked this script.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"

unit_state() {
  busctl --user get-property org.freedesktop.systemd1 \
    /org/freedesktop/systemd1/unit/screeps_2dscheduler_2eservice \
    org.freedesktop.systemd1.Unit ActiveState 2>/dev/null | awk '{print $2}' | tr -d '"'
}

state="$(unit_state || true)"
if [ "$state" = "active" ] || [ "$state" = "activating" ]; then
  echo "scheduler active (systemd transient unit)"
  exit 0
fi

# Clean stale pid marker so the loop starts fresh.
rm -f "$ROOT/screeps-autopilot/state/scheduler.pid"

if command -v gdbus >/dev/null 2>&1; then
  P="$ROOT/screeps-autopilot/bin/scheduler-loop.sh"
  chmod +x "$P" 2>/dev/null || true
  WD="$(cd "$ROOT" && pwd)"
  out="$(gdbus call --session --dest org.freedesktop.systemd1 \
    --object-path /org/freedesktop/systemd1 \
    --method org.freedesktop.systemd1.Manager.StartTransientUnit \
    "screeps-scheduler.service" "fail" \
    "[('Description', <'Screeps autopilot async scheduler'>), ('Type', <'simple'>), ('ExecStart', <[('$P', ['$P'], false)]>), ('Restart', <'always'>), ('WorkingDirectory', <'$WD'>)]" \
    "[]" 2>&1)"
  rc=$?
  sleep 2
  state2="$(unit_state || true)"
  if [ $rc -eq 0 ] && { [ "$state2" = "active" ] || [ "$state2" = "activating" ]; }; then
    echo "scheduler started (systemd transient unit, state=$state2)"
    exit 0
  fi
  echo "systemd start failed rc=$rc out=$out state=$state2" >&2
fi

echo "systemd user manager unreachable; running one scheduler tick as fallback" >&2
"$ROOT/screeps-autopilot/bin/scheduler.sh" --tick || exit 1
