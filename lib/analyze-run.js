'use strict';
const { loadConfig } = require('./config');
const { runAnalyze } = require('./analyze');
(async () => {
  const cfg = loadConfig();
  try {
    const { reportFile, mdFile, report } = await runAnalyze(cfg, { verbose: process.argv.includes('--verbose') });
    console.log('analysis report written:', reportFile);
    console.log('markdown:', mdFile);
    console.log('blockers:', report.blockers.length, 'simulations:', report.simulations.length, 'insights:', report.insights.length);
    process.exit(0);
  } catch (e) { console.error('ANALYZE FAILED:', e.stack || e); process.exit(1); }
})();
