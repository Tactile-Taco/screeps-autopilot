// Screeps autopilot bot. Deployed from GitHub (bot/base) via GitHub Actions and native Screeps repo sync.
var strategy = require('strategy');

var BODYPART_COST = { move: 50, work: 100, carry: 50, attack: 80, ranged_attack: 150, heal: 250, tough: 10, claim: 600 };

function bodyCost(body) {
  var cost = 0;
  for (var i = 0; i < body.length; i++) cost += BODYPART_COST[body[i]] || 0;
  return cost;
}

function makePairsBody(energy, maxPairs) {
  var pattern = strategy.pairPattern || ['work', 'carry', 'move'];
  var pairCost = bodyCost(pattern);
  var pairs = Math.min(maxPairs || 4, Math.floor(energy / pairCost));
  var body = [];
  for (var p = 0; p < pairs; p++) body = body.concat(pattern);
  var rem = energy - pairs * pairCost;
  // Spend leftover energy on extra work parts first, then carry, then move,
  // while keeping at least as many MOVE parts as non-MOVE parts.
  while (rem >= 100) { body.push('work'); rem -= 100; }
  while (rem >= 50) {
    var moves = 0, others = 0;
    for (var i = 0; i < body.length; i++) {
      if (body[i] === 'move') moves++; else others++;
    }
    if (moves < others + 1 && rem >= 50) { body.push('move'); rem -= 50; }
    else { body.push('carry'); rem -= 50; }
  }
  // Ensure MOVE count >= non-MOVE count (movement speed).
  var mv = 0, ot = 0;
  for (var j = 0; j < body.length; j++) { if (body[j] === 'move') mv++; else ot++; }
  while (mv < ot) { if (bodyCost(body) + 50 <= energy) { body.push('move'); mv++; } else break; }
  return body;
}

function makeBody(energy, isFirst) {
  if (isFirst) {
    var first = strategy.firstBody || ['work', 'work', 'carry', 'move'];
    if (bodyCost(first) <= energy) return first;
    var fallback = makePairsBody(energy, 1);
    if (fallback.length && fallback.indexOf('work') !== -1) return fallback;
    return ['work', 'carry', 'move'];
  }
  return makePairsBody(energy, strategy.maxBodyPairs || 4);
}

function countCreepsByRoom(room) {
  var creeps = room.find(FIND_MY_CREEPS);
  var bySource = {};
  var byRole = { worker: 0, upgrader: 0, builder: 0 };
  var total = 0;
  for (var i = 0; i < creeps.length; i++) {
    var c = creeps[i];
    if (!c.memory.role) c.memory.role = 'worker';
    total++;
    if (byRole[c.memory.role] !== undefined) byRole[c.memory.role]++;
    if (c.memory.sourceId) bySource[c.memory.sourceId] = (bySource[c.memory.sourceId] || 0) + 1;
  }
  return { creeps: creeps, total: total, bySource: bySource, byRole: byRole };
}

function findRoleCreep(info, role) {
  for (var i = 0; i < info.creeps.length; i++) {
    if (info.creeps[i].memory.role === role) return info.creeps[i];
  }
  return null;
}

// Adapt existing creeps to the role split without waiting for them to die.
function ensureRoles(info, objs) {
  if (strategy.roleSplit === false) return;
  var roles = info.byRole || {};
  if (info.total < 2) return;
  if (strategy.maintainUpgrader !== false && !roles.upgrader) {
    var u = findRoleCreep(info, 'worker');
    if (u) { u.memory.role = 'upgrader'; roles.worker = (roles.worker || 1) - 1; roles.upgrader = 1; }
  }
  var maxBuilders = strategy.maxBuilders || 2;
  if (objs.sites && objs.sites.length && info.total >= 3 && (roles.builder || 0) < maxBuilders && (roles.worker || 0) > 1) {
    var b = findRoleCreep(info, 'worker');
    if (b) { b.memory.role = 'builder'; roles.worker--; roles.builder = (roles.builder || 0) + 1; }
  }
}

function assignSource(creep, room, bySource) {
  var sources = room.find(FIND_SOURCES);
  if (!sources.length) return null;
  if (creep.memory.sourceId) {
    for (var i = 0; i < sources.length; i++) if (sources[i].id === creep.memory.sourceId) return sources[i];
  }
  var best = sources[0];
  var bestCount = bySource[best.id] || 0;
  for (var j = 1; j < sources.length; j++) {
    var cnt = bySource[sources[j].id] || 0;
    if (cnt < bestCount) { best = sources[j]; bestCount = cnt; }
  }
  creep.memory.sourceId = best.id;
  bySource[best.id] = (bySource[best.id] || 0) + 1;
  return best;
}

function findObjects(room) {
  var structures = room.find(FIND_STRUCTURES);
  var spawns = [];
  var extensions = [];
  var towers = [];
  var sites = room.find(FIND_CONSTRUCTION_SITES);
  var myStructures = [];
  for (var i = 0; i < structures.length; i++) {
    var s = structures[i];
    if (s.my || s.structureType === STRUCTURE_CONTROLLER) myStructures.push(s);
    if (s.structureType === STRUCTURE_SPAWN && s.my) spawns.push(s);
    else if (s.structureType === STRUCTURE_EXTENSION && s.my) extensions.push(s);
    else if (s.structureType === STRUCTURE_TOWER && s.my) towers.push(s);
  }
  return { structures: structures, spawns: spawns, extensions: extensions, towers: towers, sites: sites };
}

function countBuildings(room, objs) {
  var counts = { extension: 0, tower: 0, container: 0, storage: 0 };
  for (var i = 0; i < objs.structures.length; i++) {
    var t = objs.structures[i].structureType;
    if (t in counts && objs.structures[i].my) counts[t]++;
  }
  var sites = objs.sites;
  for (var j = 0; j < sites.length; j++) {
    var st = sites[j].structureType;
    if (st in counts) counts[st]++;
  }
  return counts;
}

function tileOccupied(room, x, y) {
  if (x < 1 || x > 48 || y < 1 || y > 48) return true;
  var terrain = room.getTerrain();
  var code = terrain.get(x, y);
  if (code === TERRAIN_MASK_WALL) return true;
  if (room.lookForAt(LOOK_STRUCTURES, x, y).length) return true;
  if (room.lookForAt(LOOK_CONSTRUCTION_SITES, x, y).length) return true;
  if (room.lookForAt(LOOK_SOURCES, x, y).length) return true;
  if (room.lookForAt(LOOK_MINERALS, x, y).length) return true;
  if (room.lookForAt(LOOK_CREEPS, x, y).length) return true;
  return false;
}

function placementCandidates(room, anchor, radius) {
  var list = [];
  radius = radius || 6;
  var ax = anchor.x, ay = anchor.y;
  for (var dy = -radius; dy <= radius; dy++) {
    for (var dx = -radius; dx <= radius; dx++) {
      if (!dx && !dy) continue;
      var x = ax + dx, y = ay + dy;
      if (x < 2 || x > 47 || y < 2 || y > 47) continue;
      var d = Math.max(Math.abs(dx), Math.abs(dy)) * 10 + Math.sqrt(dx * dx + dy * dy);
      if ((dx + dy) % 2 !== 0) continue; // keep a road lane on the other parity
      list.push({ x: x, y: y, d: d });
    }
  }
  list.sort(function (a, b) { return a.d - b.d; });
  return list;
}

function planConstruction(room, spawn, objs) {
  if (!strategy.buildExtensions && !strategy.buildTower) return;
  var controller = room.controller;
  if (!controller) return;
  var rcl = controller.level;
  var counts = countBuildings(room, objs);
  var want = null;
  var desiredExt = strategy.buildExtensions ? ((CONTROLLER_STRUCTURES[STRUCTURE_EXTENSION] || {})[rcl] || 0) : 0;
  var desiredTower = strategy.buildTower ? ((CONTROLLER_STRUCTURES[STRUCTURE_TOWER] || {})[rcl] || 0) : 0;
  if (counts.extension < desiredExt) want = STRUCTURE_EXTENSION;
  else if (counts.tower < desiredTower) want = STRUCTURE_TOWER;
  if (!want) return;
  var spots = placementCandidates(room, spawn.pos, 6);
  for (var i = 0; i < spots.length; i++) {
    var p = spots[i];
    if (tileOccupied(room, p.x, p.y)) continue;
    var res = room.createConstructionSite(p.x, p.y, want);
    if (res === OK) return;
    if (res === ERR_FULL || res === ERR_INVALID_TARGET) return;
  }
}

function chooseRole(info, objs, isFirst) {
  if (isFirst) return 'worker';
  if (strategy.roleSplit === false) return 'worker';
  var roles = info.byRole || {};
  if (strategy.maintainUpgrader !== false && !(roles.upgrader > 0)) return 'upgrader';
  if (info.total >= 1 && !(roles.worker > 0)) return 'worker';
  var maxBuilders = strategy.maxBuilders || 2;
  if (objs.sites && objs.sites.length && (roles.builder || 0) < maxBuilders) return 'builder';
  return 'worker';
}

function runSpawn(room, spawn, objs, info) {
  if (!spawn || spawn.spawning) return;
  var controller = room.controller;
  if (!controller) return;
  var rcl = controller.level;
  var energyAvailable = room.energyAvailable;
  var energyCapacity = room.energyCapacityAvailable;
  var isFirst = info.total === 0;
  var desired;
  if (isFirst) {
    desired = 1;
  } else {
    var capBased = Math.floor(energyCapacity / (strategy.energyPerWorker || 300)) + (strategy.workerBonus || 0);
    desired = Math.max(strategy.minWorkers || 1, Math.min(strategy.maxWorkers || 6, capBased));
  }
  if (info.total >= desired) return;
  var maxSpend = isFirst ? energyAvailable : Math.min(energyCapacity, energyAvailable + (strategy.reserveSpawnEnergy || 0));
  var body = makeBody(isFirst ? energyAvailable : maxSpend, isFirst);
  if (!body || !body.length) return;
  var cost = bodyCost(body);
  var minimumBody = strategy.pairPattern || ['work', 'carry', 'move'];
  var minimumCost = bodyCost(minimumBody);
  if (energyAvailable < cost) {
    if (!isFirst) {
      // Only start a worker once the spawn can pay for a full pair body.
      var smaller = makePairsBody(energyAvailable, strategy.maxBodyPairs || 4);
      if (bodyCost(smaller) < minimumCost || smaller.indexOf('work') === -1 || smaller.indexOf('move') === -1) return;
      body = smaller;
      cost = bodyCost(body);
    } else {
      return;
    }
  }
  if (!isFirst && cost < minimumCost) return;
  var role = chooseRole(info, objs, isFirst);
  var name = 'w' + (Game.time % 100000) + '_' + Math.floor(Math.random() * 1000);
  var res = spawn.spawnCreep(body, name, { memory: { role: role, working: false } });
  if (res === OK && strategy.telemetryEvery) {
    console.log('SPAWN ' + name + ' ' + body.length + ' ' + cost + ' ' + role);
  }
}

function deliverTarget(creep, objs) {
  var best = null;
  var bestScore = Infinity;
  for (var i = 0; i < objs.spawns.length; i++) {
    var s = objs.spawns[i];
    if (s.energy < s.energyCapacity) {
      var ds = creep.pos.getRangeTo(s);
      if (ds < bestScore) { best = s; bestScore = ds; }
    }
  }
  for (var j = 0; j < objs.extensions.length; j++) {
    var e = objs.extensions[j];
    if (e.energy < e.energyCapacity) {
      var de = creep.pos.getRangeTo(e) + 1; // slight preference for spawn first
      if (de < bestScore) { best = e; bestScore = de; }
    }
  }
  if (strategy.deliverTowers) {
    for (var k = 0; k < objs.towers.length; k++) {
      var tw = objs.towers[k];
      if (tw.energy < tw.energyCapacity - 100) {
        var dt = creep.pos.getRangeTo(tw) + 2;
        if (dt < bestScore) { best = tw; bestScore = dt; }
      }
    }
  }
  return best;
}

function runWorker(creep, room, objs, info) {
  var controller = room.controller;
  var role = creep.memory.role || 'worker';
  var carryCapacity = creep.store.getCapacity(RESOURCE_ENERGY);
  var energy = creep.store.getUsedCapacity(RESOURCE_ENERGY);
  if (carryCapacity <= 0) return;
  if (!creep.memory.working && energy >= carryCapacity) creep.memory.working = true;
  if (creep.memory.working && energy === 0) creep.memory.working = false;

  if (!creep.memory.working) {
    var source = assignSource(creep, room, info.bySource);
    if (!source) return;
    var cres = creep.harvest(source);
    if (cres === ERR_NOT_IN_RANGE) creep.moveTo(source, { reusePath: 5, range: 1 });
    return;
  }

  // Dedicated upgrader: keeps the controller level and downgrade timer healthy.
  if (role === 'upgrader') {
    if (strategy.upgraderFillsSpawn && room.energyAvailable < room.energyCapacityAvailable) {
      var upTarget = deliverTarget(creep, objs);
      if (upTarget) {
        var utres = creep.transfer(upTarget, RESOURCE_ENERGY);
        if (utres === ERR_NOT_IN_RANGE) creep.moveTo(upTarget, { reusePath: 5, range: 1 });
        return;
      }
    }
    if (controller) {
      var ures0 = creep.upgradeController(controller);
      if (ures0 === ERR_NOT_IN_RANGE) creep.moveTo(controller, { reusePath: 5, range: 3 });
      return;
    }
  }

  // If spawn lacks energy and we need more workers, prioritize filling spawn/extensions.
  var target = null;
  if (strategy.fillSpawnBeforeUpgrade !== false) target = deliverTarget(creep, objs);
  if (target) {
    var tres = creep.transfer(target, RESOURCE_ENERGY);
    if (tres === ERR_NOT_IN_RANGE) creep.moveTo(target, { reusePath: 5, range: 1 });
    return;
  }

  // Build if there are construction sites.
  if ((role === 'builder' || strategy.buildWhileWorking) && objs.sites.length) {
    var site = objs.sites[0];
    for (var i = 1; i < objs.sites.length; i++) {
      if (creep.pos.getRangeTo(objs.sites[i]) < creep.pos.getRangeTo(site)) site = objs.sites[i];
    }
    var bres = creep.build(site);
    if (bres === ERR_NOT_IN_RANGE) creep.moveTo(site, { reusePath: 5, range: 3 });
    if (bres === OK || bres === ERR_NOT_IN_RANGE || bres === ERR_NOT_ENOUGH_RESOURCES || bres === ERR_BUSY) return;
  }

  // Upgrade controller by default.
  if (controller) {
    var ures = creep.upgradeController(controller);
    if (ures === ERR_NOT_IN_RANGE) creep.moveTo(controller, { reusePath: 5, range: 3 });
    if (ures === OK || ures === ERR_NOT_IN_RANGE || ures === ERR_NOT_ENOUGH_RESOURCES || ures === ERR_BUSY) return;
  }

  // Fallback: deliver anywhere or harvest.
  if (energy > 0) {
    var fallbackTarget = deliverTarget(creep, objs);
    if (fallbackTarget) {
      var fres = creep.transfer(fallbackTarget, RESOURCE_ENERGY);
      if (fres === ERR_NOT_IN_RANGE) creep.moveTo(fallbackTarget, { reusePath: 5, range: 1 });
    }
  }
}

function cleanMemory() {
  for (var name in Memory.creeps) {
    if (!Game.creeps[name]) delete Memory.creeps[name];
  }
}

function writeTelemetry(room, info, objs) {
  var controller = room.controller;
  var stats = {
    t: Game.time,
    rcl: controller ? controller.level : 0,
    progress: controller ? controller.progress : 0,
    progressTotal: controller ? controller.progressTotal : 0,
    creeps: info.total,
    roles: info.byRole,
    spawns: objs.spawns.length,
    extensions: objs.extensions.length,
    sites: objs.sites.length,
    energy: room.energyAvailable,
    capacity: room.energyCapacityAvailable,
    bucket: Game.cpu.bucket,
    cpu: Math.round(Game.cpu.getUsed() * 100) / 100
  };
  Memory.stats = stats;
}

module.exports.loop = function () {
  cleanMemory();
  var spawn = null;
  for (var sname in Game.spawns) { spawn = Game.spawns[sname]; break; }
  if (!spawn) {
    // no spawn yet: still record diagnostics
    var firstRoom = null;
    for (var rn in Game.rooms) { firstRoom = Game.rooms[rn]; break; }
    if (firstRoom) {
      var ctrl = firstRoom.controller;
      var sp = firstRoom.find(FIND_MY_SPAWNS);
      Memory.stats = { t: Game.time, rcl: ctrl ? ctrl.level : 0, progress: ctrl ? ctrl.progress : 0, creeps: 0, spawns: sp.length, cpu: Math.round(Game.cpu.getUsed() * 100) / 100 };
    }
    return;
  }
  var room = spawn.room;
  var objs = findObjects(room);
  var info = countCreepsByRoom(room);
  var controller = room.controller;

  // Construction plan first (uses intents, no CPU heavy loops unless needed).
  if (controller && controller.level >= 2) planConstruction(room, spawn, objs);

  ensureRoles(info, objs);
  runSpawn(room, spawn, objs, info);

  var soft = strategy.cpuSoftLimit || 15;
  for (var i = 0; i < info.creeps.length; i++) {
    if (Game.cpu.getUsed() > soft) break;
    var c = info.creeps[i];
    try {
      if (!c.memory.role || ['worker', 'upgrader', 'builder'].indexOf(c.memory.role) === -1) c.memory.role = 'worker';
      runWorker(c, room, objs, info);
    } catch (err) {
      if (strategy.logErrors !== false) console.log('ERR ' + c.name + ' ' + (err && err.message || err));
    }
  }

  writeTelemetry(room, info, objs);
  if (strategy.telemetryEvery && Game.time % strategy.telemetryEvery === 0) {
    console.log('TELE ' + JSON.stringify(Memory.stats));
  }
};
