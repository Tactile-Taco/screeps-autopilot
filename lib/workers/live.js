'use strict';
// Live world worker: fast, read-mostly monitor of the live shard.
// Cadence: every 2 minutes. Detects stalls/regressions and optionally respawns
// (or places a spawn) when the account has no live world and allowLiveSpawn is on.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { ScreepsClient } = require('../client');
const { ensureLiveSpawn } = require('../live');
const { ensureDir, writeJsonAtomic, writeTextAtomic, appendJsonl, readJson } = require('../worker');

function decodeMemory(resp) {
  if (!resp || typeof resp.data !== 'string') return {};
  const raw = resp.data;
  const payload = raw.startsWith('gz:') ? Buffer.from(raw.slice(3), 'base64') : Buffer.from(raw, 'base64');
  const buf = raw.startsWith('gz:') ? zlib.gunzipSync(payload) : payload;
  return JSON.parse(buf.toString('utf8'));
}

function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

async function runLive(ctx, opts = {}) {
  const { cfg, paths, log } = ctx;
  const shard = cfg.shard;
  const client = new ScreepsClient(cfg, { verbose: opts.verbose });
  const capturedAt = new Date().toISOString();
  const alerts = [];

  const timeResp = await client.get(`/api/game/time?shard=${shard}`);
  const tick = Number(timeResp.time);

  const me = await client.get('/api/auth/me');
  const roomsResp = await client.get(`/api/user/rooms?id=${me._id}`);
  const ownedRooms = (roomsResp.shards && roomsResp.shards[shard]) || [];

  const worldStatus = await client.get('/api/user/world-status').catch((e) => ({ error: e.message }));

  let memory = {};
  let memoryError = null;
  try {
    const memResp = await client.get(`/api/user/memory?shard=${shard}`);
    memory = decodeMemory(memResp);
  } catch (e) { memoryError = e.message; }

  const rooms = {};
  for (const room of ownedRooms) {
    const objsResp = await client.get(`/api/game/room-objects?shard=${shard}&room=${room}`);
    const objects = objsResp.objects || [];
    const counts = {};
    for (const o of objects) counts[o.type] = (counts[o.type] || 0) + 1;
    const controller = objects.find((o) => o.type === 'controller') || null;
    const spawns = objects.filter((o) => o.type === 'spawn').map((s) => ({
      name: s.name, x: s.x, y: s.y, store: s.store || null, spawning: s.spawning || null
    }));
    const creeps = objects.filter((o) => o.type === 'creep').map((c) => ({
      name: c.name, x: c.x, y: c.y, store: c.store || null, ticksToLive: c.ticksToLive,
      body: Array.isArray(c.body) ? c.body.map((b) => b.type) : null
    }));
    const sites = objects.filter((o) => o.type === 'constructionSite').map((s) => ({
      structureType: s.structureType, x: s.x, y: s.y, progress: s.progress, progressTotal: s.progressTotal
    }));
    const extensions = objects.filter((o) => o.type === 'extension' && o.user === me._id);
    rooms[room] = {
      controller: controller ? {
        level: controller.level, progress: controller.progress, progressTotal: controller.progressTotal,
        downgradeTime: controller.downgradeTime, safeMode: controller.safeMode, upgradeBlocked: controller.upgradeBlocked
      } : null,
      spawns, creeps, sites, counts,
      extensions: extensions.map((e) => ({ x: e.x, y: e.y, energy: e.store && e.store.energy, capacity: e.storeCapacityResource && e.storeCapacityResource.energy })),
      structures: objects.filter((o) => o.type === 'source' || o.type === 'mineral' || o.type === 'terminalNode').map((o) => ({ type: o.type, x: o.x, y: o.y, mineralType: o.mineralType, density: o.density, energy: o.energy, energyCapacity: o.energyCapacity }))
    };
  }

  const primaryRoom = ownedRooms[0] || null;
  const roomData = primaryRoom ? rooms[primaryRoom] : null;
  const state = readJson(paths.stateFile, {});
  const prevLive = state.live ? state.live : null;
  const prevTick = prevLive && prevLive.tick;
  const prevAt = prevLive && prevLive.capturedAt;
  const nowMs = Date.now();

  let tickRate = null;
  if (prevTick && prevAt && tick > prevTick) {
    const dtSec = (nowMs - Date.parse(prevAt)) / 1000;
    if (dtSec > 0) tickRate = Math.round(((tick - prevTick) / dtSec) * 1000) / 1000;
  }

  let progressDelta = null;
  if (prevLive && roomData && roomData.controller && prevLive.controller) {
    const sameLevel = prevLive.controller.level === roomData.controller.level;
    progressDelta = sameLevel
      ? roomData.controller.progress - prevLive.controller.progress
      : null;
  }

  // Alerting / anomaly detection.
  if (memoryError) alerts.push(`live: memory unreadable (${memoryError})`);
  const stats = memory.stats || null;
  if (!ownedRooms.length) {
    alerts.push(`live: no spawn/room in ${shard} (worldStatus=${(worldStatus && worldStatus.status) || 'unknown'})`);
  } else if (roomData) {
    const ctrl = roomData.controller;
    if (!ctrl) alerts.push('live: controller missing from room objects');
    if (!roomData.spawns.length) alerts.push('live: no spawn structure in room');
    if (roomData.spawns.length && roomData.creeps.length === 0) {
      alerts.push('live: zero creeps alive');
    }
    if (ctrl && roomData.spawns.length) {
      const spawnEnergy = roomData.spawns[0].store && roomData.spawns[0].store.energy;
      const capacity = roomData.spawns[0].storeCapacityResource ? roomData.spawns[0].storeCapacityResource.energy : 300;
      if (spawnEnergy >= capacity && roomData.creeps.length === 0) {
        alerts.push(`live: spawn energy full (${spawnEnergy}/${capacity}) with no creeps and not spawning`);
      }
      if (ctrl.downgradeTime && ctrl.downgradeTime < tick + 500) {
        alerts.push(`live: controller downgrade imminent (tick ${ctrl.downgradeTime})`);
      }
    }
    if (memoryError) {
      // already alerted above
    } else if (!stats) {
      alerts.push('live: bot Memory.stats missing (main loop may not be running)');
    } else if (stats.t !== undefined && tick - Number(stats.t) > 50) {
      alerts.push(`live: bot telemetry stale (stats.t=${stats.t}, world tick=${tick})`);
    }
    if (prevLive && prevLive.tick && tick === prevTick) {
      // Same tick is normal at short intervals; only alert on stalled world via elapsed wall time.
      const staleSec = (nowMs - Date.parse(prevAt)) / 1000;
      if (staleSec > 300) alerts.push(`live: world tick stalled at ${tick} for ${Math.round(staleSec)}s`);
    }
    if (tickRate !== null && tickRate < 0.05) alerts.push(`live: very slow tick rate ${tickRate} ticks/s`);
    if (progressDelta !== null && progressDelta < 0) alerts.push(`live: controller progress decreased by ${-progressDelta}`);
  }

  // Optional auto-spawn / respawn.
  let spawnAction = { attempted: false };
  if (!ownedRooms.length && cfg.cycle && cfg.cycle.allowLiveSpawn) {
    try {
      const result = await ensureLiveSpawn(cfg, null, { verbose: opts.verbose });
      spawnAction = { attempted: true, result };
      if (result && result.placed) {
        alerts.push(`live: placed spawn in ${result.room}`);
      }
    } catch (e) {
      spawnAction = { attempted: true, error: e.message };
      alerts.push(`live: spawn placement failed (${e.message})`);
    }
  } else if (!ownedRooms.length) {
    spawnAction = { attempted: false, reason: 'allowLiveSpawn disabled' };
  }

  const summary = {
    tick,
    tickRate,
    worldStatus: worldStatus && worldStatus.status,
    rooms: ownedRooms.length,
    primaryRoom,
    controller: roomData && roomData.controller || null,
    spawns: roomData ? roomData.spawns : [],
    creeps: roomData ? roomData.creeps : [],
    sites: roomData ? roomData.sites : [],
    extensions: roomData ? roomData.extensions : [],
    memoryStats: stats,
    progressDelta,
    spawnAction,
    alerts
  };

  const liveState = {
    tick,
    capturedAt,
    tickRate,
    primaryRoom,
    controller: summary.controller,
    spawns: summary.spawns,
    creeps: summary.creeps,
    sites: summary.sites,
    memoryStats: stats
  };

  const dataDir = path.join(paths.dataDir, 'live');
  ensureDir(dataDir);
  const detail = { capturedAt, ...summary, memoryStats: stats, memoryKeys: Object.keys(memory) };
  writeJsonAtomic(path.join(dataDir, 'status-latest.json'), detail);
  appendJsonl(paths.dataHistoryFile, {
    at: capturedAt, tick, tickRate, room: primaryRoom,
    rcl: summary.controller && summary.controller.level,
    progress: summary.controller && summary.controller.progress,
    progressDelta,
    creeps: summary.creeps.length,
    sites: summary.sites.length,
    spawnEnergy: summary.spawns[0] && summary.spawns[0].store && summary.spawns[0].store.energy,
    bucket: stats && stats.bucket,
    cpu: stats && stats.cpu,
    alerts: alerts.length
  });

  const lines = [];
  lines.push('# Live world status');
  lines.push('');
  lines.push(`- Captured: ${capturedAt}`);
  lines.push(`- Tick: ${tick}${tickRate !== null ? ` (${tickRate} ticks/s)` : ''}`);
  lines.push(`- World status: ${summary.worldStatus || 'unknown'}`);
  if (summary.controller) {
    lines.push(`- Room: ${primaryRoom} RCL ${summary.controller.level}, progress ${summary.controller.progress}/${summary.controller.progressTotal || '?'}${progressDelta !== null ? ` (delta ${progressDelta >= 0 ? '+' : ''}${progressDelta})` : ''}`);
    lines.push(`- Controller downgrade in: ${summary.controller.downgradeTime ? Math.max(0, summary.controller.downgradeTime - tick) + ' ticks' : 'n/a'}`);
  }
  if (summary.spawns.length) {
    const s = summary.spawns[0];
    lines.push(`- Spawn ${s.name}: energy ${s.store && s.store.energy}/${s.storeCapacityResource && s.storeCapacityResource.energy || 300}, spawning ${s.spawning ? 'yes' : 'no'}`);
  }
  lines.push(`- Creeps: ${summary.creeps.length} (${summary.creeps.map((c) => `${c.name}@${c.x},${c.y}(energy ${Object.values(c.store || {}).reduce((a, b) => a + b, 0)}, body ${c.body ? c.body.length : '?'})`).join(', ') || 'none'})`);
  const siteTotal = summary.sites.reduce((a, s) => a + s.progress, 0);
  const siteGoal = summary.sites.reduce((a, s) => a + s.progressTotal, 0);
  lines.push(`- Construction sites: ${summary.sites.length}${summary.sites.length ? ` (${siteTotal}/${siteGoal} progress)` : ''}`);
  lines.push(`- Extensions built: ${summary.extensions.length}`);
  if (stats) lines.push(`- Bot stats: rcl=${stats.rcl} progress=${stats.progress}/${stats.progressTotal} creeps=${stats.creeps} bucket=${stats.bucket} cpu=${stats.cpu}`);
  lines.push('');
  lines.push('## Alerts');
  if (!alerts.length) lines.push('- none');
  else for (const a of alerts) lines.push(`- ${a}`);
  if (spawnAction.attempted) lines.push('', '## Spawn action', '- ' + JSON.stringify(spawnAction));
  const md = lines.join('\n') + '\n';
  writeTextAtomic(paths.mdFile, md);
  log(`tick=${tick} room=${primaryRoom || 'none'} creeps=${summary.creeps.length} sites=${summary.sites.length} alerts=${alerts.length}`);
  return { summary, alerts, md, report: { live: detail }, statePatch: { live: liveState } };
}

module.exports = { runLive, decodeMemory };
