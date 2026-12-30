'use strict';
// Research worker: runs bot strategy experiments in the local official Screeps engine.
// Cadence: every 6 hours (independent of the live monitor and market workers).
// Writes data/experiments/<id>/manifest.json, sim/runs/<id>/ and updates
// state/autopilot-state.json (best/experiments). Never touches the live account.
const fs = require('fs');
const path = require('path');
const { runExperiments } = require('../experiment');

function parseList(v) {
  if (!v) return null;
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

async function runResearch(ctx, opts = {}) {
  const { cfg, log } = ctx;
  const sim = cfg.simulation || {};
  const variants = opts.variants || parseList(process.env.SCREEPS_RESEARCH_VARIANTS) || (sim.variantPool || ['base']).slice(0, sim.maxVariantsPerCycle || 3);
  const scenarios = opts.scenarios || parseList(process.env.SCREEPS_RESEARCH_SCENARIOS) || [ (sim.scenarios && sim.scenarios[0]) || 'E51S43' ];
  const ticks = opts.ticks || Number(process.env.SCREEPS_RESEARCH_TICKS) || sim.smokeTicks || 300;

  log(`starting experiments variants=${variants.join(',')} scenario=${scenarios.join(',')} ticks=${ticks}`);
  const { manifest, expDir, state } = await runExperiments(cfg, { variants, scenarios, ticks });

  const results = manifest.results || [];
  const winner = manifest.winner;
  const failed = results.filter((r) => r.error);
  const alerts = [];
  if (failed.length) alerts.push(`research: ${failed.length} experiment run(s) failed`);
  if (!winner || winner.score <= -100000) alerts.push('research: no successful experiment winner');
  if (winner && winner.error) alerts.push(`research: winner errored (${winner.error})`);

  const summary = {
    experimentId: manifest.experimentId,
    botHash: manifest.botHash,
    scenarios,
    variants,
    ticks,
    expDir,
    results: results.map((r) => ({
      scenario: r.scenario, variant: r.variant, score: r.score, rcl: r.rcl,
      progress: r.progress, creeps: r.creepsAlive, errors: r.errors,
      completedTicks: r.completedTicks, ticks: r.ticks, wallClockMs: r.wallClockMs,
      error: r.error || null
    })),
    winner: winner ? { scenario: winner.scenario, variant: winner.variant, score: winner.score, rcl: winner.rcl, progress: winner.progress, creeps: winner.creepsAlive, errors: winner.errors } : null,
    bestOverall: state && state.best ? { scenario: state.best.scenario, variant: state.best.variant, score: state.best.score, recordedAt: state.best.recordedAt } : null,
    alerts
  };

  const lines = [];
  lines.push('# Research worker');
  lines.push('');
  lines.push(`- Experiment: ${manifest.experimentId} (bot ${manifest.botHash || '?'})`);
  lines.push(`- Scenarios: ${scenarios.join(', ')}; variants: ${variants.join(', ')}; ticks: ${ticks}`);
  lines.push(`- Directory: ${expDir}`);
  lines.push('');
  lines.push('## Results');
  for (const r of results) {
    lines.push(`- ${r.scenario}/${r.variant}: score ${r.score !== undefined ? Number(r.score).toFixed(1) : 'n/a'} rcl ${r.rcl} progress ${r.progress} creeps ${r.creepsAlive} errors ${r.errors}${r.error ? ' error=' + r.error : ''}${r.wallClockMs ? ` (${Math.round(r.wallClockMs / 1000)}s)` : ''}`);
  }
  if (winner) lines.push('', `Winner: ${winner.scenario}/${winner.variant} (score ${Number(winner.score).toFixed(1)})`);
  if (state && state.best) lines.push('', `Best on record: ${state.best.scenario}/${state.best.variant} score ${Number(state.best.score).toFixed(1)} (${state.best.recordedAt || '?'})`);
  if (alerts.length) {
    lines.push('', '## Alerts');
    for (const a of alerts) lines.push(`- ${a}`);
  }
  const md = lines.join('\n') + '\n';
  log(`finished winner=${winner ? winner.scenario + '/' + winner.variant + ' score=' + Number(winner.score).toFixed(1) : 'none'}`);
  return { summary, alerts, md, report: summary };
}

module.exports = { runResearch };
