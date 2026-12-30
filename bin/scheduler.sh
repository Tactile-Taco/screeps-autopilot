#!/usr/bin/env bash
# Async worker scheduler.
#   scheduler.sh               -> run one tick (launch due workers in background)
#   scheduler.sh --force [--only <worker>] -> launch worker(s) now
#   scheduler.sh --status [--json]         -> show worker cadences/status
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NODE="${SCREEPS_NODE_BIN:-$ROOT/screeps-autopilot/runtime/node22/bin/node}"
export HOME="${HOME:-$ROOT/.tmp/simhome}"
export PATH="$(dirname "$NODE"):$PATH"
exec nice -n 15 "$NODE" "$ROOT/screeps-autopilot/lib/scheduler-run.js" "$@"
