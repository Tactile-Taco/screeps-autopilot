#!/usr/bin/env bash
# Detached daemon loop. Started via setsid; survives parent shell exit where allowed.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PIDFILE="$ROOT/screeps-autopilot/state/daemon.pid"
LOGFILE="$ROOT/screeps-autopilot/reports/daemon.log"
INTERVAL="${SCREEPS_AUTOPILOT_INTERVAL_SECONDS:-${PIPELINE_INTERVAL_SECONDS:-21600}}"
echo $$ > "$PIDFILE"
while true; do
  date -u +"%Y-%m-%dT%H:%M:%SZ cycle-start" >> "$LOGFILE"
  if [ -n "${SCREEPS_AUTOPILOT_TICKS:-}" ]; then
    nice -n 19 ionice -c3 "$ROOT/screeps-autopilot/bin/cycle.sh" --ticks "$SCREEPS_AUTOPILOT_TICKS" >> "$LOGFILE" 2>&1 || echo "cycle failed" >> "$LOGFILE"
  else
    nice -n 19 ionice -c3 "$ROOT/screeps-autopilot/bin/cycle.sh" >> "$LOGFILE" 2>&1 || echo "cycle failed" >> "$LOGFILE"
  fi
  date -u +"%Y-%m-%dT%H:%M:%SZ cycle-end" >> "$LOGFILE"
  sleep "$INTERVAL"
done
