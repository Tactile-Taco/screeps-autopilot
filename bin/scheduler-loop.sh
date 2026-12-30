#!/usr/bin/env bash
# Long-lived scheduler loop for systemd/user manager or any persistent shell.
# Polls every SCHEDULER_POLL_SECONDS (default 30s) and runs one scheduler tick,
# which launches only the workers whose individual cadences are due.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export HOME="${HOME:-$ROOT/.tmp/simhome}"
export PATH="$ROOT/screeps-autopilot/runtime/node22/bin:$PATH"
POLL="${SCHEDULER_POLL_SECONDS:-30}"
LOG="$ROOT/screeps-autopilot/reports/workers/scheduler-loop.log"
mkdir -p "$(dirname "$LOG")"
echo "$$" > "$ROOT/screeps-autopilot/state/scheduler.pid"
echo "$(date -u +%FT%TZ) scheduler-loop start pid=$$ poll=${POLL}s" >> "$LOG"
while true; do
  "$ROOT/screeps-autopilot/bin/scheduler.sh" --tick >> "$LOG" 2>&1 || echo "$(date -u +%FT%TZ) scheduler tick failed" >> "$LOG"
  sleep "$POLL"
done
