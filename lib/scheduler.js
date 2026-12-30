'use strict';
// Independent-cadence worker scheduler.
// The scheduler itself is a tiny, cheap loop: every poll it loads config, checks each
// worker's last run time against its own interval and launches due workers in the
// background (non-blocking, one process per worker, safe against overlap via locks).
// It is not tied to the spawn-room call or to any single worker's cadence.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { loadConfig, resolve } = require('./config');
const { ensureDir, readJson, writeJsonAtomic, writeTextAtomic, appendJsonl } = require('./worker');

const WORKERS = ['live', 'market', 'intel', 'research', 'promote'];

function workerConfigs(cfg) {
  const defs = (cfg.workers && cfg.workers.registry) || {};
  return WORKERS.map((name) => ({
    name,
    ...(defs[name] || { intervalSeconds: 900, timeoutMs: 600000 })
  }));
}

function workerStatePath(cfg, name) {
  return path.join(resolve(cfg, cfg.paths.state), 'workers', `${name}.json`);
}

function workerLockPath(cfg, name) {
  return path.join(resolve(cfg, cfg.paths.state), 'locks', `${name}.lock`);
}

function isDue(cfg, def, nowMs) {
  const st = readJson(workerStatePath(cfg, def.name), null);
  if (!st) return { due: true, reason: 'never run' };
  // Lock file written by the worker itself is the source of truth for "running":
  // PIDs are not comparable across the scheduler service and tool-shell namespaces.
  const lockFile = workerLockPath(cfg, def.name);
  const lock = readJson(lockFile, null);
  if (lock) {
    const ageMs = nowMs - (lock.startedAt || 0);
    const staleMs = (def.timeoutMs || 600000) * 2;
    if (ageMs > staleMs) {
      try { fs.unlinkSync(lockFile); } catch (e) { /* raced */ }
      return { due: true, reason: `stale lock cleared (${Math.round(ageMs / 1000)}s old)` };
    }
    return { due: false, reason: 'running', holderPid: lock.pid, lockAgeSec: Math.round(ageMs / 1000) };
  }
  if (st.running) {
    // State says running but no lock is held: the worker died without cleaning up
    // (e.g. the launching shell was reaped). Treat as due immediately.
    return { due: true, reason: 'stale running state (no lock held)' };
  }
  const ref = Date.parse(st.lastFinishedAt || st.lastRunAt || 0) || 0;
  const elapsedSec = (nowMs - ref) / 1000;
  const interval = def.intervalSeconds || 900;
  if (elapsedSec >= interval) return { due: true, reason: `due (${Math.round(elapsedSec)}s >= ${interval}s)` };
  return { due: false, reason: `not due (${Math.round(elapsedSec)}s < ${interval}s)`, nextInSec: Math.round(interval - elapsedSec) };
}

function launchWorker(cfg, name, opts = {}) {
  const root = cfg.root;
  const nodeBin = process.env.SCREEPS_NODE_BIN || path.join(root, 'screeps-autopilot', 'runtime', 'node22', 'bin', 'node');
  const runner = path.join(root, 'screeps-autopilot', 'bin', 'worker.sh');
  const args = [name];
  if (opts.force) args.push('--force');
  if (opts.verbose) args.push('--verbose');
  const logFile = path.join(resolve(cfg, cfg.paths.reports), 'workers', 'scheduler.log');
  ensureDir(path.dirname(logFile));
  const out = fs.openSync(logFile, 'a');
  const child = spawn(runner, args, {
    detached: true,
    stdio: ['ignore', out, out],
    env: {
      ...process.env,
      SCREEPS_NODE_BIN: nodeBin,
      HOME: process.env.HOME || path.join(root, '.tmp', 'simhome')
    }
  });
  child.unref();
  try { fs.closeSync(out); } catch (e) { /* ignore */ }
  return { name, pid: child.pid, args };
}

function schedulerStatePath(cfg) {
  return path.join(resolve(cfg, cfg.paths.state), 'scheduler.json');
}

function runSchedulerTick(cfg, opts = {}) {
  const nowMs = Date.now();
  const dirs = {
    state: resolve(cfg, cfg.paths.state),
    reports: resolve(cfg, cfg.paths.reports),
    data: resolve(cfg, cfg.paths.data)
  };
  ensureDir(path.join(dirs.state, 'locks'));
  ensureDir(path.join(dirs.state, 'workers'));
  ensureDir(path.join(dirs.reports, 'workers'));

  const prev = readJson(schedulerStatePath(cfg), { ticks: 0, launches: [] });
  const defs = workerConfigs(cfg);
  const report = { at: new Date(nowMs).toISOString(), tick: (prev.ticks || 0) + 1, pid: process.pid, workers: {}, launched: [] };

  for (const def of defs) {
    try {
      if (opts.force && (!opts.only || opts.only === def.name)) {
        report.launched.push(launchWorker(cfg, def.name, { force: true, verbose: opts.verbose }));
        report.workers[def.name] = { due: true, reason: 'forced' };
        continue;
      }
      if (opts.only && opts.only !== def.name) {
        report.workers[def.name] = { due: false, reason: 'not selected' };
        continue;
      }
      const due = isDue(cfg, def, nowMs);
      report.workers[def.name] = { ...due, intervalSeconds: def.intervalSeconds };
      if (due.due) {
        report.launched.push(launchWorker(cfg, def.name, { verbose: opts.verbose }));
      }
    } catch (e) {
      report.workers[def.name] = { due: false, error: e.message };
    }
  }

  const state = {
    lastTickAt: report.at,
    ticks: report.tick,
    pid: process.pid,
    workers: report.workers,
    lastLaunched: report.launched,
    launches: (prev.launches || []).concat(report.launched.map((l) => ({ at: report.at, name: l.name, pid: l.pid }))).slice(-100)
  };
  writeJsonAtomic(schedulerStatePath(cfg), state);

  const lines = [];
  lines.push('# Scheduler tick');
  lines.push('');
  lines.push(`- At: ${report.at} (tick #${report.tick})`);
  for (const def of defs) {
    const w = report.workers[def.name];
    const launched = report.launched.some((l) => l.name === def.name);
    lines.push(`- ${def.name} (every ${def.intervalSeconds}s): ${w.due ? 'LAUNCHED' : 'idle'} — ${w.reason || w.error || ''}${w.nextInSec !== undefined ? `, next in ${w.nextInSec}s` : ''}${launched ? ` pid ${(report.launched.find((l) => l.name === def.name) || {}).pid}` : ''}`);
  }
  const md = lines.join('\n') + '\n';
  writeTextAtomic(path.join(dirs.reports, 'workers', 'scheduler-latest.md'), md);
  writeJsonAtomic(path.join(dirs.reports, 'workers', 'scheduler-latest.json'), report);
  appendJsonl(path.join(dirs.data, 'history', 'scheduler.jsonl'), { at: report.at, tick: report.tick, launched: report.launched.map((l) => l.name), status: report.workers });
  return { report, md };
}

function schedulerStatus(cfg) {
  const state = readJson(schedulerStatePath(cfg), { ticks: 0 });
  const defs = workerConfigs(cfg);
  const nowMs = Date.now();
  const workers = {};
  for (const def of defs) {
    const st = readJson(workerStatePath(cfg, def.name), null);
    const due = isDue(cfg, def, nowMs);
    const lock = readJson(workerLockPath(cfg, def.name), null);
    workers[def.name] = {
      intervalSeconds: def.intervalSeconds,
      lastRunAt: st && st.lastRunAt || null,
      lastFinishedAt: st && st.lastFinishedAt || null,
      ok: st ? (lock ? null : st.ok) : null,
      consecutiveFailures: st ? st.consecutiveFailures : 0,
      durationMs: st && st.durationMs,
      running: !!lock,
      alerts: st && st.alerts || [],
      summary: st && st.summary || null,
      due
    };
  }
  return { scheduler: { lastTickAt: state.lastTickAt || null, ticks: state.ticks || 0 }, workers };
}

module.exports = { WORKERS, workerConfigs, isDue, launchWorker, runSchedulerTick, schedulerStatus, schedulerStatePath, workerStatePath };
