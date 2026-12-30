'use strict';
// Shared framework for independent autopilot workers.
// Each worker is a short-lived, idempotent process with its own lock and state file.
// The scheduler (lib/scheduler.js) launches workers on independent cadences.
const fs = require('fs');
const path = require('path');
const { loadConfig, resolve } = require('./config');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function writeTextAtomic(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function appendJsonl(file, obj) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

function workerPaths(cfg, name) {
  const stateDir = resolve(cfg, cfg.paths.state);
  const reportsDir = resolve(cfg, cfg.paths.reports);
  const dataDir = resolve(cfg, cfg.paths.data);
  return {
    stateDir,
    reportsDir,
    dataDir,
    lockFile: path.join(stateDir, 'locks', `${name}.lock`),
    stateFile: path.join(stateDir, 'workers', `${name}.json`),
    reportFile: path.join(reportsDir, 'workers', `${name}-latest.json`),
    mdFile: path.join(reportsDir, 'workers', `${name}-latest.md`),
    logFile: path.join(reportsDir, 'workers', `${name}.log`),
    historyFile: path.join(dataDir, 'history', 'workers.jsonl'),
    dataHistoryFile: path.join(dataDir, 'history', `${name}.jsonl`)
  };
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function acquireLock(lockFile, name, staleMs) {
  ensureDir(path.dirname(lockFile));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, name, startedAt: Date.now() }));
      fs.closeSync(fd);
      return { acquired: true };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const lock = readJson(lockFile, {});
      const alive = pidAlive(lock.pid);
      const tooOld = staleMs && lock.startedAt && Date.now() - lock.startedAt > staleMs;
      if (!alive || tooOld) {
        try { fs.unlinkSync(lockFile); } catch (e2) { /* raced */ }
        continue;
      }
      return { acquired: false, holder: lock };
    }
  }
  return { acquired: false, holder: readJson(lockFile, {}) };
}

function releaseLock(lockFile) {
  try {
    const lock = readJson(lockFile, {});
    if (lock.pid === process.pid) fs.unlinkSync(lockFile);
  } catch (e) { /* ignore */ }
}

function compactSummary(summary) {
  if (!summary || typeof summary !== 'object') return summary === undefined ? null : summary;
  try {
    const text = JSON.stringify(summary);
    if (text.length <= 2000) return summary;
    return { truncated: true, preview: text.slice(0, 1800) };
  } catch (e) { return { unserializable: true }; }
}

/**
 * Run a worker handler with lock, timing, state, reports and history.
 * handler(ctx, opts) -> { summary, alerts?, md?, report? }
 */
async function runWorker(name, handler, opts = {}) {
  const cfg = opts.cfg || loadConfig();
  const p = workerPaths(cfg, name);
  const wcfg = ((cfg.workers || {})[name]) || {};
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();

  const lock = acquireLock(p.lockFile, name, (wcfg.timeoutMs || 600000) * 2);
  if (!lock.acquired) {
    return { skipped: true, name, reason: `already running (pid ${lock.holder && lock.holder.pid})` };
  }

  const prev = readJson(p.stateFile, { runCount: 0, consecutiveFailures: 0 });
  const reserved = new Set(['name', 'pid', 'running', 'startedAt', 'lastRunAt', 'lastFinishedAt', 'lastOkAt', 'ok', 'error', 'durationMs', 'summary', 'alerts', 'runCount', 'consecutiveFailures', 'intervalSeconds', 'logTail', 'finishedAt', 'nextRunAt']);
  const carried = {};
  for (const [k, v] of Object.entries(prev || {})) {
    if (!reserved.has(k)) carried[k] = v;
  }
  const record = {
    ...carried,
    name,
    pid: process.pid,
    running: true,
    startedAt,
    lastRunAt: startedAt,
    lastFinishedAt: prev.lastFinishedAt || null,
    lastOkAt: prev.lastOkAt || null,
    ok: false,
    error: null,
    durationMs: null,
    summary: prev.summary || null,
    alerts: [],
    runCount: (prev.runCount || 0) + 1,
    consecutiveFailures: prev.running ? (prev.consecutiveFailures || 0) + 1 : (prev.consecutiveFailures || 0),
    intervalSeconds: opts.intervalSeconds || wcfg.intervalSeconds || prev.intervalSeconds || null
  };
  writeJsonAtomic(p.stateFile, record);

  const logs = [];
  const log = (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    logs.push(line);
    if (logs.length > 200) logs.shift();
    console.log(line);
  };

  const ctx = {
    cfg,
    name,
    paths: p,
    log,
    alerts: record.alerts,
    startedAt,
    startedMs
  };

  let result = null;
  let md = null;
  try {
    result = (await handler(ctx, opts)) || {};
    record.summary = compactSummary(result.summary);
    if (Array.isArray(result.alerts) && result.alerts !== record.alerts) record.alerts.push(...result.alerts);
    if (result.statePatch && typeof result.statePatch === 'object') {
      for (const [k, v] of Object.entries(result.statePatch)) {
        if (!reserved.has(k)) record[k] = v;
      }
    }
    record.ok = true;
    record.lastOkAt = new Date().toISOString();
    record.consecutiveFailures = 0;
    md = result.md || null;
    const reportPayload = {
      generatedAt: new Date().toISOString(),
      name,
      ok: true,
      error: null,
      durationMs: null,
      alerts: record.alerts,
      summary: record.summary,
      ...(result.report || {})
    };
    writeJsonAtomic(p.reportFile, reportPayload);
  } catch (e) {
    record.ok = false;
    record.error = String((e && e.message) || e);
    record.consecutiveFailures = (prev.consecutiveFailures || 0) + 1;
    record.summary = { failed: true };
    log('ERROR ' + record.error + ((opts.verbose && e && e.stack) ? '\n' + e.stack : ''));
    const failedPayload = {
      generatedAt: new Date().toISOString(),
      name,
      ok: false,
      error: record.error,
      alerts: record.alerts,
      summary: { failed: true }
    };
    writeJsonAtomic(p.reportFile, failedPayload);
    md = `# Worker ${name} failed\n\n- At: ${new Date().toISOString()}\n- Error: ${record.error}\n- Consecutive failures: ${record.consecutiveFailures}\n`;
  } finally {
    releaseLock(p.lockFile);
  }

  const finishedMs = Date.now();
  record.running = false;
  record.finishedAt = new Date(finishedMs).toISOString();
  record.lastFinishedAt = record.finishedAt;
  record.durationMs = finishedMs - startedMs;
  if (record.intervalSeconds) {
    record.nextRunAt = new Date(finishedMs + record.intervalSeconds * 1000).toISOString();
  }
  record.logTail = logs.slice(-20);
  const reportPath = p.reportFile;
  const mdPath = md ? p.mdFile : null;
  // Patch duration in the JSON report (written before finish timestamp was known).
  try {
    const existing = readJson(p.reportFile, {});
    existing.finishedAt = record.finishedAt;
    existing.durationMs = record.durationMs;
    writeJsonAtomic(p.reportFile, existing);
  } catch (e) { /* ignore */ }
  writeJsonAtomic(p.stateFile, record);
  if (md) writeTextAtomic(p.mdFile, md);

  appendJsonl(p.historyFile, {
    at: startedAt,
    name,
    ok: record.ok,
    error: record.error,
    durationMs: record.durationMs,
    alerts: record.alerts.length,
    summary: compactSummary(record.summary)
  });

  return { ...record, reportFile: reportPath, mdFile: mdPath, logs };
}

module.exports = {
  ensureDir,
  readJson,
  writeJsonAtomic,
  writeTextAtomic,
  appendJsonl,
  workerPaths,
  pidAlive,
  acquireLock,
  releaseLock,
  runWorker
};
