#!/usr/bin/env node
/** Update project state after the catalog-first strong-candidate archive. */
import fs from 'node:fs/promises';

const file = 'state/project.json';
const project = JSON.parse(await fs.readFile(file, 'utf8'));
const now = new Date().toISOString();
const runId = 'catalog-first-20261022-01';
const batch = {
  run_id: runId,
  status: 'phase1_strong_candidates_archived',
  updated_at_utc: now,
  catalog_scenes: 23563,
  network_tasks: 140,
  tasks_with_candidates: 128,
  strong_candidates: 5,
  strong_archived: 5,
  tasks_without_candidates: 12,
  remaining_with_candidates: 123,
  score_bands_after_archive: { model_in_name: 32, runtime_or_context: 73, weak: 18 },
  catalog_summary_ref: `runs/${runId}/coordinator/catalog-summary.md`,
  candidate_summary_ref: `runs/${runId}/coordinator/candidate-summary.json`,
  candidate_manifest_ref: `runs/${runId}/coordinator/candidate-manifest.json`,
  visual_confirmation_summary_ref: `runs/${runId}/coordinator/visual-confirmation-summary.json`,
  postarchive_scan_ref: `runs/${runId}/mytwitter-postarchive/checkpoint.json`,
  reconciliation_ref: `runs/${runId}/mytwitter-postarchive/reconciliation.json`,
  found_items: 292,
  my_twitter_source_items: 309,
  drive_index_rows_after: 47867,
  duplicates_left_at_source: [{
    task_id: 'TW-0118', duplicate_review_id: 'TW-0126', file_id: 'VOysnjxAFTWubwUMyusfSCC4o2',
    sha1: 'AAFA5B8A2EE4D614D90F3E80532FE8AEF169A444', reason: 'exact duplicate SHA-1; only one copy moved, no delete'
  }],
  archived: [
    { task_id: 'TW-0052', file_id: 'VP-wSIoMGHtBL9T32LVSICnjo2', scene: "Six-Foot Amazonian's Porn Audition", movie: 'Slut Auditions #02', performers: ['Elena Koshka'], release_date: '2016-11-14', runtime: '57:34', resolution: '3840x2160' },
    { task_id: 'TW-0118', file_id: 'VOzBiODmVXrDxCH3REEvZdS0o2', scene: "Gaping Casey's Rude Asshole Drilled", movie: "Drillin' Hotties #02", performers: ['Casey Calvert'], release_date: '2017-05-09', runtime: '47:11', resolution: '1920x1080' },
    { task_id: 'TW-0229', file_id: 'VOwX2pSHpE4djwvggH6UxwNjo2', scene: "Big-Assed AJ's Enema + Juicy Sodomy", movie: 'Ass Fucking Sessions #02', performers: ['AJ Applegate'], release_date: '2016-09-12', runtime: '1:02:48', resolution: '1920x1080' },
    { task_id: 'TW-0307', file_id: 'VOvLgAOjrGpUIX3IW0wrLJq6o2', scene: 'Asshole Training, Scene #03', movie: 'Asshole Training', performers: ['Casey Calvert'], release_date: '2015-08-21', runtime: '50:19', resolution: '1920x1080' },
    { task_id: 'TW-0580', file_id: 'VP3qdtwFYNzzg6_-sazlO_KTo2', scene: "Gaping Casey's Rude Asshole Drilled", movie: "Drillin' Hotties #02", performers: ['Casey Calvert'], release_date: '2017-05-09', runtime: '47:11', resolution: '1920x1080' }
  ],
  next_actions: {
    candidate_batch: 'Process the remaining 123 network tasks with catalog candidates, starting with model_in_name and exact-runtime groups.',
    no_candidate_batch: 'Recover duration/metadata for TW-0428, TW-0435, TW-0436, TW-0442, TW-0450, TW-0457, TW-0458, TW-0461, TW-0478, TW-0482, TW-0489, TW-0491, then rerun matching.',
    visual_rule: 'Official scene page credit plus unique official static-preview/frame match; no appearance-only naming.'
  }
};
project.catalog_first_20261022 = batch;
project.next_step = '目录优先路线第一波完成：5 个强候选（TW-0052/0118/0229/0307/0580）经官方场次页、官方静态预览和本地整帧唯一匹配后已归档到 My Twitter/found；当前 found 292、My Twitter 源 309、drive-index 47,867 行。下一步处理 123 个非强目录候选（32 个演员名命中、73 个时长/上下文命中、18 个弱候选），并为 12 个无候选网络任务恢复时长/元数据后重跑匹配。';
project.twitter_current_run.found_items = 292;
project.twitter_current_run.latest_archive_readback = {
  task_id: 'TW-0580',
  batch_task_ids: ['TW-0052', 'TW-0118', 'TW-0229', 'TW-0307', 'TW-0580'],
  checked_at_utc: now,
  source_parent_id: 'VNvB8y4nygcAerVbrVeOTGfpo1',
  source_parent_items_after_move: 309,
  source_id_absent: true,
  found_parent_id: 'VOlr3uyZgS8D3xr32COB4c4xo2',
  found_items: 292,
  found_id_count: 5,
  found_name_count: 5,
  found_sha1_count: 5,
  readback_ref: `runs/${runId}/mytwitter-postarchive/checkpoint.json`,
  archive_transaction_refs: [
    `runs/${runId}/cloud-archive/catalog-first-tw-0052-archive-v1.json`,
    `runs/${runId}/cloud-archive/catalog-first-tw-0118-archive-v1.json`,
    `runs/${runId}/cloud-archive/catalog-first-tw-0229-archive-v1.json`,
    `runs/${runId}/cloud-archive/catalog-first-tw-0307-archive-v1.json`,
    `runs/${runId}/cloud-archive/catalog-first-tw-0580-archive-v1.json`
  ]
};
project.my_twitter.last_archive_completed_at_utc = now;
project.my_twitter.latest_archive_parent_postflight = {
  checked_at_utc: now,
  task_id: 'TW-0580',
  batch_task_ids: ['TW-0052', 'TW-0118', 'TW-0229', 'TW-0307', 'TW-0580'],
  file_id: 'VP3qdtwFYNzzg6_-sazlO_KTo2',
  sha1: 'E02A2951830D0424DA0FC6D8C7F143C631F75D9A',
  name: "EvilAngel-Drilllin' Hotties #02-Gaping Casey's Rude Asshole Drilled-Casey Calvert-TwitterClip-@cocotank_e3-Post2026.10.11-Release2017.05.09-1080p.mp4",
  parent_id: 'VOlr3uyZgS8D3xr32COB4c4xo2',
  path: "My Twitter/found/EvilAngel-Drilllin' Hotties #02-Gaping Casey's Rude Asshole Drilled-Casey Calvert-TwitterClip-@cocotank_e3-Post2026.10.11-Release2017.05.09-1080p.mp4",
  source_directory_items_after: 309,
  found_directory_items_after: 292,
  source_listing_complete: true,
  found_listing_complete: true,
  transaction_ref: `runs/${runId}/cloud-archive/catalog-first-tw-0580-archive-v1.json`,
  index_reconciliation_ref: `runs/${runId}/mytwitter-postarchive/reconciliation.json`,
  index_updated: 5,
  index_moved: 5,
  index_renamed: 5,
  content_identity_changes: 0
};
project.my_twitter.next_step = '目录优先第一波已完成，5 个强候选归档到 My Twitter/found。继续 123 个非强目录候选（优先演员名命中与秒级时长组），再处理 12 个无候选网络任务；保持官方文字署名 + 唯一静态预览/整帧对照，不凭外貌单独命名。';
project.updated_at = now;
project.updated_at_utc = now;
await fs.writeFile(file, `${JSON.stringify(project, null, 2)}\n`);
console.log(JSON.stringify({ updated_at_utc: now, found_items: 292, source_items: 309, index_rows: 47867, archived: 5 }, null, 2));
