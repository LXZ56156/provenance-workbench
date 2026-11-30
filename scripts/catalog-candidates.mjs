#!/usr/bin/env node
/**
 * Write per-task candidate files and a batch manifest from matches-all.json.
 * Candidate files are evidence leads only; they do not assert a confirmed scene.
 *
 * Usage: node scripts/catalog-candidates.mjs --run catalog-first-20261022-01
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const NETWORK = /Mike Adriano|TrueAnal|AnalOnly|Nympho|Swallowed|PervCity|Evil Angel/i;
const option = (args, name, fallback = null) => args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback;

async function main() {
  const args = process.argv.slice(2);
  const runId = option(args, 'run', 'catalog-first-20261022-01');
  const matchesPath = option(args, 'matches', 'research/catalogs/matches-all.json');
  const outDir = path.join('runs', runId, 'coordinator');
  const candidateDir = path.join(outDir, 'candidates');
  await fs.mkdir(candidateDir, { recursive: true });

  const matches = JSON.parse(await fs.readFile(matchesPath, 'utf8'));
  const tasks = new Map();
  for (const file of await fs.readdir('state/tasks')) {
    if (!file.endsWith('.json')) continue;
    const task = JSON.parse(await fs.readFile(path.join('state/tasks', file), 'utf8'));
    tasks.set(task.task_id, task);
  }

  const manifest = { schema_version: 1, run_id: runId, worker_id: 'coordinator', generated_at_utc: new Date().toISOString(), tasks: [] };
  const summary = { schema_version: 1, run_id: runId, generated_at_utc: new Date().toISOString(),
    catalog_scenes: matches.catalog_scenes, network_tasks: 0, with_candidates: 0, strong_candidates: 0,
    without_candidates: 0, score_bands: { strong: 0, model_in_name: 0, runtime_or_context: 0, weak: 0 },
    strong: [], without: [], candidate_files: [] };

  for (const result of matches.results) {
    const task = tasks.get(result.task_id);
    if (!task || !NETWORK.test(JSON.stringify(task))) continue;
    summary.network_tasks++;
    if (!result.candidates.length) { summary.without_candidates++; summary.without.push(result.task_id); continue; }
    summary.with_candidates++;
    const strong = result.candidates.filter(candidate =>
      candidate.score >= 70 || (candidate.reasons.some(reason => reason.startsWith('runtime_exact'))
        && candidate.reasons.some(reason => reason.startsWith('model_in_'))));
    if (strong.length) {
      summary.strong_candidates++;
      summary.strong.push({ task_id: result.task_id, name: result.name, duration_seconds: result.duration_seconds,
        candidates: strong.slice(0, 3).map(candidate => ({ site: candidate.site, title: candidate.title,
          models: candidate.models, runtime: candidate.runtime, date: candidate.date, url: candidate.url,
          score: candidate.score, reasons: candidate.reasons })) });
      summary.score_bands.strong++;
    } else if (result.candidates[0].score >= 55) summary.score_bands.model_in_name++;
    else if (result.candidates[0].score >= 40) summary.score_bands.runtime_or_context++;
    else summary.score_bands.weak++;

    const payload = {
      schema_version: 1,
      task_id: result.task_id,
      generated_at_utc: new Date().toISOString(),
      run_id: runId,
      task_name: result.name,
      duration_seconds: result.duration_seconds,
      catalog_match_report: matchesPath,
      source_catalogs: [...new Set(result.candidates.map(candidate => candidate.site))],
      caveat: 'Ranked public-catalog candidates only. Not a confirmed scene; require official page and visual/static-preview verification before archiving.',
      candidates: result.candidates,
    };
    const file = path.join(candidateDir, `${result.task_id}.json`);
    await fs.writeFile(file, `${JSON.stringify(payload, null, 2)}\n`);
    summary.candidate_files.push(file.replaceAll('\\', '/'));
    manifest.tasks.push({ task_id: result.task_id, evidence_refs: [file.replaceAll('\\', '/')] });
  }

  const manifestPath = path.join(outDir, 'candidate-manifest.json');
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await fs.writeFile(path.join(outDir, 'candidate-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);

  const lines = ['# Catalog-first candidates', '',
    `- Run: ${runId}`,
    `- Catalogs: ${matches.catalog_scenes} public scenes from trueanal, analonly, nympho, swallowed, allanal, pervcity, evilangel`,
    `- Network tasks: ${summary.network_tasks}`,
    `- Tasks with candidates: ${summary.with_candidates}`,
    `- Strong candidates (model + exact runtime, or score >=70): ${summary.strong_candidates}`,
    `- Tasks without candidates: ${summary.without_candidates}`,
    '',
    'All candidates are ranked leads only; no scene is confirmed by this report.',
    '', '## Strong candidates', ''];
  for (const item of summary.strong) {
    lines.push(`### ${item.task_id} — ${item.name || ''}`);
    lines.push(`- Task duration: ${item.duration_seconds}s`);
    for (const candidate of item.candidates) {
      lines.push(`- [${candidate.site}] ${candidate.title} | ${candidate.models.join(', ')} | ${candidate.runtime} | ${candidate.date || 'date n/a'} | score ${candidate.score} (${candidate.reasons.join(', ')})`);
      lines.push(`  ${candidate.url}`);
    }
    lines.push('');
  }
  lines.push('## Tasks without candidates', '', ...summary.without.map(id => `- ${id}`), '');
  await fs.writeFile(path.join(outDir, 'catalog-summary.md'), `${lines.join('\n')}\n`);
  console.log(JSON.stringify({ out_dir: outDir, manifest: manifestPath, network_tasks: summary.network_tasks,
    with_candidates: summary.with_candidates, strong_candidates: summary.strong_candidates,
    without_candidates: summary.without_candidates, score_bands: summary.score_bands }, null, 2));
}

main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
