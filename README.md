# Screeps Autonomous Analysis and Experimentation Pipeline

The Screeps autopilot is a set of **independent async workers** that observe the live world,
track the market and access-key economy, collect intel, run local-engine bot experiments, and
promote improved code — each on its own cadence, not tied to the spawn room or a single
6-hour cycle.

## Architecture: independent-cadence workers

```
screeps-autopilot/
  lib/Scheduler (scheduler.js)      # poll loop: launches only workers whose cadence is due
  lib/worker.js                     # lock + state + report + history framework
  lib/workers/live.js               # fast live-world monitor (2 min)
  lib/workers/market.js             # account/market/access-key economy (15 min)
  lib/workers/intel.js              # snapshot + analysis + candidate hypotheses (30 min)
  lib/workers/research.js           # local-engine bot experiments (6 h)
  lib/workers/promote.js            # guarded code promotion to candidate branch (12 h)
```

| Worker | Cadence | What it does | Live side effects |
| --- | --- | --- | --- |
| `live` | 120 s | Tick rate, owned rooms, room objects, memory stats, alerts (zero creeps, stale telemetry, full-idle spawn, downgrade risk, tick stall) | Only auto-spawns if the account has no live world and `cycle.allowLiveSpawn=true` |
| `market` | 900 s | Account balances/resources, pixel/accessKey/cpuUnlock order books, money history, season access schedule, store catalogs; computes access-key shortfall and liquidation plan | **None by default.** `market.allowGeneratePixel=false`, `market.allowMarketSell=false` |
| `intel` | 1800 s | Full snapshot (account, competition, shard rooms, map stats, leaderboards, market), analysis report, candidate hypotheses | None (read-only + local files) |
| `research` | 21600 s | Runs bot strategy variants in the local official Screeps engine (`screeps-server-mockup` + engine stack) | None (local simulation only) |
| `promote` | 43200 s | Compares best experiment to bot hash/live branches; applies the winning strategy variant, commits/pushes `bot/base` to GitHub, waits for the GitHub Actions deploy workflow, and verifies the Screeps branch matches the repo — only if `cycle.allowCodePush=true` and score threshold met | GitHub push + Screeps `default` branch update (through GitHub Actions) only when `cycle.allowCodePush=true` |

## GitHub-based code delivery

The repository is the source of truth for the bot:

- **Repo**: `https://github.com/Tactile-Taco/screeps-autopilot` (branch `main`)
- **Bot folder**: `bot/base` (`main.js`, `strategy.js`)
- **Deploy workflow**: `.github/workflows/deploy-screeps.yml`. A push that touches `bot/base/**`
  (or a manual `workflow_dispatch`) runs `scripts/deploy-screeps.js`, which writes the `.js`
  modules to the Screeps branch named in the repository variable `SCREEPS_BRANCH` (default
  `default`) over the official `POST /api/user/code` API and then verifies the branch byte-for-byte
  with `GET /api/user/code?branch=...`. The Screeps auth token is stored as the repository secret
  `SCREEPS_TOKEN`.
- **Promotion flow**: `lib/promote.js` (`promoteWinner`) applies the best experiment's variant to
  `bot/base/strategy.js` (idempotent merge of `bot/variants/<name>.json`), commits and pushes
  `bot/base`, triggers/waits for the Actions run, then polls `/api/user/code?branch=default` until
  the Screeps branch equals the repo files. If the Actions run cannot complete (runner outage or
  failure), it falls back to running the same `scripts/deploy-screeps.js` locally against the
  committed files (`github.localFallback=false` disables this) and still verifies the branch.
  `lib/live.js` activates `default` as the active world branch when placing a spawn.
- **Status**: `bin/status.sh` includes a `GitHub delivery` section
  (`lib/workers/github-status.js`): local git HEAD/dirty state, recent workflow runs, and whether
  Screeps matches `bot/base`.
- **Native Screeps repo sync** (enabled 2026-12-31): the Screeps GitHub OAuth app was re-authorized
  with the `repo` scope (`check-repo-scope` returns `{"ok":1}`) and `POST /api/user/github-repo
  {repo:'screeps-autopilot', folder:'bot/base'}` succeeded. The repository webhook (id `732018338`,
  event `push`) posts to `https://screeps.com/api/user/github-hook`, so pushes to `main` touching
  `bot/base` sync to Screeps `default` directly as well as through the GitHub Actions workflow.
  Native sync overwrites the Screeps `default` branch scripts from `bot/base`.

Screeps branches (backup of pre-sync state: `state/backups/screeps-branches-pre-github-sync.json`):
`default` matches `bot/base` exactly; the live world currently runs from
`screeps-autopilot-candidate` until switched with
`POST /api/user/set-active-branch {branch:'default', activeName:'activeWorld'}`.

Each worker:

- takes a per-worker lock in `state/locks/<name>.lock` (stale PIDs/locks are detected and cleared),
- writes machine state to `state/workers/<name>.json` (last run/ok/error/duration/alerts/summary),
  a JSON report to `reports/workers/<name>-latest.json`, a Markdown report to
  `reports/workers/<name>-latest.md`, and appends to `data/history/workers.jsonl` and the
  worker's own `data/history/<name>.jsonl`.
- runs as its own short-lived process, so a slow simulation (`research`) never delays live
  monitoring or market checks.

### Scheduler

`lib/scheduler.js` is a tiny poll loop (default 30 s). Every tick it compares each worker's
`lastFinishedAt` against its own `intervalSeconds` from `config/config.json` → `workers.registry`,
and launches only the due workers as detached processes (`bin/worker.sh <name>`). Overlap is
prevented by locks; a worker that died without releasing its lock (stale lock older than
`2 × timeoutMs`) is cleared and retried. `state/scheduler.json` and
`reports/workers/scheduler-latest.{json,md}` record the last tick, and
`data/history/scheduler.jsonl` is the append-only log.

In this workspace the scheduler runs as a **transient systemd user unit**
`screeps-scheduler.service` (`Restart=always`) started via gdbus, because
`~/.config/systemd/user/` is outside the write sandbox and tool-shell background processes are
reaped at shell exit. The T3 scheduled task `Screeps autopilot scheduler watchdog (6h)` runs
`bin/ensure-scheduler.sh`, which re-creates the unit if the user manager lost it (or runs one
due-worker tick as fallback) and prints `bin/scheduler.sh --status`.

## Directory layout

```
screeps-autopilot/
  config/config.json          # API, workers registry/cadences, market guards, paths
  docs/CAPABILITY_AUDIT.md    # verified live API facts, account state, blockers, access keys
  docs/NEXT_IMPROVEMENTS.md   # queued bot/autopilot improvements
  lib/                        # client, secrets, collector, analyzer, simulator, experiments, live, promote
  lib/workers/                # live, market, intel, research, promote handlers + registry
  bot/base/                   # starter colony bot (main.js, strategy.js)
  scripts/deploy-screeps.js   # GitHub Actions deploy: POST /api/user/code + verify
  .github/workflows/deploy-screeps.yml  # push bot/base -> Screeps default branch
  bot/variants/*.json         # strategy parameter overrides
  sim/rooms/*.scenario.json   # real room terrain + objects used by the simulator
  sim/runs/<runId>/           # per-run server data, logs, summary.json
  data/snapshots/             # latest and timestamped snapshots
  data/history/               # append-only JSONL history (workers, live, market, intel, account, ...)
  data/experiments/<expId>/   # experiment manifests and results
  reports/workers/            # per-worker JSON + Markdown reports and scheduler logs
  reports/                    # analysis-latest.{json,md}, cycle-latest.* (legacy)
  state/workers/              # per-worker state/locks/cadence tracking
  bin/                        # worker.sh, scheduler.sh, scheduler-loop.sh, ensure-scheduler.sh, status.sh, ...
```

## Requirements

- Node 22 binary at `screeps-autopilot/runtime/node22/bin/node` (downloaded to the workspace).
- Prebuilt official engine stack under `screeps-autopilot/runtime/sim/node_modules`.
- Infisical CLI and the existing local agent access-token file. The Screeps token is fetched at
  runtime and kept only in memory; it is never saved to a file or printed.

## Usage

```bash
# Run one worker once (locks/state/reports updated)
screeps-autopilot/bin/worker.sh live
screeps-autopilot/bin/worker.sh market
screeps-autopilot/bin/worker.sh intel
screeps-autopilot/bin/worker.sh research
screeps-autopilot/bin/worker.sh promote

# Scheduler
screeps-autopilot/bin/scheduler.sh --status      # cadences, last run, next due, alerts
screeps-autopilot/bin/scheduler.sh --tick        # run one tick (launch due workers)
screeps-autopilot/bin/scheduler.sh --force --only live
screeps-autopilot/bin/ensure-scheduler.sh        # keep the long-lived scheduler alive
screeps-autopilot/bin/status.sh                  # scheduler unit + status + latest reports

# Legacy/one-off building blocks still work:
screeps-autopilot/bin/collect.sh
screeps-autopilot/bin/analyze.sh
screeps-autopilot/bin/simulate.sh --scenario E51S43 --variant base --ticks 120
screeps-autopilot/bin/cycle.sh --dry-run

# Weekly dev-cycle health audit (read-only + writes reports/cycle-health-latest.*)
screeps-autopilot/bin/cycle-health.sh
```

Cadences live in `config/config.json` under `workers.registry.<name>.intervalSeconds`; change
one line and the scheduler picks it up on the next tick. The legacy `cycle.intervalSeconds` is
kept only for the old monolithic `cycle.sh` helper and is no longer used for scheduling.

## Guard rails

- `cycle.allowCodePush` is **true** (enabled 2026-12-30 after the GitHub deploy flow was verified):
  the `promote` worker applies the winning strategy variant to `bot/base/strategy.js`, commits and
  pushes through GitHub, and verifies the Screeps `default` branch. Promotion is idempotent (no
  new commit when the deployed code already matches the winner); set it to `false` in
  `config/config.json` to freeze code promotion again.
  Each promotion is a normal git commit, so rollback is `git revert` + push (or
  `POST /api/user/code` with a previous commit's `bot/base`).
- `market.allowGeneratePixel=false`: `Game.cpu.generatePixel()` is **not** called automatically;
  it consumes 10,000 CPU bucket (one pixel) and the CPU bucket is also used for bot headroom.
- `market.allowMarketSell=false`: pixels are **not** sold automatically. Selling pixels for
  credits is irreversible and the account holds 2,000 pixels (~87M credits at current bids).
  The market worker only proposes the exact `Game.market.deal(...)` call in its report.
- `cycle.allowLiveSpawn=true`: when the account has no live world, the `live` worker scores free
  novice rooms, publishes the bot (GitHub workflow when enabled) and places a spawn once on the
  synced branch. After placement it is a no-op.
  `lib/live-run.js --respawn` remains available for deliberate re-rolls (180 s cooldown).
- `cycle.allowSeasonEntry=false`, `cycle.allowArenaOrders=false`: still placeholders; the account
  lacks access keys/arena credits.
- Every worker uses a lockfile; stale locks are cleared using lock age (not PID, which is not
  comparable across the scheduler service and tool-shell namespaces).
- Simulations run with `nice -n 19 ionice -c3 taskset -c 0` and a wall-clock timeout.
- API calls are rate-limited and batch endpoints (`map-stats`) are used to keep request usage low.
- Each experiment records the bot SHA hash (`main.js` + `strategy.js`); promotion applies the
  winning variant to `bot/base/strategy.js`, and re-running promotion after a successful deploy
  is idempotent (no new commit when the strategy already matches the winner).

## Growth loop and weekly health audit

- The bot splits roles: a dedicated upgrader keeps controller progress moving, builders work on
  construction sites, and workers harvest and keep spawn/extensions filled.
- `scoreSim` weights controller progress, RCL, extensions, and creeps; infrastructure survival
  dominates over the old creep-count-only metric.
- Research runs at `simulation.researchTicks` (900 ticks) with a 480 s per-simulation timeout.
  It rotates through `simulation.variantPool` plus new generated candidates (`search-*`, `agent-*`)
  in `bot/variants`, and avoids re-testing variants identical to current `bot/base/strategy.js`.
- `bin/cycle-health.sh` (lib/cycle-health.js) audits the full cycle: scheduler/worker health,
  live RCL/progress trend, research recency and best score, promote state, GitHub Actions runs,
  and Screeps sync. It writes `reports/cycle-health-latest.json` and `.md`, and exits non-zero
  when any check needs attention.

## Current account state (verified 2026-12-30)

- World: **active** in `E51S43` (RCL 2, spawn `Spawn1` at 29,15, controller at 30,15, 2 creeps,
  5 extension construction sites, 0 extensions). `screeps-autopilot-candidate` is the active
  world branch; `main` is activeSim; `default` matches `bot/base` and is the GitHub deploy target.
- Money (market credits): **44,134.325**; arena credits: **0**; cpu: 30; subscription tokens: 0.
- Resources: **2,000 pixels**, 0 access keys, 0 cpuUnlock.
- Season 12: 0 access keys held, 3 needed to enter now (2 on 2027-01-01, 1 on 2027-01-15);
  season ends 2027-01-01T18:00:00Z.
- World tick rate: ~0.23 ticks/s (~4.3 s/tick) at observation time.
- Steady history: 2000 `market.sell` money-history entry for pixel at 44,134.325 (from the
  earlier pixel sale via market deal), confirming `money` is market credits.

## Access keys: how they are actually acquired

There is **no token-only API that mints or grants access keys**. `/api/seasons/access/granted`
only reports/consumes keys (POST fails with "Not enough access keys" when 0 are held);
`/api/user/activate-shard-access` and `/api/xsolla/coupon` exist but are not a season key grant
path. The real routes are:

1. **Item Shop (real money, external)** — xsolla store at `https://world.store.screeps.com` or
   Steam item store (app 464350). Prices verified from `/api/xsolla/store` and `/api/steam/store`:
   2 keys **$4.99**, 5 keys **$9.99**, 10 keys **$18.99** (Steam itemdefids 107/108/109).
   These endpoints only list prices/catalog; purchase happens in the browser/Steam UI.
2. **In-game Market (credits)** — `accessKey` is an intershard resource traded with
   `Game.market.deal` / `Game.market.createOrder` (no terminal required). Current asks:
   cheapest ~777.9M credits for 4 keys (~778M–799M range); bids ~488M. Orders carry a 5% fee.
   The account has 44,134.325 credits and 2,000 pixels. Selling pixels at the best buy order
   (~44,134/pixel, depth-limited: ~62M for 1,406 sellable at current bids, ~87M nominal for all
   2,000) leaves it ~716M credits short of a single key at ~778M — roughly 17,625 pixels needed
   in total. Pixels are generated for **10,000 CPU bucket each** via `Game.cpu.generatePixel()`.
   At the current ~0.23 ticks/s, bucket refills at ~30/tick (~7/s), so one pixel takes ~23 min
   of full-bucket idle time; reaching ~17,600 pixels is months away. Selling is irreversible.
3. **Season rewards (the only free route — but it requires entry first)** — from the in-game
   season page: top 3 get **10 Access Keys** (+20,000 pixels, 90 CPU unlocks, decorations);
   places **4–10 get 5 Access Keys** (+10,000 pixels, 30 CPU unlocks); places 11–30 and below
   get pixels/CPU unlocks/decorations but **no keys**. Season 12 runs 2026-11-01 → 2027-01-01
   18:00Z; entering it costs keys (3 now → 2 on 2027-01-01 → 1 on 2027-01-15), so a player with
   0 keys cannot join the season to win keys. The account is not enrolled (`access:false`).
4. **Unlimited Access Keys (one-time purchase, not a subscription)** — Steam DLC app 4507040
   (list **$49.99**, **$39.99** during the -20% Steam sale; xsolla item creates it at
   **$40.00**). **Owned as of 2026-12-30**: `steam.ownership` now includes `4507040`
   (`[464350, 883940, 1137320, 1658320, 4507040]`), and the server-side `unlimitedAccessKeys`
   field is derived the same way the client does
   (`me.unlimitedAccessKeys || ownership.includes(4507040)`), so keys are no longer needed
   for season entry or restricted shards. Note: the `lifetime` field in `/api/xsolla/store` /
   `/api/steam/store` is the **Lifetime CPU Unlock** ($149.99 xsolla / $100.49 Steam), not
   access keys. The two products are independent: **Lifetime CPU Unlock** changes only the
   CPU ceiling (account Steam ownership includes app 883940) and does **not** grant keys or
   season access; **Unlimited Access Keys** removes all access-key costs (season entry,
   restricted shards, events) but does **not** change CPU limits.
5. **Coupons** exist in the client (`/api/xsolla/coupon`) but no API exposes a grant.

**Can keys be won for free?** Only inside a season you have already entered — top 3 (10 keys)
and places 4–10 (5 keys) are the only free key sources in the game; there is no starting grant,
no free trial, no referral/coupon API, and the client has no other key-granting path. So **yes,
keys are needed to start a season initially** unless you own Unlimited Access Keys. The main
persistent world (shard3, where this account's colony is) is free and does not need keys.
Note the in-game season page's own reward table shows places 4–10 also winning 5 keys, so a
season run only has to reach top 10 to recoup keys.

**Realistic recommendation for this account:** moot for keys now — the account owns Unlimited
Access Keys (Steam app 4507040), which removes the per-season key cost entirely; no further
key purchase is needed. Season access on the main API reports `access:true`; the season host
(`screeps.com/season/api/seasons/access/granted`) still reports `access:false` because the
main-API POST to grant access does not propagate to the seasonal server — the world-status
there is `empty` (no spawn). See `docs/CAPABILITY_AUDIT.md` for the API evidence.

## External blockers

See `docs/CAPABILITY_AUDIT.md`: season entry is unlocked by Unlimited Access Keys on the main
API (`access:true`), but the seasonal server world is still `empty` (no spawn placed); Arena
is Steam-owned (`1137320`) yet `/api/arena/status` reports `not active` and `/api/arena/order/offer`
still shows a 12-credit order with 0 credits held; PTR 502; no browser-sim API; the
item-shop purchases require a browser/Steam checkout (the autopilot never spends real money).
When resources appear, the guarded config flags are the deliberate one-line switch.
