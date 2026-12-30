'use strict';
// CLI: run one worker once. Usage: node lib/worker-run.js <name> [--verbose] [--json]
const { loadConfig } = require('./config');
const { runWorker } = require('./worker');
const { HANDLERS } = require('./workers/registry');
const { WORKERS } = require('./scheduler');

function parseArgs(argv) {
  const args = { name: null, verbose: false, json: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--verbose' || a === '-v') args.verbose = true;
    else if (a === '--json') args.json = true;
    else if (!a.startsWith('-') && !args.name) args.name = a;
  }
  return args;
}

(async () => {
  const args = parseArgs(process.argv);
  if (!args.name || !HANDLERS[args.name]) {
    console.error(`usage: worker-run.js <${WORKERS.join('|')}> [--verbose] [--json]`);
    process.exit(2);
  }
  const cfg = loadConfig();
  const handler = HANDLERS[args.name];
  try {
    const result = await runWorker(args.name, handler, { cfg, verbose: args.verbose });
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`worker ${args.name}: ${result.skipped ? 'SKIPPED ' + result.reason : result.ok ? 'OK' : 'FAILED ' + result.error} duration=${result.durationMs}ms alerts=${(result.alerts || []).length}`);
      if (result.reportFile) console.log('report:', result.reportFile);
    }
    process.exit(result.ok || result.skipped ? 0 : 1);
  } catch (e) {
    console.error(`WORKER ${args.name} CRASHED:`, e.stack || e);
    process.exit(1);
  }
})();
