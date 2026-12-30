#!/usr/bin/env bash
# Autopilot status: async worker cadences/state, latest reports, scheduler unit state.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export HOME="${HOME:-$ROOT/.tmp/simhome}"
echo "== scheduler =="
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
unit_state="$(busctl --user get-property org.freedesktop.systemd1 \
  /org/freedesktop/systemd1/unit/screeps_2dscheduler_2eservice \
  org.freedesktop.systemd1.Unit ActiveState 2>/dev/null | awk '{print $2}' | tr -d '"' || true)"
echo "systemd transient unit screeps-scheduler.service: ${unit_state:-unreachable}"
"$ROOT/screeps-autopilot/bin/scheduler.sh" --status || true
echo
echo "== worker reports =="
for w in live market intel research promote; do
  f="$ROOT/screeps-autopilot/reports/workers/${w}-latest.md"
  if [ -f "$f" ]; then
    echo "--- $w ($(date -u -r "$f" +%FT%TZ 2>/dev/null || echo '?')) ---"
    head -12 "$f"
    echo
  fi
done
echo "== GitHub delivery =="
NODE_BIN="$ROOT/screeps-autopilot/runtime/node22/bin/node"
if [ -x "$NODE_BIN" ]; then
  "$NODE_BIN" "$ROOT/screeps-autopilot/lib/workers/github-status.js" 2>&1 | head -60 || true
fi
echo
echo "== latest snapshot =="
ls -t "$ROOT/screeps-autopilot/data/snapshots"/snapshot-*.json 2>/dev/null | head -1 || true
echo "== latest reports =="
ls -t "$ROOT/screeps-autopilot/reports"/*.md 2>/dev/null | head -5 || true
