'use strict';
const fs = require('fs');
const path = require('path');
const { loadConfig, resolve } = require('./config');
const { ScreepsClient } = require('./client');

function todayStamp() {
  return new Date().toISOString().slice(0, 10);
}

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

function appendJsonl(file, obj) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

function expandRoomRange(spec) {
  // "E48S38-E58S50" inclusive rectangle.
  const m = String(spec).match(/^([WE])(\d+)([NS])(\d+)-([WE])(\d+)([NS])(\d+)$/);
  if (!m) throw new Error('invalid room range: ' + spec);
  const xs = [], ys = [];
  for (let x = Number(m[2]); x <= Number(m[6]); x++) xs.push((m[1] || 'E') + x);
  for (let y = Number(m[4]); y <= Number(m[8]); y++) ys.push((m[3] || 'S') + y);
  const rooms = [];
  for (const x of xs) for (const y of ys) rooms.push(x + y);
  return rooms;
}

async function collectAccount(cfg, client) {
  const me = await client.get('/api/auth/me');
  let roomShards = null;
  try { roomShards = await client.get(`/api/user/rooms?id=${me._id}`); } catch (e) { roomShards = null; }
  const shardRooms = (roomShards && roomShards.shards && roomShards.shards[cfg.shard]) || [];
  let worldStatus = null;
  try { worldStatus = await client.get('/api/user/world-status'); } catch (e) { worldStatus = null; }
  const branches = await client.get('/api/user/branches');
  const branchList = (branches.list || []).map((b) => ({
    branch: b.branch, activeWorld: !!b.activeWorld, activeSim: !!b.activeSim,
    modules: Object.keys(b.modules || {}), mainLength: (b.modules && b.modules.main || '').length
  }));
  let seasonMe = null, seasonAccess = null, seasonInfo = null, seasonCurrent = null;
  try { seasonMe = await client.get('/api/auth/me', { season: true, retries: 0 }); } catch (e) { seasonMe = { error: e.message }; }
  try { seasonAccess = await client.get('/api/seasons/access/granted', { retries: 0 }); } catch (e) { seasonAccess = { error: e.message }; }
  try { seasonInfo = await client.get('/api/version', { retries: 0 }); } catch (e) { seasonInfo = { error: e.message }; }
  try { seasonCurrent = await client.get('/api/seasons/current', { retries: 0 }); } catch (e) { seasonCurrent = { error: e.message }; }
  let arenaStatus = null, arenaOffer = null;
  try { arenaStatus = await client.get('/api/arena/status', { retries: 0 }); } catch (e) { arenaStatus = { error: e.message }; }
  try { arenaOffer = await client.get('/api/arena/order/offer', { retries: 0 }); } catch (e) { arenaOffer = { error: e.message }; }
  const steam = me.steam ? { id: me.steam.id || null, displayName: me.steam.displayName || null, ownership: me.steam.ownership || [] } : null;
  return {
    capturedAt: new Date().toISOString(),
    account: {
      userId: me._id, username: me.username, cpu: me.cpu, credits: me.credits, money: me.money,
      resources: me.resources || {}, subscriptionTokens: me.subscriptionTokens,
      unlimitedAccessKeys: me.unlimitedAccessKeys || null,
      pixelizationDeluxeUpgrade: me.pixelizationDeluxeUpgrade || null,
      steam,
      steamOwnsUnlimitedAccessKeys: !!(steam && steam.ownership.includes(4507040)),
      steamOwnsLifetimeCpuUnlock: !!(steam && steam.ownership.includes(883940)),
      steamOwnsArena: !!(steam && steam.ownership.includes(1137320)),
      arenaStatus: arenaStatus && !arenaStatus.error ? arenaStatus : null,
      arenaOffer: arenaOffer && !arenaOffer.error ? arenaOffer : null,
      worldStatusCode: worldStatus && worldStatus.status || null,
      worldStatus: shardRooms.length ? 'active' : 'empty',
      ownedRoomsShard: shardRooms
    },
    branches: branchList,
    season: {
      account: seasonMe, accessGranted: seasonAccess,
      currentSeason: seasonInfo.currentSeason || null,
      currentSeasonInfo: seasonCurrent && !seasonCurrent.error ? seasonCurrent : null,
      accessCostSchedule: seasonInfo.seasonAccessCost || null
    }
  };
}

async function collectCompetition(cfg, client) {
  const shard = cfg.shard;
  const season = cfg.season;
  const time = await client.get(`/api/game/time?shard=${shard}`);
  const shards = await client.get('/api/game/shards/info');
  const worldSize = await client.get(`/api/game/world-size?shard=${shard}`, { retries: 0 });
  let worldBoard = null, powerBoard = null, arenaBoard = null, seasons = null;
  try { seasons = await client.get('/api/leaderboard/seasons'); } catch (e) { seasons = { error: e.message }; }
  try { worldBoard = await client.get(`/api/leaderboard/list?mode=world&season=${season}&limit=${cfg.collect.leaderboardLimit}&offset=0`); } catch (e) { worldBoard = { error: e.message }; }
  try { powerBoard = await client.get(`/api/leaderboard/list?mode=power&season=${season}&limit=5&offset=0`); } catch (e) { powerBoard = { error: e.message }; }
  try { arenaBoard = await client.get('/api/leaderboard/list?mode=arena&limit=5&offset=0'); } catch (e) { arenaBoard = { error: e.message }; }

  let topRooms = [];
  if (worldBoard && worldBoard.list && worldBoard.list.length) {
    for (const entry of worldBoard.list.slice(0, cfg.collect.roomSampleCount)) {
      try {
        const r = await client.get(`/api/user/rooms?id=${entry.user}`);
        topRooms.push({ user: entry.user, username: (worldBoard.users && worldBoard.users[entry.user] || {}).username, shards: r.shards || {}, reservations: r.reservations || [] });
      } catch (e) { topRooms.push({ user: entry.user, error: e.message }); }
    }
  }

  const rooms = expandRoomRange(cfg.collect.mapStatsRooms);
  const statsMap = {};
  for (let i = 0; i < rooms.length; i += cfg.collect.mapStatsBatch) {
    const batch = rooms.slice(i, i + cfg.collect.mapStatsBatch);
    try {
      const res = await client.post('/api/game/map-stats', { shard, rooms: batch, statName: 'owner0' });
      Object.assign(statsMap, res.stats || {});
    } catch (e) {
      statsMap.__error = e.message;
      break;
    }
  }
  let noviceFree = [], ownedRooms = [];
  for (const [room, v] of Object.entries(statsMap)) {
    if (room === '__error') continue;
    if (v && v.own) ownedRooms.push({ room, owner: v.own.user, level: v.own.level, novice: !!v.novice });
    else if (v && v.status === 'normal' && v.novice) noviceFree.push(room);
  }

  let pvp = null, nukes = null;
  try { pvp = await client.get(`/api/experimental/pvp?interval=${cfg.collect.pvpInterval}`); } catch (e) { pvp = { error: e.message }; }
  try { nukes = await client.get('/api/experimental/nukes'); } catch (e) { nukes = { error: e.message }; }

  const market = {};
  for (const shardName of cfg.collect.marketShaards || [shard]) {
    try {
      const index = await client.get(`/api/game/market/orders-index?shard=${shardName}`);
      const stats = await client.get(`/api/game/market/stats?shard=${shardName}`);
      market[shardName] = { index: Array.isArray(index) ? index.slice(0, 30) : index, stats };
    } catch (e) { market[shardName] = { error: e.message }; }
  }

  return {
    capturedAt: new Date().toISOString(),
    shard, season, time: time.time,
    shards: Array.isArray(shards.shards) ? shards.shards.map((s) => ({ name: s.name, status: s.status, cpuLimit: s.cpuLimit, rooms: s.rooms, users: s.users, tickRate: s.tickRate })) : shards,
    worldSize,
    seasons,
    leaderboards: { world: worldBoard, power: powerBoard, arena: arenaBoard },
    topRooms,
    mapStats: { scannedRooms: rooms.length, ownedCount: ownedRooms.length, noviceFreeCount: noviceFree.length, ownedRooms, noviceFree: noviceFree.slice(0, 60) },
    pvp, nukes, market
  };
}

async function collectAccountState(cfg, client) {
  const shard = cfg.shard;
  const out = { capturedAt: new Date().toISOString(), shard, spawns: [], rooms: {}, issues: [] };
  const me = await client.get('/api/auth/me');
  let roomsResp = null;
  try { roomsResp = await client.get(`/api/user/rooms?id=${me._id}`); } catch (e) { out.issues.push('user rooms: ' + e.message); }
  const owned = (roomsResp && roomsResp.shards && roomsResp.shards[shard]) || [];
  for (const room of owned) {
    try {
      const objs = await client.get(`/api/game/room-objects?shard=${shard}&room=${room}`);
      const objects = objs.objects || [];
      const counts = {};
      for (const o of objects) counts[o.type] = (counts[o.type] || 0) + 1;
      const controller = objects.find((o) => o.type === 'controller') || null;
      const spawns = objects.filter((o) => o.type === 'spawn');
      const creeps = objects.filter((o) => o.type === 'creep');
      out.rooms[room] = {
        controller: controller ? { level: controller.level, progress: controller.progress, progressTotal: controller.progressTotal, user: controller.user } : null,
        spawns: spawns.map((s) => ({ name: s.name, x: s.x, y: s.y, store: s.store, spawning: s.spawning })),
        creepCount: creeps.length,
        counts,
        objects
      };
      out.spawns.push(...spawns.map((s) => ({ room, name: s.name, x: s.x, y: s.y })));
    } catch (e) { out.issues.push(`${room}: ${e.message}`); }
  }
  return out;
}

async function runCollect(cfg, opts = {}) {
  const client = new ScreepsClient(cfg, opts);
  const stamp = opts.stamp || new Date().toISOString();
  const dataDir = resolve(cfg, cfg.paths.data);
  const snapshotDir = path.join(dataDir, 'snapshots');
  ensureDir(snapshotDir);
  const result = { stamp, account: null, competition: null, gameState: null, blockers: [] };

  try { result.account = await collectAccount(cfg, client); } catch (e) { result.account = { error: e.message }; }
  try { result.competition = await collectCompetition(cfg, client); } catch (e) { result.competition = { error: e.message }; }
  try { result.gameState = await collectAccountState(cfg, client); } catch (e) { result.gameState = { error: e.message }; }

  if (result.account && result.account.account) {
    const a = result.account.account;
    const heldKeys = Number((a.resources && a.resources.accessKey) || 0);
    const costSchedule = (result.account.season && result.account.season.accessCostSchedule) || null;
    let seasonCost = null;
    if (costSchedule) {
      const nowSec = Math.floor(Date.now() / 1000);
      for (const [ts, cost] of Object.entries(costSchedule)) {
        if (Number(ts) <= nowSec) seasonCost = Number(cost);
      }
    }
    const unlimitedKeys = !!(a.unlimitedAccessKeys || a.steamOwnsUnlimitedAccessKeys);
    if (!unlimitedKeys && seasonCost !== null && heldKeys < seasonCost) {
      result.blockers.push(`Season access keys: ${heldKeys} held, ${seasonCost} needed now`);
    }
    const arenaSteamKey = a.arenaOffer && a.arenaOffer.steamKey;
    const ownsArena = !!(a.steamOwnsArena || arenaSteamKey);
    if (!a.credits && !ownsArena) result.blockers.push('Arena credits: 0 held (an order costs 12 credits).');
    if (a.worldStatus === 'empty') result.blockers.push('Live world: no spawn placed (auto-spawn will place one on the next cycle).');
  }
  if (result.competition && result.competition.error) result.blockers.push('Competition telemetry partial: ' + result.competition.error);

  const snapFile = path.join(snapshotDir, `snapshot-${stamp.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(snapFile, JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(snapshotDir, 'latest.json'), JSON.stringify(result, null, 2));

  // Append history lines for trend analysis.
  const histDir = path.join(dataDir, 'history');
  ensureDir(histDir);
  if (result.account && result.account.account) {
    appendJsonl(path.join(histDir, 'account.jsonl'), { at: stamp, ...result.account.account, branches: result.account.branches.length });
  }
  if (result.competition && !result.competition.error) {
    const worldList = (result.competition.leaderboards.world && result.competition.leaderboards.world.list) || [];
    const top = worldList[0] || null;
    appendJsonl(path.join(histDir, 'competition.jsonl'), {
      at: stamp, shard: result.competition.shard, season: result.competition.season,
      time: result.competition.time,
      topUser: top ? { user: top.user, score: top.score } : null,
      topScores: worldList.slice(0, 5).map((e) => ({ user: e.user, score: e.score })),
      ownedCount: result.competition.mapStats ? result.competition.mapStats.ownedCount : null,
      noviceFreeCount: result.competition.mapStats ? result.competition.mapStats.noviceFreeCount : null,
      pvpRooms: result.competition.pvp && result.competition.pvp.pvp ? Object.values(result.competition.pvp.pvp).reduce((n, v) => n + ((v && v.rooms) || []).length, 0) : null,
      nukeCount: result.competition.nukes && result.competition.nukes.nukes ? Object.values(result.competition.nukes.nukes).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0) : null
    });
  }
  if (result.gameState && !result.gameState.error) {
    const roomSummary = {};
    for (const [room, r] of Object.entries(result.gameState.rooms || {})) {
      roomSummary[room] = { level: r.controller ? r.controller.level : null, progressTotal: r.controller ? r.controller.progressTotal : null, spawns: r.spawns.length, creeps: r.creepCount, counts: r.counts };
    }
    appendJsonl(path.join(histDir, 'gamestate.jsonl'), { at: stamp, shard: result.gameState.shard, rooms: roomSummary });
  }
  return { snapshotFile: snapFile, result };
}

module.exports = { runCollect, collectAccount, collectCompetition, collectAccountState, expandRoomRange, todayStamp };
