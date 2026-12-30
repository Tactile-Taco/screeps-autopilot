'use strict';
const { loadConfig } = require('./config');
const { runSim } = require('./sim');

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--scenario') args.scenario = argv[++i];
    else if (a === '--variant') args.variant = argv[++i];
    else if (a === '--ticks') args.ticks = Number(argv[++i]);
    else if (a === '--cpu') args.cpu = Number(argv[++i]);
    else if (a === '--cpuAvailable') args.cpuAvailable = Number(argv[++i]);
    else if (a === '--runId') args.runId = argv[++i];
    else if (a === '--timeoutMs') args.timeoutMs = Number(argv[++i]);
    else if (a === '--json') args.json = true;
  }
  return args;
}

(async () => {
  const cfg = loadConfig();
  const args = parseArgs(process.argv);
  if (!args.scenario) {
    console.error('usage: sim-run.js --scenario E51S43 [--variant base] [--ticks 120] [--cpu 20] [--cpuAvailable 0] [--runId id]');
    process.exit(2);
  }
  try {
    const { summary, workDir } = await runSim(cfg, {
      scenario: args.scenario, variant: args.variant || 'base', ticks: args.ticks || cfg.simulation.smokeTicks,
      cpu: args.cpu, cpuAvailable: args.cpuAvailable, runId: args.runId,
      wallClockTimeoutMs: args.timeoutMs || cfg.simulation.wallClockTimeoutMs
    });
    if (args.json) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log(`run ${summary.runId}: scenario=${summary.scenario} variant=${summary.variant} ticks=${summary.completedTicks}/${summary.ticks} rcl=${summary.rcl} progress=${summary.controllerProgressTotal} creeps=${summary.creepsAlive} spawns=${summary.spawnsCount} cpuBucket=${summary.cpuBucketFinal} errors=${summary.errors.length} wallMs=${summary.wallClockMs}`);
      if (summary.errors.length) console.log('errors:', summary.errors.slice(0, 3));
      console.log('workDir:', workDir);
    }
    process.exit(0);
  } catch (err) {
    console.error('SIM FAILED:', err.message || err);
    process.exit(1);
  }
})();
