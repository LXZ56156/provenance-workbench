#!/usr/bin/env node
/**
 * Coordinator-only visual review gate and archive executor.
 *
 * Default: validate and write archive-approval.json, no cloud write.
 * --execute requires --folder-id and --name; it renames/moves one file and
 * reads it back. Subagents must not run this script.
 */
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { readPipelineRecord } from './lib/research-pipeline.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve('.');
const FILE_ID = /^[A-Za-z0-9_-]{8,128}$/;

const hash = buffer => crypto.createHash('sha256').update(buffer).digest('hex');

async function readJson(file, fallback = null) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

async function fileHash(root, ref) {
  const file = path.resolve(root, ref);
  const relative = path.relative(root, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  try { return hash(await fs.readFile(file)); } catch { return null; }
}

export async function review(taskId, runId, root = ROOT) {
  const task = await readJson(path.join(root, 'state', 'tasks', `${taskId}.json`));
  if (!task) return { status: 'rejected', checks: [{ name: 'task', ok: false, detail: 'task not found' }] };
  const pipeline = await readPipelineRecord(root, taskId);
  if (!pipeline) return { status: 'rejected', checks: [{ name: 'pipeline', ok: false, detail: 'pipeline not found' }] };
  const visual = pipeline.visual;
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail });
  add('visual_status', visual?.status === 'visual_confirmed', visual?.status || 'missing');
  add('visual_candidate', Boolean(visual?.candidate_id), visual?.candidate_id || 'missing');
  add('strong_matches', Number(visual?.strong_matches) >= 2, String(visual?.strong_matches ?? 0));
  add('key_conflicts', Number(visual?.key_conflicts) === 0, String(visual?.key_conflicts ?? 0));
  const candidate = (pipeline.candidates || []).find(item => item.candidate_id === visual?.candidate_id);
  add('candidate_present', Boolean(candidate), candidate ? candidate.official_url : 'candidate not in pipeline');
  add('candidate_url', Boolean(candidate?.official_url), candidate?.official_url || 'missing');
  const textDecision = pipeline.decision?.status;
  add('text_decision', ['needs_visual', 'confirmed_text'].includes(textDecision), textDecision || 'missing');
  add('text_candidate_match', !pipeline.decision?.candidate_id || pipeline.decision.candidate_id === visual?.candidate_id,
    `${pipeline.decision?.candidate_id || 'none'} vs ${visual?.candidate_id || 'none'}`);
  const input = await readJson(path.join(root, 'research', 'items', taskId, `visual-input-${visual?.candidate_id}.json`));
  add('visual_input', Boolean(input), input ? input.input_ref : 'visual input not found');
  if (input) {
    const target = await Promise.all((input.target_frames || []).map(async frame => ({
      ref: frame.ref, expected: frame.sha256, actual: await fileHash(root, frame.ref)
    })));
    const images = await Promise.all((input.candidate_images || []).map(async image => ({
      ref: image.ref, expected: image.sha256, actual: await fileHash(root, image.ref)
    })));
    add('target_frames', target.length > 0 && target.every(item => item.actual && item.actual === item.expected),
      JSON.stringify(target));
    add('candidate_images', images.length > 0 && images.every(item => item.actual && item.actual === item.expected),
      JSON.stringify(images));
  }
  const fileIds = (task.members || []).map(member => member.file_id).filter(Boolean);
  add('task_file_id', fileIds.length > 0, fileIds.join(','));
  add('run_match', visual?.run_id === runId, `${visual?.run_id || 'none'} vs ${runId}`);
  return {
    schema_version: 1,
    task_id: taskId,
    run_id: runId,
    reviewed_at_utc: new Date().toISOString(),
    status: checks.every(check => check.ok) ? 'approved' : 'rejected',
    candidate_id: visual?.candidate_id || null,
    candidate_url: candidate?.official_url || null,
    target_frame_refs: visual?.target_frame_refs || input?.target_frames?.map(frame => frame.ref) || [],
    candidate_image_refs: visual?.candidate_image_refs || input?.candidate_images?.map(image => image.ref) || [],
    checks
  };
}

export async function executeArchive(taskId, approval, { folderId, name, root = ROOT }) {
  if (approval.status !== 'approved') throw new Error('Archive approval is not approved');
  if (!FILE_ID.test(folderId)) throw new Error('Invalid folder id');
  if (!name || typeof name !== 'string' || name.length > 240) throw new Error('Invalid archive name');
  const task = await readJson(path.join(root, 'state', 'tasks', `${taskId}.json`));
  const fileId = task.members?.[0]?.file_id;
  if (!fileId || !FILE_ID.test(fileId)) throw new Error('Task has no valid file id');
  const run = async args => execFileAsync(process.env.PIKPAK_BIN || 'pikpak', args, {
    timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true
  });
  const renamed = await run(['rename', fileId, name]);
  const moved = await run(['mv', fileId, folderId]);
  const readback = JSON.parse((await run(['get', fileId, '--raw', '-F', 'json'])).stdout);
  const record = {
    schema_version: 1,
    task_id: taskId,
    file_id: fileId,
    archive_name: name,
    folder_id: folderId,
    renamed_at_utc: new Date().toISOString(),
    rename_output: renamed.stdout.trim().slice(0, 500),
    move_output: moved.stdout.trim().slice(0, 500),
    readback: { id: readback.id, name: readback.name, parent_id: readback.parent_id || null }
  };
  const file = path.join(root, 'research', 'items', taskId, 'archive-record.json');
  await fs.writeFile(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return record;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = name => args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : null;
  const taskId = opt('task');
  const runId = opt('run');
  if (!taskId || !runId) throw new Error('--task and --run are required');
  const approval = await review(taskId, runId);
  const approvalPath = path.join(ROOT, 'research', 'items', taskId, 'archive-approval.json');
  await fs.mkdir(path.dirname(approvalPath), { recursive: true });
  await fs.writeFile(approvalPath, `${JSON.stringify(approval, null, 2)}\n`, 'utf8');
  let archive = null;
  if (args.includes('--execute')) {
    archive = await executeArchive(taskId, approval, {
      folderId: opt('folder-id'),
      name: opt('name')
    });
  }
  process.stdout.write(`${JSON.stringify({ approval, archive }, null, 2)}\n`);
  if (approval.status !== 'approved') process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(`${JSON.stringify({ error: String(error?.stack || error) })}\n`);
    process.exitCode = 1;
  });
}
