#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NODE="$ROOT/screeps-autopilot/runtime/node22/bin/node"
export HOME="${HOME:-$ROOT/.tmp/simhome}"
exec nice -n 19 ionice -c3 taskset -c 0 "$NODE" "$ROOT/screeps-autopilot/lib/sim-run.js" "$@"
