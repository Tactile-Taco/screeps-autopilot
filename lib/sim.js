'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const net = require('net');
const { spawnSync } = require('child_process');
const { loadConfig, resolve } = require('./config');

const MOCKUP = path.join(__dirname, '..', 'runtime', 'sim', 'node_modules', 'screeps-server-mockup');
const { ScreepsServer, TerrainMatrix } = require(MOCKUP);

function sanitizeScenario(raw) {
  const objects = (raw.objects || [])
    .filter((o) => ['controller', 'source', 'mineral', 'terminalNode'].includes(o.type))
    .map((o) => {
      const copy = { ...o };
      delete copy._id;
      delete copy.room;
      if (copy.type === 'controller') {
        copy.user = null;
        copy.level = 0;
        copy.progress = 0;
        copy.progressTotal = 0;
        copy.reservation = null;
        copy.safeMode = null;
        copy.safeModeAvailable = 0;
        copy.upgradeBlocked = null;
        copy.effects = null;
        copy.sign = null;
      } else if (copy.type === 'source') {
        copy.energy = copy.energy || 1500;
        copy.energyCapacity = copy.energyCapacity || 1500;
        copy.ticksToRegeneration = 300;
        copy.nextRegenerationTime = null;
        copy.invaderHarvested = 0;
        copy.effects = null;
      } else if (copy.type === 'mineral') {
        if (!copy.mineralAmount) copy.mineralAmount = 70000;
        copy.nextRegenerationTime = null;
      } else if (copy.type === 'terminalNode') {
        copy.active = true;
      }
      return copy;
    });
  return { room: raw.room, terrain: raw.terrain, objects };
}

function findSpawnSpot(scenario) {
  const ctrl = scenario.objects.find((o) => o.type === 'controller');
  if (!ctrl) throw new Error('scenario has no controller');
  const occupied = new Set(scenario.objects.map((o) => `${o.x},${o.y}`));
  const terrain = scenario.terrain;
  let best = null;
  for (let r = 1; r <= 12; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = ctrl.x + dx;
        const y = ctrl.y + dy;
        if (x < 3 || x > 46 || y < 3 || y > 46) continue;
        if (occupied.has(`${x},${y}`)) continue;
        const ch = terrain[y * 50 + x];
        if (ch !== '0') continue;
        // prefer spot adjacent to controller
        const dist = Math.hypot(dx, dy);
        if (!best || dist < best.dist) best = { x, y, dist };
      }
    }
  }
  if (!best) throw new Error('no spawn spot found');
  return { x: best.x, y: best.y };
}

function loadBotModules(cfg, variantName) {
  const modules = {};
  const baseDir = path.join(cfg.root, 'screeps-autopilot', 'bot', 'base');
  const stratPath = path.join(baseDir, 'strategy.js');
  delete require.cache[require.resolve(stratPath)];
  let strategy = Object.assign({}, require(stratPath));
  if (variantName && variantName !== 'base') {
    const vf = path.join(cfg.root, 'screeps-autopilot', 'bot', 'variants', `${variantName}.json`);
    strategy = { ...strategy, ...JSON.parse(fs.readFileSync(vf, 'utf8')) };
  }
  modules.strategy = 'module.exports = ' + JSON.stringify(strategy, null, 2) + ';';
  for (const fname of fs.readdirSync(baseDir)) {
    if (fname === 'strategy.js' || !fname.endsWith('.js')) continue;
    modules[fname.replace(/\.js$/, '')] = fs.readFileSync(path.join(baseDir, fname), 'utf8');
  }
  return { modules, strategy };
}

function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolvePort(p));
    });
  });
}

async function runSim(cfg, opts) {
  const scenarioName = opts.scenario;
  const variant = opts.variant || 'base';
  const ticks = opts.ticks || cfg.simulation.smokeTicks;
  const cpu = opts.cpu !== undefined ? opts.cpu : cfg.simulation.cpu;
  const cpuAvailable = opts.cpuAvailable !== undefined ? opts.cpuAvailable : cfg.simulation.cpuAvailable;
  const gcl = opts.gcl !== undefined ? opts.gcl : cfg.simulation.gcl;
  const runId = opts.runId || `${Date.now()}-${scenarioName}-${variant}`;
  const workDir = path.join(cfg.root, 'screeps-autopilot', 'sim', 'runs', runId);
  const serverPath = path.join(workDir, 'server');
  const logDir = path.join(workDir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });

  const scenarioRaw = JSON.parse(fs.readFileSync(path.join(resolve(cfg, cfg.paths.scenarios), `${scenarioName}.scenario.json`), 'utf8'));
  const scenario = sanitizeScenario(scenarioRaw);
  const spot = findSpawnSpot(scenario);

  // Pick a free local port so concurrent or restarted runs never collide.
  const port = await findFreePort();

  const server = new ScreepsServer({ path: serverPath, logdir: logDir, port });
  const telemetry = [];
  const logs = [];
  const errors = [];
  const spawns = [];
  let user = null;
  const startedAt = Date.now();

  try {
    await server.world.reset();
    await server.world.addRoom(scenario.room);
    const matrix = TerrainMatrix.unserialize(scenario.terrain);
    await server.world.setTerrain(scenario.room, matrix);
    for (const obj of scenario.objects) {
      await server.world.addRoomObject(scenario.room, obj.type, obj.x, obj.y, obj);
    }
    // Register walled terrain for all 8 neighbor rooms so the native pathfinder never
    // explores an unregistered room when a creep paths near the room border.
    await (async () => {
      const { db, env } = await server.world.load();
      const rows = await db['rooms.terrain'].find({ room: scenario.room });
      const entry = rows[0] || { room: scenario.room, terrain: scenario.terrain };
      const m = scenario.room.match(/^([WE])(\d+)([NS])(\d+)$/);
      const h = m[1], hx = Number(m[2]), v = m[3], vy = Number(m[4]);
      const nameAt = (dx, dy) => {
        const nx = hx + (h === 'W' ? -dx : dx);
        const ny = vy + (v === 'N' ? -dy : dy);
        const hs = h === 'W' ? (nx >= 0 ? 'W' + nx : 'E' + (-nx - 1)) : (nx >= 0 ? 'E' + nx : 'W' + (-nx - 1));
        const vs = v === 'N' ? (ny >= 0 ? 'N' + ny : 'S' + (-ny - 1)) : (ny >= 0 ? 'S' + ny : 'N' + (-ny - 1));
        return hs + vs;
      };
      const walled = '1'.repeat(2500);
      const terrainRows = [{ room: scenario.room, terrain: entry.terrain }];
      for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]]) {
        terrainRows.push({ room: nameAt(dx, dy), terrain: walled });
      }
      const compressed = zlib.deflateSync(JSON.stringify(terrainRows));
      await env.set(env.keys.TERRAIN_DATA, compressed.toString('base64'));
    })();
    const { modules, strategy } = loadBotModules(cfg, variant);
    user = await server.world.addBot({
      username: opts.username || 'autopilot', room: scenario.room,
      x: spot.x, y: spot.y, cpu, cpuAvailable, gcl, modules
    });
    user.on('console', (log) => {
      for (const line of (log || [])) {
        const s = String(line);
        logs.push(s);
        if (s.indexOf('TELE ') === 0) {
          try {
            const decoded = s.slice(5).replace(/&#x22;/g, '"').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
            telemetry.push(JSON.parse(decoded));
          } catch (e) { /* ignore */ }
        }
        if (s.indexOf('SPAWN ') === 0) {
          const parts = s.split(' ');
          spawns.push({ name: parts[1], bodyLength: Number(parts[2]), cost: Number(parts[3]), tick: telemetry.length ? telemetry[telemetry.length - 1].t : null });
        }
        if (/(TypeError|ReferenceError|RangeError|SyntaxError|Error:)/.test(s)) errors.push(s);
      }
    });
    await server.start();
    for (let i = 0; i < ticks; i++) {
      if (opts.wallClockTimeoutMs && Date.now() - startedAt > opts.wallClockTimeoutMs) {
        errors.push('wall clock timeout at tick ' + i);
        break;
      }
      await server.tick();
    }
    const gameTime = await server.world.gameTime;
    const { db } = await server.world.load();
    const finalUser = await db.users.findOne({ _id: user._id });
    const objects = await db['rooms.objects'].find({ room: scenario.room });
    const controllers = objects.filter((o) => o.type === 'controller');
    const controller = controllers[0] || {};
    let mem = {};
    try { mem = JSON.parse(await user.memory || '{}'); } catch (e) { mem = {}; }

    const controllerLevels = { 1: 200, 2: 45000, 3: 135000, 4: 200000, 5: 200000, 6: 200000, 7: 200000, 8: 200000 };
    const level = controller.level || 0;
    let totalProgress = controller.progress || 0;
    for (let l = 1; l < level; l++) totalProgress += controllerLevels[l] || 0;

    const structures = {};
    let creepsAlive = 0;
    let sites = 0;
    for (const o of objects) {
      if (o.type === 'creep' && o.user === String(user._id)) creepsAlive++;
      else if (o.type === 'constructionSite' && (o.user === String(user._id) || !o.user)) sites++;
      else if (o.user === String(user._id)) structures[o.type] = (structures[o.type] || 0) + 1;
    }
    const finalCreeps = objects.filter((o) => o.type === 'creep' && o.user === String(user._id)).map((c) => ({
      name: c.name, x: c.x, y: c.y, hits: c.hits, hitsMax: c.hitsMax, body: c.body,
      store: c.store, ticksToLive: c.ticksToLive, fatigue: c.fatigue,
      memory: (mem.creeps && mem.creeps[c.name]) || null
    }));
    const finalSites = objects.filter((o) => o.type === 'constructionSite').map((s) => ({
      id: s._id, x: s.x, y: s.y, structureType: s.structureType, progress: s.progress, progressTotal: s.progressTotal, user: s.user
    }));
    const finalSources = objects.filter((o) => o.type === 'source').map((s) => ({ id: s._id, x: s.x, y: s.y, energy: s.energy, energyCapacity: s.energyCapacity }));
    const lastTele = telemetry[telemetry.length - 1] || {};
    const summary = {
      runId, scenario: scenario.room, variant, ticks, completedTicks: gameTime - 1,
      cpuLimit: cpu, cpuAvailableStart: cpuAvailable, gcl,
      spawnSpot: spot, gameTime,
      wallClockMs: Date.now() - startedAt,
      rcl: level, controllerProgress: controller.progress || 0, controllerProgressTotal: totalProgress,
      controllerDowngradeTime: controller.downgradeTime || null,
      creepsAlive, spawnsCount: spawns.length, spawns,
      structures, sites,
      energyAvailable: lastTele.energy || null, energyCapacity: lastTele.capacity || null,
      cpuUsedFinal: finalUser ? finalUser.lastUsedCpu : null,
      cpuBucketFinal: finalUser ? finalUser.cpuAvailable : null,
      memory: mem.stats || null,
      finalCreeps, finalSites, finalSources,
      telemetryCount: telemetry.length,
      telemetry,
      errors: errors.slice(0, 50),
      logSample: logs.slice(-40),
      strategy
    };
    fs.writeFileSync(path.join(workDir, 'summary.json'), JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(workDir, 'logs', 'console.jsonl'), logs.join('\n'));
    return { summary, workDir };
  } catch (err) {
    const failure = { runId, scenario: scenario.room, variant, ticks, error: String(err && err.stack || err), logs: logs.slice(-50) };
    fs.writeFileSync(path.join(workDir, 'failure.json'), JSON.stringify(failure, null, 2));
    throw err;
  } finally {
    try { server.stop(); } catch (e) { /* ignore */ }
    // Give child processes a moment to exit so the next run in this process can
    // bind and connect without "Storage connection lost".
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
}

module.exports = { runSim, sanitizeScenario, findSpawnSpot, loadBotModules };
