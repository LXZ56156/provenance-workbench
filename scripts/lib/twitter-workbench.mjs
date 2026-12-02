/**
 * Shared logic for the My Twitter workbench data front-end.
 *
 * Pure helpers only: no cloud writes, no task-state mutation. The runner
 * (`scripts/twitter-workbench-run.mjs`) is responsible for writing.
 */
import fs from 'node:fs';
import path from 'node:path';

export const MY_TWITTER_ROOT_ID = 'VNvB8y4nygcAerVbrVeOTGfpo1';
export const MY_TWITTER_ROOT_NAME = 'My Twitter';
export const FINAL_NAME_MARKER = '-TwitterClip-';

const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.wmv', '.flv', '.mpeg', '.mpg', '.ts',
]);
const SHA1 = /^[A-Fa-f0-9]{40}$/;
const FRAME_TASK = /^(TW-\d+)-/i;

export function isFinalName(name) {
  return String(name || '').includes(FINAL_NAME_MARKER);
}

export function isVideo(file) {
  const mime = String(file?.mime_type || '').toLowerCase();
  if (mime.startsWith('video/')) return true;
  const name = String(file?.name || '').toLowerCase();
  const extension = path.extname(name);
  return VIDEO_EXTENSIONS.has(extension);
}

export function taskHasFinalName(task) {
  return (task?.members || []).some(member => isFinalName(member?.path));
}

export function isUnmatchedTask(task) {
  return Boolean(task)
    && task.status !== 'complete'
    && task.status !== 'archived'
    && !taskHasFinalName(task);
}

export function readAllTasks(root) {
  const directory = path.join(root, 'state/tasks');
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory)
    .filter(name => /^TW-.*\.json$/.test(name))
    .map(name => {
      try { return JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); }
      catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => String(a.task_id).localeCompare(String(b.task_id)));
}

export function discoverTasks(root) {
  return readAllTasks(root).filter(task => isUnmatchedTask(task));
}

export function nextTaskNumber(tasks) {
  let maximum = 0;
  for (const task of tasks || []) {
    const match = /^TW-(\d+)$/.exec(String(task?.task_id || ''));
    if (match) maximum = Math.max(maximum, Number(match[1]));
  }
  return maximum + 1;
}

export function buildFrameIndex(root) {
  const index = new Map();
  const seen = new Set();
  const patterns = ['data/twitter-match/frames/**/*.png', 'runs/**/frames/**/*.png'];
  for (const pattern of patterns) {
    let matches = [];
    try {
      matches = typeof fs.globSync === 'function'
        ? fs.globSync(pattern, { cwd: root })
        : [];
    } catch {
      matches = [];
    }
    for (const relative of matches) {
      const match = FRAME_TASK.exec(path.basename(relative));
      if (!match) continue;
      const taskId = match[1].toUpperCase();
      const value = String(relative).replaceAll('\\', '/');
      if (seen.has(value)) continue;
      seen.add(value);
      if (!index.has(taskId)) index.set(taskId, []);
      index.get(taskId).push(value);
    }
  }
  return index;
}

export function selectTasksNeedingFrames(tasks, frameIndex, minimum = 3) {
  return (tasks || [])
    .filter(task => isUnmatchedTask(task))
    .filter(task => (frameIndex.get(task.task_id) || []).length < minimum)
    .map(task => task.task_id)
    .sort();
}

export function selectNoFrameTasks(tasks, frameIndex) {
  return selectTasksNeedingFrames(tasks, frameIndex, 1);
}

export function readScanFiles(scanDir) {
  const checkpointPath = path.join(scanDir, 'checkpoint.json');
  const checkpoint = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
  if (!checkpoint || checkpoint.version !== 1 || !checkpoint.directories) {
    const error = new Error('INVALID_SCAN_CHECKPOINT');
    error.code = 'INVALID_SCAN_CHECKPOINT';
    throw error;
  }
  const directories = Object.values(checkpoint.directories);
  const pending = directories.filter(directory => !directory.complete && !directory.excluded);
  if (pending.length) {
    const error = new Error('SCAN_INCOMPLETE');
    error.code = 'SCAN_INCOMPLETE';
    throw error;
  }
  const files = [];
  for (const directory of directories) {
    for (const reference of directory.page_refs || []) {
      if (!/^pages\/[A-Za-z0-9_.-]+\.json$/.test(reference)) {
        const error = new Error('INVALID_SCAN_PAGE_REF');
        error.code = 'INVALID_SCAN_PAGE_REF';
        throw error;
      }
      const page = JSON.parse(fs.readFileSync(path.join(scanDir, reference), 'utf8'));
      if (page.parent_id !== directory.parent_id) {
        const error = new Error('INVALID_SCAN_PAGE_PARENT');
        error.code = 'INVALID_SCAN_PAGE_PARENT';
        throw error;
      }
      for (const file of page.files || []) files.push(file);
    }
  }
  return { checkpoint, files };
}

export function planIngest({ scanFiles, tasks, rootId, nextId = nextTaskNumber(tasks) }) {
  const existingFileIds = new Set();
  const existingSha1 = new Set();
  for (const task of tasks || []) {
    for (const member of task.members || []) {
      if (member?.file_id) existingFileIds.add(member.file_id);
    }
    const sha1 = String(task?.sha1 || '').toUpperCase();
    if (SHA1.test(sha1)) existingSha1.add(sha1);
  }

  const skipped = [];
  const groups = new Map();
  for (const file of scanFiles || []) {
    if (file?.kind !== 'drive#file') continue;
    if (file.parent_id !== rootId) continue;
    if (isFinalName(file.name)) {
      skipped.push({ file_id: file.id, name: file.name, reason: 'final_name' });
      continue;
    }
    if (!isVideo(file)) {
      skipped.push({ file_id: file.id, name: file.name, reason: 'not_video' });
      continue;
    }
    const sha1 = String(file.hash || '').toUpperCase();
    if (!SHA1.test(sha1)) {
      skipped.push({ file_id: file.id, name: file.name, reason: 'missing_sha1' });
      continue;
    }
    if (existingFileIds.has(file.id)) {
      skipped.push({ file_id: file.id, name: file.name, reason: 'already_in_task' });
      continue;
    }
    if (existingSha1.has(sha1)) {
      skipped.push({ file_id: file.id, name: file.name, reason: 'duplicate_sha' });
      continue;
    }
    if (!groups.has(sha1)) groups.set(sha1, []);
    groups.get(sha1).push(file);
  }

  const create = [];
  let id = nextId;
  const ordered = [...groups.entries()].sort((a, b) =>
    String(a[1][0]?.name || '').localeCompare(String(b[1][0]?.name || '')));
  for (const [sha1, files] of ordered) {
    create.push({ task_id: `TW-${String(id).padStart(4, '0')}`, sha1, files });
    id += 1;
  }
  return { create, skipped, nextId: id };
}

export function taskStub({ taskId, sha1, files, rootName = MY_TWITTER_ROOT_NAME, scanRef, ingestRef, now }) {
  const members = files.map((file, index) => ({
    review_id: index === 0 ? taskId : `${taskId}-D${index + 1}`,
    file_id: file.id,
    path: `${rootName}/${file.name}`,
  }));
  const first = files[0];
  return {
    schema_version: 1,
    task_id: taskId,
    revision: 1,
    status: 'hold',
    next_action: 'extract_full_frames',
    blocker: null,
    resume_condition: 'pending_initial_visual_matching',
    evidence_refs: [scanRef, ingestRef].filter(Boolean),
    source_group: 'TW',
    sha1: String(sha1).toUpperCase(),
    members,
    metadata: {
      name: first?.name || '',
      duration_seconds: String(first?.params?.duration ?? ''),
      width: String(first?.params?.width ?? ''),
      height: String(first?.params?.height ?? ''),
      size_bytes: String(first?.size ?? ''),
    },
    state_verified_at: null,
    updated_at: now,
    migration: {
      source: 'twitter-workbench-ingest',
      note: 'Created from a complete live scan; no cloud write.',
    },
  };
}
