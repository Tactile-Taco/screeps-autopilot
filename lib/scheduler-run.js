'use strict';
// CLI: one scheduler tick, or print status.
// Usage: node lib/scheduler-run.js [--tick] [--once] [--status] [--force] [--only <worker>] [--verbose]
const { loadConfig } = require('./config');
const { runSchedulerTick, schedulerStatus } = require('./scheduler');

function parseArgs(argv) {
  const args = { tick: false, once: false, status: false, force: false, only: null, verbose: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tick' || a === '--once') args.tick = true;
    else if (a === '--status') args.status = true;
    else if (a === '--force') args.force = true;
    else if (a === '--only') args.only = argv[++i];
    else if (a === '--verbose') args.verbose = true;
    else if (a === '--json') args.json = true;
  }
  return args;
}

function renderStatus(status) {
  const lines = [];
  lines.push('Screeps autopilot workers');
  lines.push(`scheduler: last tick ${status.scheduler.lastTickAt || 'never'} (ticks: ${status.scheduler.ticks})`);
  for (const [name, w] of Object.entries(status.workers)) {
    const interval = w.intervalSeconds;
    const fmt = (s) => `${s}s`;
    const last = w.lastRunAt ? `${w.lastRunAt} (${w.ok ? 'ok' : 'failed'})` : 'never';
    const next = w.due && w.due.due ? 'DUE NOW' : (w.due && w.due.nextInSec !== undefined ? `in ${fmt(w.due.nextInSec)}` : (w.due && w.due.reason) || '?');
    lines.push(`- ${name.padEnd(8)} every ${String(interval).padStart(5)}s | last ${last} | next ${next} | failures ${w.consecutiveFailures || 0}${w.running ? ' | RUNNING' : ''}${w.alerts && w.alerts.length ? ` | alerts ${w.alerts.length}` : ''}`);
    if (w.alerts && w.alerts.length) for (const a of w.alerts.slice(0, 3)) lines.push(`    ! ${a}`);
  }
  return lines.join('\n') + '\n';
}

(async () => {
  const cfg = loadConfig();
  const args = parseArgs(process.argv);
  try {
    if (args.status && !args.tick) {
      const status = schedulerStatus(cfg);
      if (args.json) console.log(JSON.stringify(status, null, 2));
      else process.stdout.write(renderStatus(status));
      process.exit(0);
    }
    if (args.tick) {
      const { report, md } = runSchedulerTick(cfg, { force: args.force, only: args.only, verbose: args.verbose });
      if (args.json) console.log(JSON.stringify(report, null, 2));
      else process.stdout.write(md);
      process.exit(0);
    }
    console.error('usage: scheduler-run.js --tick [--force] [--only <worker>] | --status [--json]');
    process.exit(2);
  } catch (e) {
    console.error('SCHEDULER FAILED:', e.stack || e);
    process.exit(1);
  }
})();
