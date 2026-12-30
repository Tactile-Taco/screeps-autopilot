'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');

function loadConfig() {
  const file = path.join(ROOT, 'screeps-autopilot/config/config.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.root = ROOT;
  // Allow environment overrides for one-off runs.
  if (process.env.SCREEPS_AUTOPILOT_ALLOW_CODE_PUSH === '1') cfg.cycle.allowCodePush = true;
  if (process.env.SCREEPS_AUTOPILOT_ALLOW_LIVE_SPAWN === '1') cfg.cycle.allowLiveSpawn = true;
  return cfg;
}

function resolve(cfg, rel) {
  return path.isAbsolute(rel) ? rel : path.join(cfg.root, rel);
}

module.exports = { ROOT, loadConfig, resolve };
