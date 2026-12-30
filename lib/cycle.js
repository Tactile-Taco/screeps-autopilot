'use strict';
const fs = require('fs');
const path = require('path');
const { loadConfig, resolve } = require('./config');
const { runCollect } = require('./collect');
const { runAnalyze, scoreSim } = require('./analyze');
const { runExperiments, loadState, saveState } = require('./experiment');
const { maybePushCode } = require('./promote');
const { generateCandidates, writeCandidateVariants } = require('./improve');
const { ensureLiveSpawn } = require('./live');

function parseArgs(argv) {
  const args = { dryRun: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--no-sim') args.noSim = true;
    else if (a === '--ticks') args.ticks = Number(argv[++i]);
    else if (a === '--variants') args.variants = argv[++i].split(',').filter(Boolean);
    else if (a === '--scenarios') args.scenarios = argv[++i].split(',').filter(Boolean);
    else if (a === '--push-code') args.pushCode = true;
    else if (a === '--verbose') args.verbose = true;
  }
  return args;
}

async function runCycle(cfg, args) {
  const startedAt = new Date().toISOString();
  const stateDir = resolve(cfg, cfg.paths.state);
  fs.mkdirSync(stateDir, { recursive: true });
  const lockFile = path.join(stateDir, 'cycle.lock');
  let lockFd = null;
  try {
    lockFd = fs.openSync(lockFile, 'wx');
    fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, startedAt }));
  } catch (e) {
    const lock = fs.existsSync(lockFile) ? JSON.parse(fs.readFileSync(lockFile, 'utf8')) : {};
    let alive = false;
    if (lock.pid) { try { process.kill(lock.pid, 0); alive = true; } catch (err) { alive = false; } }
    if (alive) throw new Error(`another cycle may be running (${lock.pid} since ${lock.startedAt || '?'})`);
    fs.unlinkSync(lockFile);
    lockFd = fs.openSync(lockFile, 'wx');
    fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, startedAt }));
  }
  const cycle = { startedAt, dryRun: args.dryRun, steps: {}, errors: [] };
  try {
    // 1. Collect
    const collected = await runCollect(cfg, { verbose: args.verbose });
    cycle.steps.collect = { ok: true, snapshot: collected.snapshotFile, blockers: collected.result.blockers };
    // 2. Analyze
    const analyzed = await runAnalyze(cfg, { verbose: args.verbose });
    cycle.steps.analyze = { ok: true, report: analyzed.reportFile, md: analyzed.mdFile, insights: analyzed.report.insights };
    // 3. Optional hypothesis generation for future variants.
    let generated = null;
    if (cfg.experiment && cfg.experiment.generateVariants) {
      try {
        const gen = await generateCandidates(cfg, { noCli: args.noCli || !cfg.experiment.useAgentCli });
        generated = { candidates: gen.candidates.map((c) => c.name + ':' + c.source), written: await writeCandidateVariants(cfg, gen.candidates) };
      } catch (e) { generated = { error: e.message }; }
    }
    cycle.steps.improvement = generated;
    // 3b. Live world spawn (guarded, once; commits account to a room).
    let live = null;
    if (cfg.cycle && cfg.cycle.allowLiveSpawn) {
      try {
        const snap = JSON.parse(fs.readFileSync(path.join(resolve(cfg, cfg.paths.data), 'snapshots', 'latest.json'), 'utf8'));
        live = await ensureLiveSpawn(cfg, snap, { verbose: args.verbose });
      } catch (e) { live = { placed: false, error: e.message || String(e) }; }
    } else live = { placed: false, reason: 'disabled by config (cycle.allowLiveSpawn=false)' };
    cycle.steps.live = live;
    // 4. Experiments (unless dry-run or --no-sim)
    if (!args.dryRun && !args.noSim) {
      const exp = await runExperiments(cfg, {
        ticks: args.ticks || cfg.simulation.smokeTicks,
        variants: args.variants || cfg.simulation.variantPool.slice(0, cfg.simulation.maxVariantsPerCycle),
        scenarios: args.scenarios || [cfg.simulation.scenarios[0]]
      });
      cycle.steps.experiments = { ok: true, experimentId: exp.manifest.experimentId, results: exp.manifest.results, winner: exp.manifest.winner };
    } else cycle.steps.experiments = { ok: true, skipped: true };
    // 5. Promotion (guarded)
    const state = loadState(cfg);
    let promotion = { pushed: false, reason: 'skipped' };
    if (args.pushCode || cfg.cycle.allowCodePush) {
      try { promotion = await maybePushCode(cfg, state, { verbose: args.verbose, force: args.pushCode }); }
      catch (e) { promotion = { pushed: false, error: e.message }; }
    } else promotion = { pushed: false, reason: 'disabled by config (cycle.allowCodePush=false)' };
    cycle.steps.promotion = promotion;
    state.lastCycleAt = new Date().toISOString();
    state.history = (state.history || []).concat([{ at: state.lastCycleAt, blockers: collected.result.blockers.length, winner: state.best || null, promotion }]).slice(-200);
    saveState(cfg, state);

    // 6. Cycle report
    cycle.finishedAt = new Date().toISOString();
    const reportsDir = resolve(cfg, cfg.paths.reports);
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.writeFileSync(path.join(reportsDir, 'cycle-latest.json'), JSON.stringify(cycle, null, 2));
    const lines = [];
    lines.push('# Screeps Autopilot Cycle Report');
    lines.push('');
    lines.push(`Started: ${cycle.startedAt}`);
    lines.push(`Finished: ${cycle.finishedAt}`);
    lines.push(`Mode: ${args.dryRun ? 'dry-run' : 'full'}`);
    lines.push('');
    lines.push('## Collected');
    lines.push(`- snapshot: ${cycle.steps.collect.snapshot}`);
    lines.push(`- blockers: ${cycle.steps.collect.blockers.length}`);
    for (const b of cycle.steps.collect.blockers) lines.push(`  - ${b}`);
    lines.push('');
    lines.push('## Analysis');
    lines.push(`- report: ${cycle.steps.analyze.report}`);
    for (const i of cycle.steps.analyze.insights) lines.push(`- ${i}`);
    lines.push('');
    if (cycle.steps.improvement) lines.push('## Candidate generation\n- ' + JSON.stringify(cycle.steps.improvement));
    lines.push('## Live world');
    lines.push('- ' + JSON.stringify(cycle.steps.live));
    lines.push('');
    lines.push('## Experiments');
    if (cycle.steps.experiments.skipped) lines.push('- skipped');
    else {
      lines.push(`- experiment: ${cycle.steps.experiments.experimentId}`);
      for (const r of cycle.steps.experiments.results) {
        lines.push(`- ${r.scenario}/${r.variant}: score ${r.score !== undefined ? r.score.toFixed(1) : 'n/a'} rcl ${r.rcl} progress ${r.progress} creeps ${r.creepsAlive} errors ${r.errors}${r.error ? ' error=' + r.error : ''}`);
      }
      const w = cycle.steps.experiments.winner;
      if (w) lines.push(`- winner: ${w.scenario}/${w.variant} (score ${w.score.toFixed(1)})`);
    }
    lines.push('');
    lines.push('## Promotion');
    lines.push('- ' + JSON.stringify(cycle.steps.promotion));
    const md = lines.join('\n') + '\n';
    fs.writeFileSync(path.join(reportsDir, 'cycle-latest.md'), md);
    return { cycle, md };
  } finally {
    try { if (lockFd !== null) fs.closeSync(lockFd); } catch (e) { /* ignore */ }
    try { if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile); } catch (e) { /* ignore */ }
  }
}

module.exports = { runCycle, parseArgs };
