'use strict';
const fs = require('fs');
const { loadConfig } = require('./config');
const { ensureLiveSpawn } = require('./live');

(async () => {
  const cfg = loadConfig();
  const snapshotPath = cfg.root + '/screeps-autopilot/data/snapshots/latest.json';
  let snapshot = null;
  try { snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')); } catch (e) { snapshot = null; }
  const selectOnly = process.argv.includes('--select-only');
  const respawn = process.argv.includes('--respawn');
  try {
    const res = await ensureLiveSpawn(cfg, snapshot, { selectOnly, respawn, verbose: process.argv.includes('--verbose') });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  } catch (e) {
    console.error('LIVE SPAWN FAILED:', e.message || e);
    process.exit(1);
  }
})();
