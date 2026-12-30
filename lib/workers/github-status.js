'use strict';
// Read-only GitHub delivery status used by bin/status.sh and manual checks.
// Prints git state, last workflow run, and whether Screeps matches bot/base.
const github = require('../github');
const { ScreepsClient } = require('../client');
const { loadConfig } = require('../config');

async function main() {
  const cfg = loadConfig();
  const s = github.settings(cfg);
  const out = { repo: s.repo, branch: s.branch, folder: s.folder, syncBranch: s.syncBranch, workflow: s.workflow };
  try { out.local = github.checkRepo(cfg); } catch (e) { out.local = { ok: false, error: e.message }; }
  try { out.headMessage = github.headMessage(cfg); } catch (e) { out.headMessage = null; }
  try {
    const runs = github.ghJson(cfg, ['run', 'list', '--repo', s.repo, '--workflow', s.workflow, '--limit', '3', '--json', 'databaseId,status,conclusion,event,headSha,createdAt,url']);
    out.recentRuns = Array.isArray(runs) ? runs : [];
  } catch (e) { out.recentRuns = { error: e.message }; }
  try {
    const client = new ScreepsClient(cfg, { retries: 0 });
    out.screepsSync = await github.verifyScreepsSync(cfg, client, { timeoutMs: 3000 });
  } catch (e) { out.screepsSync = { verified: false, error: e.message }; }
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
