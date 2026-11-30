#!/usr/bin/env node
/**
 * Build an apply-review-batch manifest from per-group coordinator review JSONs.
 * Only `approve` verdicts are included. Report/preflight paths must exist.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

async function exists(file) { try { await fs.access(file); return true; } catch { return false; } }

async function main() {
  const args = process.argv.slice(2);
  const opt = name => args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : null;
  const runId = opt('run') || 'twitter-followups-20261021-04';
  const reviewDir = opt('review-dir') || path.join('runs', runId, 'coordinator', 'review');
  const output = opt('output') || path.join(reviewDir, 'apply-manifest.json');
  const files = (await fs.readdir(reviewDir)).filter(name => name.endsWith('.json') && !name.startsWith('apply-') && name !== 'apply-manifest.json');

  const manifest = { schema_version: 1, run_id: runId, worker_id: 'coordinator', generated_at_utc: new Date().toISOString(), tasks: [] };
  const summary = { review_files: files.length, approved: 0, rejected: 0, missing_report: 0, invalid_paths: 0, duplicates: 0, groups: [] };
  const seen = new Set();

  for (const file of files.sort()) {
    const review = JSON.parse(await fs.readFile(path.join(reviewDir, file), 'utf8'));
    const group = review.group || path.basename(file, '.json');
    const groupSummary = { group, approved: 0, rejected: 0, missing_report: 0 };
    for (const task of review.tasks || []) {
      if (task.verdict === 'reject') { summary.rejected++; groupSummary.rejected++; continue; }
      if (task.verdict === 'missing_report') { summary.missing_report++; groupSummary.missing_report++; continue; }
      if (task.verdict !== 'approve') continue;
      if (!task.report_ref || !(await exists(task.report_ref))) { summary.invalid_paths++; groupSummary.rejected++; continue; }
      if (seen.has(task.task_id)) { summary.duplicates++; continue; }
      seen.add(task.task_id);
      const refs = [task.report_ref];
      if (group === 'tw_next_03' && await exists(path.join('runs', runId, 'workers', group, 'route-novelty-supplement.md'))) {
        refs.push(path.join('runs', runId, 'workers', group, 'route-novelty-supplement.md'));
      }
      const preflight = path.join('runs', runId, 'workers', group, 'preflight.json');
      if (await exists(preflight)) refs.push(preflight);
      manifest.tasks.push({ task_id: task.task_id, evidence_refs: [...new Set(refs.map(ref => ref.replaceAll('\\', '/')))] });
      summary.approved++; groupSummary.approved++;
    }
    summary.groups.push(groupSummary);
  }

  await fs.writeFile(output, `${JSON.stringify(manifest, null, 2)}\n`);
  summary.output = output;
  summary.tasks_in_manifest = manifest.tasks.length;
  console.log(JSON.stringify(summary, null, 2));
}

main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
