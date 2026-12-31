# Next Improvements

Highest-value items queued for the autonomous loop:

1. **RCL 2+ bot behavior**: the starter bot reaches RCL 2 but stalls on progress after placing
   5 extension sites while energy capacity stays at 300. In live `E51S43`, sites are ~818/15000
   after ~400 ticks with 2 creeps; simulated 800-tick soak reached RCL 2 progress 202. Add a
   builder/upgrader role split and build extensions with full room energy. Also fix live creep
   telemetry (API room-objects omits `ticksToLive`; read `ageTime`/spawn time or rely on
   `Memory.creeps`).
2. **Remote harvesting and multi-source balancing**: assign fixed miner/transporter roles per
   source instead of all workers alternating harvest/deliver.
3. ~~**Territory selection**~~ (done): `lib/live.js` scores all free novice rooms and selects
   the live spawn room; extend with neighbor/exit analysis and remote-room scoring.
4. **Defense and tower logic**: once RCL 3 is reached, add tower repair/attack logic.
5. **Season/arena adapters**: implement the API call sequence for season `place-spawn`, season
   code upload and arena order submission behind `allowSeasonEntry`/`allowArenaOrders`, then
   test with `--dry-run` until keys/credits exist.
6. **Profit/performance analytics**: track leaderboard score deltas and compare the bot's growth
   curve against top-player room stats over time (the `intel` worker already snapshots this).
7. **Pixel generation inside the bot**: `bot/base/main.js` does not call
   `Game.cpu.generatePixel()`. The live bucket reached ~8,700/10,000 during monitoring; a guarded
   strategy flag (e.g. `generatePixel: true`, only when `Game.cpu.bucket >= 10000` and the spawn
   has idle capacity) would accrue pixels for free. Simulation runs show CPU bucket stabilizing
   at 10,000 with the starter bot, so this is a safe local test; keep it behind the flag until
   simulated (`research` worker) and only promote with `cycle.allowCodePush=true`.
8. **Access-key acquisition**: no API grants keys. Practical route is real-money item shop
   (2 keys $4.99 / 5 keys $9.99 / 10 keys $18.99 list; ~33% off Dec 17–Jan 4: ~$3.34/$6.69/$12.72)
   or the one-time Unlimited Access Keys DLC ($49.99 list; $39.99 Steam sale; $40 xsolla). Market
   route needs ~778M credits per key (~17.6k pixels, ~23 min each at current tick rate) — not
   realistic short-term. Free keys only come from season rewards (top 3 = 10 keys, places 4–10 =
   5 keys) but require paying the season entry cost first (3 keys now → 2 on Jan 1 → 1 on Jan 15);
   there is no free starting grant. Keep `allowMarketSell=false` unless the user explicitly decides
   to liquidate pixels; the market worker always reports the exact deal and shortfall.
   **Update 2026-12-30:** the account now **owns Unlimited Access Keys** (Steam DLC 4507040 in
   `steam.ownership`), so per-season keys are waived. The client derives the entitlement as
   `unlimitedAccessKeys || ownership.includes(4507040)`, so `market`/`intel` workers report keys as
   not needed. Remaining: `season` host still shows `access:false` / empty world (see #5); Arena is
   Steam-owned but `/api/arena/status` is `not active` with 0 arena credits.
12. ~~**GitHub repo sync**~~ (done): `https://github.com/Tactile-Taco/screeps-autopilot`
    is the code source of truth. `lib/github.js` + `.github/workflows/deploy-screeps.yml` +
    `scripts/deploy-screeps.js` deploy `bot/base` on push to Screeps `default` via the official
    `/api/user/code` API and verify the branch; the `promote` worker applies the winning variant
    and pushes through this flow when `cycle.allowCodePush=true`. Remaining optional piece:
    Screeps' native Account → GitHub "Sync from repository" is now enabled too: OAuth
    re-authorized with `repo` scope, `POST /api/user/github-repo {repo:"screeps-autopilot",
    folder:"bot/base"}` configured, and the repo webhook (id `732018338`, `push`) points at
    `https://screeps.com/api/user/github-hook`; push-triggered sync verified.
9. **MCP schema fix**: the four stale Screeps MCP tool schemas can be fixed so agents using the
   MCP server directly get valid outputs.
10. **Live worker enhancements**: add alert deduplication/notification webhook, per-alert
    severity in `state/workers/live.json`, and a summary of the latest `Memory.stats` trend;
    optionally write a small dashboard Markdown from `reports/workers/*-latest.md`.
11. **Market worker enhancements**: append price history already exists in
    `data/history/market.jsonl`; add moving averages and threshold alerts (e.g., key ask drops
    below liquid value), plus `cpuUnlock`/`token` order books if the user starts using them.
