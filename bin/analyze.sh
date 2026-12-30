#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NODE="$ROOT/screeps-autopilot/runtime/node22/bin/node"
exec nice -n 15 "$NODE" "$ROOT/screeps-autopilot/lib/analyze-run.js" "$@"
