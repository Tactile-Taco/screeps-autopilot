# Screeps Capability Audit

_Verified against the live API on 2026-12-30 with the account's token. Re-verified after the account linked GitHub and Steam ownership synced (Unlimited Access Keys, Arena). Secrets are fetched at
runtime from Infisical and are never written to disk._

## Authentication and token handling

The autopilot obtains `SCREEPS_AUTH_TOKEN` on demand:

```bash
tok="$(cat /home/TacticalTaco/.infisical-agent/access-token)"
INFISICAL_TOKEN="$tok" infisical secrets get SCREEPS_AUTH_TOKEN \
  --projectId 5598630f-4109-47d9-bbfb-91bac16ac92c --env prod --plain --silent --telemetry=false
```

Requests use `X-Token` and `X-Username` set to that value. `screeps-autopilot/lib/secrets.js` runs the
lookup in a child process and keeps the value only in memory. Logs and persisted files never
contain it.

## Account status (verified 2026-12-30)

| Item | Value |
| --- | --- |
| Account id | `5db25ad68865c046950a644c` |
| Username | `TacticalTaco` |
| CPU limit | 30 (`cpuShard.shard3 = 30`) |
| Credits (arena) / money (market) | `0` / `44,134.325` |
| Resources | `{"pixel": 2000}` (0 accessKey, 0 cpuUnlock) |
| Subscription tokens | 0 |
| Unlimited access keys | field `null`, but **derived true from Steam ownership** (client: `me.unlimitedAccessKeys \|\| ownership.includes(4507040)`); `ownership` includes 4507040 |
| Steam | id `76561198104340180`, display `TactileTaco`, ownership `[464350, 883940, 1137320, 1658320, 4507040]` (World, Lifetime CPU Unlock, Arena, Arena Demo, Unlimited Access Keys) |
| GitHub | linked: `{id: "52799402", username: "Tactile-Taco"}`; `/api/user/github-repos` returns 38 repos including `screeps-autopilot`; `auth/github/check-repo-scope` → `no scope` (native repo sync not yet authorized) |
| GCL | 202 |
| World status | `normal` (in-game world active, not respawning) |
| Live room | `E51S43` (shard3): RCL 2, spawn `Spawn1` at 29,15, controller at 30,15, 2 creeps, 5 extension construction sites, 0 extensions |
| Branches | `screeps-autopilot-candidate` (`activeWorld`), `main` (`activeSim`), `default` |

## Working APIs

- Game time, shard info, world size: `/api/game/time`, `/api/game/shards/info`, `/api/game/world-size`.
- Global room scan and novice/owner status: `POST /api/game/map-stats` with batched rooms.
- Room data: `/api/game/room-objects`, `/api/game/room-overview`, `/api/game/room-terrain`.
- Room history: `/room-history/<shard>/<room>/<tick>.json` (gzip, 100-tick chunks, diff format).
- Leaderboards: `/api/leaderboard/seasons`, `/api/leaderboard/list`, `/api/leaderboard/find`.
- Market: realtime order book is `GET /api/game/market/orders?resourceType=<pixel|accessKey|cpuUnlock>`
  (returns a **plain array** of `{_id,type,amount,remainingAmount,price,roomName}`); also
  `/api/game/market/orders-index`, `/api/game/market/stats`, `/api/game/market/my-orders`.
- Account/economy: `/api/auth/me`, `/api/user/money-history?page=0`, `/api/version`,
  `/api/seasons/current`, `/api/seasons/access/granted`, `/api/arena/order/offer`,
  `/api/xsolla/store`, `/api/steam/store`, `/api/steam/inventory`, `/api/user/world-status`.
- Console intents: `POST /api/user/console {expression, shard}` (max 1024 chars, executes next
  tick). Used for guarded `Game.cpu.generatePixel()` / `Game.market.deal(...)` only when flags allow.
- Code management: `/api/user/branches`, `/api/user/code`, `/api/user/set-active-branch`,
  `/api/user/clone-branch`.
- Season API: `/season/api/...` (same token, `{season:true}` base `https://screeps.com/season`;
  status/leaderboard readable, play access blocked without keys).
- Market rule verified in engine: intershard resources (`accessKey`, `cpuUnlock`, `pixel`,
  `token`) skip terminal checks on `createOrder`/`deal`, so they can be traded with credits
  directly via `Game.market.deal`; order creation charges 5% fee, orders live 30 days, max 300
  orders. Direct `Game.market.deal(buyOrderId, amount, 'shard3')` for pixel was verified live:
  it credited `money` and produced a `market.sell` entry in `/api/user/money-history`.

Terrain orientation was verified with the official engine: `rooms.terrain` is a 2500-character
string indexed as `y * 50 + x`, matching `room.getTerrain()` and `room-terrain?encoded=1`.
Natural objects (sources, minerals, controllers, terminal nodes) legitimately sit on mask-1
(wall) terrain; player-built structures do not. The scenario files use this raw string directly.

## Access keys: verified acquisition routes

**(verified 2026-12-30 — the account holds 0 access keys, 0 arena credits, 44,134.325 market
credits, 2,000 pixels).** There is **no token-only API that mints or grants access keys**.
The client season-entry flow checks `Math.floor(resources.accessKey / seasonAccessCost)` in the
page first and opens the "You don't have enough Access Keys → Buy Access Keys" store dialog when
it is 0; the actual consume call is `POST /api/seasons/access/granted` on the season base
(our probe with 0 keys on the season base returned "No active season", so it consumed nothing).
`/api/user/activate-shard-access` spends keys to activate persistent-world shard access (1 key
per 30 days per shard); it is not a grant. `/api/xsolla/coupon` is a promo-code redeem endpoint
(no public code/API grant). **No free-key starting grant, trial, referral, or reward outside a
season exists in the client.**

| Route | Cost / requirement | Evidence | Practical for this account? |
| --- | --- | --- | --- |
| **Item Shop (real money)** | list: accessKey2 **$4.99**, accessKey5 **$9.99**, accessKey10 **$18.99** (Steam itemdefids 107/108/109; xsolla SKUs; client `/api/xsolla/store` lists `accessKey2/5/10`); **Dec 17–Jan 4 sale -33%**: xsolla `accessKeys2 $3.35`, `accessKeys5 $6.70`, `accessKeys10 $12.73` | `/api/xsolla/store`, `/api/steam/store`; Steam item store shows Access Keys ×2 $4.99→$3.34, ×5 $9.99→$6.69, ×10 $18.99→$12.72; purchase is browser/Steam checkout | **Yes — fastest.** 2-key or 5-key pack; 5 keys covers the 3-key season entry with spare. Autopilot never spends real money. |
| **In-game Market (credits)** | `accessKey` intershard resource; ask ~**777.9M credits** (cheapest 4 keys), next 778M(50), 799M(3); bids ~488M; 5% order fee | `/api/game/market/orders?resourceType=accessKey`; `Game.market.deal`/`createOrder` without terminal (verified in engine) | **Not practical soon.** 44,134.325 credits + 2,000 pixels. Pixel bids ~44,134/pixel, depth only ~1,406 pixels (~62M) at top bids; ~17,625 pixels needed for one key. `Game.cpu.generatePixel()` yields 1 pixel per 10,000 bucket; at ~0.23 ticks/s (~30 bucket/tick) that is ~23 min/pixel of idle bucket. Months to one key; selling pixels is irreversible. Keep auto-sell OFF (`market.allowMarketSell=false`). |
| **Season rewards (free, but need entry)** | In-game season reward table: top 3 get **10 Access Keys** (+20,000 pixels, 90 CPU unlocks, decorations); places **4–10 get 5 Access Keys** (+10,000 pixels, 30 CPU unlocks); places 11–30 and below get pixels/CPU unlocks/decorations but **no keys**. Season 12 ends **2027-01-01T18:00:00Z**; entry cost 3 keys now, 2 on 2027-01-01, 1 on 2027-01-15 | Client season page reward table (`season-post__rewards`); `/api/seasons/current`, `/api/version` → `seasonAccessCost`; account `access:false` | Only after already entering the season (needs keys first); **not a path from zero**. The only free source of keys in the game. |
| **Unlimited Access Keys (one-time DLC, not a subscription)** | **$49.99 list**; Steam DLC app 4507040 is **-20% → $39.99**; xsolla item `unlimitedAccessKeys` **$40.00** (from $49.99). NOTE: the `lifetime` field in `/api/xsolla/store` / `/api/steam/store` is **Lifetime CPU Unlock** ($149.99 xsolla / $100.49 Steam), not access keys. | Steam appdetails 4507040; xsolla items API (`unlimitedAccessKeys`); **account now owns it**: `steam.ownership` includes 4507040 (verified 2026-12-30 after launching the games on Steam) | **Owned.** One purchase removes the per-season key cost; the client's `isUnlimittedAccessKeysSubscriber()` returns true (`unlimitedAccessKeys \|\| ownership.includes(4507040)`). No further key purchase needed. |
| **Coupons** | client supports `/api/xsolla/coupon`; no API-exposed grant | code/API probe | Not available in this environment. |

**Can keys be won without paying?** Only inside a season you have already entered: top 3 (10
keys) and places 4–10 (5 keys). There is no free starting grant for a season, so **some keys
(or Unlimited Access Keys) are needed to start initially**. The free persistent world (`shard3`)
needs no keys. Arena is separate: it uses arena credits (0 held; order costs 12) and the client
also shows an "insufficient Access Keys" purchase dialog for Arena season features — either way
this account cannot enter Arena without buying credits/keys.

**Recommendation:** moot for keys — the account owns **Unlimited Access Keys** (Steam DLC
4507040), so the season entry fee and restricted-shard costs are waived. No key purchase is
needed. Note the season host (`screeps.com/season/api/seasons/access/granted`) still reports
`access:false` and `user/world-status` `empty`; the main API reports `access:true` after the
grant POST, but the seasonal world has no spawn. See Blockers below.

## Blockers (external / account-bound)

1. **Season play**: **keys no longer block** — account owns Unlimited Access Keys (Steam app
   4507040). The main API `GET /api/seasons/access/granted` reports `{ok:1, access:true}`
   (a POST on the main API succeeded and did not consume keys); the season host reports
   `access:false` and `user/world-status: empty` (no spawn in `shardSeason`). Season 12 ends
   2027-01-01T18:00Z. `cycle.allowSeasonEntry` stays `false` — season entry/spawn placement is
   still a deliberate action.
2. **Arena**: Steam owns Arena (app 1137320) and Arena Demo (1658320), but `/api/arena/status`
   is `not active` and `/api/arena/order/offer` still shows a 12-credit order; account has 0
   arena credits. The web `arena` page shows "Your Steam key" only when the offer has
   `steamKey`; with Steam ownership the client shows the Steam-owned state instead of buying.
   The separate Arena client (`arena.screeps.com`) rejected our Screeps token (401) — Arena
   auth/API is separate and not yet researched.
3. **PTR**: `/ptr/api/...` returns 502.
4. **Browser Sim**: no public API; the local official engine stack is used instead.
5. **MCP wrapper**: four existing Screeps MCP tools have stale output schemas; the autopilot
   uses its own HTTP client instead.
6. **Live world**: automated. The account is live in `E51S43` via `lib/live.js`
   (`place-spawn` requires a `shard` field in the request body). The `live` worker monitors it
   and can auto-place a spawn when the world is empty (`cycle.allowLiveSpawn=true`).
7. **GitHub repo sync**: **GitHub is now the source of truth for bot code.** Repo
   `https://github.com/Tactile-Taco/screeps-autopilot` (branch `main`, folder `bot/base`).
   `lib/github.js` commits/pushes `bot/base` (git credentials via the `gh` credential helper),
   triggers/waits for `.github/workflows/deploy-screeps.yml`, and verifies the Screeps branch
   matches the repo. `scripts/deploy-screeps.js` (run by Actions on pushes touching
   `bot/base/**` or manual `workflow_dispatch`) writes `bot/base/*.js` to the Screeps `default`
   branch over the official `POST /api/user/code` API and verifies it with
   `GET /api/user/code?branch=default`. Repository secret `SCREEPS_TOKEN` holds the Screeps
   auth token; workflow deployments write only the `default` branch.
   Native Screeps "Sync from repository" (`screeps.com/a/#!/account/github`):
   `GET /api/user/github-repos` works (38 repos, includes `screeps-autopilot`), `GET
   /api/auth/github/check-repo-scope` → `no scope`, and `POST /api/user/github-repo
   {repo, folder}` fails at GitHub webhook setup (404, missing `repo` OAuth scope). It can be
   enabled as an alternative/extra direct sync after re-authorizing the Screeps GitHub OAuth
   app with `repo` scope (legacy `GET /api/auth/github?repoScope=1` popup; needs a human signed
   into GitHub as `Tactile-Taco`). Note: `POST /api/user/github-repo` overwrites all scripts on
   the target branch; pre-sync branch backup is `state/backups/screeps-branches-pre-github-sync.json`.
   `default` currently matches `bot/base`; the live world still runs from
   `screeps-autopilot-candidate` until switched to `default` via
   `POST /api/user/set-active-branch`.

## Async worker architecture

The monolithic 6-hour `cycle.sh` was split into independent short-lived workers run by a tiny
scheduler loop (`lib/scheduler.js`, 30 s poll). See `README.md` for cadences and commands.
Operational notes verified in this workspace:

- The scheduler runs as a transient systemd user unit `screeps-scheduler.service`
  (`Restart=always`) started via session D-Bus gdbus (`busctl --user` / `gdbus call`), because
  `systemctl --user` is unavailable here and detached tool-shell processes are reaped at exit.
  The unit activates and the scheduler tick/worker launches persist across tool calls.
- `RestartSec` is rejected as read-only by the transient-unit API; only `Restart=always` is set.
- Transient units vanish if the user manager restarts; the 6-hour T3 scheduled task
  `Screeps autopilot scheduler watchdog` runs `bin/ensure-scheduler.sh` to recreate the unit (or
  run one due-worker tick as fallback).
- PIDs are not comparable between the scheduler service namespace and tool shells, so worker
  liveness uses the per-worker lock file (and stale-lock age), not `kill -0`.
- Worker timeouts: live 120 s, market 180 s, intel 300 s, research 900 s, promote 180 s. A
  research run of 3 variants × 300 ticks took ~213 s, well inside its cadence and timeout.
- `research` and `promote` are fully decoupled: research writes `state.best` with the bot SHA
  (`main.js` + `strategy.js`); `promote` (with `cycle.allowCodePush=true`, enabled 2026-12-30)
  applies the winning variant to `bot/base/strategy.js`, commits/pushes through GitHub and
  verifies the Screeps `default` branch; a score improvement (`minScoreImprovement`) is required
  and reruns are idempotent when the deployed strategy already matches the winner.

## Strategy when blockers clear

The autopilot re-checks blockers on every worker run and records them in reports. If access
keys, arena credits or PTR access appear, the corresponding config flags (`allowSeasonEntry`,
`allowArenaOrders`, `allowCodePush`, `market.allowGeneratePixel`, `market.allowMarketSell`) are
the deliberate one-line switches.
