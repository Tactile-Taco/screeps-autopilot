'use strict';
const { loadConfig } = require('./config');
const { runCollect } = require('./collect');
(async () => {
  const cfg = loadConfig();
  try {
    const { snapshotFile, result } = await runCollect(cfg, { verbose: process.argv.includes('--verbose') });
    console.log('snapshot:', snapshotFile);
    console.log('account:', result.account && result.account.account ? `${result.account.account.username} cpu=${result.account.account.cpu} credits=${result.account.account.credits}` : 'error');
    console.log('competition:', result.competition && !result.competition.error ? `tick=${result.competition.time} owned=${result.competition.mapStats && result.competition.mapStats.ownedCount} noviceFree=${result.competition.mapStats && result.competition.mapStats.noviceFreeCount}` : (result.competition && result.competition.error));
    console.log('blockers:', result.blockers.length);
    process.exit(0);
  } catch (e) { console.error('COLLECT FAILED:', e.stack || e); process.exit(1); }
})();
