#!/usr/bin/env node
/**
 * Build a human review queue from an auto run. Read-only: state, task files and
 * the local catalog DB only. No cloud access and no task-state changes.
 *
 * Usage: node scripts/build-review-queue.mjs --run-id auto-phase4-frames-20261025
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { loadState } from './lib/auto-state.mjs';
import { buildFrameIndex } from './lib/auto-pipeline.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function list(name) {
  const values = [];
  for (let index = 0; index < process.argv.length; index++) {
    if (process.argv[index] === `--${name}` && index + 1 < process.argv.length) values.push(process.argv[index + 1]);
  }
  return values;
}
const runId = arg('run-id');
if (!runId) throw new Error('--run-id is required');
const state = loadState(ROOT, runId);
if (!state) throw new Error(`auto run not found: ${runId}`);
const mergeRunIds = list('merge-run-id');
const mergedStates = mergeRunIds.map(id => {
  const merged = loadState(ROOT, id);
  if (!merged) throw new Error(`merge auto run not found: ${id}`);
  return merged;
});
const entriesById = new Map();
for (const current of [...mergedStates, state]) {
  for (const entry of current.tasks || []) entriesById.set(entry.task_id, entry);
}
const entries = [...entriesById.values()];
const outDir = path.resolve(arg('out-dir', path.join(ROOT, 'runs', 'phase4-scale-20261025')));
fs.mkdirSync(outDir, { recursive: true });
const frameIndexFile = path.join(ROOT, 'state', 'auto', 'frame-index.json');
const frameIndex = fs.existsSync(frameIndexFile) ? JSON.parse(fs.readFileSync(frameIndexFile, 'utf8')).tasks || {} : {};
const allFrames = buildFrameIndex(ROOT);
const dbPath = path.join(ROOT, 'data', 'catalog.sqlite');
const db = fs.existsSync(dbPath) ? new DatabaseSync(dbPath) : null;
const previewStmt = db?.prepare(`SELECT p.path FROM previews p JOIN scenes s ON s.id = p.scene_id
  WHERE s.url = ? AND p.status = 'ok' AND p.path IS NOT NULL LIMIT 1`);
const matchesFile = path.join(ROOT, 'research', 'catalogs', 'matches-all.json');
const matches = fs.existsSync(matchesFile) ? JSON.parse(fs.readFileSync(matchesFile, 'utf8')) : { results: [] };
const candidateByTask = new Map((matches.results || []).map(result => [result.task_id, result.candidates?.[0] || null]));

function relative(file) {
  const absolute = path.isAbsolute(file) ? file : path.resolve(ROOT, file);
  return path.relative(ROOT, absolute).replaceAll('\\', '/');
}

const items = [];
for (const entry of entries) {
  if (['applied', 'ready_for_apply'].includes(entry.status)) continue;
  const taskFile = path.join(ROOT, 'state', 'tasks', `${entry.task_id}.json`);
  const task = fs.existsSync(taskFile) ? JSON.parse(fs.readFileSync(taskFile, 'utf8')) : {};
  const chosenUrl = entry.visual?.chosen_url || null;
  const candidatePool = entry.top_candidates?.length ? entry.top_candidates : (entry.visual?.candidates || []);
  const top = (chosenUrl && candidatePool.find(row => row?.scene?.url === chosenUrl))
    || candidatePool[0] || null;
  const fallback = candidateByTask.get(entry.task_id) || null;
  const candidateUrl = top?.scene?.url || fallback?.url || null;
  const candidateTitle = top?.scene?.title || fallback?.title || null;
  const previewPath = candidateUrl && previewStmt ? previewStmt.get(candidateUrl)?.path || null : null;
  const frames = [...new Set([...(allFrames.get(entry.task_id) || []), ...(frameIndex[entry.task_id] || []), ...(entry.frames || [])])]
    .filter(file => fs.existsSync(path.isAbsolute(file) ? file : path.resolve(ROOT, file))).map(relative);
  const item = {
    task_id: entry.task_id,
    task_status: task.status || null,
    task_next_action: task.next_action || null,
    task_name: task.metadata?.name || task.members?.[0]?.path || null,
    auto_status: entry.status,
    reason: entry.reason,
    next_action: entry.next_action,
    resume_condition: entry.resume_condition,
    proposed_name: entry.proposed_name || null,
    candidate_url: candidateUrl,
    candidate_title: candidateTitle,
    candidate_preview_path: previewPath,
    visual_rank: entry.visual_rank || entry.visual?.rank
      || (chosenUrl ? candidatePool.findIndex(row => row?.scene?.url === chosenUrl) + 1 : null),
    signals: top?.signals || entry.visual?.signals || null,
    gate: top?.gate || entry.visual?.gate || null,
    candidate_reviews: candidatePool.slice(0, 5).map(row => ({
      url: row?.scene?.url || null,
      title: row?.scene?.title || null,
      score: row?.score ?? null,
      signals: row?.signals || null,
      auto_confirm_eligible: row?.auto_confirm_eligible === true,
      error: row?.error || null,
      preview_images: row?.preview_images || [],
    })),
    frames,
    frame_count: frames.length,
    review_type: entry.status === 'needs_approval' ? 'approval'
      : entry.reason === 'visual_not_confirmed' ? 'visual'
        : entry.reason === 'no_local_frames' ? 'frames'
          : entry.status === 'needs_visual_check' ? 'visual_input'
            : 'other',
  };
  items.push(item);
}
const order = { visual: 0, approval: 1, visual_input: 2, frames: 3, other: 4 };
items.sort((left, right) => (order[left.review_type] - order[right.review_type])
  || ((right.signals?.sift_inliers || 0) - (left.signals?.sift_inliers || 0))
  || left.task_id.localeCompare(right.task_id));
const counts = {};
for (const item of items) counts[item.review_type] = (counts[item.review_type] || 0) + 1;
const report = { schema_version: 1, run_id: runId, merged_run_ids: mergeRunIds, generated_at_utc: new Date().toISOString(),
  cloud_writes: 0, task_state_changed: false, counts, items };
const jsonFile = path.join(outDir, 'review-queue.json');
fs.writeFileSync(jsonFile, JSON.stringify(report, null, 2));

const lines = [
  `# 人工复核清单 — ${runId}`,
  '',
  `生成：${report.generated_at_utc}`,
  `任务：${items.length}；分类：${Object.entries(counts).map(([key, value]) => `${key}=${value}`).join('，')}`,
  '',
  '> 本清单只读。勾选/修改前先核对任务 revision、证据引用和官方文字；不要降低视觉门或凭外貌自动确认。',
  '',
];
const groups = { visual: '视觉未确认', approval: '视觉通过、待审批', visual_input: '视觉输入/预览缺失', frames: '缺帧', other: '其他阻断' };
for (const [type, title] of Object.entries(groups)) {
  const group = items.filter(item => item.review_type === type);
  if (!group.length) continue;
  lines.push(`## ${title}（${group.length}）`, '');
  for (const item of group) {
    lines.push(`### [ ] ${item.task_id} — ${item.candidate_title || '无候选标题'}`);
    lines.push('');
    lines.push(`- 自动状态：\`${item.auto_status}\` / \`${item.reason}\``);
    lines.push(`- 下一步：${item.next_action}`);
    lines.push(`- 恢复条件：${item.resume_condition || '无'}`);
    lines.push(`- 建议文件名：\`${item.proposed_name || '未生成'}\``);
    lines.push(`- 官方候选：${item.candidate_url || '无'}`);
    if (item.candidate_preview_path) lines.push(`- 候选封面：\`${item.candidate_preview_path}\``);
    if (item.signals) lines.push(`- 视觉信号：\`${JSON.stringify(item.signals)}\``);
    if (item.candidate_reviews?.length > 1) {
      const ranked = item.candidate_reviews.map((row, index) => {
        const signal = row.signals ? `inliers=${row.signals.sift_inliers}, good=${row.signals.sift_good}` : row.error || 'no signal';
        return `#${index + 1} ${row.title || row.url}（${signal}${row.auto_confirm_eligible ? '，过门' : ''}）`;
      });
      lines.push(`- 候选重排：${ranked.join('；')}`);
    }
    lines.push(`- 本地帧（${item.frame_count}）：${item.frames.map(frame => `\`${frame}\``).join('、') || '无'}`);
    lines.push('');
  }
}
const mdFile = path.join(outDir, 'review-queue.md');
fs.writeFileSync(mdFile, `${lines.join('\n')}\n`);
console.log(JSON.stringify({ json: jsonFile, markdown: mdFile, tasks: items.length, counts }, null, 2));
