'use strict';
// GitHub-backed code delivery: the autopilot commits and pushes bot/base to this
// repository; the GitHub Actions workflow (.github/workflows/deploy-screeps.yml)
// runs scripts/deploy-screeps.js, which writes bot/base to the configured Screeps
// branch over the official /api/user/code API. Git credentials come from the
// local `gh` credential helper (resolved via gitHome()).
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function settings(cfg) {
  const g = cfg.github || {};
  return {
    enabled: g.enabled !== false,
    repo: g.repo || 'Tactile-Taco/screeps-autopilot',
    branch: g.branch || 'main',
    folder: g.folder || 'bot/base',
    syncBranch: g.syncBranch || 'default',
    workflow: g.workflow || 'deploy-screeps.yml'
  };
}

function repoDir(cfg) {
  return path.join(cfg.root, 'screeps-autopilot');
}

// Resolve a HOME that has the user's ~/.config/gh and git config. Worker
// processes run with HOME=.tmp/simhome in some contexts, so fall back to the
// passwd home for the current uid rather than losing git credentials.
function gitHome() {
  const candidates = [process.env.HOME];
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (uid !== null) {
      const line = fs.readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l && l.split(':')[2] === String(uid));
      if (line) candidates.push(line.split(':')[5]);
    }
  } catch (e) { /* ignore */ }
  for (const home of candidates) {
    if (home && (fs.existsSync(path.join(home, '.config', 'gh', 'hosts.yml')) || fs.existsSync(path.join(home, '.gitconfig')))) return home;
  }
  return process.env.HOME || candidates[candidates.length - 1] || '';
}

function git(cfg, args, opts = {}) {
  const res = spawnSync('git', args, {
    cwd: opts.cwd || repoDir(cfg),
    env: { ...process.env, HOME: gitHome() },
    encoding: 'utf8',
    timeout: opts.timeoutMs || 90000
  });
  const stdout = (res.stdout || '').trim();
  const stderr = (res.stderr || '').trim();
  if (res.error) throw new Error(`git ${args[0]} failed: ${res.error.message}`);
  return { status: res.status, stdout, stderr, ok: res.status === 0 };
}

function gh(cfg, args, opts = {}) {
  const s = settings(cfg);
  const env = { ...process.env, HOME: gitHome() };
  const pathParts = (env.PATH || '').split(':').filter(Boolean);
  for (const p of ['/usr/bin', '/bin', '/usr/local/bin']) if (!pathParts.includes(p)) pathParts.push(p);
  env.PATH = pathParts.join(':');
  const res = spawnSync('gh', args, {
    cwd: opts.cwd || repoDir(cfg),
    env,
    encoding: 'utf8',
    timeout: opts.timeoutMs || 45000
  });
  const stdout = (res.stdout || '').trim();
  const stderr = (res.stderr || '').trim();
  if (res.error) throw new Error(`gh ${args[0]} failed: ${res.error.message}`);
  return { status: res.status, stdout, stderr, ok: res.status === 0, repo: s.repo };
}

function ghJson(cfg, args, opts = {}) {
  const r = gh(cfg, args, opts);
  if (!r.ok) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${(r.stderr || r.stdout || '').slice(0, 400)}`);
  try { return JSON.parse(r.stdout || 'null'); } catch (e) { return r.stdout; }
}

function checkRepo(cfg) {
  const s = settings(cfg);
  const dir = repoDir(cfg);
  if (!fs.existsSync(path.join(dir, '.git'))) return { ok: false, reason: 'not a git repository', dir, ...s };
  const remote = git(cfg, ['remote', 'get-url', 'origin']);
  if (!remote.ok) return { ok: false, reason: 'no origin remote', dir, ...s };
  const branch = git(cfg, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = git(cfg, ['rev-parse', 'HEAD']);
  const dirty = git(cfg, ['status', '--porcelain', '--', s.folder]);
  return {
    ok: true, ...s, dir,
    remote: remote.stdout,
    currentBranch: branch.stdout || null,
    head: head.ok ? head.stdout : null,
    dirtyFiles: dirty.stdout ? dirty.stdout.split('\n').filter(Boolean) : []
  };
}

function headMessage(cfg) {
  const r = git(cfg, ['log', '-1', '--pretty=%s']);
  return r.ok ? r.stdout : null;
}

/**
 * Commit bot files and push them to GitHub. Screeps' GitHub link then pulls
 * the configured folder into its `default` branch, which is the active world branch.
 */
function publishBot(cfg, opts = {}) {
  const s = settings(cfg);
  const dir = repoDir(cfg);
  if (!fs.existsSync(path.join(dir, '.git'))) {
    return { pushed: false, via: 'github', reason: 'not a git repository', repo: s.repo, branch: s.branch, folder: s.folder };
  }
  const folder = opts.folder || s.folder;
  const branch = opts.branch || s.branch;
  const add = git(cfg, ['add', '-A', '--', folder]);
  if (!add.ok) throw new Error('git add failed: ' + (add.stderr || add.stdout));
  const diff = git(cfg, ['diff', '--cached', '--quiet', '--', folder]);
  if (diff.status === 0) {
    const head = git(cfg, ['rev-parse', 'HEAD']);
    return { pushed: false, via: 'github', reason: `no changes in ${folder}`, repo: s.repo, branch, folder, commit: head.ok ? head.stdout : null };
  }
  if (diff.status !== 1) throw new Error('git diff failed: ' + (diff.stderr || diff.stdout));
  const message = opts.message || `Deploy bot from ${folder} (${new Date().toISOString()})`;
  const commit = git(cfg, ['commit', '-m', message]);
  if (!commit.ok) throw new Error('git commit failed: ' + (commit.stderr || commit.stdout));
  const head = git(cfg, ['rev-parse', 'HEAD']);
  const push = git(cfg, ['push', 'origin', `HEAD:${branch}`], { timeoutMs: 120000 });
  if (!push.ok) throw new Error('git push failed: ' + (push.stderr || push.stdout));
  return {
    pushed: true, via: 'github', repo: s.repo, branch, folder,
    syncBranch: s.syncBranch,
    commit: head.ok ? head.stdout : null,
    message,
    remote: git(cfg, ['remote', 'get-url', 'origin']).stdout
  };
}

/**
 * Trigger the GitHub Actions deploy workflow manually (for example to deploy the
 * current repo state when no new commit was needed).
 */
function triggerDeploy(cfg, opts = {}) {
  const s = settings(cfg);
  const ref = opts.branch || s.branch;
  const r = gh(cfg, ['workflow', 'run', s.workflow, '--repo', s.repo, '--ref', ref]);
  if (!r.ok) throw new Error('gh workflow run failed: ' + (r.stderr || r.stdout).slice(0, 400));
  return { dispatched: true, workflow: s.workflow, repo: s.repo, ref };
}

/**
 * Fallback delivery when the Actions runner is unavailable: run the same deploy
 * script locally against the already-committed bot/base files. The token is passed
 * only in the child environment, never logged. The Screeps branch is still verified
 * byte-for-byte against the repo afterwards.
 */
function deployLocally(cfg, opts = {}) {
  const s = settings(cfg);
  let token;
  try { token = require('./secrets').getToken(); } catch (e) { return { ok: false, error: e.message }; }
  const script = path.join(repoDir(cfg), 'scripts', 'deploy-screeps.js');
  if (!fs.existsSync(script)) return { ok: false, error: 'scripts/deploy-screeps.js not found' };
  const res = spawnSync(process.execPath, [script], {
    cwd: repoDir(cfg),
    env: {
      ...process.env,
      SCREEPS_TOKEN: token,
      SCREEPS_BRANCH: opts.branch || s.syncBranch,
      BOT_FOLDER: opts.folder || s.folder,
      SCREEPS_SET_ACTIVE: opts.setActive === false ? '0' : '1'
    },
    encoding: 'utf8',
    timeout: opts.timeoutMs || 90000
  });
  const stdout = (res.stdout || '').trim();
  const stderr = (res.stderr || '').trim();
  if (res.error) return { ok: false, error: res.error.message };
  return {
    ok: res.status === 0,
    status: res.status,
    summary: stdout.split('\n').slice(-3).join('\n'),
    error: res.status === 0 ? null : (stderr || stdout).slice(-400)
  };
}

async function waitForDeploy(cfg, opts = {}) {
  const s = settings(cfg);
  const deadline = Date.now() + (opts.timeoutMs || 180000);
  const commit = opts.commit || git(cfg, ['rev-parse', 'HEAD']).stdout || null;
  const sinceMs = opts.sinceMs || Date.now() - 15000;
  let run = null;
  let lastQueryError = null;
  while (Date.now() < deadline) {
    try {
      const runs = ghJson(cfg, [
        'run', 'list', '--repo', s.repo, '--workflow', s.workflow, '--limit', '15',
        '--json', 'databaseId,headSha,status,conclusion,url,displayTitle,createdAt'
      ], { timeoutMs: 30000 });
      if (Array.isArray(runs)) {
        run = runs.find((r) => {
          if (commit && r.headSha !== commit) return false;
          if (r.createdAt && Date.parse(r.createdAt) < sinceMs) return false;
          return true;
        });
      }
      lastQueryError = null;
    } catch (e) { lastQueryError = e.message; }
    if (run) break;
    await sleep(3000);
  }
  if (!run) return { verified: false, reason: 'no matching workflow run found' + (lastQueryError ? ': ' + lastQueryError : '') };
  const runId = run.databaseId;
  while (Date.now() < deadline) {
    try {
      const cur = ghJson(cfg, ['run', 'view', String(runId), '--repo', s.repo, '--json', 'status,conclusion,url,headSha'], { timeoutMs: 30000 });
      if (cur && cur.status === 'completed') {
        return {
          verified: cur.conclusion === 'success',
          runId, status: cur.status, conclusion: cur.conclusion,
          url: cur.url || run.url || null, headSha: cur.headSha || run.headSha || commit
        };
      }
    } catch (e) { /* retry until deadline */ }
    await sleep(4000);
  }
  return { verified: false, reason: 'workflow run timed out', runId, url: run.url || null };
}

/**
 * Poll Screeps until the synced branch's modules equal the local bot/base files.
 * Used by the promote worker to verify the GitHub Actions -> Screeps handoff.
 */
async function verifyScreepsSync(cfg, client, opts = {}) {
  const s = settings(cfg);
  const branch = opts.branch || s.syncBranch || 'default';
  const folder = opts.folder || s.folder || 'bot/base';
  const dir = path.join(repoDir(cfg), folder);
  const expected = readBotModules(dir);
  const deadline = Date.now() + (opts.timeoutMs || 30000);
  let lastError = null;
  let lastModules = null;
  while (true) {
    try {
      const res = await client.get(`/api/user/code?branch=${encodeURIComponent(branch)}`);
      const mods = res.modules || {};
      lastModules = Object.keys(mods).sort();
      const same = Object.keys(expected).every((k) => mods[k] === expected[k]) &&
        Object.keys(mods).length === Object.keys(expected).length;
      if (same) return { verified: true, branch, modules: Object.keys(expected) };
      lastError = 'modules differ from repo folder';
    } catch (e) { lastError = e.message || String(e); }
    if (Date.now() >= deadline) break;
    await sleep(2000);
  }
  return { verified: false, branch, reason: lastError, screepsModules: lastModules };
}

function readBotModules(dir) {
  const modules = {};
  for (const fname of fs.readdirSync(dir)) {
    if (!fname.endsWith('.js')) continue;
    modules[fname.replace(/\.js$/, '')] = fs.readFileSync(path.join(dir, fname), 'utf8');
  }
  return modules;
}

function botFolderPath(cfg, opts = {}) {
  const s = settings(cfg);
  return path.join(repoDir(cfg), opts.folder || s.folder);
}

module.exports = {
  settings, repoDir, git, gh, ghJson, checkRepo, headMessage, publishBot,
  triggerDeploy, deployLocally, waitForDeploy, verifyScreepsSync, readBotModules, botFolderPath
};
