'use strict';
const fs = require('fs');
const path = require('path');
const { loadConfig, resolve } = require('./config');
const { ScreepsClient } = require('./client');

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch (e) { return null; }
  }).filter(Boolean);
}

function trend(series, key) {
  if (!series.length) return null;
  const first = series[0][key], last = series[series.length - 1][key];
  if (first === undefined || last === undefined) return null;
  return { first, last, delta: last - first, points: series.length };
}

function latestSimSummaries(cfg, limit = 12) {
  const runsDir = path.join(cfg.root, 'screeps-autopilot', 'sim', 'runs');
  if (!fs.existsSync(runsDir)) return [];
  const entries = [];
  for (const name of fs.readdirSync(runsDir)) {
    const f = path.join(runsDir, name, 'summary.json');
    if (!fs.existsSync(f)) continue;
    try {
      const s = JSON.parse(fs.readFileSync(f, 'utf8'));
      entries.push({
        file: f, ranAt: fs.statSync(f).mtime.toISOString(), name,
        scenario: s.scenario, variant: s.variant, ticks: s.ticks, completedTicks: s.completedTicks,
        rcl: s.rcl, controllerProgressTotal: s.controllerProgressTotal, creepsAlive: s.creepsAlive,
        spawnsCount: s.spawnsCount, errors: (s.errors || []).length, cpuBucketFinal: s.cpuBucketFinal,
        wallClockMs: s.wallClockMs, structures: s.structures || {}
      });
    } catch (e) { /* skip broken */ }
  }
  entries.sort((a, b) => (a.ranAt < b.ranAt ? 1 : -1));
  return entries.slice(0, limit);
}

function scoreSim(s) {
  // Growth-first score: controller progress and RCL dominate, creeps are support.
  if (!s) return 0;
  const completedRatio = Math.min(1, (s.completedTicks || 0) / Math.max(1, s.ticks || 1));
  const progress = s.controllerProgressTotal || 0;
  const rcl = s.rcl || 0;
  const creeps = s.creepsAlive || 0;
  const extensions = (s.structures && s.structures.extension) || 0;
  const sites = s.sites || 0;
  const errPenalty = (s.errors ? (Array.isArray(s.errors) ? s.errors.length : s.errors) : 0) * 1000;
  return completedRatio * 100 + progress * 0.2 + Math.max(0, rcl - 1) * 150 + extensions * 10 + creeps * 5 + sites * 2 - errPenalty;
}

async function analyzeCompetition(cfg, client, snapshot) {
  // Analyze current top players' visible room statistics where available.
  const comp = snapshot.competition || {};
  const out = { topPlayers: [], notes: [] };
  const topRooms = comp.topRooms || [];
  for (const entry of topRooms) {
    if (!entry.shards) continue;
    const rooms = entry.shards[cfg.shard] || [];
    out.topPlayers.push({ user: entry.user, username: entry.username, roomsInShard: rooms.slice(0, 10) });
    for (const room of rooms.slice(0, 2)) {
      try {
        const objs = await client.get(`/api/game/room-objects?shard=${cfg.shard}&room=${room}`);
        const objects = objs.objects || [];
        const counts = {};
        const controllers = [];
        const sources = [];
        for (const o of objects) {
          counts[o.type] = (counts[o.type] || 0) + 1;
          if (o.type === 'controller') controllers.push({ level: o.level, progress: o.progress, progressTotal: o.progressTotal });
          if (o.type === 'source') sources.push({ energy: o.energy, energyCapacity: o.energyCapacity });
        }
        out.topPlayers.push({ user: entry.user, username: entry.username, room, counts, controllers, sources });
        break; // sample one room per top player to bound API usage
      } catch (e) { out.notes.push(`${room}: ${e.message}`); }
    }
  }
  if (comp.leaderboards && comp.leaderboards.world && comp.leaderboards.world.list) {
    const list = comp.leaderboards.world.list;
    out.notes.push(`World leaderboard season ${comp.season}: ${list.length} sampled entries; top=${list[0] && list[0].score}.`);
  }
  if (comp.mapStats) out.notes.push(`Scanned ${comp.mapStats.scannedRooms} rooms: ${comp.mapStats.ownedCount} owned, ${comp.mapStats.noviceFreeCount} free novice.`);
  return out;
}

async function runAnalyze(cfg, opts = {}) {
  const dataDir = resolve(cfg, cfg.paths.data);
  const historyDir = path.join(dataDir, 'history');
  const snapDir = path.join(dataDir, 'snapshots');
  const snapshot = JSON.parse(fs.readFileSync(path.join(snapDir, 'latest.json'), 'utf8'));
  const client = new ScreepsClient(cfg, opts);
  const accountHist = readJsonl(path.join(historyDir, 'account.jsonl'));
  const compHist = readJsonl(path.join(historyDir, 'competition.jsonl'));
  const stateHist = readJsonl(path.join(historyDir, 'gamestate.jsonl'));

  const report = {
    generatedAt: new Date().toISOString(),
    account: snapshot.account && snapshot.account.account || null,
    branches: snapshot.account && snapshot.account.branches || [],
    blockers: snapshot.blockers || [],
    competition: snapshot.competition && !snapshot.competition.error ? {
      shard: snapshot.competition.shard, season: snapshot.competition.season, time: snapshot.competition.time,
      leaderboardTop: ((snapshot.competition.leaderboards.world || {}).list || []).slice(0, 5),
      mapStats: snapshot.competition.mapStats ? {
        scannedRooms: snapshot.competition.mapStats.scannedRooms,
        ownedCount: snapshot.competition.mapStats.ownedCount,
        noviceFreeCount: snapshot.competition.mapStats.noviceFreeCount,
        noviceFree: snapshot.competition.mapStats.noviceFree.slice(0, 20)
      } : null,
      marketSummary: snapshot.competition.market
    } : { error: snapshot.competition && snapshot.competition.error },
    ownState: snapshot.gameState && !snapshot.gameState.error ? {
      shard: snapshot.gameState.shard,
      rooms: snapshot.gameState.rooms,
      issues: snapshot.gameState.issues
    } : { error: snapshot.gameState && snapshot.gameState.error },
    trends: {
      account: { points: accountHist.length, cpu: trend(accountHist, 'cpu'), credits: trend(accountHist, 'credits') },
      competition: { points: compHist.length, ownedCount: trend(compHist, 'ownedCount'), topScore: compHist.length ? { first: compHist[0].topScores && compHist[0].topScores[0], last: compHist[compHist.length - 1].topScores && compHist[compHist.length - 1].topScores[0] } : null },
      gamestate: { points: stateHist.length }
    },
    simulations: latestSimSummaries(cfg, 12),
    strategyAnalysis: null
  };
  report.strategyAnalysis = await analyzeCompetition(cfg, client, snapshot);
  const stateFile = path.join(resolve(cfg, cfg.paths.state), 'autopilot-state.json');
  if (fs.existsSync(stateFile)) {
    try {
      const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      report.autopilotState = { lastCycleAt: st.lastCycleAt, experiments: (st.experiments || []).length, best: st.best || null, promotionHistory: (st.history || []).slice(-5) };
    } catch (e) { /* ignore */ }
  }
  const sims = report.simulations;
  report.insights = [];
  if (sims.length) {
    const best = sims.reduce((a, b) => (scoreSim(a) >= scoreSim(b) ? a : b));
    report.insights.push(`Best recorded simulation: ${best.scenario}/${best.variant} RCL ${best.rcl}, progress ${best.controllerProgressTotal}, creeps ${best.creepsAlive}, errors ${best.errors}.`);
  } else {
    report.insights.push('No completed simulations on record yet.');
  }
  if (report.competition.leaderboardTop && report.competition.leaderboardTop.length) {
    const top = report.competition.leaderboardTop[0];
    report.insights.push(`Top world player ${top.user} has score ${top.score} in season ${report.competition.season}.`);
  }
  const reportsDir = resolve(cfg, cfg.paths.reports);
  fs.mkdirSync(reportsDir, { recursive: true });
  const reportFile = path.join(reportsDir, 'analysis-latest.json');
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  const md = renderAnalysisMarkdown(report);
  const mdFile = path.join(reportsDir, 'analysis-latest.md');
  fs.writeFileSync(mdFile, md);
  return { report, reportFile, mdFile, md };
}

function renderAnalysisMarkdown(report) {
  const lines = [];
  lines.push('# Screeps Pipeline Analysis');
  lines.push('');
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push('');
  lines.push('## Account');
  if (report.account) {
    lines.push(`- User: ${report.account.username} (${report.account.userId})`);
    lines.push(`- CPU: ${report.account.cpu}, credits: ${report.account.credits}, resources: ${JSON.stringify(report.account.resources)}`);
    lines.push(`- World status: ${report.account.worldStatus || 'unknown'}`);
    lines.push(`- Branches: ${report.branches.map((b) => b.branch + (b.activeWorld ? '*' : '')).join(', ')}`);
  } else {
    lines.push('- unavailable');
  }
  lines.push('');
  lines.push('## Blockers');
  if (!report.blockers.length) lines.push('- none detected in this snapshot');
  else for (const b of report.blockers) lines.push(`- ${b}`);
  lines.push('');
  lines.push('## Competition');
  if (report.competition.error) lines.push(`- error: ${report.competition.error}`);
  else {
    lines.push(`- Shard ${report.competition.shard}, season ${report.competition.season}, tick ${report.competition.time}`);
    for (const t of report.competition.leaderboardTop || []) lines.push(`- top: ${(t.user || '')} score=${t.score} rank=${t.rank || '?'}`);
    if (report.competition.mapStats) {
      lines.push(`- rooms scanned: ${report.competition.mapStats.scannedRooms}, owned: ${report.competition.mapStats.ownedCount}, free novice: ${report.competition.mapStats.noviceFreeCount}`);
      lines.push(`- free novice sample: ${(report.competition.mapStats.noviceFree || []).join(', ')}`);
    }
  }
  lines.push('');
  lines.push('## Own state');
  if (report.ownState.error) lines.push(`- error: ${report.ownState.error}`);
  else {
    const rooms = report.ownState.rooms || {};
    const keys = Object.keys(rooms);
    if (!keys.length) lines.push('- no owned rooms');
    for (const k of keys) {
      const r = rooms[k];
      lines.push(`- ${k}: RCL ${r.controller ? r.controller.level : '?'}, spawns ${r.spawns.length}, creeps ${r.creepCount}, counts ${JSON.stringify(r.counts)}`);
    }
    if (report.ownState.issues && report.ownState.issues.length) lines.push(`- issues: ${report.ownState.issues.join('; ')}`);
  }
  lines.push('');
  lines.push('## Simulations');
  if (!report.simulations.length) lines.push('- none recorded');
  for (const s of report.simulations) {
    lines.push(`- ${s.name}: ${s.scenario}/${s.variant} ${s.completedTicks}/${s.ticks} ticks, RCL ${s.rcl}, progress ${s.controllerProgressTotal}, creeps ${s.creepsAlive}, snapshots ${s.spawnsCount}, errors ${s.errors}, bucket ${s.cpuBucketFinal}, wall ${Math.round((s.wallClockMs || 0) / 1000)}s, score ${scoreSim(s).toFixed(1)}`);
  }
  lines.push('');
  lines.push('## Strategy analysis');
  for (const p of report.strategyAnalysis.topPlayers) {
    if (p.counts) lines.push(`- ${p.username || p.user} ${p.room}: ${JSON.stringify(p.counts)} controllers=${JSON.stringify(p.controllers || [])}`);
    else lines.push(`- ${p.username || p.user}: rooms ${JSON.stringify(p.roomsInShard || [])}`);
  }
  for (const n of report.strategyAnalysis.notes) lines.push(`- ${n}`);
  lines.push('');
  lines.push('## Insights');
  for (const i of report.insights) lines.push(`- ${i}`);
  lines.push('');
  if (report.autopilotState) {
    lines.push('## Pipeline state');
    lines.push(`- last cycle: ${report.autopilotState.lastCycleAt || 'never'}`);
    lines.push(`- experiments recorded: ${report.autopilotState.experiments}`);
    if (report.autopilotState.best) lines.push(`- best: ${report.autopilotState.best.scenario}/${report.autopilotState.best.variant} score ${Number(report.autopilotState.best.score).toFixed(1)}`);
  }
  lines.push('');
  lines.push('## Trends');
  lines.push(`- account history points: ${report.trends.account.points}`);
  lines.push(`- competition history points: ${report.trends.competition.points}`);
  lines.push(`- gamestate history points: ${report.trends.gamestate.points}`);
  return lines.join('\n') + '\n';
}

module.exports = { runAnalyze, renderAnalysisMarkdown, scoreSim, latestSimSummaries, readJsonl };
