#!/usr/bin/env node
/**
 * Segment-accurate frame backfill for compilation tasks.
 * Extracts frames at each segment's exact [start_seconds, end_seconds] window
 * into persistent data/twitter-match/frames/<taskId>/ and binds each segment
 * strictly to its own timestamp-matched frames (0 cloud writes).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { defaultHelper } from './prepare-image-frames.mjs';
import { archiveMetadata } from './lib/pikpak-archive.mjs';
import { writeJsonAtomic } from './lib/fs-atomic.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS_FILE = path.join(ROOT, 'runs', 'twitter-match-current', 'results.json');
const FRAMES_ROOT = path.join(ROOT, 'data', 'twitter-match', 'frames');
const RUN_ID = `seg-frames-backfill-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')}`;
const PROXY = process.env.PIKPAK_FRAME_PROXY || 'http://127.0.0.1:7897';

function parseFrameSec(relPath) {
  const m = String(relPath || '').match(/-(\d+(?:\.\d+)?)s(?:-[a-f0-9]+)?\.png$/i);
  return m ? Number(m[1]) : null;
}

function positive(v, fb = null) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fb;
}

async function getLive(fileId) {
  const { stdout } = await execFileAsync(process.env.PIKPAK_BIN || process.env.PIKPAK_EXE || 'pikpak',
    ['get', fileId, '--raw', '-F', 'json'],
    { timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  const raw = JSON.parse(stdout);
  return { ...archiveMetadata(raw), url: raw.web_content_link };
}

function timestampsForSegments(segments, duration) {
  const maxT = Math.max(0.5, duration - 0.3);
  const clamp = t => Number(Math.min(maxT, Math.max(0.2, t)).toFixed(3));
  const wanted = [];
  for (const seg of segments) {
    const s = Number(seg.start_seconds ?? 0);
    const e = Number(seg.end_seconds ?? s);
    if (e - s >= 2.0) {
      wanted.push(clamp(s + 0.3), clamp((s + e) / 2));
    } else {
      wanted.push(clamp(s));
    }
  }
  return [...new Set(wanted)].sort((a, b) => a - b);
}

async function backfillOneTask(task) {
  const taskId = task.task_id;
  const taskPath = path.join(ROOT, 'state', 'tasks', `${taskId}.json`);
  if (!fs.existsSync(taskPath)) return { task_id: taskId, ok: false, error: 'TASK_FILE_MISSING' };
  const taskMeta = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  const member = taskMeta.members?.[0];
  if (!member?.file_id) return { task_id: taskId, ok: false, error: 'FILE_ID_MISSING' };

  const live = await getLive(member.file_id);
  const meta = taskMeta.metadata || {};
  const expectedSize = positive(meta.size_bytes, positive(live.size));
  const expectedWidth = positive(meta.width, positive(live.width));
  const expectedHeight = positive(meta.height, positive(live.height));
  let expectedDuration = positive(meta.duration_seconds, positive(live.duration));
  if (!expectedDuration && live.url) {
    try {
      const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-http_proxy', PROXY,
        '-show_entries', 'format=duration', '-of', 'json', live.url],
        { timeout: 60000, maxBuffer: 1024 * 1024, windowsHide: true });
      expectedDuration = positive(JSON.parse(stdout)?.format?.duration);
    } catch { /* ignore */ }
  }
  if (!expectedDuration) {
    const maxEnd = Math.max(0, ...task.segments.map(s => Number(s.end_seconds || s.start_seconds || 0)));
    if (maxEnd > 0) expectedDuration = maxEnd + 1;
  }
  if (!expectedDuration || !live.url) return { task_id: taskId, ok: false, error: 'METADATA_INCOMPLETE' };

  const tsList = timestampsForSegments(task.segments, expectedDuration);
  const persistentDir = path.join(FRAMES_ROOT, taskId);
  fs.mkdirSync(persistentDir, { recursive: true });

  // Reuse already-extracted persistent frames if within 0.6s of a wanted timestamp
  const existingFiles = fs.readdirSync(persistentDir)
    .filter(n => n.toLowerCase().endsWith('.png'))
    .map(n => ({ path: `data/twitter-match/frames/${taskId}/${n}`, sec: parseFrameSec(n) }))
    .filter(x => x.sec != null);

  const missingTs = tsList.filter(t => !existingFiles.some(ef => Math.abs(ef.sec - t) <= 0.6));
  const batches = [];
  for (let i = 0; i < missingTs.length; i += 16) batches.push(missingTs.slice(i, i + 16));

  let extractedCount = 0;
  for (const batch of batches) {
    const res = await defaultHelper({
      root: ROOT,
      run_id: RUN_ID,
      worker_id: 'auto',
      task_id: taskId,
      url: live.url,
      proxy: PROXY,
      expected_size: expectedSize,
      expected_width: expectedWidth,
      expected_height: expectedHeight,
      duration_seconds: expectedDuration,
      timestamps_seconds: batch,
      frame_concurrency: 3,
      max_frames: batch.length,
      claim_expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
    if (res.status === 'prepared' && Array.isArray(res.frames)) {
      for (const fr of res.frames) {
        const srcAbs = path.resolve(ROOT, fr.path);
        const dstAbs = path.join(persistentDir, path.basename(srcAbs));
        if (fs.existsSync(srcAbs)) {
          fs.copyFileSync(srcAbs, dstAbs);
          extractedCount += 1;
        }
      }
    }
  }

  // Re-read all persistent frames for this task sorted by timestamp
  const allFrames = fs.readdirSync(persistentDir)
    .filter(n => n.toLowerCase().endsWith('.png'))
    .map(n => ({ path: `data/twitter-match/frames/${taskId}/${n}`, sec: parseFrameSec(n) }))
    .filter(x => x.sec != null)
    .sort((a, b) => a.sec - b.sec);

  // Assign each segment strictly to frames inside its [start_seconds, end_seconds] window (or nearest timestamp)
  for (const seg of task.segments) {
    const s = Number(seg.start_seconds ?? 0);
    const e = Number(seg.end_seconds ?? s);
    let matched = allFrames.filter(f => f.sec >= s - 0.8 && f.sec <= e + 0.8);
    if (!matched.length && allFrames.length) {
      const mid = (s + e) / 2;
      matched = [...allFrames].sort((a, b) => Math.abs(a.sec - mid) - Math.abs(b.sec - mid)).slice(0, 1);
    }
    seg.frames = matched.slice(0, 4).map(f => f.path);
  }
  task.frames = allFrames.map(f => f.path);
  task.frame_count = task.frames.length;

  const uniqueF0 = new Set(task.segments.map(s => (s.frames || [])[0]).filter(Boolean)).size;
  return { task_id: taskId, ok: true, segments: task.segments.length, extracted: extractedCount, total_frames: allFrames.length, unique_f0: uniqueF0 };
}

const data = JSON.parse(fs.readFileSync(RESULTS_FILE, 'utf8'));
const targets = (data.tasks || []).filter(t => {
  if (!Array.isArray(t.segments) || t.segments.length < 2) return false;
  const f0s = new Set(t.segments.map(s => (s.frames || [])[0]).filter(Boolean));
  return f0s.size <= 1;
});

console.log(`[seg-backfill] Found ${targets.length} compilation tasks with duplicated segment frames`);
let cursor = 0;
const outcomes = [];
async function worker() {
  while (cursor < targets.length) {
    const tk = targets[cursor++];
    try {
      const out = await backfillOneTask(tk);
      outcomes.push(out);
      console.log(JSON.stringify(out));
    } catch (err) {
      const out = { task_id: tk.task_id, ok: false, error: String(err?.message || err).slice(0, 200) };
      outcomes.push(out);
      console.log(JSON.stringify(out));
    }
  }
}
await Promise.all(Array.from({ length: 3 }, worker));

data.segment_frames_backfilled_at_utc = new Date().toISOString();
writeJsonAtomic(RESULTS_FILE, data, 1);
console.log(`[seg-backfill] Done: ok=${outcomes.filter(x => x.ok).length}/${outcomes.length}`);
