#!/usr/bin/env bash
# Run one autopilot worker once: worker.sh <live|market|intel|research|promote> [--verbose] [--json]
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NODE="${SCREEPS_NODE_BIN:-$ROOT/screeps-autopilot/runtime/node22/bin/node}"
export HOME="${HOME:-$ROOT/.tmp/simhome}"
export PATH="$(dirname "$NODE"):$PATH"
exec nice -n 15 "$NODE" "$ROOT/screeps-autopilot/lib/worker-run.js" "$@"
