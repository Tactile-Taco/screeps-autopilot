'use strict';
// Live world spawn automation: chooses a free novice room, pushes the candidate
// bot branch, makes it the active world branch, and places the account's spawn.
const fs = require('fs');
const path = require('path');
const { loadConfig, resolve } = require('./config');
const { ScreepsClient } = require('./client');
const { pushCandidate } = require('./promote');
const { loadState, saveState } = require('./experiment');

const FALLBACK_CANDIDATES = ['E51S43', 'E53S48', 'E51S49', 'E47S48', 'E48S44', 'E48S47', 'E48S49'];

function isWall(code) { return (code & 1) !== 0; }
function isSwamp(code) { return (code & 2) !== 0; }

function parseTerrain(chars) {
  const t = new Uint8Array(2500);
  for (let i = 0; i < 2500; i++) t[i] = parseInt(chars[i] || '0', 10) & 3;
  return t;
}

function findSpawnSpot(terrain, objects) {
  const controller = objects.find((o) => o.type === 'controller');
  if (!controller) return null;
  const occupied = new Set(objects.map((o) => `${o.x},${o.y}`));
  const sources = objects.filter((o) => o.type === 'source');
  let best = null;
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const r = Math.max(Math.abs(dx), Math.abs(dy));
      if (r < 1 || r > 4) continue;
      const x = controller.x + dx, y = controller.y + dy;
      if (x < 2 || x > 47 || y < 2 || y > 47) continue;
      if (occupied.has(`${x},${y}`)) continue;
      const code = terrain[y * 50 + x];
      if (code !== 0) continue; // must be plain (not wall, not swamp)
      let neighborPlain = 0;
      for (const [nx, ny] of [[1,0],[-1,0],[0,1],[0,-1]]) {
        const c = terrain[(y + ny) * 50 + (x + nx)];
        if (c === 0) neighborPlain++;
      }
      if (neighborPlain < 2) continue;
      let minSrc = 99;
      for (const s of sources) minSrc = Math.min(minSrc, Math.hypot(s.x - x, s.y - y));
      const distCtrl = Math.hypot(dx, dy);
      const score = -distCtrl * 3 - minSrc * 1.0 + neighborPlain * 0.3;
      if (!best || score > best.score) best = { x, y, score, distCtrl, minSrc, neighborPlain };
    }
  }
  return best;
}

async function scoreRoom(client, cfg, room) {
  const terrainResp = await client.get(`/api/game/room-terrain?shard=${cfg.shard}&room=${room}&encoded=1`);
  const entries = terrainResp.terrain || [];
  const entry = entries.find((r) => r.room === room) || entries[0];
  if (!entry || !entry.terrain) return { room, eligible: false, reason: 'no terrain' };
  const terrain = parseTerrain(entry.terrain);
  const objectsResp = await client.get(`/api/game/room-objects?shard=${cfg.shard}&room=${room}`);
  const objects = objectsResp.objects || [];
  const controller = objects.find((o) => o.type === 'controller');
  if (!controller) return { room, eligible: false, reason: 'no controller' };
  if (controller.user) return { room, eligible: false, reason: 'owned' };
  if (controller.reservation) return { room, eligible: false, reason: 'reserved' };
  if (objects.some((o) => ['spawn', 'creep', 'constructionSite'].includes(o.type))) {
    return { room, eligible: false, reason: 'occupied' };
  }
  const sources = objects.filter((o) => o.type === 'source');
  if (!sources.length) return { room, eligible: false, reason: 'no sources' };
  const spot = findSpawnSpot(terrain, objects);
  if (!spot) return { room, eligible: false, reason: 'no spawn spot' };
  let openPlain = 0, openAny = 0;
  for (let dy = -8; dy <= 8; dy++) {
    for (let dx = -8; dx <= 8; dx++) {
      const x = controller.x + dx, y = controller.y + dy;
      if (x < 1 || x > 48 || y < 1 || y > 48) continue;
      const code = terrain[y * 50 + x];
      if (!isWall(code)) openAny++;
      if (code === 0) openPlain++;
    }
  }
  const avgSrcDist = sources.reduce((n, s) => n + Math.hypot(s.x - controller.x, s.y - controller.y), 0) / sources.length;
  const terminal = objects.some((o) => o.type === 'terminalNode');
  const mineral = objects.find((o) => o.type === 'mineral');
  const score = sources.length * 100 + openPlain * 0.15 - avgSrcDist * 1.5 - spot.distCtrl * 2 - spot.minSrc * 0.5 + (terminal ? 5 : 0);
  return {
    room, eligible: true, score: Math.round(score * 100) / 100,
    controller: { x: controller.x, y: controller.y },
    sources: sources.map((s) => ({ x: s.x, y: s.y })),
    sourceCount: sources.length,
    avgSourceDist: Math.round(avgSrcDist * 10) / 10,
    openPlain, openAny,
    mineral: mineral ? { type: mineral.mineralType, density: mineral.density } : null,
    terminal,
    spawnSpot: spot
  };
}

async function candidateRooms(cfg, client, snapshot) {
  if (snapshot && snapshot.competition && snapshot.competition.mapStats && Array.isArray(snapshot.competition.mapStats.noviceFree) && snapshot.competition.mapStats.noviceFree.length) {
    return snapshot.competition.mapStats.noviceFree.slice(0, 80);
  }
  // Refresh the novice room list directly.
  try {
    const ranges = ['E48S38-E58S50'];
    const rooms = [];
    const m = ranges[0].match(/^([WE])(\d+)([NS])(\d+)-([WE])(\d+)([NS])(\d+)$/);
    for (let x = Number(m[2]); x <= Number(m[6]); x++) {
      for (let y = Number(m[4]); y <= Number(m[8]); y++) rooms.push(m[1] + x + m[3] + y);
    }
    const allStats = {};
    for (let i = 0; i < rooms.length; i += cfg.collect.mapStatsBatch || 100) {
      const res = await client.post('/api/game/map-stats', { shard: cfg.shard, rooms: rooms.slice(i, i + (cfg.collect.mapStatsBatch || 100)), statName: 'owner0' });
      Object.assign(allStats, res.stats || {});
    }
    const free = rooms.filter((r) => allStats[r] && !allStats[r].own && allStats[r].status === 'normal' && allStats[r].novice);
    if (free.length) return free;
  } catch (e) { /* fall through */ }
  return FALLBACK_CANDIDATES;
}

async function worldStatus(client, cfg) {
  const me = await client.get('/api/auth/me');
  const rooms = await client.get(`/api/user/rooms?id=${me._id}`);
  const shardRooms = (rooms.shards && rooms.shards[cfg.shard]) || [];
  return { me, shardRooms, active: shardRooms.length > 0 };
}

async function respawnAccount(client, cfg) {
  const res = await client.post('/api/user/respawn', { shard: cfg.shard });
  return res;
}

async function placeSpawn(client, cfg, candidate) {
  const res = await client.post('/api/game/place-spawn', {
    shard: cfg.shard,
    room: candidate.room, x: candidate.spawnSpot.x, y: candidate.spawnSpot.y, name: 'Spawn1'
  });
  return res;
}

async function ensureLiveSpawn(cfg, snapshot, opts = {}) {
  if (!cfg.cycle || !cfg.cycle.allowLiveSpawn) {
    return { placed: false, reason: 'disabled by config (cycle.allowLiveSpawn=false)' };
  }
  const client = new ScreepsClient(cfg, opts);
  let state = await worldStatus(client, cfg);
  if (state.active && opts.respawn) {
    await respawnAccount(client, cfg);
    // The world may take a tick or two to reflect the respawn.
    for (let i = 0; i < 10; i++) {
      state = await worldStatus(client, cfg);
      if (!state.active) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  if (state.active) {
    return { placed: false, reason: 'world active', rooms: state.shardRooms };
  }
  const rooms = await candidateRooms(cfg, client, snapshot);
  const evaluated = [];
  for (const room of rooms) {
    try {
      const info = await scoreRoom(client, cfg, room);
      evaluated.push(info);
      if (opts.selectOnly) continue;
    } catch (e) {
      evaluated.push({ room, eligible: false, reason: e.message });
    }
  }
  evaluated.sort((a, b) => (b.score || -1e9) - (a.score || -1e9));
  if (opts.selectOnly) return { placed: false, selectOnly: true, evaluated };
  const candidates = evaluated.filter((e) => e.eligible).slice(0, 3);
  if (!candidates.length) return { placed: false, reason: 'no eligible free room', evaluated };

  // Ensure the bot code is deployed and make the synced branch the active world branch.
  const promoted = await pushCandidate(cfg, client, {});
  const activeBranch = (promoted && (promoted.branch || promoted.syncBranch)) || cfg.cycle.candidateBranch;
  await client.post('/api/user/set-active-branch', { branch: activeBranch, activeName: 'activeWorld' });

  let chosen = null, placeResult = null, lastErr = null;
  for (const cand of candidates) {
    let attempt = 0;
    while (attempt < 2) {
      attempt++;
      try {
        placeResult = await placeSpawn(client, cfg, cand);
        chosen = cand;
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e.message || String(e);
        if (/too soon after last respawn/i.test(lastErr)) {
          // Respect the 180s respawn cooldown, then retry the same room once.
          const me = await client.get('/api/auth/me');
          const elapsed = me.lastRespawnDate ? Date.now() - me.lastRespawnDate : 180000;
          const waitMs = Math.max(0, 185000 - elapsed);
          if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        // Another actor might have picked the room; refresh world state before trying next.
        try {
          const st = await worldStatus(client, cfg);
          if (st.active) { chosen = null; }
        } catch (e2) { /* keep trying */ }
        break;
      }
    }
    if (chosen) break;
  }
  if (!chosen) {
    return { placed: false, reason: 'place-spawn failed', error: lastErr, evaluated, branch: promoted.branch };
  }
  const result = {
    placed: true, at: new Date().toISOString(),
    room: chosen.room, x: chosen.spawnSpot.x, y: chosen.spawnSpot.y, name: 'Spawn1',
    branch: promoted.branch, placeResult,
    roomScore: chosen.score, sourceCount: chosen.sourceCount, avgSourceDist: chosen.avgSourceDist,
    openPlain: chosen.openPlain, mineral: chosen.mineral, candidateCount: candidates.length
  };
  const st = loadState(cfg);
  st.live = { ...result, evaluated: evaluated.slice(0, 5).map((e) => ({ room: e.room, eligible: e.eligible, score: e.score, reason: e.reason })) };
  st.history = (st.history || []).concat([{ at: result.at, event: 'live-spawn', result }]).slice(-200);
  saveState(cfg, st);
  try {
    const liveDir = path.join(resolve(cfg, cfg.paths.data), 'live');
    fs.mkdirSync(liveDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, 'spawn-latest.json'), JSON.stringify(result, null, 2));
  } catch (e) { /* ignore */ }
  return result;
}

module.exports = { ensureLiveSpawn, scoreRoom, findSpawnSpot, parseTerrain, candidateRooms, worldStatus, respawnAccount };
