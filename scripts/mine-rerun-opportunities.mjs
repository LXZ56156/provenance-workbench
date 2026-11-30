#!/usr/bin/env node
/**
 * Active Rerun Opportunity Miner for My Twitter tasks.
 *
 * Scans all unarchived, unlocked tasks for high-potential rerun opportunities across:
 * 1. negative_feedback_recovery: Old candidates rejected by user, awaiting fresh recall.
 * 2. catalog_expansion_lead: Task matches newly expanded studio catalogs (PervCity, EvilAngel Mike, etc.).
 * 3. isolated_watermark_unsearched: External studio watermark detected but not yet searched/resolved.
 * 4. quality_frames_upgraded: High quality frames extracted but unranked under latest multi-modal models.
 *
 * Usage:
 *   node scripts/mine-rerun-opportunities.mjs [--limit N] [--apply] [--json]
 */
import './lib/cache-paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  buildFrameIndex, discoverTasks, isUnmatchedTask, readAllTasks,
} from './lib/twitter-workbench.mjs';
import { openCatalogDb } from './lib/catalog-db.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function flag(name) { return process.argv.includes(`--${name}`); }
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  try { fs.renameSync(temporary, file); }
  catch { fs.rmSync(file, { force: true }); fs.renameSync(temporary, file); }
}

const KNOWN_STUDIOS = ['pervcity', 'nympho', 'trueanal', 'evilangel', 'swallowed', 'analonly', 'allanal', 'stroke', 'julesjordan'];

export function mineRerunOpportunities(root = ROOT, options = {}) {
  const allTasks = readAllTasks(root).filter(t => isUnmatchedTask(t));
  const resultsFile = path.join(root, 'runs', 'twitter-match-current', 'results.json');
  const resultsData = readJson(resultsFile, { tasks: [] });
  const resultsById = new Map((resultsData.tasks || []).map(t => [t.task_id, t]));
  const frameIndex = buildFrameIndex(root);

  const groundTruthFile = path.join(root, 'data', 'ground_truth_benchmarks.json');
  const groundTruth = readJson(groundTruthFile, {});
  const lockedIds = new Set(Object.keys(groundTruth));

  const opportunities = [];

  for (const task of allTasks) {
    const taskId = task.task_id;
    if (lockedIds.has(taskId)) continue;

    const res = resultsById.get(taskId) || {};
    if (res.user_locked || res.decision === 'user_confirmed') continue;

    const frames = frameIndex.get(taskId) || [];
    const frameCount = frames.length;
    const candidates = res.candidates || [];
    const bestCand = res.best || (candidates.length ? candidates[0] : null);

    const reasons = [];
    let priority = 0;

    // 1. 用户判错待拯救 (Negative Feedback Recovery)
    const fbPath = path.join(root, 'state/search-feedback', `${taskId}.json`);
    const fb = readJson(fbPath, null);
    const wrongCount = (fb?.events || []).filter(e => e.label === 'wrong').length;
    if (wrongCount > 0) {
      if (!candidates.length || res.stage === 'blocked_no_candidates' || res.stage === 'abstain') {
        reasons.push({
          type: 'negative_feedback_recovery',
          score: 90,
          detail: `用户已排除 ${wrongCount} 个错误候选，当前无有效候选，亟需重新召回`,
        });
        priority = Math.max(priority, 90);
      }
    }

    // 2. 外厂水印待突围 (Isolated Studio Watermark Unsearched)
    const watermarks = res.watermarks || [];
    const hasIsolate = watermarks.some(w => typeof w === 'string' && (w.startsWith('isolate:') || KNOWN_STUDIOS.includes(w)));
    if (hasIsolate || res.blocker === 'isolated_studio_watermark') {
      const isResolved = bestCand && Number(bestCand.score || 0) >= 2.0;
      if (!isResolved) {
        reasons.push({
          type: 'isolated_watermark_unsearched',
          score: 85,
          detail: `检测到特定片商水印 [${watermarks.join(', ')}]，当前尚未实锤匹配`,
        });
        priority = Math.max(priority, 85);
      }
    }

    // 3. 底库扩容盘活机会 (Catalog Expansion Lead)
    const taskName = String((task.metadata || {}).name || '').toLowerCase();
    const actorHints = task.actor_hints || res.actor_hints || [];
    const textCorpus = [taskName, ...actorHints].join(' ').toLowerCase();
    const studioHits = KNOWN_STUDIOS.filter(st => textCorpus.includes(st));
    if (studioHits.length > 0 && (!bestCand || Number(bestCand.score || 0) < 1.8)) {
      reasons.push({
        type: 'catalog_expansion_lead',
        score: 75,
        detail: `文件名/演员线索命中近期全量扩充剧照库片商: ${studioHits.join(', ')}`,
      });
      priority = Math.max(priority, 75);
    }

    // 4. 高清抽帧待重排 (Quality Frames Upgraded)
    const searchedFrames = Number(res.frame_count || 0);
    if (frameCount >= 3 && frameCount > searchedFrames && (!bestCand || Number(bestCand.score || 0) < 2.0)) {
      reasons.push({
        type: 'quality_frames_upgraded',
        score: 65,
        detail: `当前拥有 ${frameCount} 张可用帧，多于旧比对所用 ${searchedFrames} 帧`,
      });
      priority = Math.max(priority, 65);
    }

    // 5. 官方页面落地线索待闭环 (Official Page Leads Unprocessed)
    const officialLeadsPath = path.join(root, 'research', 'items', taskId, 'official-page-leads.json');
    if (fs.existsSync(officialLeadsPath)) {
      const offDoc = readJson(officialLeadsPath, null);
      const hasRanked = (offDoc?.ranked_official || []).length > 0 || Boolean(offDoc?.best);
      const notInCandidates = bestCand?.cast_kind !== 'research_official_page';
      if (hasRanked && notInCandidates && (!bestCand || Number(bestCand.score || 0) < 2.5)) {
        reasons.push({
          type: 'official_page_leads_unprocessed',
          score: 95,
          detail: '已获取官方页面精确落地线索，待注入匹配打擂池',
        });
        priority = Math.max(priority, 95);
      }
    }

    if (reasons.length > 0) {
      opportunities.push({
        task_id: taskId,
        priority,
        stage: res.stage || task.status,
        frame_count: frameCount,
        current_best: bestCand ? { scene_id: bestCand.scene_id, title: bestCand.title, score: bestCand.score } : null,
        reasons,
      });
    }
  }

  opportunities.sort((a, b) => b.priority - a.priority || a.task_id.localeCompare(b.task_id));
  return opportunities;
}

async function main() {
  const limit = Number(arg('limit', '0'));
  const apply = flag('apply');
  const jsonOutput = flag('json');

  const opportunities = mineRerunOpportunities(ROOT);
  const selected = limit > 0 ? opportunities.slice(0, limit) : opportunities;

  const outputDoc = {
    schema_version: 1,
    generated_at_utc: new Date().toISOString(),
    total_opportunities: opportunities.length,
    counts_by_type: {
      negative_feedback_recovery: opportunities.filter(o => o.reasons.some(r => r.type === 'negative_feedback_recovery')).length,
      official_page_leads_unprocessed: opportunities.filter(o => o.reasons.some(r => r.type === 'official_page_leads_unprocessed')).length,
      isolated_watermark_unsearched: opportunities.filter(o => o.reasons.some(r => r.type === 'isolated_watermark_unsearched')).length,
      catalog_expansion_lead: opportunities.filter(o => o.reasons.some(r => r.type === 'catalog_expansion_lead')).length,
      quality_frames_upgraded: opportunities.filter(o => o.reasons.some(r => r.type === 'quality_frames_upgraded')).length,
    },
    opportunities: selected,
  };

  const outPath = path.join(ROOT, 'runs', 'rerun-opportunities.json');
  writeJsonAtomic(outPath, outputDoc);

  if (jsonOutput) {
    console.log(JSON.stringify(outputDoc, null, 2));
    return;
  }

  console.log('========================================================');
  console.log(` 🔍 My Twitter 增量重跑机会主动挖掘报告`);
  console.log(` 总计发现高潜力可重跑任务: ${opportunities.length} 个`);
  console.log(` - 官方页面落地线索待闭环: ${outputDoc.counts_by_type.official_page_leads_unprocessed}`);
  console.log(` - 用户判错亟需补位:       ${outputDoc.counts_by_type.negative_feedback_recovery}`);
  console.log(` - 外厂水印待定向图搜:     ${outputDoc.counts_by_type.isolated_watermark_unsearched}`);
  console.log(` - 底库扩容盘活潜在线索:   ${outputDoc.counts_by_type.catalog_expansion_lead}`);
  console.log(` - 高清抽帧待多模态重排:   ${outputDoc.counts_by_type.quality_frames_upgraded}`);
  console.log(` 报告已生成至: runs/rerun-opportunities.json`);
  console.log('========================================================');

  if (selected.length > 0) {
    console.log(`Top 5 优先推荐重跑任务:`);
    for (const item of selected.slice(0, 5)) {
      console.log(` • [${item.task_id}] (优先级: ${item.priority}) ${item.reasons.map(r => r.detail).join(' | ')}`);
    }
  }

  if (apply && selected.length > 0) {
    const taskIds = selected.map(o => o.task_id);
    console.log(`\n>>> 正在自动分发重跑这 ${taskIds.length} 个任务...`);
    const runnerScript = path.join(ROOT, 'scripts', 'twitter-workbench-run.mjs');
    const child = spawn(process.execPath, [
      runnerScript,
      '--stages', 'frames,match,image_search,leads,segments',
      '--tasks', taskIds.join(','),
      '--force', '--fresh',
    ], { stdio: 'inherit', cwd: ROOT });
    child.on('close', code => {
      console.log(`\n>>> 重跑执行完成，退出码: ${code}`);
      process.exit(code);
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(err => {
    console.error('Miner error:', err);
    process.exit(1);
  });
}
