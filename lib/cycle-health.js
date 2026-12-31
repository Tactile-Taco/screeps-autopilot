'use strict';
// Weekly dev-cycle health audit: verifies the Screeps autopilot loop is running
// end-to-end and making concrete progress (live world, experiments, deployment).
// Read-only except for writing reports/cycle-health-latest.{json,md}.
const fs = require('fs');
const path = require('path');
const { loadConfig, resolve } = require('./config');
const { ScreepsClient } = require('./client');
const github = require('./github');
const { loadState } = require('./experiment');
const { latestSimSummaries, scoreSim, readJsonl } = require('./analyze');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

function hoursSince(iso, now = Date.now()) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return Math.round(((now - t) / 3600000) * 10) / 10;
}

function loadReport(cfg, name) {
  return readJson(path.join(resolve(cfg, cfg.paths.reports), 'workers', `${name}-latest.json`));
}

function loadWorkerHistory(cfg) {
  return readJsonl(path.join(resolve(cfg, cfg.paths.data), 'history', 'workers.jsonl'));
}

function latestScheduler(cfg) {
  const state = readJson(path.join(resolve(cfg, cfg.paths.state), 'scheduler.json'));
  const reports = path.join(resolve(cfg, cfg.paths.reports), 'workers', 'scheduler-latest.json');
  return { state, report: readJson(reports) };
}

function liveTrend(cfg, windowHours = 168) {
  const rows = readJsonl(path.join(resolve(cfg, cfg.paths.data), 'history', 'live.jsonl'));
  if (!rows.length) return null;
  const cutoff = Date.now() - windowHours * 3600000;
  const recent = rows.filter((r) => Date.parse(r.at) >= cutoff);
  const first = recent[0] || rows[0];
  const last = rows[rows.length - 1];
  const maxProgress = Math.max(...rows.map((r) => r.progress || 0));
  return {
    samples: rows.length,
    windowSamples: recent.length,
    first: { at: first.at, tick: first.tick, rcl: first.rcl, progress: first.progress, creeps: first.creeps, sites: first.sites },
    last: { at: last.at, tick: last.tick, rcl: last.rcl, progress: last.progress, creeps: last.creeps, sites: last.sites, tickRate: last.tickRate, alerts: last.alerts },
    delta: {
      ticks: (last.tick || 0) - (first.tick || 0),
      rcl: (last.rcl || 0) - (first.rcl || 0),
      progress: (last.progress || 0) - (first.progress || 0),
      creeps: (last.creeps || 0) - (first.creeps || 0),
      sites: (last.sites || 0) - (first.sites || 0)
    },
    maxProgress,
    maxProgressAt: (rows.find((r) => (r.progress || 0) === maxProgress) || {}).at || null
  };
}

function experimentSummary(cfg) {
  const state = loadState(cfg);
  const experiments = state.experiments || [];
  const latest = experiments[experiments.length - 1] || null;
  const best = state.best || null;
  const sims = latestSimSummaries(cfg, 5);
  const latestRun = sims[0] || null;
  const scores = experiments.map((e) => ({
    id: e.experimentId,
    at: e.createdAt,
    ticks: e.ticks,
    variants: e.variants,
    winner: e.winner ? { variant: e.winner.variant, score: e.winner.score, rcl: e.winner.rcl, progress: e.winner.progress, creeps: e.winner.creepsAlive } : null
  }));
  const firstScore = scores.length ? (scores[0].winner && scores[0].winner.score) : null;
  const bestScore = best ? best.score : null;
  return {
    count: experiments.length,
    latest: latest ? {
      id: latest.experimentId,
      at: latest.createdAt,
      ageHours: hoursSince(latest.createdAt),
      ticks: latest.ticks,
      variants: latest.variants,
      winner: latest.winner ? { variant: latest.winner.variant, score: latest.winner.score, rcl: latest.winner.rcl, progress: latest.winner.progress, creeps: latest.winner.creepsAlive, errors: latest.winner.errors } : null
    } : null,
    best: best ? {
      variant: best.variant, score: best.score, rcl: best.rcl, progress: best.progress,
      creeps: best.creepsAlive, recordedAt: best.recordedAt, botHash: best.botHash || null
    } : null,
    scores,
    scoreDelta: firstScore !== null && bestScore !== null ? bestScore - firstScore : null,
    latestRun: latestRun ? { name: latestRun.name, variant: latestRun.variant, ticks: latestRun.ticks, rcl: latestRun.rcl, progress: latestRun.controllerProgressTotal, creeps: latestRun.creepsAlive, errors: latestRun.errors, score: scoreSim(latestRun) } : null
  };
}

async function deliverySummary(cfg, client) {
  const s = github.settings(cfg);
  const out = { repo: s.repo, branch: s.branch, folder: s.folder, syncBranch: s.syncBranch };
  try { out.local = github.checkRepo(cfg); } catch (e) { out.local = { ok: false, error: e.message }; }
  try {
    const runs = github.ghJson(cfg, ['run', 'list', '--repo', s.repo, '--workflow', s.workflow, '--limit', '5', '--json', 'databaseId,status,conclusion,event,headSha,createdAt,url,displayTitle'], { timeoutMs: 30000 });
    out.recentRuns = Array.isArray(runs) ? runs : [];
    out.latestRun = out.recentRuns[0] || null;
    out.latestSuccess = out.recentRuns.find((r) => r.conclusion === 'success') || null;
    const commits = github.ghJson(cfg, ['api', `repos/${s.repo}/commits?sha=${s.branch}&per_page=5`, '--jq', '.[] | {sha: .sha, date: .commit.committer.date, message: .commit.message}'], { timeoutMs: 30000 });
    out.recentCommits = Array.isArray(commits) ? commits : [];
  } catch (e) { out.githubError = e.message; }
  try {
    out.screepsSync = await github.verifyScreepsSync(cfg, client, { timeoutMs: 5000 });
  } catch (e) { out.screepsSync = { verified: false, error: e.message }; }
  return out;
}

async function liveSummary(cfg, client) {
  const shard = cfg.shard;
  const gl = await client.get(`/api/game/time?shard=${shard}`);
  const tick = gl.time;
  const state = readJson(path.join(resolve(cfg, cfg.paths.state), 'workers', 'live.json'));
  const live = (state && state.live) || {};
  const room = live.primaryRoom || 'E51S43';
  const objs = await client.get(`/api/game/room-objects?shard=${shard}&room=${room}`);
  const list = objs.objects || [];
  const ctrl = list.find((o) => o.type === 'controller');
  const sites = list.filter((o) => o.type === 'constructionSite');
  const creeps = list.filter((o) => o.type === 'creep');
  const extensions = list.filter((o) => o.type === 'extension');
  const spawn = list.find((o) => o.type === 'spawn');
  return {
    tick, room,
    controller: ctrl ? { level: ctrl.level, progress: ctrl.progress, downgradeTime: ctrl.downgradeTime, ticksToDowngrade: ctrl.downgradeTime ? ctrl.downgradeTime - tick : null } : null,
    creeps: creeps.length,
    creepBodies: creeps.map((c) => ({ name: c.name, body: (c.body || []).map((b) => b.type), store: c.store })),
    extensions: extensions.length,
    sites: sites.length,
    siteProgress: sites.reduce((a, s) => a + (s.progress || 0), 0),
    siteTarget: sites.reduce((a, s) => a + (s.progressTotal || 0), 0),
    spawn: spawn ? { name: spawn.name, energy: spawn.energy, energyCapacity: spawn.energyCapacity, spawning: !!spawn.spawning } : null
  };
}

async function main() {
  const cfg = loadConfig();
  const now = new Date().toISOString();
  const report = { generatedAt: now, ok: true, checks: {}, metrics: {}, alerts: [] };
  const alerts = report.alerts;

  // 1. Worker/scheduler health from history.
  const history = loadWorkerHistory(cfg);
  const workers = {};
  for (const name of ['live', 'market', 'intel', 'research', 'promote']) {
    const runs = history.filter((r) => r.name === name);
    const ok = runs.filter((r) => r.ok);
    const last = runs[runs.length - 1] || null;
    const lastOk = ok[ok.length - 1] || null;
    const failures24h = runs.filter((r) => !r.ok && Date.now() - Date.parse(r.at) < 24 * 3600000).length;
    workers[name] = {
      runs: runs.length,
      failures: runs.length - ok.length,
      failures24h,
      lastAt: last ? last.at : null,
      lastOk: last ? !!last.ok : null,
      ageHours: last ? hoursSince(last.at) : null,
      okAgeHours: lastOk ? hoursSince(lastOk.at) : null
    };
  }
  report.metrics.workers = workers;
  const sched = latestScheduler(cfg);
  report.metrics.scheduler = {
    lastTickAt: sched.state && sched.state.lastTickAt,
    ageHours: sched.state ? hoursSince(sched.state.lastTickAt) : null,
    ticks: sched.state && sched.state.ticks
  };
  for (const [name, w] of Object.entries(workers)) {
    if (!w.runs) alerts.push(`worker ${name} has never run`);
    else if (!w.lastOk) alerts.push(`worker ${name} last run failed`);
  }
  if (!sched.state || hoursSince(sched.state.lastTickAt) > 0.5) alerts.push('scheduler tick is stale (>30 min)');

  // 2. Live world and progress trend.
  const client = new ScreepsClient(cfg, { retries: 0 });
  try {
    report.metrics.live = await liveSummary(cfg, client);
  } catch (e) {
    alerts.push('live world read failed: ' + e.message);
  }
  report.metrics.trend = liveTrend(cfg);
  if (report.metrics.live && report.metrics.live.controller) {
    const t = report.metrics.live.controller;
    if (t.ticksToDowngrade !== null && t.ticksToDowngrade < 500) {
      alerts.push(`controller downgrade imminent (${t.ticksToDowngrade} ticks)`);
    }
  }
  if (report.metrics.trend) {
    const tr = report.metrics.trend;
    const spanHours = tr.last && tr.first ? hoursSince(tr.first.at) : null;
    report.metrics.growth = {
      spanHours,
      rclDelta: tr.delta.rcl,
      progressDelta: tr.delta.progress,
      tickDelta: tr.delta.ticks,
      creepsDelta: tr.delta.creeps,
      sitesDelta: tr.delta.sites,
      rcl: tr.last.rcl,
      progress: tr.last.progress,
      stalled: tr.delta.progress <= 0 && tr.delta.rcl <= 0 && spanHours !== null && spanHours > 24
    };
    if (report.metrics.growth.stalled) {
      alerts.push(`live growth stalled: no RCL or progress change over ${spanHours}h`);
    }
  }

  // 3. Experiment / research state.
  report.metrics.experiments = experimentSummary(cfg);
  const exp = report.metrics.experiments;
  if (!exp.count) alerts.push('no experiments recorded');
  else if (exp.latest && exp.latest.ageHours !== null && exp.latest.ageHours > 12) {
    alerts.push(`research stale: last experiment ${exp.latest.ageHours}h ago`);
  }
  const r = loadReport(cfg, 'research');
  if (r && r.ok === false) alerts.push('research worker last run failed');

  // 4. Promotion and delivery.
  report.metrics.promote = loadReport(cfg, 'promote');
  report.metrics.delivery = await deliverySummary(cfg, client);
  const d = report.metrics.delivery;
  if (!d.screepsSync || !d.screepsSync.verified) alerts.push('Screeps default branch does not match repo bot/base');
  if (d.latestRun && d.latestRun.conclusion && d.latestRun.conclusion !== 'success') {
    alerts.push(`latest GitHub deploy workflow concluded ${d.latestRun.conclusion}`);
  }
  if (d.local && d.local.dirtyFiles && d.local.dirtyFiles.length) {
    alerts.push(`bot folder has uncommitted changes: ${d.local.dirtyFiles.join(', ')}`);
  }

  // 5. Concrete progress since last week: compare live trend plus score best.
  const p = loadReport(cfg, 'promote');
  report.metrics.progress = {
    liveRcl: report.metrics.live && report.metrics.live.controller ? report.metrics.live.controller.level : null,
    liveProgress: report.metrics.live && report.metrics.live.controller ? report.metrics.live.controller.progress : null,
    rclDeltaWindow: report.metrics.trend ? report.metrics.trend.delta.rcl : null,
    progressDeltaWindow: report.metrics.trend ? report.metrics.trend.delta.progress : null,
    bestSimScore: exp.best ? exp.best.score : null,
    bestSimVariant: exp.best ? exp.best.variant : null,
    scoreDelta: exp.scoreDelta,
    lastPromoteReason: p ? p.reason || p.summary && p.summary.reason : null,
    lastPromoteAt: p ? p.generatedAt : null
  };
  report.ok = alerts.length === 0;

  // 6. Verdict lines for a human.
  const lines = [];
  lines.push('# Weekly Screeps dev-cycle health');
  lines.push('');
  lines.push(`- Generated: ${now}`);
  lines.push(`- Overall: ${report.ok ? 'OK' : 'ATTENTION NEEDED'}`);
  lines.push('');
  lines.push('## Concrete progress');
  const g = report.metrics.growth || {};
  lines.push(`- Live: RCL ${report.metrics.progress.liveRcl}, progress ${report.metrics.progress.liveProgress}, creeps ${report.metrics.live ? report.metrics.live.creeps : '?'}, sites ${report.metrics.live ? report.metrics.live.sites : '?'}`);
  lines.push(`- Window (${g.spanHours !== undefined ? g.spanHours : '?'}h): RCL delta ${g.rclDelta}, progress delta ${g.progressDelta}, ticks ${g.tickDelta}`);
  lines.push(`- Best simulation: ${exp.best ? `${exp.best.variant} score ${exp.best.score} RCL ${exp.best.rcl} progress ${exp.best.progress}` : 'none'} (${exp.best ? exp.best.recordedAt : 'n/a'})`);
  lines.push(`- Score improvement over recorded experiments: ${exp.scoreDelta}`);
  lines.push(`- Last experiment: ${exp.latest ? `${exp.latest.id} ticks ${exp.latest.ticks} variants ${exp.latest.variants.join(',')} winner ${exp.latest.winner ? exp.latest.winner.variant : 'none'}` : 'none'}`);
  lines.push(`- Deployment: Screeps sync ${d.screepsSync && d.screepsSync.verified ? 'verified' : 'NOT verified'}; latest Actions run ${d.latestRun ? `${d.latestRun.status}/${d.latestRun.conclusion}` : 'n/a'}`);
  lines.push('');
  lines.push('## Worker cadence');
  for (const [name, w] of Object.entries(workers)) {
    lines.push(`- ${name}: ${w.runs} runs, ${w.failures} failures (24h ${w.failures24h}), last ${w.ageHours !== null ? w.ageHours + 'h ago' : 'never'} ${w.lastOk === false ? 'FAILED' : 'ok'}`);
  }
  lines.push('');
  lines.push('## Alerts');
  if (!alerts.length) lines.push('- none');
  else for (const a of alerts) lines.push('- ' + a);
  report.markdown = lines.join('\n') + '\n';

  const reportsDir = resolve(cfg, cfg.paths.reports);
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.writeFileSync(path.join(reportsDir, 'cycle-health-latest.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(reportsDir, 'cycle-health-latest.md'), report.markdown);
  // Keep a lightweight weekly snapshot so later runs can show week-over-week deltas.
  const historyFile = path.join(reportsDir, 'cycle-health-history.jsonl');
  const snapshot = {
    at: now,
    ok: report.ok,
    liveRcl: report.metrics.progress.liveRcl,
    liveProgress: report.metrics.progress.liveProgress,
    bestSimScore: report.metrics.progress.bestSimScore,
    bestSimVariant: report.metrics.progress.bestSimVariant,
    experiments: report.metrics.experiments.count,
    alerts: alerts.length
  };
  try {
    const prior = fs.existsSync(historyFile)
      ? fs.readFileSync(historyFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const weekAgo = prior.filter((p) => Date.now() - Date.parse(p.at) >= 7 * 24 * 3600000).pop();
    if (weekAgo) {
      snapshot.weekAgo = weekAgo;
      snapshot.weekOverWeek = {
        rclDelta: (snapshot.liveRcl || 0) - (weekAgo.liveRcl || 0),
        progressDelta: (snapshot.liveProgress || 0) - (weekAgo.liveProgress || 0),
        scoreDelta: (snapshot.bestSimScore || 0) - (weekAgo.bestSimScore || 0),
        experimentsDelta: snapshot.experiments - (weekAgo.experiments || 0)
      };
    }
  } catch (e) { /* history is best-effort */ }
  fs.appendFileSync(historyFile, JSON.stringify(snapshot) + '\n');
  console.log(report.markdown);
  process.exit(report.ok ? 0 : 2);
}

main().catch((e) => {
  console.error('cycle health failed: ' + (e.message || e));
  process.exit(1);
});
