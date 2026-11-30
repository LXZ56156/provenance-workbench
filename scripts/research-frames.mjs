#!/usr/bin/env node
/**
 * Research-only sparse frame extraction from verified PikPak files.
 * Does not claim tasks, change state, or persist signed endpoints.
 * Writes up to three original-resolution PNG stills per task.
 *
 * Usage: node scripts/research-frames.mjs --tasks TW-0118,TW-0580 \
 *   --run catalog-first-20261022-01 --worker visual_tw0118_tw0580
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { readCli } from './lib/pikpak-cli.mjs';
import { archiveMetadata } from './lib/pikpak-archive.mjs';

const PROXY = process.env.RESEARCH_FRAME_PROXY || 'http://127.0.0.1:7897';
const option = (args, name, fallback = null) => args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback;

function endpoint(raw) {
  const file = raw?.file || raw;
  const value = file?.web_content_link || raw?.web_content_link
    || file?.links?.['application/octet-stream']?.url || raw?.links?.['application/octet-stream']?.url;
  const url = new URL(value);
  if (url.protocol !== 'https:' || !/^dl-[A-Za-z0-9-]+\.mypikpak\.com$/i.test(url.hostname)
    || (url.port && url.port !== '443') || url.username || url.password || url.hash) throw new Error('ENDPOINT_NOT_APPROVED');
  return url.href;
}

function runCapture(command, args, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    const timer = setTimeout(() => { child.kill(); reject(new Error('PROCESS_TIMEOUT')); }, timeout);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      code === 0 ? resolve(out) : reject(new Error(`PROCESS_EXIT_${code}`));
    });
  });
}

async function probeDuration(url, expected) {
  const out = await runCapture('ffprobe', ['-v', 'error', '-hide_banner', '-http_proxy', PROXY,
    '-rw_timeout', '15000000', '-select_streams', 'v:0',
    '-show_entries', 'format=duration:stream=width,height', '-of', 'json', '-i', url], 90000);
  const parsed = JSON.parse(out);
  const duration = Number(parsed.format?.duration);
  const width = Number(parsed.streams?.[0]?.width);
  const height = Number(parsed.streams?.[0]?.height);
  if (!Number.isFinite(duration) || duration <= 1) throw new Error('DURATION_PROBE_FAILED');
  if (width !== expected.width || height !== expected.height) throw new Error('PROBE_DIMENSION_MISMATCH');
  return duration;
}

function run(command, args, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] });
    const timer = setTimeout(() => { child.kill(); reject(new Error('PROCESS_TIMEOUT')); }, timeout);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`PROCESS_EXIT_${code}`)); });
  });
}

async function pngMeta(file, expectedWidth, expectedHeight) {
  const data = await fs.readFile(file);
  if (!data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('INVALID_PNG');
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
  if (width !== expectedWidth || height !== expectedHeight) throw new Error('PNG_DIMENSION_MISMATCH');
  return { bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex'), width, height };
}

async function main() {
  const args = process.argv.slice(2);
  const taskIds = (option(args, 'tasks') || '').split(',').map(value => value.trim()).filter(Boolean);
  const runId = option(args, 'run', 'catalog-first-20261022-01');
  const workerId = option(args, 'worker', 'visual');
  if (!taskIds.length) throw new Error('Usage: node scripts/research-frames.mjs --tasks ID,ID --run RUN --worker NAME');
  const outDir = path.join('runs', runId, 'workers', workerId, 'frames');
  await fs.mkdir(outDir, { recursive: true });

  const report = { schema_version: 1, run_id: runId, worker_id: workerId, generated_at_utc: new Date().toISOString(),
    research_only: true, task_state_unchanged: true, signed_endpoint_persisted: false,
    full_media_saved: false, audio_decoded: false, items: [] };

  for (const taskId of taskIds) {
    const row = { task_id: taskId, status: 'blocked', frames: [] };
    try {
      const task = JSON.parse(await fs.readFile(path.join('state', 'tasks', `${taskId}.json`), 'utf8'));
      const member = task.members?.[0];
      if (!member?.file_id) throw new Error('TASK_MEMBER_MISSING');
      const raw = await readCli(['get', member.file_id, '--raw', '-F', 'json']);
      const meta = archiveMetadata(raw);
      const declaredDuration = Number(task.metadata?.duration_seconds);
      const expected = { id: member.file_id, sha1: String(task.sha1 || '').toUpperCase(),
        size: Number(task.metadata?.size_bytes),
        duration: Number.isFinite(declaredDuration) && declaredDuration > 0 ? declaredDuration : null,
        width: Number(task.metadata?.width), height: Number(task.metadata?.height) };
      const liveDuration = Number(meta.duration) > 0 ? Number(meta.duration) : null;
      if (meta.id !== expected.id || meta.sha1 !== expected.sha1 || Number(meta.size) !== expected.size
        || (expected.duration !== null && liveDuration !== expected.duration)
        || Number(meta.width) !== expected.width
        || Number(meta.height) !== expected.height) throw new Error('LIVE_METADATA_CONFLICT');
      const url = endpoint(raw);
      const duration = expected.duration ?? liveDuration ?? await probeDuration(url, expected);
      row.live_metadata = { file_id: meta.id, sha1: meta.sha1, size_bytes: Number(meta.size),
        duration_seconds: liveDuration, width: Number(meta.width), height: Number(meta.height) };
      row.duration_seconds = duration;
      row.duration_source = expected.duration !== null ? 'task_metadata'
        : liveDuration !== null ? 'live_metadata' : 'ffprobe';
      const times = [...new Set([5, Math.round(duration / 2), Math.round(duration) - 4])]
        .filter(seconds => seconds >= 1 && seconds < duration);
      if (!times.length) throw new Error('INSUFFICIENT_DURATION');
      row.timestamps_seconds = times;
      for (const seconds of times) {
        const file = path.join(outDir, `${taskId}-${String(seconds).padStart(6, '0')}s.png`);
        await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-http_proxy', PROXY,
          '-seekable', '1', '-rw_timeout', '15000000', '-ss', String(seconds), '-noautorotate',
          '-i', url, '-map', '0:v:0', '-frames:v', '1', '-an', '-sn', '-dn', '-n', file], 90000);
        const png = await pngMeta(file, expected.width, expected.height);
        row.frames.push({ seconds, path: file.replaceAll('\\', '/'), ...png });
      }
      row.status = 'prepared';
    } catch (error) {
      row.error = String(error?.message || error);
    }
    report.items.push(row);
  }

  const reportPath = path.join('runs', runId, 'workers', workerId, 'research-frames.json');
  await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ report: reportPath, items: report.items.map(item => ({ task_id: item.task_id,
    status: item.status, error: item.error || null, frames: item.frames.length })) }, null, 2));
  if (report.items.some(item => item.status !== 'prepared')) process.exitCode = 2;
}

main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
