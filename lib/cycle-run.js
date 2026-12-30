'use strict';
const { loadConfig } = require('./config');
const { runCycle, parseArgs } = require('./cycle');
(async () => {
  const cfg = loadConfig();
  const args = parseArgs(process.argv);
  try {
    const { cycle, md } = await runCycle(cfg, args);
    console.log(md);
    process.exit(0);
  } catch (e) { console.error('CYCLE FAILED:', e.stack || e); process.exit(1); }
})();
