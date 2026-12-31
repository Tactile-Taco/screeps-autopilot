#!/usr/bin/env bash
# Weekly dev-cycle health audit: live world, worker cadence, experiments, deployment.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NODE="${SCREEPS_NODE_BIN:-$ROOT/screeps-autopilot/runtime/node22/bin/node}"
export HOME="${HOME:-$ROOT/.tmp/simhome}"
export PATH="$(dirname "$NODE"):$PATH"
exec "$NODE" "$ROOT/screeps-autopilot/lib/cycle-health.js" "$@"
