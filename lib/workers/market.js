'use strict';
// Market and resource-acquisition worker.
// Cadence: every 15 minutes.
// Ingests account balances/resources, order books for pixel/accessKey/cpuUnlock,
// money history, season access schedule and store catalog. Produces an actionable
// plan for acquiring access keys. All writes to the live account are guarded:
//   - generatePixel uses the bot CPU bucket (via console) only when allowGeneratePixel
//   - selling pixels uses Game.market.deal via console only when allowMarketSell
const fs = require('fs');
const path = require('path');
const { ScreepsClient } = require('../client');
const { ensureDir, writeJsonAtomic, writeTextAtomic, appendJsonl, readJson } = require('../worker');

const PIXEL_CPU_COST = 10000;

function classifyOrders(orders) {
  const sells = [];
  const buys = [];
  for (const o of orders || []) {
    const row = {
      id: o._id || o.id,
      type: o.type,
      price: Number(o.price),
      amount: Number(o.amount !== undefined ? o.amount : o.totalAmount),
      remainingAmount: Number(o.remainingAmount !== undefined ? o.remainingAmount : (o.amount !== undefined ? o.amount : o.totalAmount)),
      roomName: o.roomName,
      resourceType: o.resourceType
    };
    if (o.type === 'sell') sells.push(row);
    else if (o.type === 'buy') buys.push(row);
  }
  sells.sort((a, b) => a.price - b.price);
  buys.sort((a, b) => b.price - a.price);
  return { sells, buys };
}

function depthSummary(side, limit = 10) {
  const rows = side.slice(0, limit);
  const totalAmount = rows.reduce((n, r) => n + (r.remainingAmount || 0), 0);
  const best = rows[0] || null;
  return { count: side.length, bestPrice: best ? best.price : null, bestAmount: best ? best.remainingAmount : 0, topAmount: totalAmount, top: rows };
}

function seasonCostAt(schedule, atMs) {
  if (!schedule) return null;
  const entries = Object.entries(schedule).map(([ts, cost]) => ({ at: Number(ts), cost: Number(cost) })).sort((a, b) => a.at - b.at);
  const atSec = Math.floor(atMs / 1000);
  let current = null, next = null;
  for (const e of entries) {
    if (e.at <= atSec) current = e;
    else if (!next) next = e;
  }
  // The earliest schedule entry is the first active threshold; if all entries are
  // in the future (unlikely), treat the first as pending.
  if (!current && entries.length) return { current: null, next: entries[0], schedule: entries };
  return { current: current ? current.cost : null, currentSince: current ? new Date(current.at * 1000).toISOString() : null, next: next ? { cost: next.cost, at: new Date(next.at * 1000).toISOString() } : null, schedule: entries };
}

function fmtNum(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return 'n/a';
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 3 });
}

function fmtCredits(n) {
  if (n === null || n === undefined) return 'n/a';
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return Number(n).toFixed(2);
}

async function runMarket(ctx, opts = {}) {
  const { cfg, paths, log } = ctx;
  const client = new ScreepsClient(cfg, { verbose: opts.verbose });
  const capturedAt = new Date().toISOString();

  const me = await client.get('/api/auth/me');
  const credits = Number(me.credits || 0);
  const money = Number(me.money || 0);
  const resources = me.resources || {};
  const steam = me.steam ? { id: me.steam.id || null, displayName: me.steam.displayName || null, ownership: me.steam.ownership || [] } : null;
  const ownsUnlimitedKeys = !!(steam && steam.ownership.includes(4507040));
  const unlimited = me.unlimitedAccessKeys || (ownsUnlimitedKeys ? true : null);

  let moneyHistory = null;
  try { moneyHistory = await client.get('/api/user/money-history?page=0'); } catch (e) { moneyHistory = { error: e.message }; }

  const orderBooks = {};
  for (const rt of ['pixel', 'accessKey', 'cpuUnlock']) {
    try {
      const orders = await client.get(`/api/game/market/orders?resourceType=${rt}`);
      const list = Array.isArray(orders) ? orders : (orders.orders || orders.list || []);
      orderBooks[rt] = classifyOrders(list);
    } catch (e) {
      orderBooks[rt] = { error: e.message, sells: [], buys: [] };
    }
  }

  let version = null;
  try { version = await client.get('/api/version'); } catch (e) { version = { error: e.message }; }
  let seasonAccess = null;
  try { seasonAccess = await client.get('/api/seasons/access/granted'); } catch (e) { seasonAccess = { error: e.message }; }
  let seasonCurrent = null;
  try { seasonCurrent = await client.get('/api/seasons/current'); } catch (e) { seasonCurrent = { error: e.message }; }
  let arenaOffer = null;
  try { arenaOffer = await client.get('/api/arena/order/offer'); } catch (e) { arenaOffer = { error: e.message }; }
  let store = null;
  try { store = await client.get('/api/xsolla/store'); } catch (e) { store = { error: e.message }; }
  let steamStore = null;
  try { steamStore = await client.get('/api/steam/store'); } catch (e) { steamStore = { error: e.message }; }
  let steamInventory = null;
  try { steamInventory = await client.get('/api/steam/inventory'); } catch (e) { steamInventory = { error: e.message }; }

  // Live shard timing / CPU bucket from memory if available.
  let live = null;
  try {
    const liveState = readJson(path.join(paths.stateDir, 'workers', 'live.json'), null);
    live = liveState && liveState.live ? liveState.live : null;
  } catch (e) { live = null; }
  const bucket = live && live.memoryStats ? live.memoryStats.bucket : null;

  const seasonInfo = (version && version.seasonAccessCost) ? seasonCostAt(version.seasonAccessCost, Date.now()) : null;
  const accessKeysHeld = Number(resources.accessKey || 0);
  const pixelsHeld = Number(resources.pixel || 0);
  const cpuUnlockHeld = Number(resources.cpuUnlock || 0);

  const pixelBook = orderBooks.pixel || { sells: [], buys: [] };
  const keyBook = orderBooks.accessKey || { sells: [], buys: [] };
  const cpuBook = orderBooks.cpuUnlock || { sells: [], buys: [] };
  const pixelBuys = depthSummary(pixelBook.buys || [], 10);
  const pixelSells = depthSummary(pixelBook.sells || [], 10);
  const keySells = depthSummary(keyBook.sells || [], 10);
  const keyBuys = depthSummary(keyBook.buys || [], 10);
  const cpuSells = depthSummary(cpuBook.sells || [], 10);

  // Value of liquid pixel holdings if sold into existing buy orders.
  let pixelDepth = pixelBuys.top.slice();
  let remaining = pixelsHeld;
  let expectedFromPixels = 0;
  let pixelsSellable = 0;
  const pixelLadder = [];
  for (const o of pixelDepth) {
    if (remaining <= 0) break;
    const amt = Math.min(remaining, o.remainingAmount || 0);
    const proceeds = amt * o.price;
    pixelLadder.push({ price: o.price, amount: amt, proceeds });
    expectedFromPixels += proceeds;
    remaining -= amt;
    pixelsSellable += amt;
  }

  const cheapestKey = keySells.bestPrice;
  const creditsShortfall = cheapestKey !== null ? Math.max(0, cheapestKey - money - expectedFromPixels) : null;
  const pixelsNeededAtCurrentPrice = (cheapestKey !== null && pixelBuys.bestPrice) ? Math.ceil(Math.max(0, cheapestKey - money) / pixelBuys.bestPrice) : null;
  const pixelsNeededAfterSelling = (cheapestKey !== null && pixelBuys.bestPrice) ? Math.ceil(Math.max(0, cheapestKey - (money + expectedFromPixels)) / pixelBuys.bestPrice) : null;
  const keyCostAtPixelPrice = pixelBuys.bestPrice ? Math.ceil((cheapestKey || 0) / pixelBuys.bestPrice) : null;

  const seasonCost = seasonInfo && seasonInfo.current !== null ? seasonInfo.current : null;
  const keysNeededNow = (unlimited || seasonCost === null) ? 0 : Math.max(0, seasonCost - accessKeysHeld);

  // CPU bucket -> pixel accrual estimate.
  const bucketState = bucket === null ? null : {
    bucket,
    full: bucket >= PIXEL_CPU_COST,
    pixelsFromBucket: Math.floor(bucket / PIXEL_CPU_COST),
    canGenerate: bucket >= PIXEL_CPU_COST
  };

  // Guarded live actions.
  const actions = { generatePixel: null, sellPixels: null };
  if (cfg.market && cfg.market.allowGeneratePixel && bucket !== null && bucket >= PIXEL_CPU_COST) {
    try {
      const expr = `if (Game.cpu.bucket >= ${PIXEL_CPU_COST}) { Memory.__autoPx = { r: Game.cpu.generatePixel(), b: Game.cpu.bucket, t: Game.time }; }`;
      await client.post('/api/user/console', { expression: expr, shard: cfg.shard });
      actions.generatePixel = { requested: true, at: capturedAt };
    } catch (e) { actions.generatePixel = { requested: false, error: e.message }; }
  } else if (cfg.market && cfg.market.allowGeneratePixel) {
    actions.generatePixel = { requested: false, reason: 'bucket below 10000 or unknown' };
  } else {
    actions.generatePixel = { requested: false, reason: 'disabled by config (market.allowGeneratePixel=false)' };
  }
  if (cfg.market && cfg.market.allowMarketSell && pixelsHeld > 0 && pixelBuys.top.length) {
    const maxPixels = Number(cfg.market.maxPixelsPerRun || 1);
    const order = pixelBuys.top[0];
    const amount = Math.min(maxPixels, pixelsHeld, order.remainingAmount || 0);
    try {
      const expr = `Game.market.deal(${JSON.stringify(order.id)}, ${amount}, ${JSON.stringify(cfg.shard)});`;
      await client.post('/api/user/console', { expression: expr, shard: cfg.shard });
      actions.sellPixels = { requested: true, orderId: order.id, price: order.price, amount, at: capturedAt };
    } catch (e) { actions.sellPixels = { requested: false, error: e.message }; }
  } else if (cfg.market && cfg.market.allowMarketSell) {
    actions.sellPixels = { requested: false, reason: 'no pixels or no buy orders' };
  } else {
    actions.sellPixels = { requested: false, reason: 'disabled by config (market.allowMarketSell=false)' };
  }

  const alerts = [];
  if (unlimited) alerts.push(`market: unlimited access keys active${me.unlimitedAccessKeys ? '' : ' (Steam ownership)'}`);
  if (!unlimited && seasonCost !== null && keysNeededNow > 0) {
    alerts.push(`market: season entry needs ${seasonCost} access key(s); account holds ${accessKeysHeld} (short ${keysNeededNow})`);
  }
  if (!unlimited && cheapestKey !== null && creditsShortfall !== null) {
    const afterPixels = money + expectedFromPixels;
    if (afterPixels < cheapestKey) {
      alerts.push(`market: cheapest access key ${fmtNum(cheapestKey)} credits; liquid funds after selling ${pixelsSellable} pixels ~${fmtNum(afterPixels)} (short ${fmtNum(cheapestKey - afterPixels)})`);
    } else {
      alerts.push(`market: liquid funds after selling pixels (~${fmtNum(afterPixels)}) cover cheapest access key ${fmtNum(cheapestKey)}`);
    }
  }
  if (bucketState && bucketState.canGenerate) {
    alerts.push(`market: CPU bucket ${bucketState.bucket}/10000 can generate ${bucketState.pixelsFromBucket} pixel now (Game.cpu.generatePixel)`);
  }

  const summary = {
    capturedAt,
    account: {
      userId: me._id, username: me.username, credits, money, resources, subscriptionTokens: me.subscriptionTokens,
      unlimitedAccessKeys: unlimited, pixelizationDeluxeUpgrade: me.pixelizationDeluxeUpgrade || null,
      steam,
      steamOwnsUnlimitedAccessKeys: ownsUnlimitedKeys,
      steamOwnsLifetimeCpuUnlock: !!(steam && steam.ownership.includes(883940)),
      steamOwnsArena: !!(steam && steam.ownership.includes(1137320))
    },
    holdings: { accessKeys: accessKeysHeld, pixels: pixelsHeld, cpuUnlock: cpuUnlockHeld },
    season: { current: version && version.currentSeason || null, currentSeason: seasonCurrent, accessGranted: seasonAccess, cost: seasonInfo, keysNeededNow },
    market: {
      pixel: { buys: pixelBuys, sells: pixelSells, expectedFromPixels: Math.round(expectedFromPixels * 1000) / 1000, pixelsSellable, ladder: pixelLadder },
      accessKey: { buys: keyBuys, sells: keySells, cheapestAsk: cheapestKey, creditsShortfall, pixelsNeededAtCurrentPrice, pixelsNeededAfterSelling, keyCostAtPixelPrice },
      cpuUnlock: { sells: cpuSells, cheapestAsk: cpuSells.bestPrice }
    },
    bucket: bucketState,
    arenaOffer,
    store: store && !store.error ? store : { error: store && store.error },
    steamStore: steamStore && !steamStore.error ? steamStore : { error: steamStore && steamStore.error },
    steamInventory,
    moneyHistory: moneyHistory && !moneyHistory.error ? (moneyHistory.list || []).slice(0, 10) : moneyHistory,
    actions,
    alerts
  };

  // Price history (append compact line per run).
  appendJsonl(paths.dataHistoryFile, {
    at: capturedAt,
    money,
    credits,
    pixels: pixelsHeld,
    accessKeys: accessKeysHeld,
    pixelBuyBest: pixelBuys.bestPrice,
    pixelBuyTopAmount: pixelBuys.bestAmount,
    pixelSellBest: pixelSells.bestPrice,
    keySellBest: keySells.bestPrice,
    keyBuyBest: keyBuys.bestPrice,
    cpuSellBest: cpuSells.bestPrice,
    bucket,
    seasonCost,
    expectedFromPixels: summary.market.pixel.expectedFromPixels
  });

  const lines = [];
  lines.push('# Market and resource acquisition');
  lines.push('');
  lines.push(`- Captured: ${capturedAt}`);
  lines.push(`- Account: ${me.username} | money ${fmtNum(money)} credits | arena credits ${fmtNum(credits)} | resources ${JSON.stringify(resources)}`);
  lines.push(`- Holdings: accessKeys ${accessKeysHeld}, pixels ${pixelsHeld}, cpuUnlock ${cpuUnlockHeld}${unlimited ? ', unlimited access keys active' : ''}`);
  lines.push('');
  lines.push('## Season access');
  if (!version || version.error) lines.push(`- version: ${version && version.error}`);
  else {
    lines.push(`- Current season: ${version.currentSeason || 'n/a'}${seasonCurrent && !seasonCurrent.error && seasonCurrent.endDate ? ` (ends ${seasonCurrent.endDate})` : ''}${seasonInfo && seasonInfo.current !== null ? `, entry cost ${seasonInfo.current} key(s)` : ''}${seasonInfo && seasonInfo.next ? `, drops to ${seasonInfo.next.cost} on ${seasonInfo.next.at}` : ''}`);
    lines.push(`- Access granted: ${JSON.stringify(seasonAccess)} | keys needed now: ${keysNeededNow === null ? 'n/a' : keysNeededNow}`);
  }
  lines.push('');
  lines.push('## Access keys');
  lines.push(`- Market: cheapest ask ${fmtNum(keySells.bestPrice)} (${keySells.bestAmount} available at best; ${keySells.count} sell orders, top ${keySells.topAmount} units)`);
  lines.push(`- Market: best bid ${fmtNum(keyBuys.bestPrice)} (${keyBuys.bestAmount} wanted; ${keyBuys.count} buy orders)`);
  if (cheapestKey !== null) {
    lines.push(`- Credits on hand: ${fmtNum(money)}; liquid from selling ${pixelsSellable} held pixels at current bids: ~${fmtNum(expectedFromPixels)} (total ~${fmtNum(money + expectedFromPixels)})`);
    lines.push(`- Shortfall to cheapest key: ${fmtNum(creditsShortfall)} credits; pixels needed at current best buy price: ${pixelsNeededAtCurrentPrice === null ? 'n/a' : fmtNum(pixelsNeededAtCurrentPrice)} total, ${pixelsNeededAfterSelling === null ? 'n/a' : fmtNum(pixelsNeededAfterSelling)} beyond current holdings`);
  }
  lines.push(`- Acquisition routes: (1) Item Shop real money (accessKey2 $4.99, accessKey5 $9.99, accessKey10 $18.99 via xsolla/steam; seasonal sale active: ~$3.34/$6.69/$12.72); (2) in-game Market with credits via Game.market.deal/createOrder (intershard resource, no terminal needed); (3) season rewards: top 3 get 10 keys, places 4-10 get 5 keys, 11-30 get 0 keys${seasonCurrent && seasonCurrent.endDate ? ` (season ends ${seasonCurrent.endDate})` : ''}; (4) Unlimited Access Keys one-time purchase ($49.99 list / $39.99 Steam / $40.00 xsolla sale; NOT the /api/xsolla/store 'lifetime' field, which is Lifetime CPU Unlock).`);
  lines.push('');
  lines.push('## Pixels');
  lines.push(`- Best buy order ${fmtNum(pixelBuys.bestPrice)} for ${fmtNum(pixelBuys.bestAmount)}; ${pixelBuys.count} buy orders, top ${fmtNum(pixelBuys.topAmount)} units`);
  lines.push(`- Best sell order ${fmtNum(pixelSells.bestPrice)}; ${pixelSells.count} sell orders`);
  lines.push(`- Selling all ${pixelsSellable} sellable pixels across top bids yields ~${fmtNum(expectedFromPixels)} credits`);
  if (pixelLadder.length) lines.push(`- Ladder: ${pixelLadder.map((l) => `${fmtNum(l.amount)} @ ${fmtNum(l.price)} = ${fmtNum(l.proceeds)}`).join('; ')}`);
  if (bucketState) lines.push(`- CPU bucket ${bucketState.bucket}/10000 -> ${bucketState.canGenerate ? `can generate ${bucketState.pixelsFromBucket} pixel now (Game.cpu.generatePixel, costs 10000 bucket)` : 'below one pixel (10000 bucket)'}`);
  lines.push('');
  lines.push('## CPU unlock');
  lines.push(`- Cheapest ask ${fmtNum(cpuSells.bestPrice)} (${cpuSells.bestAmount} available; ${cpuSells.count} sell orders)`);
  lines.push('');
  lines.push('## Other');
  if (steam) lines.push(`- Steam ownership: ${ownsUnlimitedKeys ? 'Unlimited Access Keys (4507040) ' : ''}${steam.ownership.includes(883940) ? 'Lifetime CPU Unlock (883940) ' : ''}${steam.ownership.includes(1137320) ? 'Screeps: Arena (1137320) ' : ''}apps=[${steam.ownership.join(', ')}]`);
  lines.push(`- Arena order offer: ${JSON.stringify(arenaOffer)} (arena credits ${fmtNum(credits)})`);
  if (arenaOffer && !arenaOffer.error && arenaOffer.steamKey) lines.push('- Arena Steam key: present (Arena is owned through Steam)');
  if (steamInventory && !steamInventory.error) lines.push(`- Steam inventory: ${JSON.stringify(steamInventory.resources)}`);
  lines.push(`- Actions: ${JSON.stringify(actions)}`);
  lines.push('');
  lines.push('## Alerts');
  if (!alerts.length) lines.push('- none');
  else for (const a of alerts) lines.push(`- ${a}`);
  lines.push('');
  const md = lines.join('\n') + '\n';

  log(`money=${money} pixels=${pixelsHeld} keyAsk=${cheapestKey} seasonCost=${seasonCost} alerts=${alerts.length}`);
  return { summary, alerts, md, report: summary };
}

module.exports = { runMarket, classifyOrders, seasonCostAt };
