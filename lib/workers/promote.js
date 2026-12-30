'use strict';
// Promotion worker: evaluates the best simulated bot against the active world bot
// and pushes only when the guard flags allow it and the score improved enough.
// Cadence: every 12 hours (decoupled from both research and live monitoring).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ScreepsClient } = require('../client');
const { loadState, saveState } = require('../experiment');
const { pushCandidate } = require('../promote');
const { readJson, writeJsonAtomic, appendJsonl } = require('../worker');

function botHash(cfg) {
  try {
    const h = crypto.createHash('sha256');
    for (const f of ['main.js', 'strategy.js']) {
      h.update(fs.readFileSync(path.join(cfg.root, 'screeps-autopilot', 'bot', 'base', f)));
    }
    return h.digest('hex').slice(0, 16);
  } catch (e) { return null; }
}

async function runPromote(ctx, opts = {}) {
  const { cfg, paths, log } = ctx;
  const state = loadState(cfg);
  const best = state.best || null;
  const currentHash = botHash(cfg);
  const alerts = [];
  const result = {
    allowed: !!(cfg.cycle && cfg.cycle.allowCodePush),
    branch: (cfg.cycle && cfg.cycle.candidateBranch) || 'screeps-autopilot-candidate',
    currentBotHash: currentHash,
    best: best ? { scenario: best.scenario, variant: best.variant, score: best.score, rcl: best.rcl, progress: best.progress, creeps: best.creepsAlive, errors: best.errors, recordedAt: best.recordedAt, botHash: best.botHash || null } : null,
    pushed: false,
    reason: null,
    liveVerification: null
  };

  // Observe the live world before/after a push for post-push verification.
  const client = new ScreepsClient(cfg, { verbose: opts.verbose });
  try {
    const branches = await client.get('/api/user/branches');
    const activeWorld = (branches.list || []).find((b) => b.activeWorld);
    const candidate = (branches.list || []).find((b) => b.branch === result.branch);
    result.liveVerification = {
      activeWorldBranch: activeWorld ? activeWorld.branch : null,
      candidateExists: !!candidate,
      candidateMainLength: candidate && candidate.modules && candidate.modules.main ? candidate.modules.main.length : null
    };
  } catch (e) { result.liveVerification = { error: e.message }; }

  if (!best || best.score === undefined) {
    result.reason = 'no experiment winner recorded';
  } else if (best.error) {
    result.reason = 'best experiment has an error';
  } else if (!result.allowed && !opts.pushCode) {
    result.reason = 'disabled by config (cycle.allowCodePush=false)';
  } else if (currentHash && best.botHash && currentHash === best.botHash) {
    result.reason = `bot hash unchanged (${currentHash}); nothing new to promote`;
  } else {
    const prev = best.previousScore;
    const minImprove = (cfg.cycle && cfg.cycle.minScoreImprovement) || 0;
    const improved = prev === null || prev === undefined || prev <= 0
      ? true
      : best.score >= prev * (1 + minImprove);
    result.improved = improved;
    result.previousScore = prev === undefined ? null : prev;
    if (!improved) {
      result.reason = `score ${best.score} did not improve ${minImprove * 100}% over ${prev}`;
    } else {
      try {
        const pushed = await pushCandidate(cfg, client, { branch: result.branch });
        result.pushed = true;
        result.reason = pushed ? `pushed ${result.branch} (${Object.keys(pushed.modules || {}).join(',')})` : 'push returned no result';
        state.pushedCandidates = (state.pushedCandidates || []).concat([{
          at: new Date().toISOString(), branch: result.branch, botHash: currentHash,
          best: { scenario: best.scenario, variant: best.variant, score: best.score },
          by: 'promote-worker'
        }]).slice(-50);
        saveState(cfg, state);
        alerts.push(`promote: pushed ${result.branch} from ${best.scenario}/${best.variant} score ${Number(best.score).toFixed(1)}`);
      } catch (e) {
        result.error = e.message;
        result.reason = 'push failed: ' + e.message;
        alerts.push('promote: push failed');
      }
    }
  }

  const summary = { ...result, alerts };
  const lines = [];
  lines.push('# Promotion worker');
  lines.push('');
  lines.push(`- Allowed by config: ${result.allowed}`);
  lines.push(`- Candidate branch: ${result.branch}`);
  lines.push(`- Current bot hash: ${currentHash || 'n/a'}`);
  if (best) lines.push(`- Best experiment: ${best.scenario}/${best.variant} score ${best.score !== undefined ? Number(best.score).toFixed(1) : 'n/a'} (RCL ${best.rcl}, progress ${best.progress}, creeps ${best.creepsAlive}, errors ${best.errors}) recorded ${best.recordedAt || '?'}`);
  lines.push(`- Pushed: ${result.pushed}`);
  lines.push(`- Reason: ${result.reason}`);
  if (result.liveVerification) lines.push(`- Live branches: ${JSON.stringify(result.liveVerification)}`);
  if (alerts.length) {
    lines.push('', '## Alerts');
    for (const a of alerts) lines.push(`- ${a}`);
  }
  const md = lines.join('\n') + '\n';
  log(`allowed=${result.allowed} pushed=${result.pushed} reason=${result.reason}`);
  return { summary, alerts, md, report: summary };
}

module.exports = { runPromote, botHash };
