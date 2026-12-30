'use strict';
// Intel worker: full telemetry snapshot + analysis + candidate hypothesis generation.
// Cadence: every 30 minutes (cheap API reads; no simulation).
// Writes data/snapshots/*, data/history/{account,competition,gamestate}.jsonl,
// reports/analysis-latest.{json,md} and reports/workers/intel-latest.{json,md}.
const fs = require('fs');
const path = require('path');
const { runCollect } = require('../collect');
const { runAnalyze } = require('../analyze');
const { generateCandidates, writeCandidateVariants } = require('../improve');

async function runIntel(ctx, opts = {}) {
  const { cfg, log } = ctx;
  const collected = await runCollect(cfg, { verbose: opts.verbose });

  // Keep reports/analysis-latest.* fresh even without simulation; do not fail the worker
  // if no snapshot exists yet (runCollect just wrote one).
  let analyzed = null, analyzeError = null;
  try {
    analyzed = await runAnalyze(cfg, { verbose: opts.verbose });
  } catch (e) { analyzeError = e.message; }

  let improvement = null;
  if (cfg.experiment && cfg.experiment.generateVariants && !opts.noCandidates) {
    try {
      const gen = await generateCandidates(cfg, { noCli: opts.noCli || !cfg.experiment.useAgentCli });
      improvement = {
        candidates: gen.candidates.map((c) => c.name + ':' + c.source),
        written: await writeCandidateVariants(cfg, gen.candidates)
      };
    } catch (e) { improvement = { error: e.message }; }
  }

  const alerts = [];
  for (const b of collected.result.blockers || []) alerts.push(`intel: ${b}`);
  if (analyzeError) alerts.push(`intel: analysis failed (${analyzeError})`);

  const account = collected.result.account && collected.result.account.account || null;
  const comp = collected.result.competition && !collected.result.competition.error ? collected.result.competition : null;
  const gs = collected.result.gameState && !collected.result.gameState.error ? collected.result.gameState : null;
  const roomSummary = {};
  for (const [room, r] of Object.entries((gs && gs.rooms) || {})) {
    roomSummary[room] = {
      rcl: r.controller ? r.controller.level : null,
      progress: r.controller ? r.controller.progress : null,
      spawns: r.spawns.length,
      creeps: r.creepCount,
      sites: (r.counts && r.counts.constructionSite) || 0
    };
  }

  const summary = {
    snapshot: collected.snapshotFile,
    tick: comp ? comp.time : null,
    account,
    rooms: roomSummary,
    blockers: collected.result.blockers || [],
    improvement,
    analysis: analyzed ? { reportFile: analyzed.reportFile, mdFile: analyzed.mdFile, insights: analyzed.report.insights } : { error: analyzeError }
  };

  const lines = [];
  lines.push('# Intel worker');
  lines.push('');
  lines.push(`- Snapshot: ${collected.snapshotFile}`);
  if (account) lines.push(`- Account: ${account.username} cpu=${account.cpu} credits=${account.credits} money=${account.money} resources=${JSON.stringify(account.resources)} world=${account.worldStatus}`);
  if (comp) lines.push(`- Shard ${comp.shard} tick ${comp.time}; free novice rooms ${comp.mapStats ? comp.mapStats.noviceFreeCount : '?'}; owned ${comp.mapStats ? comp.mapStats.ownedCount : '?'}`);
  for (const [room, rs] of Object.entries(roomSummary)) {
    lines.push(`- ${room}: RCL ${rs.rcl}, progress ${rs.progress}, creeps ${rs.creeps}, sites ${rs.sites}`);
  }
  lines.push('');
  lines.push('## Blockers');
  if (!(collected.result.blockers || []).length) lines.push('- none');
  else for (const b of collected.result.blockers) lines.push(`- ${b}`);
  lines.push('');
  lines.push('## Insights');
  if (analyzed) for (const i of analyzed.report.insights) lines.push(`- ${i}`);
  else lines.push(`- analysis failed: ${analyzeError}`);
  if (improvement) lines.push('', '## Candidates', '- ' + JSON.stringify(improvement));
  const md = lines.join('\n') + '\n';
  log(`snapshot=${path.basename(collected.snapshotFile)} blockers=${(collected.result.blockers || []).length} tick=${comp ? comp.time : '?'}`);
  return { summary, alerts, md, report: summary };
}

module.exports = { runIntel };
