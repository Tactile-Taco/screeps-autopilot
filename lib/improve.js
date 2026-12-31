'use strict';
// Optional model-assisted strategy hypothesis generator. If an agent CLI is available
// and authenticated, it proposes an improved strategy variant JSON from recent reports;
// otherwise the autopilot falls back to a deterministic local mutation search.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadConfig, resolve } = require('./config');
const { latestSimSummaries, scoreSim } = require('./analyze');

function recentContext(cfg) {
  const reportsDir = resolve(cfg, cfg.paths.reports);
  const reportPath = path.join(reportsDir, 'analysis-latest.json');
  let report = null;
  try { report = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch (e) { report = null; }
  const strategyPath = path.join(cfg.root, 'screeps-autopilot', 'bot', 'base', 'strategy.js');
  const strategy = require(strategyPath);
  return {
    strategy,
    simulations: latestSimSummaries(cfg, 8),
    insights: report ? report.insights : [],
    blockers: report ? report.blockers : []
  };
}

function proposeWithCli(cfg, context, opts = {}) {
  if (opts.noCli || process.env.SCREEPS_AUTOPILOT_NO_AGENT_CLI === '1') return null;
  const prompt = [
    'You are improving a Screeps starter-colony bot strategy.',
    'Given the current JSON strategy and recent simulation summaries, return ONLY a JSON object',
    'with overrides to strategy keys that should improve controller progress and creep survival.',
    'Allowed numeric knobs: minWorkers (1-5), maxWorkers (3-10), energyPerWorker (150-600),',
    'workerBonus (-1..2), cpuSoftLimit (5-20), maxBodyPairs (2-5). Booleans: buildWhileWorking,',
    'fillSpawnBeforeUpgrade. Do not remove existing keys. Current context:',
    JSON.stringify(context).slice(0, 6000)
  ].join('\n');
  const cli = process.env.SCREEPS_AUTOPILOT_AGENT_CLI || 'opencode';
  const args = cli === 'codex' ? ['exec', '--skip-git-repo-check', prompt]
    : cli === 'opencode' ? ['run', prompt]
    : ['-p', prompt, '--output-format', 'text'];
  const home = path.join(cfg.root, '.tmp', 'simhome');
  try {
    const res = spawnSync(cli, args, {
      encoding: 'utf8', timeout: 90000,
      env: {
        ...process.env,
        HOME: home,
        XDG_DATA_HOME: path.join(cfg.root, '.tmp', 'opencode', 'data'),
        XDG_STATE_HOME: path.join(cfg.root, '.tmp', 'opencode', 'state'),
        XDG_CACHE_HOME: path.join(cfg.root, '.tmp', 'opencode', 'cache')
      }
    });
    if (res.status !== 0 || !res.stdout) return null;
    const m = res.stdout.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const obj = JSON.parse(m[0]);
    return obj && typeof obj === 'object' ? obj : null;
  } catch (e) { return null; }
}

function deterministicMutations(strategy) {
  const base = { ...strategy };
  return [
    { ...base, name: 'mut-energy-350', energyPerWorker: 350, maxWorkers: 4 },
    { ...base, name: 'mut-min3', minWorkers: 3, maxWorkers: 6 },
    { ...base, name: 'mut-upgrade-body', maxBodyPairs: 5, pairPattern: ['work', 'work', 'carry', 'move'] },
    { ...base, name: 'mut-builder', buildWhileWorking: true, fillSpawnBeforeUpgrade: false, minWorkers: 2, maxBuilders: 2, maintainUpgrader: true },
    { ...base, name: 'mut-eco', maxWorkers: 5, energyPerWorker: 300, workerBonus: 1 }
  ].map((s) => {
    delete s.name;
    return s;
  });
}

async function generateCandidates(cfg, opts = {}) {
  const context = recentContext(cfg);
  const existing = new Set((cfg.simulation.variantPool || []));
  const out = [];
  const proposed = proposeWithCli(cfg, context, opts);
  if (proposed) {
    const name = 'agent-' + new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const clean = { name };
    const allowed = ['minWorkers', 'maxWorkers', 'energyPerWorker', 'workerBonus', 'cpuSoftLimit', 'maxBodyPairs', 'buildWhileWorking', 'fillSpawnBeforeUpgrade', 'firstBody', 'pairPattern', 'telemetryEvery', 'roleSplit', 'maintainUpgrader', 'upgraderFillsSpawn', 'maxBuilders', 'upgradeFirst', 'buildExtensions', 'buildTower'];
    for (const k of allowed) if (proposed[k] !== undefined) clean[k] = proposed[k];
    out.push({ name, source: 'agent-cli', strategy: { ...context.strategy, ...clean } });
  }
  const deterministic = deterministicMutations(context.strategy);
  for (let i = 0; i < deterministic.length; i++) {
    const name = 'search-' + (i + 1);
    if (existing.has(name)) continue;
    out.push({ name, source: 'deterministic', strategy: deterministic[i] });
  }
  return { context, candidates: out };
}

async function writeCandidateVariants(cfg, candidates) {
  const dir = path.join(cfg.root, 'screeps-autopilot', 'bot', 'variants');
  fs.mkdirSync(dir, { recursive: true });
  const written = [];
  for (const cand of candidates) {
    const f = path.join(dir, `${cand.name}.json`);
    const content = JSON.stringify(cand.strategy, null, 2);
    if (!fs.existsSync(f)) {
      fs.writeFileSync(f, content);
      written.push(cand.name);
    } else if (/^(search|agent)-/.test(cand.name)) {
      const previous = fs.readFileSync(f, 'utf8');
      if (previous !== content) {
        fs.writeFileSync(f, content);
        written.push(cand.name);
      }
    }
  }
  return written;
}

module.exports = { generateCandidates, writeCandidateVariants, deterministicMutations, recentContext };

if (require.main === module) {
  (async () => {
    const cfg = loadConfig();
    const { candidates, context } = await generateCandidates(cfg, { noCli: process.argv.includes('--no-cli') });
    console.log('context simulations:', context.simulations.length, 'candidates:', candidates.map((c) => c.name + ':' + c.source));
    if (process.argv.includes('--write')) {
      const written = await writeCandidateVariants(cfg, candidates);
      console.log('written variants:', written);
    }
  })().catch((e) => { console.error(e.message || e); process.exit(1); });
}
