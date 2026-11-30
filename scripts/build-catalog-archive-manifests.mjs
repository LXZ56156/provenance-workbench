#!/usr/bin/env node
/** Build current archive manifests for the five confirmed catalog-first scenes. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { readCli } from './lib/pikpak-cli.mjs';
import { archiveMetadata } from './lib/pikpak-archive.mjs';
import { WorkflowStore } from './lib/workflow-store.mjs';

const runId = 'catalog-first-20261022-01';
const foundId = 'VOlr3uyZgS8D3xr32COB4c4xo2';
const tasks = {
  'TW-0052': { file: 'VP-wSIoMGHtBL9T32LVSICnjo2', target: "EvilAngel-Slut Auditions #02-Six-Foot Amazonian's Porn Audition-Elena Koshka-TwitterClip-@cocotank_e3-Post2026.08.25-Release2016.11.14-2160p.mp4" },
  'TW-0118': { file: 'VOzBiODmVXrDxCH3REEvZdS0o2', target: "EvilAngel-Drilllin' Hotties #02-Gaping Casey's Rude Asshole Drilled-Casey Calvert-TwitterClip-@thepinkgooner-Post2026.08.01-Release2017.05.09-1080p.mp4" },
  'TW-0229': { file: 'VOwX2pSHpE4djwvggH6UxwNjo2', target: "EvilAngel-Ass Fucking Sessions #02-Big-Assed AJ's Enema + Juicy Sodomy-AJ Applegate-TwitterClip-@beixha-Post2026.06.30-Release2016.09.12-1080p.mp4" },
  'TW-0307': { file: 'VOvLgAOjrGpUIX3IW0wrLJq6o2', target: 'EvilAngel-Asshole Training Scene 03-Casey Calvert-TwitterClip-@AaronPenn6969-Post2026.06.16-Release2015.08.21-1080p.mp4' },
  'TW-0580': { file: 'VP3qdtwFYNzzg6_-sazlO_KTo2', target: "EvilAngel-Drilllin' Hotties #02-Gaping Casey's Rude Asshole Drilled-Casey Calvert-TwitterClip-@cocotank_e3-Post2026.10.11-Release2017.05.09-1080p.mp4" }
};

const store = await new WorkflowStore(process.cwd()).init();
await fs.mkdir(path.join('runs', runId, 'archive'), { recursive: true });
const output = [];

for (const [taskId, spec] of Object.entries(tasks)) {
  const task = await store.task(taskId);
  const member = (task.members || []).find(item => item.file_id === spec.file);
  if (!member) throw new Error(`${taskId} is missing member ${spec.file}`);
  const raw = await readCli(['get', spec.file, '--raw', '-F', 'json']);
  const meta = archiveMetadata(raw);
  const expectedSha = String(task.sha1 || '').toUpperCase();
  if (meta.id !== spec.file || meta.sha1 !== expectedSha
    || Number(meta.size) !== Number(task.metadata.size_bytes)
    || Number(meta.duration) !== Number(task.metadata.duration_seconds)
    || Number(meta.width) !== Number(task.metadata.width)
    || Number(meta.height) !== Number(task.metadata.height)) throw new Error(`${taskId} live metadata mismatch`);
  const manifest = {
    version: 1,
    task_id: taskId,
    expected_revision: task.revision,
    run_id: runId,
    idempotency_key: `catalog-first-${taskId.toLowerCase()}-archive-v1`,
    lease: { mode: 'unclaimed', reason: 'archive_finalization' },
    files: [{
      original: { id: meta.id, parent_id: meta.parent_id, name: meta.name, sha1: meta.sha1,
        size: String(meta.size), ...(meta.duration ? { duration: String(meta.duration) } : {}),
        ...(meta.width ? { width: String(meta.width) } : {}), ...(meta.height ? { height: String(meta.height) } : {}) },
      target: { parent_id: foundId, name: spec.target }
    }]
  };
  const file = path.join('runs', runId, 'archive', `${taskId}-manifest.json`);
  await fs.writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
  output.push({ task_id: taskId, revision: task.revision, file, original: meta.name,
    target: spec.target, duplicate_member_not_moved: taskId === 'TW-0118' ? 'VOysnjxAFTWubwUMyusfSCC4o2 (same SHA, left at source)' : null });
}
console.log(JSON.stringify({ run_id: runId, manifests: output }, null, 2));
