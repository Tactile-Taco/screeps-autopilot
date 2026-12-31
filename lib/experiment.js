'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { loadConfig, resolve } = require('./config');
const { scoreSim } = require('./analyze');

function runSimProcess(cfg, opts) {
  return new Promise((resolveResult, reject) => {
    const nodeBin = process.env.SCREEPS_NODE_BIN || path.join(cfg.root, 'screeps-autopilot', 'runtime', 'node22', 'bin', 'node');
    const script = path.join(cfg.root, 'screeps-autopilot', 'lib', 'sim-run.js');
    const args = [script, '--scenario', opts.scenario, '--variant', opts.variant, '--ticks', String(opts.ticks), '--runId', opts.runId];
    if (opts.wallClockTimeoutMs) args.push('--timeoutMs', String(opts.wallClockTimeoutMs));
    const child = spawn(nodeBin, args, {
      cwd: path.join(cfg.root, 'screeps-autopilot'),
      env: { ...process.env, HOME: process.env.HOME || path.join(cfg.root, '.tmp', 'simhome'), SCREEPS_NODE_BIN: nodeBin },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* ignore */ } }, (opts.wallClockTimeoutMs || cfg.simulation.wallClockTimeoutMs || 480000) + 30000);
    child.on('error', (err) => { clearTimeout(killTimer); reject(err); });
    child.on('close', (code, signal) => {
      clearTimeout(killTimer);
      const summaryFile = path.join(cfg.root, 'screeps-autopilot', 'sim', 'runs', opts.runId, 'summary.json');
      if (fs.existsSync(summaryFile)) {
        try {
          const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
          const workDir = path.dirname(summaryFile);
          resolveResult({ summary, workDir });
          return;
        } catch (e) { /* fall through to reject */ }
      }
      reject(new Error(`simulation process failed (code=${code}${signal ? ', signal=' + signal : ''}): ${(stderr || stdout).trim().split('\n').slice(-5).join(' | ').slice(0, 1000)}`));
    });
  });
}

function loadState(cfg) {
  const file = path.join(resolve(cfg, cfg.paths.state), 'autopilot-state.json');
  if (!fs.existsSync(file)) {
    return { version: 1, experiments: [], best: {}, lastCycleAt: null, pushedCandidates: [], history: [] };
  }
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { version: 1, experiments: [], best: {}, lastCycleAt: null, pushedCandidates: [], history: [] }; }
}

function saveState(cfg, state) {
  const dir = resolve(cfg, cfg.paths.state);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'autopilot-state.json'), JSON.stringify(state, null, 2));
}

async function runExperiments(cfg, opts = {}) {
  const variants = (opts.variants || cfg.simulation.variantPool || ['base']).slice(0, cfg.simulation.maxVariantsPerCycle);
  const scenarios = opts.scenarios || cfg.simulation.scenarios || ['E51S43'];
  const ticks = opts.ticks || cfg.simulation.defaultTicks || 900;
  const expRoot = path.join(resolve(cfg, cfg.paths.data), 'experiments');
  const expId = opts.experimentId || `exp-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const expDir = path.join(expRoot, expId);
  fs.mkdirSync(expDir, { recursive: true });
  const results = [];
  for (const scenario of scenarios) {
    for (const variant of variants) {
      const runId = `${expId}-${scenario}-${variant}`;
      try {
        const { summary, workDir } = await runSimProcess(cfg, {
          scenario, variant, ticks, runId,
          wallClockTimeoutMs: opts.wallClockTimeoutMs || cfg.simulation.wallClockTimeoutMs
        });
        const scored = { scenario, variant, runId, workDir, ticks, completedTicks: summary.completedTicks, rcl: summary.rcl, progress: summary.controllerProgressTotal, creepsAlive: summary.creepsAlive, spawnsCount: summary.spawnsCount, errors: summary.errors.length, cpuBucketFinal: summary.cpuBucketFinal, wallClockMs: summary.wallClockMs, score: scoreSim(summary) };
        results.push(scored);
      } catch (e) {
        results.push({ scenario, variant, runId, error: e.message || String(e), score: -100000 });
      }
    }
  }
  results.sort((a, b) => b.score - a.score);
  let botHash = null;
  try {
    const crypto = require('crypto');
    const h = crypto.createHash('sha256');
    for (const f of ['main.js', 'strategy.js']) {
      h.update(fs.readFileSync(path.join(cfg.root, 'screeps-autopilot', 'bot', 'base', f)));
    }
    botHash = h.digest('hex').slice(0, 16);
  } catch (e) { botHash = null; }
  const manifest = { experimentId: expId, createdAt: new Date().toISOString(), botHash, scenarios, variants, ticks, results, winner: results[0] || null };
  fs.writeFileSync(path.join(expDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const state = loadState(cfg);
  state.experiments.push(manifest);
  if (results[0] && results[0].score > -100000) {
    const prev = state.best && state.best.score !== undefined ? state.best.score : -Infinity;
    if (prev === -Infinity || results[0].score > prev) {
      state.best = { ...results[0], botHash, recordedAt: new Date().toISOString(), previousScore: prev === -Infinity ? null : prev };
    }
  }
  saveState(cfg, state);
  return { manifest, expDir, state };
}

module.exports = { runExperiments, loadState, saveState };
