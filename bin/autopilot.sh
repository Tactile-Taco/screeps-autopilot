#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PIDFILE="$ROOT/screeps-autopilot/state/daemon.pid"
LOGFILE="$ROOT/screeps-autopilot/reports/daemon.log"
INTERVAL="${SCREEPS_AUTOPILOT_INTERVAL_SECONDS:-${PIPELINE_INTERVAL_SECONDS:-21600}}"
CMD="${1:-status}"

is_running() {
  [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null
}

case "$CMD" in
  start)
    if is_running; then echo "already running pid $(cat "$PIDFILE")"; exit 0; fi
    mkdir -p "$ROOT/screeps-autopilot/state" "$ROOT/screeps-autopilot/reports"
    rm -f "$PIDFILE"
    setsid nohup "$ROOT/screeps-autopilot/bin/daemon-run.sh" </dev/null >/dev/null 2>&1 &
    sleep 1
    if [ -f "$PIDFILE" ]; then
      echo "started pid $(cat "$PIDFILE") interval ${INTERVAL}s"
    else
      echo "start failed"
      exit 1
    fi
    ;;
  stop)
    if is_running; then kill "$(cat "$PIDFILE")" && echo "stopped $(cat "$PIDFILE")"; else echo "not running"; fi
    rm -f "$PIDFILE"
    ;;
  status)
    if is_running; then echo "running pid $(cat "$PIDFILE")"; else echo "not running"; fi
    ;;
  cycle)
    shift || true
    exec "$ROOT/screeps-autopilot/bin/cycle.sh" "$@"
    ;;
  *)
    echo "usage: autopilot.sh start|stop|status|cycle [cycle args]"; exit 2
    ;;
esac
