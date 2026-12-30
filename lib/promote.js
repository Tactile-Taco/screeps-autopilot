'use strict';
const fs = require('fs');
const { loadConfig } = require('./config');
const { ScreepsClient } = require('./client');

async function pushCandidate(cfg, client, opts = {}) {
  const branch = opts.branch || cfg.cycle.candidateBranch || 'screeps-autopilot-candidate';
  const baseDir = cfg.root + '/screeps-autopilot/bot/base';
  const modules = {};
  const strategy = require(baseDir + '/strategy.js');
  modules.strategy = 'module.exports = ' + JSON.stringify(strategy, null, 2) + ';';
  for (const fname of fs.readdirSync(baseDir)) {
    if (fname === 'strategy.js') continue;
    if (fname.endsWith('.js')) modules[fname.replace(/\.js$/, '')] = fs.readFileSync(baseDir + '/' + fname, 'utf8');
  }
  const branches = await client.get('/api/user/branches');
  const exists = (branches.list || []).some((b) => b.branch === branch);
  if (!exists) {
    await client.post('/api/user/clone-branch', { newName: branch, defaultModules: modules });
  } else {
    await client.post('/api/user/code', { branch, modules });
  }
  return { branch, pushed: true, modules: Object.keys(modules) };
}

async function maybePushCode(cfg, state, opts = {}) {
  if (!cfg.cycle.allowCodePush) return { pushed: false, reason: 'disabled by config (cycle.allowCodePush=false)' };
  if (!state.best || state.best.score === undefined) return { pushed: false, reason: 'no experiment winner recorded' };
  const client = new ScreepsClient(cfg, opts);
  const res = await pushCandidate(cfg, client, opts);
  const prev = (state.best && state.best.previousScore) || 0;
  const improved = state.best.score >= prev * (1 + (cfg.cycle.minScoreImprovement || 0));
  return { ...res, branch: opts.branch || cfg.cycle.candidateBranch, improved };
}

module.exports = { pushCandidate, maybePushCode };
