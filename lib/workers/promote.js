'use strict';
// Promotion worker: evaluates the best simulated bot against the active world bot
// and deploys only when the guard flags allow it and the score improved enough.
// With cfg.github.enabled the deploy path is: apply winner variant -> commit/push
// bot/base to GitHub -> GitHub Actions workflow writes it to Screeps -> verify
// /api/user/code matches the repo files. Without GitHub it pushes to Screeps directly.
// Cadence: every 12 hours (decoupled from both research and live monitoring).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadState, saveState } = require('../experiment');
const { promoteWinner, applyWinnerVariant, winnerStrategy, serializeStrategy } = require('../promote');
const { ScreepsClient } = require('../client');
const github = require('../github');

function botHash(cfg) {
  try {
    const h = crypto.createHash('sha256');
    for (const f of ['main.js', 'strategy.js']) {
      h.update(fs.readFileSync(path.join(cfg.root, 'screeps-autopilot', 'bot', 'base', f)));
    }
    return h.digest('hex').slice(0, 16);
  } catch (e) { return null; }
}

function strategyHash(strategy) {
  return crypto.createHash('sha256').update(serializeStrategy(strategy)).digest('hex').slice(0, 16);
}

async function runPromote(ctx, opts = {}) {
  const { cfg, log } = ctx;
  const state = loadState(cfg);
  const best = state.best || null;
  const currentHash = botHash(cfg);
  const alerts = [];
  const gh = cfg.github && cfg.github.enabled !== false && cfg.github.enabled ? github.settings(cfg) : null;
  const result = {
    allowed: !!(cfg.cycle && cfg.cycle.allowCodePush),
    via: gh ? 'github' : 'api',
    branch: gh ? gh.syncBranch : ((cfg.cycle && cfg.cycle.candidateBranch) || 'screeps-autopilot-candidate'),
    repo: gh ? gh.repo : null,
    gitBranch: gh ? gh.branch : null,
    currentBotHash: currentHash,
    best: best ? {
      scenario: best.scenario, variant: best.variant, score: best.score, rcl: best.rcl,
      progress: best.progress, creeps: best.creepsAlive, errors: best.errors,
      recordedAt: best.recordedAt, botHash: best.botHash || null
    } : null,
    pushed: false,
    applied: null,
    reason: null,
    sync: null,
    workflow: null,
    fallback: null,
    commit: null,
    liveVerification: null
  };

  if (best && best.variant) {
    try {
      result.winnerStrategyHash = strategyHash(winnerStrategy(cfg, best.variant));
    } catch (e) {
      result.winnerStrategyHash = null;
      result.winnerError = e.message;
    }
  }

  // Observe the live world before/after a push for post-push verification.
  const client = new ScreepsClient(cfg, { verbose: opts.verbose });
  try {
    const branches = await client.get('/api/user/branches');
    const activeWorld = (branches.list || []).find((b) => b.activeWorld);
    const target = (branches.list || []).find((b) => b.branch === result.branch);
    let targetMainLength = null;
    let targetStrategyLength = null;
    if (target) {
      try {
        const code = await client.get(`/api/user/code?branch=${encodeURIComponent(result.branch)}`);
        const m = code.modules || {};
        targetMainLength = m.main ? m.main.length : null;
        targetStrategyLength = m.strategy ? m.strategy.length : null;
      } catch (e) { /* code read optional */ }
    }
    result.liveVerification = {
      activeWorldBranch: activeWorld ? activeWorld.branch : null,
      targetBranchExists: !!target,
      targetMainLength,
      targetStrategyLength
    };
  } catch (e) { result.liveVerification = { error: e.message }; }

  try {
    const outcome = await promoteWinner(cfg, state, {
      force: !!opts.pushCode,
      verbose: opts.verbose
    });
    result.pushed = !!outcome.pushed;
    result.applied = outcome.applied || null;
    result.sync = outcome.sync || null;
    result.workflow = outcome.workflow || null;
    result.fallback = outcome.fallback || null;
    result.commit = outcome.commit || null;
    result.reason = outcome.reason;
    result.improved = outcome.improved;
    result.previousScore = outcome.previousScore;
    result.branch = outcome.branch || result.branch;
    result.via = outcome.via || result.via;
    result.repo = outcome.repo || result.repo;
    result.gitBranch = outcome.gitBranch || result.gitBranch;

    const synced = !!(result.sync && result.sync.verified);
    if (result.pushed || synced) {
      const hashChanged = botHash(cfg) !== currentHash;
      if (result.applied && result.applied.changed) {
        // Record every applied/pushed change once; avoid duplicate entries on idempotent reruns.
        state.pushedCandidates = state.pushedCandidates || [];
        const last = state.pushedCandidates[state.pushedCandidates.length - 1];
        const sameAsLast = last && last.variant === (best && best.variant) && last.commit === result.commit && last.botHash === botHash(cfg);
        if (!sameAsLast) {
          state.pushedCandidates.push({
            at: new Date().toISOString(),
            branch: result.branch, via: result.via, repo: result.repo,
            commit: result.commit, botHash: botHash(cfg), previousBotHash: currentHash,
            variant: best ? best.variant : null,
            best: best ? { scenario: best.scenario, variant: best.variant, score: best.score } : null,
            by: 'promote-worker'
          });
          state.pushedCandidates = state.pushedCandidates.slice(-50);
          saveState(cfg, state);
        }
        alerts.push(`promote: ${result.reason}`);
      } else if (hashChanged || result.pushed) {
        alerts.push(`promote: ${result.reason}`);
      }
    } else if (result.allowed && !result.reason) {
      alerts.push('promote: sync not verified');
    }
  } catch (e) {
    result.error = e.message;
    result.reason = 'push failed: ' + e.message;
    alerts.push('promote: push failed - ' + e.message);
  }

  const summary = { ...result, alerts };
  const lines = [];
  lines.push('# Promotion worker');
  lines.push('');
  lines.push(`- Allowed by config: ${result.allowed}`);
  lines.push(`- Delivery: ${result.via}${result.repo ? ` (${result.repo}@${result.gitBranch} -> Screeps ${result.branch})` : ` (Screeps branch ${result.branch})`}`);
  lines.push(`- Current bot hash (before): ${currentHash || 'n/a'}`);
  lines.push(`- Current bot hash (after): ${botHash(cfg) || 'n/a'}`);
  if (result.winnerStrategyHash) lines.push(`- Winner strategy hash: ${result.winnerStrategyHash}`);
  if (best) lines.push(`- Best experiment: ${best.scenario}/${best.variant} score ${best.score !== undefined ? Number(best.score).toFixed(1) : 'n/a'} (RCL ${best.rcl}, progress ${best.progress}, creeps ${best.creepsAlive}, errors ${best.errors}) recorded ${best.recordedAt || '?'}`);
  lines.push(`- Applied variant: ${result.applied ? JSON.stringify(result.applied) : 'n/a'}`);
  lines.push(`- Pushed: ${result.pushed}`);
  lines.push(`- Reason: ${result.reason}`);
  if (result.commit) lines.push(`- Commit: ${result.commit}`);
  if (result.sync) lines.push(`- Screeps sync: ${JSON.stringify(result.sync)}`);
  if (result.workflow) lines.push(`- Workflow: ${result.workflow.url || JSON.stringify(result.workflow)} (${result.workflow.status || 'pending'}/${result.workflow.conclusion || 'n/a'})`);
  if (result.fallback) lines.push(`- Local fallback deploy: ${JSON.stringify(result.fallback)}`);
  if (result.liveVerification) lines.push(`- Live branches: ${JSON.stringify(result.liveVerification)}`);
  if (alerts.length) {
    lines.push('', '## Alerts');
    for (const a of alerts) lines.push(`- ${a}`);
  }
  const md = lines.join('\n') + '\n';
  log(`allowed=${result.allowed} pushed=${result.pushed} applied=${result.applied ? result.applied.changed : 'n/a'} reason=${result.reason}`);
  return { summary, alerts, md, report: summary };
}

module.exports = { runPromote, botHash, strategyHash, applyWinnerVariant };
