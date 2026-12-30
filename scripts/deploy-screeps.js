#!/usr/bin/env node
'use strict';
// Deploy bot/base from this repository to a Screeps branch over the official
// /api/user/code API. Used by the GitHub Actions deploy workflow (and runnable
// locally with SCREEPS_TOKEN in the environment).
//
// The token is read from SCREEPS_TOKEN and is never printed. Module text is sent
// verbatim from `bot/base/*.js`, so the Screeps branch is byte-identical to the repo.
const fs = require('fs');
const path = require('path');

const BASE_URL = (process.env.SCREEPS_URL || 'https://screeps.com').replace(/\/$/, '');
const BRANCH = process.env.SCREEPS_BRANCH || 'default';
const FOLDER = process.env.BOT_FOLDER || 'bot/base';
const CHECK_ONLY = process.argv.includes('--check');
const SET_ACTIVE = process.env.SCREEPS_SET_ACTIVE === '1';
const ACTIVE_NAME = process.env.SCREEPS_ACTIVE_NAME || 'activeWorld';
const TOKEN = process.env.SCREEPS_TOKEN || '';

function readModules(dir) {
  const modules = {};
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.js')) continue;
    modules[name.replace(/\.js$/, '')] = fs.readFileSync(path.join(dir, name), 'utf8');
  }
  if (!Object.keys(modules).length) throw new Error(`no .js modules found in ${dir}`);
  if (!modules.main) throw new Error(`main.js is required in ${dir}`);
  return modules;
}

function headers() {
  return {
    'X-Token': TOKEN,
    'X-Username': TOKEN,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': 'screeps-autopilot-deploy/1.0'
  };
}

async function api(method, urlPath, body) {
  const res = await fetch(BASE_URL + urlPath, {
    method,
    headers: headers(),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { data = text; }
  if (!res.ok) throw new Error(`${method} ${urlPath} -> HTTP ${res.status}: ${typeof data === 'string' ? data.slice(0, 300) : JSON.stringify(data)}`);
  if (data && data.error) throw new Error(`${method} ${urlPath} -> API error: ${data.error}`);
  return data;
}

function mismatch(expected, actual) {
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const k of keys) {
    if (typeof expected[k] !== 'string' || typeof actual[k] !== 'string' || expected[k] !== actual[k]) return k;
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function activateWorldBranch(branch) {
  const branches = await api('GET', '/api/user/branches');
  const current = (branches.list || []).find((b) => b.activeWorld);
  if (current && current.branch === branch) return `${branch} (already active)`;
  const res = await api('POST', '/api/user/set-active-branch', { branch, activeName: ACTIVE_NAME });
  if (!res || !res.ok) throw new Error(`set-active-branch failed: ${JSON.stringify(res)}`);
  return branch;
}

async function main() {
  const dir = path.resolve(process.cwd(), FOLDER);
  const modules = readModules(dir);

  if (CHECK_ONLY) {
    if (!TOKEN) throw new Error('SCREEPS_TOKEN is required for --check');
    const res = await api('GET', `/api/user/code?branch=${encodeURIComponent(BRANCH)}`);
    const diff = mismatch(modules, res.modules || {});
    if (diff) throw new Error(`Screeps branch "${BRANCH}" differs from ${FOLDER} (module: ${diff})`);
    console.log(`Screeps branch "${BRANCH}" matches ${FOLDER} (${Object.keys(modules).sort().join(', ')})`);
    return;
  }

  if (!TOKEN) throw new Error('SCREEPS_TOKEN secret is not configured in the repository');
  console.log(`Deploying ${FOLDER} (${Object.keys(modules).sort().join(', ')}) to Screeps branch "${BRANCH}" at ${BASE_URL}`);
  const posted = await api('POST', '/api/user/code', { branch: BRANCH, modules });
  console.log(`Upload accepted: ${JSON.stringify(posted)}`);

  let lastDiff = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const res = await api('GET', `/api/user/code?branch=${encodeURIComponent(BRANCH)}`);
      const diff = mismatch(modules, res.modules || {});
      if (!diff) {
        console.log(`Verified: Screeps branch "${BRANCH}" matches ${FOLDER}`);
        if (SET_ACTIVE) {
          const active = await activateWorldBranch(BRANCH);
          console.log(`Active world branch: ${active}`);
        }
        return;
      }
      lastDiff = diff;
    } catch (e) {
      lastDiff = e.message;
    }
    await sleep(1500);
  }
  throw new Error(`Deployment verification failed for branch "${BRANCH}": ${lastDiff || 'modules differ'}`);
}

main().catch((e) => {
  console.error('DEPLOY FAILED: ' + (e && e.message ? e.message : e));
  process.exit(1);
});
