'use strict';
const fs = require('fs');
const path = require('path');
const { ScreepsClient } = require('./client');
const github = require('./github');

function baseDir(cfg) {
  return cfg.root + '/screeps-autopilot/bot/base';
}

function variantDir(cfg) {
  return cfg.root + '/screeps-autopilot/bot/variants';
}

function readBaseStrategy(cfg) {
  const file = path.join(baseDir(cfg), 'strategy.js');
  const resolved = require.resolve(file);
  delete require.cache[resolved];
  const strategy = require(file);
  delete require.cache[resolved];
  return strategy;
}

// A variant is a delta (overrides) applied on top of bot/base/strategy.js. Merging is
// idempotent: promoting the same winner again produces the same strategy object.
function winnerStrategy(cfg, variant) {
  const base = readBaseStrategy(cfg);
  if (!variant || variant === 'base') return base;
  const file = path.join(variantDir(cfg), `${variant}.json`);
  if (!fs.existsSync(file)) throw new Error(`winning variant file not found: bot/variants/${variant}.json`);
  const overrides = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { ...base, ...overrides };
}

function strategyMatches(cfg, desired) {
  const current = readBaseStrategy(cfg);
  return JSON.stringify(current) === JSON.stringify(desired);
}

function serializeStrategy(strategy) {
  return 'module.exports = ' + JSON.stringify(strategy, null, 2) + ';\n';
}

/**
 * Materialize the winning variant into bot/base/strategy.js. Returns changed=false when
 * bot/base already implements the winning strategy (idempotent).
 */
function applyWinnerVariant(cfg, variant) {
  if (!variant || variant === 'base') {
    return { changed: false, variant: variant || 'base', reason: 'winning variant is base' };
  }
  const desired = winnerStrategy(cfg, variant);
  if (strategyMatches(cfg, desired)) {
    return { changed: false, variant, reason: `bot/base already implements ${variant}` };
  }
  const file = path.join(baseDir(cfg), 'strategy.js');
  fs.writeFileSync(file, serializeStrategy(desired));
  return { changed: true, variant, reason: `applied bot/variants/${variant}.json to bot/base/strategy.js` };
}

// Local module map for pushing directly to Screeps when GitHub delivery is off.
// strategy.js is serialized as a module so Screeps executes the object literal.
function localModules(cfg) {
  const dir = baseDir(cfg);
  const modules = {};
  const strategy = readBaseStrategy(cfg);
  modules.strategy = 'module.exports = ' + JSON.stringify(strategy, null, 2) + ';';
  for (const fname of fs.readdirSync(dir)) {
    if (fname === 'strategy.js') continue;
    if (fname.endsWith('.js')) modules[fname.replace(/\.js$/, '')] = fs.readFileSync(path.join(dir, fname), 'utf8');
  }
  return modules;
}

async function pushCandidate(cfg, client, opts = {}) {
  const githubEnabled = !!(cfg.github && cfg.github.enabled !== false && cfg.github.enabled);
  if (githubEnabled) {
    return publishViaGithub(cfg, client, opts);
  }
  return pushDirect(cfg, client, opts);
}

async function pushDirect(cfg, client, opts = {}) {
  const branch = opts.branch || cfg.cycle.candidateBranch || 'screeps-autopilot-candidate';
  const modules = localModules(cfg);
  const branches = await client.get('/api/user/branches');
  const exists = (branches.list || []).some((b) => b.branch === branch);
  if (!exists) {
    await client.post('/api/user/clone-branch', { newName: branch, defaultModules: modules });
  } else {
    await client.post('/api/user/code', { branch, modules });
  }
  return { branch, pushed: true, via: 'api', modules: Object.keys(modules) };
}

// GitHub is the source of truth: commit bot/base, push to the default branch.
// The GitHub Actions workflow (.github/workflows/deploy-screeps.yml) then writes
// bot/base to the Screeps branch over the official API, which this function
// verifies by polling /api/user/code until the modules match the repo files.
async function publishViaGithub(cfg, client, opts = {}) {
  const settings = github.settings(cfg);
  const targetBranch = opts.syncBranch || settings.syncBranch || 'default';
  const publish = github.publishBot(cfg, {
    folder: opts.folder || settings.folder,
    branch: opts.gitBranch || settings.branch,
    message: opts.message
  });

  // Even with no new commit, make sure a deploy workflow runs for the current HEAD
  // when the repo and Screeps branch differ (e.g. after a repository reset).
  let dispatched = false;
  if (!publish.pushed) {
    const sync = await github.verifyScreepsSync(cfg, client, { branch: targetBranch, folder: settings.folder, timeoutMs: 4000 });
    if (sync.verified) {
      return {
        pushed: false, via: 'github', repo: settings.repo, gitBranch: settings.branch,
        branch: targetBranch, syncBranch: targetBranch, commit: publish.commit || null,
        reason: publish.reason || `Screeps branch ${targetBranch} already matches ${settings.folder}`,
        sync
      };
    }
    github.triggerDeploy(cfg, { branch: settings.branch });
    dispatched = true;
  }

  // Wait for the GitHub Actions run triggered by the push (or manual dispatch).
  let run = null;
  if (publish.pushed || dispatched) {
    run = await github.waitForDeploy(cfg, {
      commit: publish.pushed ? publish.commit : undefined,
      timeoutMs: opts.deployTimeoutMs || 90000
    });
    if (run && run.verified === false && run.conclusion && run.conclusion !== 'success') {
      // Terminal workflow failure: try the local fallback (same deploy script).
      const fallback = await githubFallback(cfg, opts, { branch: targetBranch, folder: settings.folder });
      const sync = fallback.ok
        ? await github.verifyScreepsSync(cfg, client, { branch: targetBranch, folder: settings.folder, timeoutMs: opts.syncTimeoutMs || 45000 })
        : { verified: false, reason: `workflow concluded ${run.conclusion}`, url: run.url };
      return {
        pushed: publish.pushed, via: 'github', repo: settings.repo, gitBranch: settings.branch,
        branch: targetBranch, syncBranch: targetBranch, commit: publish.commit || null,
        workflow: run, fallback, sync,
        modules: sync.verified ? sync.modules : null
      };
    }
  }

  // If the workflow did not complete (for example Actions runner degradation),
  // fall back to the same deploy script run locally against the committed files.
  let fallback = null;
  if (publish.pushed || dispatched) {
    const preSync = await github.verifyScreepsSync(cfg, client, {
      branch: targetBranch, folder: settings.folder, timeoutMs: 3000
    });
    if (preSync.verified) {
      return {
        pushed: publish.pushed, via: 'github', repo: settings.repo, gitBranch: settings.branch,
        branch: targetBranch, syncBranch: targetBranch, commit: publish.commit || null,
        workflow: run, sync: preSync,
        modules: preSync.verified ? preSync.modules : null
      };
    }
    fallback = await githubFallback(cfg, opts, { branch: targetBranch, folder: settings.folder });
  }

  const sync = await github.verifyScreepsSync(cfg, client, {
    branch: targetBranch, folder: settings.folder, timeoutMs: opts.syncTimeoutMs || 45000
  });
  return {
    pushed: publish.pushed, via: 'github', repo: settings.repo, gitBranch: settings.branch,
    branch: targetBranch, syncBranch: targetBranch, commit: publish.commit || null,
    workflow: run, fallback, sync,
    modules: sync.verified ? sync.modules : null
  };
}

async function githubFallback(cfg, opts, args) {
  if (cfg.github && cfg.github.localFallback === false) return { ok: false, skipped: true };
  try {
    return await github.deployLocally(cfg, { ...args, setActive: false });
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * Shared promotion flow: checks the guards, applies the winning variant, publishes
 * (GitHub when configured), and returns a structured result. Never called without an
 * explicit allowCodePush check by callers (or opts.force).
 */
async function promoteWinner(cfg, state, opts = {}) {
  const best = state.best || null;
  const result = {
    allowed: !!(cfg.cycle && cfg.cycle.allowCodePush),
    pushed: false, applied: null, reason: null, sync: null, workflow: null,
    commit: null, variant: best ? best.variant || null : null
  };
  if (!best || best.score === undefined) { result.reason = 'no experiment winner recorded'; return result; }
  if (best.error) { result.reason = 'best experiment has an error'; return result; }
  if (!result.allowed && !opts.force) { result.reason = 'disabled by config (cycle.allowCodePush=false)'; return result; }
  const prev = best.previousScore;
  const minImprove = (cfg.cycle && cfg.cycle.minScoreImprovement) || 0;
  const improved = prev === null || prev === undefined || prev <= 0
    ? true
    : best.score >= prev * (1 + minImprove);
  result.previousScore = prev === undefined ? null : prev;
  result.improved = improved;
  if (!improved) {
    result.reason = `score ${best.score} did not improve ${minImprove * 100}% over ${prev}`;
    return result;
  }
  const applied = applyWinnerVariant(cfg, best.variant);
  result.applied = applied;
  if (best.variant === 'base' && !applied.changed) {
    result.reason = 'winning variant is base; bot/base implements the winner already';
    return result;
  }
  const client = new ScreepsClient(cfg, { verbose: opts.verbose });
  const pushed = await pushCandidate(cfg, client, opts);
  result.pushed = !!(pushed && pushed.pushed);
  result.sync = pushed ? pushed.sync || null : null;
  result.workflow = pushed ? pushed.workflow || null : null;
  result.commit = pushed ? pushed.commit || null : null;
  result.branch = pushed ? pushed.branch : null;
  result.via = pushed ? pushed.via : null;
  result.repo = pushed ? pushed.repo : null;
  result.gitBranch = pushed ? pushed.gitBranch : null;
  if (pushed && pushed.via === 'github') {
    const commitShort = pushed.commit ? pushed.commit.slice(0, 7) : 'HEAD';
    const syncOk = pushed.sync && pushed.sync.verified;
    if (pushed.pushed) {
      result.reason = `pushed ${pushed.repo}@${pushed.gitBranch} ${commitShort} -> Screeps ${pushed.branch} (${syncOk ? 'verified' : 'sync unverified'})`;
    } else if (syncOk) {
      result.reason = `no git changes needed; Screeps ${pushed.branch} already matches bot/base`;
    } else {
      result.reason = `no git changes; ${pushed.sync ? pushed.sync.reason || 'Screeps sync unverified' : 'Screeps sync unverified'}`;
    }
  } else if (pushed) {
    result.reason = `pushed ${result.branch} (${Object.keys(pushed.modules || {}).join(',')})`;
  } else {
    result.reason = 'push returned no result';
  }
  return result;
}

async function maybePushCode(cfg, state, opts = {}) {
  if (!cfg.cycle.allowCodePush && !opts.force) return { pushed: false, reason: 'disabled by config (cycle.allowCodePush=false)' };
  const result = await promoteWinner(cfg, state, opts);
  return { ...result, branch: opts.branch || result.branch || (cfg.github && cfg.github.syncBranch) || cfg.cycle.candidateBranch };
}

module.exports = {
  pushCandidate, maybePushCode, promoteWinner, localModules, publishViaGithub, pushDirect,
  applyWinnerVariant, winnerStrategy, readBaseStrategy, serializeStrategy
};
