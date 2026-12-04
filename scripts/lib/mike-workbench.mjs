/**
 * Loopback-only Mike strong-match review workbench.
 *
 * Shows local frames, candidate galleries and scene-sprite evidence. A click
 * writes a local label under data/mike/labels; it never writes the cloud and
 * never creates an archive approval.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { openCatalogDb } from './catalog-db.mjs';
import { loadSceneCloudMap, openDriveState } from './drive-state.mjs';
import { writeJsonAtomic as writeJsonAtomicSafe } from './fs-atomic.mjs';
import { handlePikPakAuthRoutes, isAuthError, readCli } from './pikpak-cli.mjs';
import { clearSceneFeedback, feedbackForTask, recordLabelFeedback } from './search-feedback.mjs';
import { buildPlayerLaunch, resolvePlayTarget } from './stream-proxy.mjs';
import { checkServicesStatus, ensureWorkspaceServices, handleUiPrefsRequest, serveSharedAsset } from './workspace-services.mjs';

const DEFAULT_POTPLAYER = 'D:\\Soft\\PotPlayer\\PotPlayerMini64.exe';

const LABELS = new Set(['correct', 'wrong', 'partial', 'unsure']);
const LABEL_TEXT = { correct: '正确', wrong: '错误', partial: '部分正确', unsure: '存疑', ignore: '忽略' };

const externalJsonCache = new Map();
function readJsonCached(file) {
  try {
    const stat = fs.statSync(file);
    const cached = externalJsonCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.value;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    externalJsonCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
    if (externalJsonCache.size > 2000) {
      for (const key of externalJsonCache.keys()) { externalJsonCache.delete(key); if (externalJsonCache.size <= 1000) break; }
    }
    return value;
  } catch { return null; }
}
function normalizeTaskSegments(task) {
  if (!task || task.segments == null) return task;
  if (Array.isArray(task.segments)) return task;
  if (typeof task.segments === 'object') {
    const entries = Object.entries(task.segments)
      .map(([key, seg]) => {
        const start = Number(key);
        const startNum = Number.isFinite(start) ? start : 0;
        const row = (seg && typeof seg === 'object') ? seg : {};
        const end = Number(row.end_seconds);
        const endNum = Number.isFinite(end) ? end : startNum;
        const cand = row.match || ((row.scene_id || row.title) ? {
          scene_id: row.scene_id || null,
          title: row.title || null,
          studio: row.studio || null,
          url: row.url || null,
          previews: Array.isArray(row.previews) ? row.previews : [],
          auto_scene_match: true,
          confidence: 'high',
        } : null);
        return {
          segment_id: row.segment_id || `${task.task_id || 'seg'}-seg-${key}`,
          start_seconds: startNum,
          end_seconds: endNum,
          frames: Array.isArray(row.frames) ? row.frames : [],
          performers: Array.isArray(row.performers) ? row.performers : [],
          studios: Array.isArray(row.studios) ? row.studios : (row.studio ? [row.studio] : []),
          candidates: Array.isArray(row.candidates) ? row.candidates : (cand ? [cand] : []),
          match: cand,
          status: row.status || (cand ? 'auto_accept' : 'needs_review'),
          reason: row.reason || 'user_confirmed_correct',
        };
      })
      .sort((a, b) => a.start_seconds - b.start_seconds);
    task.segments = entries;
  } else {
    task.segments = [];
  }
  return task;
}
const catalogPreviewCache = new Map();
function catalogPreviewsFor(root, sceneId, sharedDb = null) {
  const key = `${root}|${sceneId}`;
  if (catalogPreviewCache.has(key)) return catalogPreviewCache.get(key);
  let previews = [];
  let ownDb = null;
  try {
    const db = sharedDb || (ownDb = openCatalogDb(path.join(root, 'data/catalog.sqlite')));
    const rows = db.prepare("SELECT path, width FROM previews WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL ORDER BY COALESCE(width, 0) DESC, url")
      .all(sceneId);
    const large = rows.filter(row => Number(row.width || 0) >= 240);
    previews = (large.length ? large : rows).map(row => row.path);
  } catch { /* catalog unavailable: keep the candidate visible without previews */ }
  finally {
    if (ownDb) { try { ownDb.close(); } catch {} }
  }
  if (catalogPreviewCache.size > 5000) catalogPreviewCache.clear();
  catalogPreviewCache.set(key, previews);
  return previews;
}
function loadEquivalentsMap(root) {
  const payload = readJsonCached(path.join(root, 'data/catalog-explorer/scene-equivalents.json'));
  const map = new Map();
  for (const group of payload?.groups || []) {
    const members = group.members || [];
    for (const m of members) {
      if (!m?.scene_id) continue;
      map.set(m.scene_id, {
        group_id: group.group_id,
        canonical_scene_id: group.canonical_scene_id,
        is_canonical: Boolean(m.is_canonical),
        others: members.filter(x => x.scene_id && x.scene_id !== m.scene_id),
      });
    }
  }
  return map;
}

function attachExternalData(value, root, labelsDir = null) {
  const eqMap = loadEquivalentsMap(root);
  let sceneCloudMap = new Map();
  const cloudBySha1 = new Map();
  let sharedCatalogDb = null;
  try {
    const catPath = path.join(root, 'data/catalog.sqlite');
    if (fs.existsSync(catPath)) sharedCatalogDb = openCatalogDb(catPath);
  } catch { sharedCatalogDb = null; }
  try {
    const driveStateFile = path.join(root, 'data/drive-state.sqlite');
    if (fs.existsSync(driveStateFile)) {
      const dsDb = openDriveState(driveStateFile, { readOnly: true });
      try {
        sceneCloudMap = loadSceneCloudMap(dsDb);
        const rows = dsDb.prepare(`
          SELECT file_id, name, path, sha1, size, duration, width, height
          FROM cloud_files
          WHERE trashed = 0 AND kind = 'file' AND sha1 IS NOT NULL AND sha1 != ''
        `).all();
        const rankRow = row => {
          const p = String(row.path || '');
          const tier = p.startsWith('My Twitter/') ? 3 : (!p.startsWith('_trash/') ? 2 : 0);
          return tier * 1e12 + (Number(row.height || 0) * 1e6) + (Number(row.size || 0) / 1e6);
        };
        for (const r of rows) {
          const key = String(r.sha1 || '').trim().toUpperCase();
          if (!key) continue;
          const prev = cloudBySha1.get(key);
          if (!prev || rankRow(r) > rankRow(prev)) {
            cloudBySha1.set(key, {
              file_id: r.file_id,
              name: r.name,
              path: r.path,
              sha1: key,
              size: r.size,
              duration: r.duration,
              width: r.width,
              height: r.height,
            });
          }
        }
      } finally {
        dsDb.close();
      }
    }
  } catch { /* drive-state optional in isolated tests */ }
  const mergeEquivalentCandidates = (list, preferredSceneId = null) => {
    if (!Array.isArray(list) || !list.length) return list;
    const byGroup = new Map();
    const result = [];
    for (const cand of list) {
      const eq = cand?.scene_id ? eqMap.get(cand.scene_id) : null;
      if (!eq) {
        result.push(cand);
        continue;
      }
      cand.eq_group_id = eq.group_id;
      cand.equivalent_aliases = eq.others;
      const existingIdx = byGroup.get(eq.group_id);
      if (existingIdx == null) {
        byGroup.set(eq.group_id, result.length);
        result.push(cand);
      } else {
        const prev = result[existingIdx];
        const prevPreferred = preferredSceneId && prev.scene_id === preferredSceneId;
        const currPreferred = preferredSceneId && cand.scene_id === preferredSceneId;
        const replace = currPreferred || (!prevPreferred && eq.is_canonical && !eqMap.get(prev.scene_id)?.is_canonical);
        if (replace) {
          const mergedPreviews = [...new Set([...(cand.previews || []), ...(prev.previews || [])])].slice(0, 9);
          cand.previews = mergedPreviews;
          cand.preview_count = mergedPreviews.length;
          result[existingIdx] = cand;
        } else {
          const mergedPreviews = [...new Set([...(prev.previews || []), ...(cand.previews || [])])].slice(0, 9);
          prev.previews = mergedPreviews;
          prev.preview_count = mergedPreviews.length;
        }
      }
    }
    return result;
  };

  try {
  const pathExistsMemo = new Map();
  const fileExists = rel => {
    if (pathExistsMemo.has(rel)) return pathExistsMemo.get(rel);
    const ok = fs.existsSync(path.join(root, rel));
    pathExistsMemo.set(rel, ok);
    return ok;
  };
  for (const task of value.tasks) {
    normalizeTaskSegments(task);
    task.ignored = fs.existsSync(path.join(root, 'data/twitter-match/ignore', `${task.task_id}.json`));
    const persistedRejected = readPersistedRejected(root, task.task_id);
    if (persistedRejected.length) {
      task.rejected_candidates = Array.isArray(task.rejected_candidates) ? task.rejected_candidates : [];
      for (const candidate of persistedRejected) {
        if (!task.rejected_candidates.some(item => sameCandidateIdentity(item, candidate))) {
          task.rejected_candidates.push(candidate);
        }
      }
    }
    let saved = null;
    if (labelsDir) {
      task.search_feedback = feedbackForTask(root, task.task_id, { labelsDir });
      // 用户已确认的候选不能被后续重跑/重新召回覆盖：标签仍在，但候选池里
      // 已经没有它时，补回列表，避免界面回退到 best 显示成别的场景。
      saved = readJson(path.join(root, labelsDir, `${task.task_id}.json`), null);
      const judgedScene = saved?.judged_scene_id || saved?.scene_id || null;
      if (saved?.label === 'correct' && judgedScene
        && !(task.candidates || []).some(item => item.scene_id === judgedScene)) {
        task.candidates = Array.isArray(task.candidates) ? task.candidates : [];
        task.candidates.unshift({
          scene_id: judgedScene,
          title: saved.candidate_title || judgedScene,
          url: saved.candidate_url || null,
          cast_kind: saved.cast_kind || null,
          previews: catalogPreviewsFor(root, judgedScene),
          confidence: 'user_confirmed',
          score: null,
          user_confirmed: true,
          restored_from_label: true,
        });
      }
    }
    // Some candidate channels used to drop `previews` even though the local
    // catalog already had verified stills. VLM also skips preview-less
    // candidates, so backfill before rendering instead of showing an empty card.
    const backfillPreviews = candidate => {
      if (!candidate || !candidate.scene_id) return;
      const usable = value => value && !String(value).startsWith('sprite:')
        && fileExists(value);
      const existing = [...new Set((candidate.previews || []).filter(usable))];
      if (existing.length >= 2) {
        candidate.previews = existing.slice(0, 9);
      } else {
        // A backfill may have added stills after the results file was written;
        // merge them with the stale single preview instead of shadowing them.
        const found = [...new Set(catalogPreviewsFor(root, candidate.scene_id, sharedCatalogDb).filter(usable))];
        const merged = [...new Set([...existing, ...found])];
        if (merged.length) candidate.previews = merged.slice(0, 9);
        else if (!Array.isArray(candidate.previews)) candidate.previews = [];
      }
      candidate.preview_count = (candidate.previews || []).length;
      candidate.preview_limited = candidate.preview_count < 2;
      if (!candidate.preview_count) candidate.preview_missing = true;
      else delete candidate.preview_missing;
    };
    for (const candidate of task.candidates || []) backfillPreviews(candidate);
    backfillPreviews(task.best);
    task.candidates = mergeEquivalentCandidates(task.candidates, saved?.scene_id || null);
    for (const segment of Array.isArray(task.segments) ? task.segments : []) {
      backfillPreviews(segment.match);
      for (const candidate of segment.candidates || []) backfillPreviews(candidate);
      segment.candidates = mergeEquivalentCandidates(segment.candidates, segment.match?.scene_id || null);
    }

    const text = readJsonCached(path.join(root, 'research/items', task.task_id, 'image-text-candidates.json'));
    if (text) {
      task.external_leads = (text.external_leads || []).slice(0, 10);
      task.text_context_performers = text.context_performers || [];
      task.no_catalog_lead_reason = text.no_catalog_lead_reason || null;
    }
    const official = readJsonCached(path.join(root, 'research/items', task.task_id, 'official-page-leads.json'));
    if (official) {
      task.official_page_lookup = {
        status: official.status || null,
        provider: official.provider || null,
        leads: (official.leads || []).slice(0, 10),
        best: official.best || null,
      };
    }
    const segLabelsFile = path.join(root, labelsDir || 'data/twitter-match/labels', `${task.task_id}.segments.json`);
    const segLabels = readJsonCached(segLabelsFile)?.segments || {};
    if (Array.isArray(task.segments)) {
      for (const segment of task.segments) {
        const key = String(Number(segment.start_seconds));
        const saved = segLabels[key];
        if (saved && saved.label === 'correct' && (saved.scene_id || saved.audit_title)) {
          if (segment.match && saved.audit_title && segment.match.title !== saved.audit_title) {
            const matchingCand = (segment.candidates || []).find(c =>
              (saved.scene_id && c.scene_id === saved.scene_id) ||
              (saved.audit_title && c.title === saved.audit_title)
            );
            if (matchingCand) {
              segment.match = matchingCand;
            } else if (saved.audit_title) {
              segment.match.title = saved.audit_title;
              if (saved.scene_id) segment.match.scene_id = saved.scene_id;
              if (saved.candidate_url) segment.match.url = saved.candidate_url;
            }
          }
        }
      }
    }
    const taskSha1 = String(task.sha1 || readJsonCached(path.join(root, 'state/tasks', `${task.task_id}.json`))?.sha1 || '').trim().toUpperCase();
    if (taskSha1) {
      task.sha1 = taskSha1;
      const srcFile = cloudBySha1.get(taskSha1);
      if (srcFile) task.source_cloud_file = srcFile;
    }
    const targetSceneId = task.vlm?.matched_scene_id || task.auto?.scene_id || task.best?.scene_id || null;
    if (targetSceneId) {
      const scEntry = sceneCloudMap.get(targetSceneId) || null;
      const cloudMatches = Array.isArray(scEntry) ? scEntry : (scEntry ? [scEntry] : []);
      task.cloud_coverage = {
        scene_id: targetSceneId,
        complete_in_cloud: cloudMatches.some(item => !String(item?.file?.path || item?.path || item?.path_hint || '').includes('Twitter')),
        cloud_files: cloudMatches.slice(0, 5),
      };
    }
  }
  } finally {
    if (sharedCatalogDb) { try { sharedCatalogDb.close(); } catch {} }
  }
  return value;
}
function readResults(file, root = null, labelsDir = null) {
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(value.tasks)) throw new Error('results.tasks missing');
  for (const task of value.tasks) normalizeTaskSegments(task);
  return root ? attachExternalData(value, root, labelsDir) : value;
}
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function candidateMatchesLabel(candidate, label) {
  if (!candidate || !label) return false;
  if (label.scene_id && String(candidate.scene_id || '') === String(label.scene_id)) return true;
  if (label.candidate_url && candidate.url === label.candidate_url) return true;
  if ((label.candidate_title || label.audit_title)
      && candidate.title === (label.candidate_title || label.audit_title)) return true;
  return false;
}
function sameCandidateIdentity(left, right) {
  if (!left || !right) return false;
  if (left.scene_id && right.scene_id && String(left.scene_id) === String(right.scene_id)) return true;
  if (left.auto_scene_id && right.scene_id && String(left.auto_scene_id) === String(right.scene_id)) return true;
  if (right.auto_scene_id && left.scene_id && String(left.scene_id) === String(right.auto_scene_id)) return true;
  if (left.url && right.url && left.url === right.url) return true;
  if (left.title && right.title && left.title === right.title) return true;
  return false;
}
function rejectedCandidatesFile(root, taskId) {
  return path.join(root, 'data/twitter-match/rejected-candidates', `${taskId}.json`);
}
function readPersistedRejected(root, taskId) {
  const saved = readJson(rejectedCandidatesFile(root, taskId), null);
  return Array.isArray(saved?.candidates) ? saved.candidates : [];
}
function persistRejectedCandidate(root, taskId, candidate) {
  if (!candidate || (!candidate.scene_id && !candidate.url && !candidate.title)) return false;
  const list = readPersistedRejected(root, taskId);
  if (list.some(item => sameCandidateIdentity(item, candidate))) return false;
  writeJsonAtomic(rejectedCandidatesFile(root, taskId), {
    schema_version: 1, task_id: taskId, updated_at_utc: new Date().toISOString(),
    cloud_writes: 0, candidates: [...list, candidate].slice(-50),
  });
  return true;
}
function removePersistedRejected(root, taskId, matcher) {
  const list = readPersistedRejected(root, taskId);
  const kept = list.filter(item => !matcher(item));
  if (kept.length === list.length) return false;
  writeJsonAtomic(rejectedCandidatesFile(root, taskId), {
    schema_version: 1, task_id: taskId, updated_at_utc: new Date().toISOString(),
    cloud_writes: 0, candidates: kept,
  });
  return true;
}
function applyWrongLabelToTask(task, label) {
  if (!task || !label) return 0;
  let removed = 0;
  let bestChanged = false;
  if (Array.isArray(task.candidates)) {
    task.rejected_candidates = Array.isArray(task.rejected_candidates) ? task.rejected_candidates : [];
    const marked = [];
    task.candidates = task.candidates.filter(candidate => {
      if (!candidateMatchesLabel(candidate, label)) return true;
      marked.push(candidate); return false;
    });
    for (const candidate of marked) {
      const already = task.rejected_candidates.some(x => candidateMatchesLabel(x, {
        scene_id: candidate.scene_id, candidate_url: candidate.url, candidate_title: candidate.title,
      }));
      if (!already) task.rejected_candidates.push(candidate);
    }
    removed += marked.length;
  }
  if (candidateMatchesLabel(task.best, label)) {
    bestChanged = true;
    task.best = (task.candidates || [])[0] || null;
    if (task.best) task.best.review_match = true;
    task.stage = task.best ? 'needs_review' : 'blocked_no_candidates';
    task.stage_text = task.best ? '待复核' : '无候选';
    task.decision = 'needs_review';
    task.auto = { ...(task.auto || {}), auto_scene_match: false, reason: 'user_wrong_candidate' };
  }
  for (const segment of (Array.isArray(task.segments) ? task.segments : [])) {
    const current = Array.isArray(segment.candidates) ? segment.candidates : [];
    const kept = current.filter(candidate => !candidateMatchesLabel(candidate, label));
    segment.rejected_candidates = segment.rejected_candidates || [];
    const rejectedNow = current.filter(c => candidateMatchesLabel(c, label));
    for (const rc of rejectedNow) {
      if (!segment.rejected_candidates.some(x => candidateMatchesLabel(x, rc))) {
        segment.rejected_candidates.push(rc);
      }
    }
    if (kept.length !== current.length) {
      removed += current.length - kept.length;
      segment.candidates = kept;
      segment.feedback_excluded = Number(segment.feedback_excluded || 0) + (current.length - kept.length);
    }
    if (candidateMatchesLabel(segment.match, label)) {
      if (segment.match && !segment.rejected_candidates.some(x => candidateMatchesLabel(x, segment.match))) {
        segment.rejected_candidates.push(segment.match);
      }
      segment.match = kept[0] || null;
      segment.status = segment.match ? 'needs_review' : 'blocked_no_candidates';
      segment.reason = 'user_wrong_candidate';
      task.stage = 'needs_review';
      task.stage_text = '合集待复核';
    }
  }
  if (removed) {
    task.feedback_excluded = Number(task.feedback_excluded || 0) + removed;
  }
  if (removed || bestChanged) task.feedback_applied_at_utc = new Date().toISOString();
  return removed || (bestChanged ? 1 : 0);
}
function safeRelative(root, target) {
  if (typeof target !== 'string' || !target) return null;
  const absolute = path.resolve(root, target);
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  if (!/\.(png|jpe?g|webp)$/i.test(absolute)) return null;
  return relative.replaceAll('\\', '/');
}
function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}
function writeJsonAtomic(file, value) {
  writeJsonAtomicSafe(file, value, 2);
}
function readBody(request, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; if (body.length > limit) { reject(new Error('BODY_TOO_LARGE')); request.destroy(); } });
    request.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('INVALID_JSON')); } });
    request.on('error', reject);
  });
}
function imageResponse(root, requestUrl, response) {
  const relative = safeRelative(root, requestUrl.searchParams.get('path'));
  if (!relative) { response.writeHead(403); response.end('forbidden'); return; }
  const absolute = path.resolve(root, relative);
  if (!fs.existsSync(absolute)) { response.writeHead(404); response.end('not found'); return; }
  const lower = absolute.toLowerCase();
  const type = lower.endsWith('.png') ? 'image/png' : lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
  response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
  fs.createReadStream(absolute).pipe(response);
}
function findTask(results, taskId) {
  return (results.tasks || []).find(task => task.task_id === taskId) || null;
}
function findSegment(task, startSeconds) {
  normalizeTaskSegments(task);
  return (Array.isArray(task?.segments) ? task.segments : []).find(segment => Number(segment.start_seconds) === Number(startSeconds)) || null;
}
function labelFile(root, labelsDir, taskId) {
  return path.join(root, labelsDir, `${taskId}.json`);
}
function segmentLabelFile(root, labelsDir, taskId) {
  return path.join(root, labelsDir, `${taskId}.segments.json`);
}
function projectFile(root, relative) {
  if (typeof relative !== 'string' || !relative) return null;
  const absolute = path.resolve(root, relative);
  const value = path.relative(root, absolute);
  if (!value || value.startsWith('..') || path.isAbsolute(value)) return null;
  return absolute;
}
function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}
function frameSecondsValue(value) {
  const match = String(value || '').match(/-(\d+(?:\.\d+)?)s\.(?:png|jpe?g|webp)$/i);
  return match ? Number(match[1]) : null;
}
function imageSearchDetail(runState, root) {
  const ref = runState?.stages?.image_search?.state_ref
    || runState?.stages?.image_search?.pilot_ref;
  if (!ref) return null;
  const pilot = readJson(projectFile(root, ref), null);
  if (!pilot) return null;
  const source = Array.isArray(pilot.tasks) ? pilot.tasks : Object.values(pilot.tasks || {});
  return {
    run_id: pilot.run_id || null,
    totals: pilot.totals || {},
    error_count: pilot.error_count || 0,
    stop_reason: pilot.stop_reason || null,
    tasks: source.map(task => ({
      task_id: task.task_id || null,
      status: task.status || null,
      stage: task.stage || null,
      frames: (task.frames || []).map(frame => ({
        path: frame.path,
        time_seconds: frameSecondsValue(frame.path),
        status: frame.status || null,
        blocked_reason: frame.blocked_reason || null,
        error: frame.error || null,
        matches: Array.isArray(frame.official_matches) ? frame.official_matches.length : 0,
        engines: (frame.engines || []).map(engine => ({
          engine: engine.engine, status: engine.status, next_action: engine.next_action || null,
        })),
        blocked_engines: (frame.blocked_engines || []).map(engine => ({
          engine: engine.engine, status: engine.status,
        })),
      })),
    })),
  };
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

const WORKBENCH_PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../apps/mike-workbench/public');
const WORKBENCH_STATIC_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
};

function serveWorkbenchAsset(pathname, response) {
  if (pathname !== '/style.css' && pathname !== '/app.js') return false;
  const resolved = path.join(WORKBENCH_PUBLIC_DIR, pathname.slice(1));
  if (!fs.existsSync(resolved)) return false;
  const ext = path.extname(resolved).toLowerCase();
  response.writeHead(200, {
    'content-type': WORKBENCH_STATIC_TYPES[ext] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  fs.createReadStream(resolved).pipe(response);
  return true;
}

function html(pageTitle = 'Mike 强匹配', { runControls = false } = {}) {
  const runCard = runControls
    ? "<details id=\"runControlsDetails\" class=\"side-collapse\"><summary class=\"side-collapse-head\"><span class=\"side-collapse-title\"><span class=\"status-dot\" id=\"runPulseDot\"></span>全自动链路</span><span id=\"runStateQuick\" class=\"muted tabular-nums\">就绪</span></summary><div id=\"runSummary\" class=\"side-collapse-body\"><div id=\"runState\" class=\"muted\">全自动链路：加载中…</div><details id=\"runStagesDetails\" class=\"run-stages-box\"><summary id=\"runStagesSummary\">阶段进度</summary><div id=\"runStages\"></div></details><div id=\"runBar\"><details class=\"run-settings\"><summary>运行设置</summary><div id=\"runFields\"><label class=\"muted\">图搜批次 <input id=\"imageLimit\" type=\"number\" value=\"20\" min=\"0\" max=\"500\" style=\"width:62px\"></label><label class=\"muted\">并发上限 <input id=\"imageConcurrency\" type=\"number\" value=\"20\" min=\"1\" max=\"20\" style=\"width:50px\"></label><label class=\"muted\"><input id=\"adaptiveEnabled\" type=\"checkbox\" checked> 自适应</label><label class=\"muted\">线索并发 <input id=\"leadsConcurrency\" type=\"number\" value=\"2\" min=\"1\" max=\"4\" style=\"width:50px\"></label><label class=\"muted\">模式 <select id=\"runMode\"><option value=\"precision_max\" selected>Precision-Max</option><option value=\"fast\">Fast</option></select></label><label class=\"muted\"><input id=\"runFilteredOnly\" type=\"checkbox\"> 仅当前筛选</label></div></details><div id=\"runActions\"><button id=\"runAll\" class=\"v8-btn primary sm\">一键运行 / 刷新</button><button id=\"runPause\" class=\"v8-btn sm\">暂停</button><button id=\"runResume\" class=\"v8-btn sm\">继续</button><button id=\"runLog\" class=\"v8-btn ghost sm\">日志</button><button id=\"approvalDraft\" class=\"v8-btn sm\">审批草稿</button><button id=\"mineReruns\" class=\"v8-btn sm\" title=\"挖掘具备突破机会的可重跑任务\">挖掘重跑</button></div></div></div></details>"
    : '';
  const runHelp = runControls
    ? '<p><b>运行控制</b><br>左侧“全自动链路”执行 扫描→入库→抽帧→匹配→图搜→外部线索→合集分段；暂停在阶段边界生效；所有标定只写本地，不改云盘。按 <kbd>R</kbd> 仅重跑当前任务。</p>'
    : '';
  const tpl = fs.readFileSync(path.join(WORKBENCH_PUBLIC_DIR, 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(WORKBENCH_PUBLIC_DIR, 'app.js'), 'utf8');
  return tpl
    .replaceAll('{{PAGE_TITLE}}', escapeHtml(pageTitle))
    .replace('{{RUN_CARD}}', () => runCard)
    .replace('{{RUN_HELP}}', () => runHelp)
    .replace('<script src="/app.js"></script>', () => '<script>\n' + appJs + '\n</script>');
}

export function createMikeWorkbenchServer({ root, resultsFile, labelsDir = 'data/mike/labels',
  batchStateFile = null, pageTitle = 'Mike 强匹配', port = 0, host = '127.0.0.1',
  runStateFile = 'runs/twitter-match-current/run-state.json',
  runLogFile = 'runs/twitter-match-current/workbench-run.log',
  runnerFile = 'scripts/twitter-workbench-run.mjs',
  approvalScript = 'scripts/twitter-labels-to-approval.mjs',
  enableRunControls = false,
  cliRead = readCli,
  potplayerExe = process.env.PIKPAK_POTPLAYER_EXE || DEFAULT_POTPLAYER,
  launchPlayer = null } = {}) {
  let activeRun = null;
  const runStatePath = projectFile(root, runStateFile);
  const runLogPath = projectFile(root, runLogFile);
  const runnerPath = projectFile(root, runnerFile);
  const runnerLockPath = path.join(root, 'runs', '.twitter-workbench-run.lock');
  const allowedStages = new Set(['scan', 'ingest', 'frames', 'match', 'image_search', 'leads', 'segments']);
  function localWriteAllowed(request, srv) {
    const origin = request.headers.origin;
    const site = request.headers['sec-fetch-site'];
    const actualPort = srv?.address?.()?.port || port;
    const allowedHosts = new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`, `http://${host}:${actualPort}`]);
    if (origin && !allowedHosts.has(origin)) return false;
    if (site && site !== 'same-origin') return false;
    return Boolean(origin || site);
  }
  function localPostAllowed(request, srv) {
    const origin = request.headers.origin;
    const site = request.headers['sec-fetch-site'];
    const actualPort = srv?.address?.()?.port || port;
    const allowedOrigins = new Set([
      `http://127.0.0.1:${actualPort}`,
      `http://localhost:${actualPort}`,
      `http://${host}:${actualPort}`,
      'http://127.0.0.1:8789',
      'http://localhost:8789',
    ]);
    if (origin && !allowedOrigins.has(origin)) return false;
    if (site && site !== 'same-origin' && site !== 'none') return false;
    if (origin || site) return true;
    const reqHost = String(request.headers.host || '').trim().toLowerCase();
    return reqHost.startsWith('127.0.0.1:') || reqHost.startsWith('localhost:') || reqHost === '127.0.0.1' || reqHost === 'localhost';
  }
  let resultsCacheGen = 0;
  let resultsCache = { stamp: '', etag: '', jsonBuf: null, gzipBuf: null };
  const statSig = p => {
    try { const st = fs.statSync(p); return `${st.mtimeMs}:${st.size}`; } catch { return '0'; }
  };
  function computeResultsStamp() {
    return [
      resultsCacheGen,
      statSig(resultsFile),
      statSig(path.join(root, 'data/drive-state.sqlite')),
      statSig(path.join(root, 'data/drive-state.sqlite-wal')),
      statSig(path.join(root, 'data/catalog.sqlite')),
      statSig(path.join(root, 'data/catalog-explorer/scene-equivalents.json')),
      statSig(path.join(root, labelsDir)),
      statSig(path.join(root, 'data/twitter-match/ignore')),
      statSig(path.join(root, 'data/twitter-match/rejected-candidates')),
    ].join('|');
  }
  function invalidateResultsCache() {
    resultsCacheGen += 1;
    resultsCache = { stamp: '', etag: '', jsonBuf: null, gzipBuf: null };
  }
  function getResultsPayload() {
    const stamp = computeResultsStamp();
    if (resultsCache.stamp === stamp && resultsCache.jsonBuf && resultsCache.gzipBuf) {
      return resultsCache;
    }
    const data = readResults(resultsFile, root, labelsDir);
    const jsonBuf = Buffer.from(JSON.stringify(data), 'utf8');
    const gzipBuf = zlib.gzipSync(jsonBuf, { level: 4 });
    const etag = '"' + crypto.createHash('sha1').update(stamp).update(String(jsonBuf.length)).digest('hex').slice(0, 16) + '"';
    resultsCache = { stamp, etag, jsonBuf, gzipBuf };
    return resultsCache;
  }
  function runnerBusy() {
    if (activeRun?.child && processAlive(activeRun.child.pid)) return true;
    const owner = readJson(runnerLockPath, null);
    if (!owner) return false;
    if (processAlive(Number(owner.pid))) return true;
    try { fs.rmSync(runnerLockPath, { force: true }); } catch {}
    return false;
  }
  function latestScanRef() {
    const runsDir = path.join(root, 'runs');
    if (!fs.existsSync(runsDir)) return null;
    const rows = [];
    for (const name of fs.readdirSync(runsDir)) {
      const checkpoint = path.join(runsDir, name, 'scan', 'checkpoint.json');
      if (!fs.existsSync(checkpoint)) continue;
      try { rows.push({ ref: path.join('runs', name, 'scan').replaceAll('\\', '/'), mtime: fs.statSync(checkpoint).mtimeMs }); }
      catch { /* ignore unreadable scan */ }
    }
    rows.sort((left, right) => right.mtime - left.mtime);
    return rows[0]?.ref || null;
  }
  function startRunner({ runId, stages, resume = false, limit = 0, imageLimit = 20, imageConcurrency = 20,
    imageFrames = 6, adaptive = true, leadsConcurrency = 2, concurrency = 2, force = false, quality = false, fast = false,
    tasks = [], forceTask = false, fresh = false, scanRef = null, publishCurrent = true }) {
    if (!runnerPath || !fs.existsSync(runnerPath)) return { error: 'RUNNER_MISSING' };
    if (runnerBusy()) return { error: 'RUN_LOCK_BUSY' };
    const args = [runnerPath, '--run-id', runId, '--stages', stages.join(',')];
    if (resume) args.push('--resume');
    if (limit > 0) args.push('--limit', String(limit));
    args.push('--image-limit', String(imageLimit));
    args.push('--image-concurrency', String(imageConcurrency));
    args.push('--image-frames', String(imageFrames));
    if (!adaptive) args.push('--no-adaptive');
    args.push('--leads-concurrency', String(leadsConcurrency));
    if (concurrency) args.push('--concurrency', String(concurrency));
    if (force) args.push('--force');
    if (quality) args.push('--quality');
    if (fast) args.push('--fast');
    if (Array.isArray(tasks) && tasks.length) args.push('--tasks', tasks.join(','));
    if (forceTask) args.push('--force-task');
    if (fresh) args.push('--fresh');
    if (scanRef) args.push('--scan-ref', scanRef);
    if (!publishCurrent) args.push('--no-publish-current');
    if (!runLogPath) return { error: 'RUN_LOG_PATH_INVALID' };
    fs.mkdirSync(path.dirname(runLogPath), { recursive: true });
    const descriptor = fs.openSync(runLogPath, 'a');
    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd: root, windowsHide: true, stdio: ['ignore', descriptor, descriptor], env: { ...process.env },
      });
    } finally {
      fs.closeSync(descriptor);
    }
    activeRun = { child, runId, runStatePath: path.join(root, 'runs', runId, 'run-state.json'), tasks: [...(tasks || [])], startedAt: new Date().toISOString() };
    child.on('error', () => { if (activeRun?.child === child) activeRun = null; });
    child.on('exit', () => { if (activeRun?.child === child) activeRun = null; });
    return { ok: true, run_id: runId, pid: child.pid };
  }
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || '127.0.0.1'}`);
    if (request.method === 'GET' && url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      response.end(html(pageTitle, { runControls: enableRunControls })); return;
    }
    if (request.method === 'GET' && url.pathname === '/api/health') {
      return json(response, 200, { ok: true, service: 'workbench' });
    }
    if (handleUiPrefsRequest(root, request, response, url.pathname, { port: server.address()?.port || port })) return;
    if (await handlePikPakAuthRoutes(request, response, url.pathname, { localWriteAllowed: req => localWriteAllowed(req, server) })) return;
    if (request.method === 'POST') {
      if (!localPostAllowed(request, server)) {
        return json(response, 403, { ok: false, error: 'local same-origin request required' });
      }
      const origEnd = response.end.bind(response);
      response.end = (...args) => {
        invalidateResultsCache();
        return origEnd(...args);
      };
    }
    if (request.method === 'GET' && serveSharedAsset(root, url.pathname, response)) return;
    if (request.method === 'GET' && serveWorkbenchAsset(url.pathname, response)) return;
    if (request.method === 'GET' && url.pathname === '/api/results') {
      try {
        const payload = getResultsPayload();
        if (request.headers['if-none-match'] === payload.etag) {
          response.writeHead(304, { etag: payload.etag, 'cache-control': 'no-cache' });
          response.end();
          return;
        }
        const acceptsGzip = /\bgzip\b/i.test(String(request.headers['accept-encoding'] || ''));
        if (acceptsGzip) {
          response.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'content-encoding': 'gzip',
            'content-length': String(payload.gzipBuf.length),
            vary: 'Accept-Encoding',
            etag: payload.etag,
            'cache-control': 'no-cache',
          });
          response.end(payload.gzipBuf);
        } else {
          response.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(payload.jsonBuf.length),
            vary: 'Accept-Encoding',
            etag: payload.etag,
            'cache-control': 'no-cache',
          });
          response.end(payload.jsonBuf);
        }
      } catch (error) { json(response, 500, { error: String(error?.message || error) }); }
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/batch-state') {
      if (!batchStateFile) return json(response, 200, { enabled: false });
      const file = path.resolve(root, batchStateFile);
      const relative = path.relative(root, file);
      if (relative.startsWith('..') || path.isAbsolute(relative) || !relative.endsWith('.json')) {
        return json(response, 403, { error: 'batch state outside project' });
      }
      let value = readJson(file, null);
      let resolvedFile = file;
      const isBatchAlive = (bsFile, obj, mtimeMs) => {
        const lock = readJson(path.join(path.dirname(bsFile), '.batch.lock'), null);
        const pid = Number(lock?.pid || obj?.pid || 0);
        if (pid > 0) return processAlive(pid);
        return Boolean(obj?.status === 'running' && (Date.now() - mtimeMs) < 120_000);
      };
      if ((!value || value.status !== 'running') && path.basename(path.dirname(path.dirname(file))) === 'runs') {
        const runsDir = path.join(root, 'runs');
        if (fs.existsSync(runsDir)) {
          const active = [];
          for (const name of fs.readdirSync(runsDir)) {
            const candidate = path.join(runsDir, name, 'batch-state.json');
            if (candidate === file || !fs.existsSync(candidate)) continue;
            try {
              const st = fs.statSync(candidate);
              const obj = readJson(candidate, null);
              if (obj && obj.status === 'running' && isBatchAlive(candidate, obj, st.mtimeMs)) {
                active.push({ obj, candidate, mtime: st.mtimeMs });
              }
            } catch {}
          }
          active.sort((a, b) => b.mtime - a.mtime);
          if (active[0]) { value = active[0].obj; resolvedFile = active[0].candidate; }
        }
      }
      if (!value) return json(response, 200, {
        enabled: true, missing: true, status: 'starting', progress: 0,
        counts: { total: 0, queued: 0, running: 0, done: 0, auto_accept: 0,
          needs_review: 0, abstain: 0, blocked_no_frames: 0, blocked_no_candidates: 0, error: 0 },
        tasks: [],
      });
      if (value.status === 'running' || value.status === 'starting') {
        const stMtime = fs.existsSync(resolvedFile) ? fs.statSync(resolvedFile).mtimeMs : 0;
        const batchAlive = isBatchAlive(resolvedFile, value, stMtime);
        const c = value.counts || {};
        const total = Number(c.total || 0);
        const done = Number(c.done || 0);
        const queued = Number(c.queued || 0);
        const running = Number(c.running || 0);
        if (!batchAlive && total > 0 && done >= total && queued === 0 && running === 0) {
          value.status = Number(c.error || 0) > 0 ? 'partial' : 'complete';
          value.progress = 100;
          try { fs.writeFileSync(resolvedFile, `${JSON.stringify(value, null, 1)}\n`); } catch {}
        } else if (!batchAlive && value.status === 'running') {
          const pauseFlag = fs.existsSync(path.join(path.dirname(resolvedFile), 'pause.flag'));
          value.status = pauseFlag ? 'paused' : 'interrupted';
        }
      }
      return json(response, 200, { enabled: true, ...value });
    }
    if (request.method === 'GET' && url.pathname === '/api/image') { imageResponse(root, url, response); return; }
    if (request.method === 'GET' && url.pathname === '/api/labels') {
      try {
        const labels = {};
        const directory = path.join(root, labelsDir);
        if (fs.existsSync(directory)) {
          for (const name of fs.readdirSync(directory)) {
            if (!name.endsWith('.json') || name.endsWith('.segments.json')) continue;
            const saved = readJson(path.join(directory, name), null);
            if (saved?.task_id) labels[saved.task_id] = { label: saved.label || null,
              pending_label: Boolean(saved.pending_label), notes: saved.notes || '',
              updated_at_utc: saved.updated_at_utc || saved.labeled_at_utc || null,
              segments: labels[saved.task_id]?.segments || {} };
          }
          for (const name of fs.readdirSync(directory)) {
            if (!name.endsWith('.segments.json')) continue;
            const saved = readJson(path.join(directory, name), null);
            if (!saved?.task_id) continue;
            const segments = {};
            for (const [start, value] of Object.entries(saved.segments || {})) segments[start] = value || null;
            labels[saved.task_id] = { label: null, pending_label: false, notes: '',
              updated_at_utc: null, ...(labels[saved.task_id] || {}), segments };
          }
        }
        return json(response, 200, { labels });
      } catch (error) { return json(response, 400, { error: String(error?.message || error) }); }
    }
    if (request.method === 'GET' && url.pathname === '/api/label') {
      try {
        const results = readResults(resultsFile);
        const task = findTask(results, url.searchParams.get('task_id'));
        if (!task) return json(response, 404, { error: 'task not in results' });
        const saved = readJson(labelFile(root, labelsDir, task.task_id), null);
        return json(response, 200, saved || { task_id: task.task_id, label: null, notes: '', pending_label: false });
      } catch (error) { return json(response, 400, { error: String(error?.message || error) }); }
    }
    if (request.method === 'GET' && url.pathname === '/api/segment-labels') {
      try {
        const results = readResults(resultsFile);
        const task = findTask(results, url.searchParams.get('task_id'));
        if (!task) return json(response, 404, { error: 'task not in results' });
        const saved = readJson(segmentLabelFile(root, labelsDir, task.task_id), { segments: {} });
        return json(response, 200, { task_id: task.task_id, segments: saved.segments || {} });
      } catch (error) { return json(response, 400, { error: String(error?.message || error) }); }
    }
    if (request.method === 'POST' && url.pathname === '/api/label') {
      try {
        const body = await readBody(request);
        const results = readResults(resultsFile);
        const task = findTask(results, body.task_id);
        if (!task) return json(response, 404, { error: 'task not in results' });
        const file = labelFile(root, labelsDir, task.task_id);
        const existing = readJson(file, {});
        let label = body.label;
        if (label === 'notes') label = existing.label || 'unsure';
        if (!LABELS.has(label)) return json(response, 400, { error: 'invalid label' });
        const existingCandidate = existing.scene_id
          ? (task.candidates || []).find(item => item.scene_id === existing.scene_id) : null;
        const requestedCandidate = body.scene_id
          ? (task.candidates || []).find(item => item.scene_id === body.scene_id) : null;
        const candidate = body.label === 'notes' && existingCandidate
          ? existingCandidate
          : (requestedCandidate || existingCandidate || task.best || null);
        const taskState = readJson(path.join(root, 'state/tasks', `${task.task_id}.json`), null);
        const judgedScene = candidate?.scene_id || null;
        const autoScene = task.auto?.scene_id || null;
        const labelScope = judgedScene && autoScene
          ? (judgedScene === autoScene ? 'auto' : 'candidate')
          : (autoScene ? 'auto_missing_candidate' : 'candidate');
        const now = new Date().toISOString();
        const saved = { schema_version: 1, task_id: task.task_id, label,
          pending_label: body.label === 'notes' && !existing.label,
          scene_id: candidate?.scene_id || null, candidate_title: candidate?.title || null,
          candidate_url: candidate?.url || null, cast_kind: candidate?.cast_kind || null,
          strong_eligible: candidate?.strong_eligible === true,
          sprite: candidate?.sprite || null, signals: candidate?.signals || null,
          judged_scene_id: judgedScene, auto_scene_id: autoScene,
          auto_decision: task.decision || null, label_scope: labelScope,
          task_revision: taskState?.revision ?? null,
          sha1: String(taskState?.sha1 || task.sha1 || '').toUpperCase() || null,
          file_id: taskState?.members?.[0]?.file_id || null,
          notes: String(body.notes ?? existing.notes ?? '').slice(0, 3000),
          labeled_at_utc: existing.labeled_at_utc || now, updated_at_utc: now,
          cloud_writes: 0, archive_approval_written: false };
        writeJsonAtomic(file, saved);
        if (body.label === 'wrong' && candidate) {
          // 独立持久化：即使后台正在跑批、或之后重跑覆盖 results，被否决候选也不会丢。
          try { persistRejectedCandidate(root, task.task_id, candidate); } catch {}
        }
        let feedback = null;
        if (body.label !== 'notes') {
          try {
            let provider = null;
            try { provider = saved.candidate_url ? new URL(saved.candidate_url).hostname.replace(/^www\./, '') : null; } catch {}
            feedback = recordLabelFeedback(root, task.task_id, saved, { provider });
          } catch (error) { saved.feedback_error = String(error?.message || error).slice(0, 200); }
        }
        let resultsUpdated = false;
        if (body.label === 'wrong' && !runnerBusy()) {
          try {
            const raw = readJson(resultsFile, null);
            const target = raw ? (raw.tasks || []).find(item => item.task_id === task.task_id) : null;
            if (target && applyWrongLabelToTask(target, saved)) {
              raw.feedback_applied_at_utc = now;
              writeJsonAtomic(resultsFile, raw);
              resultsUpdated = true;
            }
          } catch { /* the next match rebuild applies the same feedback */ }
        }
        return json(response, 200, { ok: true, label: saved.label, pending_label: saved.pending_label,
          scene_id: saved.scene_id, results_updated: resultsUpdated,
          notes: saved.notes, saved_at_utc: now, path: path.relative(root, file).replaceAll('\\', '/'),
          feedback: feedback ? { counts: feedback.counts, excluded_urls: feedback.excluded_urls,
            excluded_scene_ids: feedback.excluded_scene_ids, excluded_terms: feedback.excluded_terms,
            wrong_providers: feedback.wrong_providers } : null,
          cloud_writes: 0 });
      } catch (error) { return json(response, 400, { error: String(error?.message || error) }); }
    }
    if (request.method === 'POST' && url.pathname === '/api/segment-label') {
      try {
        const body = await readBody(request);
        const results = readResults(resultsFile);
        const task = findTask(results, body.task_id);
        if (!task) return json(response, 404, { error: 'task not in results' });
        const segment = findSegment(task, body.start_seconds);
        if (!segment) return json(response, 404, { error: 'segment not in results' });
        if (body.label !== 'notes' && !LABELS.has(body.label)) return json(response, 400, { error: 'invalid label' });
        const file = segmentLabelFile(root, labelsDir, task.task_id);
        const saved = readJson(file, { schema_version: 1, task_id: task.task_id, segments: {} });
        saved.segments = saved.segments || {};
        const key = String(Number(segment.start_seconds));
        const existing = saved.segments[key] || null;
        const pending = body.label === 'notes'
          ? Boolean(existing?.pending_label || !existing?.label) : false;
        const label = body.label === 'notes' ? (existing?.label || 'unsure') : body.label;
        const currentCandidate = segment.match || {};
        const preserveExisting = body.label === 'notes' && existing
          && (existing.scene_id || existing.candidate_url || existing.audit_title);
        const candidate = preserveExisting ? { scene_id: existing.scene_id || existing.auto_scene_id,
          url: existing.candidate_url, title: existing.audit_title,
          auto_scene_id: existing.auto_scene_id } : currentCandidate;
        const candidateSceneId = candidate.scene_id || candidate.auto_scene_id || null;
        let provider = preserveExisting ? (existing.provider || null) : null;
        if (!preserveExisting) {
          try { provider = candidate.url ? new URL(candidate.url).hostname.replace(/^www\./, '') : null; } catch {}
        }
        saved.segments[key] = { label, pending_label: pending,
          notes: String(body.notes ?? existing?.notes ?? '').slice(0, 1000),
          labeled_at_utc: existing?.labeled_at_utc || new Date().toISOString(),
          updated_at_utc: new Date().toISOString(),
          segment_start_seconds: Number(segment.start_seconds),
          scene_id: candidateSceneId,
          candidate_url: candidate.url || null,
          provider,
          auto_scene_id: candidate.auto_scene_id ?? null,
          audit_title: candidate.title ?? null };
        writeJsonAtomic(file, saved);
        let feedback = null;
        if (body.label !== 'notes') {
          try {
            feedback = recordLabelFeedback(root, task.task_id, { label, scene_id: candidateSceneId,
              candidate_url: candidate.url || null,
              candidate_title: candidate.title || null, notes: saved.segments[key].notes },
            { scope: 'segment', title: candidate.title || null, provider,
              segmentStartSeconds: Number(segment.start_seconds) });
          } catch (error) { saved.feedback_error = String(error?.message || error).slice(0, 200); }
        }
        let resultsUpdated = false;
        if (!runnerBusy()) {
          try {
            const raw = readJson(resultsFile, null);
            const target = raw ? (raw.tasks || []).find(item => item.task_id === task.task_id) : null;
            if (target) {
              if (body.label === 'wrong' && applyWrongLabelToTask(target, {
                scene_id: candidateSceneId, candidate_url: candidate.url || null,
                candidate_title: candidate.title || null,
              })) {
                raw.feedback_applied_at_utc = new Date().toISOString();
                writeJsonAtomic(resultsFile, raw);
                resultsUpdated = true;
              } else if (body.label === 'correct') {
                normalizeTaskSegments(target);
                const targetSeg = (Array.isArray(target.segments) ? target.segments : []).find(s => Math.abs(Number(s.start_seconds) - Number(segment.start_seconds)) < 0.5);
                if (targetSeg) {
                  const matchCand = (targetSeg.candidates || []).find(c => (candidateSceneId && c.scene_id === candidateSceneId) || (candidate.title && c.title === candidate.title));
                  if (matchCand) {
                    targetSeg.match = matchCand;
                  } else {
                    targetSeg.match = { ...candidate, previews: targetSeg.match?.previews || [] };
                  }
                  targetSeg.status = 'auto_accept';
                  targetSeg.reason = 'user_confirmed_correct';
                  targetSeg.label = 'correct';
                  raw.feedback_applied_at_utc = new Date().toISOString();
                  writeJsonAtomic(resultsFile, raw);
                  resultsUpdated = true;
                }
              }
            }
          } catch { /* the next segments rebuild applies the same feedback */ }
        }
        return json(response, 200, { ok: true, task_id: task.task_id, start_seconds: Number(segment.start_seconds),
          scene_id: candidateSceneId, results_updated: resultsUpdated,
          label, pending_label: pending, notes: saved.segments[key].notes,
          feedback: feedback ? { counts: feedback.counts, excluded_urls: feedback.excluded_urls,
            excluded_scene_ids: feedback.excluded_scene_ids, excluded_titles: feedback.excluded_titles,
            excluded_terms: feedback.excluded_terms, wrong_providers: feedback.wrong_providers,
            wrong_by_segment: feedback.wrong_by_segment } : null,
          path: path.relative(root, file).replaceAll('\\', '/'), cloud_writes: 0 });
      } catch (error) { return json(response, 400, { error: String(error?.message || error) }); }
    }
    if (request.method === 'GET' && url.pathname === '/api/run-state') {
      if (!enableRunControls) return json(response, 200, { enabled: false });
      if (!runStatePath) return json(response, 403, { enabled: false, error: 'run state path invalid' });
      const activeState = activeRun?.runStatePath && fs.existsSync(activeRun.runStatePath)
        ? readJson(activeRun.runStatePath, null) : null;
      let value = activeState || readJson(runStatePath, null);
      if (!activeState && path.basename(path.dirname(path.dirname(runStatePath))) === 'runs') {
        const runsDir = path.join(root, 'runs');
        if (fs.existsSync(runsDir)) {
          const activeBatches = [];
          for (const name of fs.readdirSync(runsDir)) {
            const candidate = path.join(runsDir, name, 'batch-state.json');
            if (!fs.existsSync(candidate)) continue;
            try {
              const st = fs.statSync(candidate);
              const obj = readJson(candidate, null);
              if (!obj || obj.status !== 'running') continue;
              const bLock = readJson(path.join(runsDir, name, '.batch.lock'), null);
              const candPid = Number(bLock?.pid || obj.pid || 0);
              const alive = candPid > 0 ? processAlive(candPid) : ((Date.now() - st.mtimeMs) < 120_000);
              if (alive) activeBatches.push({ obj, mtime: st.mtimeMs });
            } catch {}
          }
          activeBatches.sort((a, b) => b.mtime - a.mtime);
          if (activeBatches[0]) {
            const b = activeBatches[0].obj;
            value = {
              schema_version: 1,
              run_id: b.run_id || 'batch',
              batch_run_id: b.run_id || 'batch',
              status: 'running',
              started_at_utc: b.started_at_utc,
              updated_at_utc: b.updated_at_utc,
              standalone_batch: true,
              stages: {
                match: {
                  status: 'running',
                  progress: Number(b.progress || 0),
                  done: Number(b.counts?.done || 0),
                  total: Number(b.counts?.total || 0),
                },
              },
            };
          }
        }
      }
      if (!activeState && activeRun?.child && processAlive(activeRun.child.pid)) {
        value = {
          schema_version: 1,
          run_id: activeRun.runId,
          status: 'running',
          started_at_utc: activeRun.startedAt || new Date().toISOString(),
          updated_at_utc: new Date().toISOString(),
          target_tasks: activeRun.tasks || [],
          stages: { frames: { status: 'running' } },
        };
      } else if (!activeState && !value?.standalone_batch && value) {
        const pointer = readJson(path.join(root, 'runs', '.workbench-last-rerun.json'), null);
        const rerunState = pointer?.run_state ? readJson(projectFile(root, pointer.run_state), null) : null;
        if (rerunState && (!value || String(rerunState.updated_at_utc || '') >= String(value.updated_at_utc || '') || pointer?.run_id === rerunState?.run_id)) {
          rerunState.batch_run_id = value.run_id || null;
          value = rerunState;
        }
      }
      if (value) {
        const lockAlive = runnerBusy() || Boolean(value.standalone_batch);
        const pauseRequested = Boolean(value.run_id && fs.existsSync(path.join(root, 'runs', String(value.run_id), 'pause.flag')));
        const nextStages = value.stages ? { ...value.stages } : {};
        let normalizedStatus = value.status;
        if (normalizedStatus === 'running' && !lockAlive) {
          normalizedStatus = pauseRequested ? 'paused' : 'interrupted';
          for (const [k, st] of Object.entries(nextStages)) {
            if (st && st.status === 'running') nextStages[k] = { ...st, status: 'paused' };
          }
        }
        const stageKeys = Object.keys(nextStages);
        const overallPct = stageKeys.length
          ? Math.round(stageKeys.reduce((s, k) => {
            const st = nextStages[k];
            if (!st) return s;
            if (Number.isFinite(Number(st.progress))) return s + Number(st.progress);
            return s + (['complete', 'dry_run', 'complete_no_eligible'].includes(st.status) ? 100 : (st.status === 'running' ? 5 : 0));
          }, 0) / stageKeys.length)
          : 0;
        value = {
          ...value,
          status: normalizedStatus,
          stages: nextStages,
          lock_alive: lockAlive,
          pause_requested: pauseRequested,
          overall_pct: overallPct,
        };
        const detail = imageSearchDetail(value, root);
        if (detail) value = { ...value, image_search_detail: detail };
      }
      return json(response, 200, value ? { enabled: true, ...value } : { enabled: false });
    }
    if (request.method === 'GET' && url.pathname === '/api/run-log') {
      if (!enableRunControls) return json(response, 403, { ok: false, error: 'RUN_CONTROLS_DISABLED' });
      if (!runLogPath || !fs.existsSync(runLogPath)) {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        response.end('no run log'); return;
      }
      const text = fs.readFileSync(runLogPath, 'utf8').split(/\r?\n/).slice(-200).join('\n');
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end(text); return;
    }
    if (request.method === 'POST' && url.pathname === '/api/approval-draft') {
      if (!enableRunControls) return json(response, 403, { ok: false, error: 'RUN_CONTROLS_DISABLED' });
      try {
        const body = await readBody(request);
        const script = projectFile(root, approvalScript);
        if (!fs.existsSync(script)) return json(response, 500, { ok: false, error: 'APPROVAL_SCRIPT_MISSING' });
        const args = [script, '--write', '--labels-dir', labelsDir,
          '--results', path.relative(root, resultsFile).replaceAll('\\', '/')];
        if (body.task_id) args.push('--task', String(body.task_id));
        const child = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 120000,
          windowsHide: true, env: { ...process.env } });
        const lines = String(child.stdout || '').trim().split(/\r?\n/).filter(Boolean);
        let summary = null;
        try { summary = lines.length ? JSON.parse(lines[lines.length - 1]) : null; } catch { /* keep null */ }
        const ok = child.status === 0 && summary?.cloud_writes === 0
          && summary?.archive_approval_written !== true;
        return json(response, ok ? 200 : 500, { ok, summary,
          stderr: String(child.stderr || '').slice(0, 500), cloud_writes: summary?.cloud_writes ?? 0,
          archive_approval_written: summary?.archive_approval_written ?? false });
      } catch (error) { return json(response, 400, { ok: false, error: String(error?.message || error) }); }
    }
    if (request.method === 'GET' && url.pathname === '/api/mine-reruns') {
      try {
        const { mineRerunOpportunities } = await import('../mine-rerun-opportunities.mjs');
        const opportunities = mineRerunOpportunities(root);
        return json(response, 200, {
          ok: true,
          total_opportunities: opportunities.length,
          opportunities,
        });
      } catch (err) {
        return json(response, 500, { ok: false, error: String(err?.message || err) });
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/ignore') {
      try {
        const body = await readBody(request);
        const results = readResults(resultsFile);
        const task = findTask(results, body.task_id);
        if (!task) return json(response, 404, { ok: false, error: 'task not in results' });
        const file = path.join(root, 'data/twitter-match/ignore', `${task.task_id}.json`);
        if (body.ignored === false) {
          fs.rmSync(file, { force: true });
          return json(response, 200, { ok: true, task_id: task.task_id, ignored: false, cloud_writes: 0 });
        }
        writeJsonAtomic(file, { schema_version: 1, task_id: task.task_id,
          ignored_at_utc: new Date().toISOString(),
          reason: String(body.reason || '').slice(0, 500),
          sha1: String(task.sha1 || '').toUpperCase() || null,
          cloud_writes: 0 });
        return json(response, 200, { ok: true, task_id: task.task_id, ignored: true,
          path: path.relative(root, file).replaceAll('\\', '/'), cloud_writes: 0 });
      } catch (error) { return json(response, 400, { ok: false, error: String(error?.message || error) }); }
    }
    if (request.method === 'GET' && url.pathname === '/api/feedback') {
      try {
        const results = readResults(resultsFile);
        const task = findTask(results, url.searchParams.get('task_id'));
        if (!task) return json(response, 404, { error: 'task not in results' });
        return json(response, 200, feedbackForTask(root, task.task_id, { labelsDir }));
      } catch (error) { return json(response, 400, { error: String(error?.message || error) }); }
    }
    if (request.method === 'POST' && url.pathname === '/api/restore-candidate') {
      try {
        const body = await readBody(request);
        const taskId = String(body.task_id || '');
        if (!/^TW-[A-Za-z0-9]+$/.test(taskId)) return json(response, 400, { ok: false, error: 'INVALID_TASK_ID' });
        const results = readResults(resultsFile);
        const task = findTask(results, taskId);
        if (!task) return json(response, 404, { ok: false, error: 'task not in results' });

        const sceneId = body.scene_id ? String(body.scene_id) : null;
        const segmentStart = body.segment_start != null ? String(Number(body.segment_start)) : null;

        try {
          clearSceneFeedback(root, taskId, sceneId);
        } catch {}

        const normalLabelPath = labelFile(root, labelsDir, taskId);
        const segLabelPath = segmentLabelFile(root, labelsDir, taskId);
        let restoredCandidate = null;

        if (fs.existsSync(normalLabelPath)) {
          const saved = readJson(normalLabelPath, {});
          if (saved.label === 'wrong' || (sceneId && saved.scene_id === sceneId)) {
            restoredCandidate = {
              scene_id: saved.scene_id,
              title: saved.candidate_title,
              url: saved.candidate_url,
              cast_kind: saved.cast_kind,
              strong_eligible: saved.strong_eligible,
              sprite: saved.sprite,
              signals: saved.signals
            };
            saved.label = 'unreviewed';
            saved.pending_label = false;
            saved.updated_at_utc = new Date().toISOString();
            writeJsonAtomic(normalLabelPath, saved);
          }
        }

        if (fs.existsSync(segLabelPath)) {
          const segSaved = readJson(segLabelPath, { segments: {} });
          segSaved.segments = segSaved.segments || {};
          for (const [key, seg] of Object.entries(segSaved.segments)) {
            if (segmentStart && key !== segmentStart) continue;
            if (seg.label === 'wrong' || (sceneId && (seg.scene_id === sceneId || seg.auto_scene_id === sceneId))) {
              if (!restoredCandidate) {
                restoredCandidate = {
                  scene_id: seg.scene_id || seg.auto_scene_id,
                  title: seg.audit_title,
                  url: seg.candidate_url
                };
              }
              seg.label = 'unreviewed';
              seg.pending_label = false;
              seg.updated_at_utc = new Date().toISOString();
            }
          }
          writeJsonAtomic(segLabelPath, segSaved);
        }

        let resultsUpdated = false;
        try {
          const raw = readJson(resultsFile, null);
          const targetTask = raw ? (raw.tasks || []).find(item => item.task_id === taskId) : null;
          if (targetTask) {
            const wantedScene = sceneId || (restoredCandidate?.scene_id ? String(restoredCandidate.scene_id) : null);
            const sameCandidate = candidate => Boolean(candidate && wantedScene && (
              String(candidate.scene_id || '') === wantedScene
              || String(candidate.auto_scene_id || '') === wantedScene));
            let changed = false;
            // 普通任务：优先用 results 里保存的完整被否决候选恢复（含预览图与算法分数）。
            const rejected = Array.isArray(targetTask.rejected_candidates) ? targetTask.rejected_candidates : [];
            // 合并独立持久化记录：重跑覆盖 results 后仍能恢复完整候选。
            for (const item of readPersistedRejected(root, taskId)) {
              if (!rejected.some(existing => sameCandidateIdentity(existing, item))) rejected.push(item);
            }
            targetTask.rejected_candidates = rejected;
            const rejectedIndex = rejected.findIndex(sameCandidate);
            if (rejectedIndex >= 0) {
              const full = rejected.splice(rejectedIndex, 1)[0];
              targetTask.candidates = targetTask.candidates || [];
              if (!targetTask.candidates.some(c => c.scene_id === full.scene_id)) targetTask.candidates.unshift(full);
              if (!targetTask.best) targetTask.best = full;
              restoredCandidate = full;
              changed = true;
            }
            // 合集分段：优先用 segment.rejected_candidates 的完整候选恢复。
            for (const segment of (Array.isArray(targetTask.segments) ? targetTask.segments : [])) {
              if (segmentStart && String(Number(segment.start_seconds)) !== segmentStart) continue;
              const segmentRejected = Array.isArray(segment.rejected_candidates) ? segment.rejected_candidates : [];
              const segmentIndex = segmentRejected.findIndex(sameCandidate);
              if (segmentIndex < 0) continue;
              const full = segmentRejected.splice(segmentIndex, 1)[0];
              segment.candidates = segment.candidates || [];
              if (!segment.candidates.some(c => c.scene_id === full.scene_id)) segment.candidates.unshift(full);
              if (!segment.match) segment.match = full;
              if (!restoredCandidate) restoredCandidate = full;
              changed = true;
            }
            // 旧数据没有 rejected_candidates 时，退回用标签文件重建的最小候选。
            if (!changed && restoredCandidate && restoredCandidate.scene_id) {
              targetTask.candidates = targetTask.candidates || [];
              if (!targetTask.candidates.some(c => c.scene_id === restoredCandidate.scene_id)) {
                targetTask.candidates.unshift(restoredCandidate);
              }
              if (!targetTask.best) targetTask.best = restoredCandidate;
              changed = true;
            }
            if (changed) {
              targetTask.stage = 'needs_review';
              targetTask.stage_text = '待复核';
              writeJsonAtomic(resultsFile, raw);
              resultsUpdated = true;
              try {
                removePersistedRejected(root, taskId, item => Boolean(wantedScene && (
                  String(item.scene_id || '') === wantedScene
                  || String(item.auto_scene_id || '') === wantedScene)));
              } catch {}
            }
          }
        } catch {}

        return json(response, 200, {
          ok: true,
          task_id: taskId,
          restored_scene_id: sceneId,
          restored_candidate: restoredCandidate,
          results_updated: resultsUpdated,
          cloud_writes: 0
        });
      } catch (error) {
        return json(response, 400, { ok: false, error: String(error?.message || error) });
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/rerun-task') {
      if (!enableRunControls) return json(response, 403, { ok: false, error: 'RUN_CONTROLS_DISABLED' });
      try {
        const body = await readBody(request);
        const taskId = String(body.task_id || '');
        if (!/^TW-[A-Za-z0-9]+$/.test(taskId)) return json(response, 400, { ok: false, error: 'INVALID_TASK_ID' });
        const results = readResults(resultsFile);
        if (!findTask(results, taskId)) return json(response, 404, { ok: false, error: 'TASK_NOT_IN_RESULTS' });
        if (runnerBusy()) return json(response, 409, { ok: false, error: 'RUN_LOCK_BUSY' });
        const scanRef = latestScanRef();
        if (!scanRef) return json(response, 409, { ok: false, error: 'SCAN_REF_MISSING' });
        const runId = `twitter-rerun-${taskId}-${new Date().toISOString()
          .replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')}-${crypto.randomBytes(3).toString('hex')}`;
        const backupDir = path.join(root, 'runs', runId, 'before');
        const copied = [];
        const itemDir = path.join(root, 'research', 'items', taskId);
        const itemFiles = fs.existsSync(itemDir)
          ? fs.readdirSync(itemDir).filter(name => name.endsWith('.json')).sort() : [];
        for (const name of itemFiles) {
          const source = path.join(itemDir, name);
          fs.mkdirSync(backupDir, { recursive: true });
          fs.copyFileSync(source, path.join(backupDir, name));
          copied.push(name);
        }
        const started = startRunner({ runId, stages: ['frames', 'match', 'image_search', 'leads', 'segments'],
          tasks: [taskId], forceTask: true, fresh: true, force: true, quality: true, imageLimit: 20, imageConcurrency: 1,
          imageFrames: 8, adaptive: true, leadsConcurrency: 1, concurrency: 1, scanRef, publishCurrent: false });
        if (started.error) return json(response, started.error === 'RUN_LOCK_BUSY' ? 409 : 500,
          { ok: false, error: started.error });
        writeJsonAtomic(path.join(root, 'runs', '.workbench-last-rerun.json'), {
          run_id: runId,
          run_state: `runs/${runId}/run-state.json`,
          started_at_utc: new Date().toISOString(),
        });
        return json(response, 200, { ok: true, task_id: taskId, run_id: runId, pid: started.pid,
          stages: ['frames', 'match', 'image_search', 'leads', 'segments'], backup_ref: copied.length
            ? path.relative(root, backupDir).replaceAll('\\', '/') : null, cloud_writes: 0 });
      } catch (error) { return json(response, 400, { ok: false, error: String(error?.message || error) }); }
    }
    if (request.method === 'POST' && url.pathname === '/api/run') {
      if (!enableRunControls) return json(response, 403, { ok: false, error: 'RUN_CONTROLS_DISABLED' });
      try {
        const body = await readBody(request);
        const stages = String(body.stages || 'scan,ingest,frames,match,image_search,leads,segments')
          .split(',').map(value => value.trim()).filter(Boolean);
        if (!stages.length || stages.some(stage => !allowedStages.has(stage))) {
          return json(response, 400, { ok: false, error: 'INVALID_STAGES' });
        }
        const runId = String(body.run_id || `twitter-workbench-${new Date().toISOString()
          .replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')}`);
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId) || runId.includes('..')) {
          return json(response, 400, { ok: false, error: 'INVALID_RUN_ID' });
        }
        const limit = Number(body.limit ?? 0);
        if (!Number.isSafeInteger(limit) || limit < 0 || limit > 500) {
          return json(response, 400, { ok: false, error: 'INVALID_LIMIT' });
        }
        const imageLimit = Number(body.image_limit ?? 20);
        if (!Number.isSafeInteger(imageLimit) || imageLimit < 0 || imageLimit > 500) {
          return json(response, 400, { ok: false, error: 'INVALID_IMAGE_LIMIT' });
        }
        const imageConcurrency = Number(body.image_concurrency ?? 20);
        if (!Number.isSafeInteger(imageConcurrency) || imageConcurrency < 1 || imageConcurrency > 20) {
          return json(response, 400, { ok: false, error: 'INVALID_IMAGE_CONCURRENCY' });
        }
        const imageFrames = Number(body.image_frames ?? 6);
        if (!Number.isSafeInteger(imageFrames) || imageFrames < 1 || imageFrames > 12) {
          return json(response, 400, { ok: false, error: 'INVALID_IMAGE_FRAMES' });
        }
        const adaptive = body.adaptive !== false;
        const leadsConcurrency = Number(body.leads_concurrency ?? 2);
        if (!Number.isSafeInteger(leadsConcurrency) || leadsConcurrency < 1 || leadsConcurrency > 4) {
          return json(response, 400, { ok: false, error: 'INVALID_LEADS_CONCURRENCY' });
        }
        const concurrency = Number(body.concurrency ?? 2);
        if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 3) {
          return json(response, 400, { ok: false, error: 'INVALID_CONCURRENCY' });
        }
        const rawTasks = Array.isArray(body.tasks) ? body.tasks : String(body.tasks || '').split(',');
        const taskList = rawTasks.map(v => String(v || '').trim()).filter(Boolean);
        if (taskList.some(id => !/^TW-[A-Za-z0-9]+$/.test(id))) {
          return json(response, 400, { ok: false, error: 'INVALID_TASK_ID' });
        }
        const result = startRunner({
          runId, stages, limit, imageLimit, imageConcurrency, imageFrames, adaptive, leadsConcurrency,
          concurrency, force: body.force === true, quality: body.quality !== false,
          fast: body.fast === true, tasks: taskList,
        });
        if (result.error) {
          return json(response, result.error === 'RUN_LOCK_BUSY' ? 409 : 500,
            { ok: false, error: result.error });
        }
        return json(response, 200, result);
      } catch (error) { return json(response, 400, { ok: false, error: String(error?.message || error) }); }
    }
    if (request.method === 'POST' && url.pathname === '/api/play-source') {
      if (!localWriteAllowed(request, server)) {
        return json(response, 403, { ok: false, error: 'local same-origin request required' });
      }
      try {
        const body = await readBody(request);
        const taskId = String(body.task_id || '').trim();
        let fileId = String(body.file_id || '').trim();
        if (!fileId && taskId) {
          const results = readResults(resultsFile, root, labelsDir);
          const task = findTask(results, taskId);
          fileId = String(task?.source_cloud_file?.file_id || '').trim();
        }
        if (!fileId) return json(response, 404, { ok: false, error: 'source_cloud_file not found' });
        if (!launchPlayer && !fs.existsSync(potplayerExe)) {
          return json(response, 500, { ok: false, error: 'PotPlayer not found' });
        }
        let raw;
        try {
          raw = await cliRead(['get', fileId, '--url-type', 'play', '-F', 'json']);
        } catch (err) {
          return json(response, 200, { ok: false, error: err?.code || String(err?.message || 'CLI_FAILED'), ...(isAuthError(err) ? { auth_required: true } : {}) });
        }
        const playUrl = raw?.play_url || raw?.file?.play_url;
        if (typeof playUrl !== 'string' || !/^https?:\/\//i.test(playUrl)) {
          return json(response, 200, { ok: false, error: 'PLAY_URL_MISSING' });
        }
        let playMeta = { proxied: false, threads: 1, player: 'potplayer' };
        if (launchPlayer) {
          await launchPlayer(playUrl, potplayerExe);
        } else {
          const fname = raw?.name || raw?.file?.name || 'video.mp4';
          playMeta = await resolvePlayTarget({ root, playUrl, filename: fname });
          const launch = buildPlayerLaunch({
            player: playMeta.player,
            targetUrl: playMeta.targetUrl,
            filename: fname,
            potplayerExe,
          });
          if (!launch.ok) return json(response, 500, { ok: false, error: launch.error });
          const child = spawn(launch.exe, launch.args, { detached: true, stdio: 'ignore', windowsHide: true });
          child.unref();
        }
        return json(response, 200, { ok: true, launched: true, file_id: fileId, proxied: playMeta.proxied, threads: playMeta.threads, player: playMeta.player });
      } catch (error) {
        return json(response, 400, { ok: false, error: String(error?.message || error) });
      }
    }
    if (request.method === 'GET' && url.pathname === '/api/services-status') {
      const services = await checkServicesStatus([8790, 8791, 8792, 8793]);
      return json(response, 200, { ok: true, services });
    }
    if (request.method === 'POST' && url.pathname === '/api/ensure-services') {
      if (!localWriteAllowed(request, server)) {
        return json(response, 403, { ok: false, error: 'local same-origin request required' });
      }
      try {
        const body = await readBody(request);
        const rawTargets = Array.isArray(body?.targets) ? body.targets : [8791, 8792, 8793];
        const services = await ensureWorkspaceServices({ root, targets: rawTargets });
        return json(response, 200, { ok: true, services });
      } catch (error) {
        return json(response, 400, { ok: false, error: String(error?.message || error) });
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/pause') {
      if (!enableRunControls) return json(response, 403, { ok: false, error: 'RUN_CONTROLS_DISABLED' });
      let value = runStatePath ? readJson(runStatePath, null) : null;
      if ((!value || value.status !== 'running') && runStatePath && path.basename(path.dirname(path.dirname(runStatePath))) === 'runs') {
        const runsDir = path.join(root, 'runs');
        if (fs.existsSync(runsDir)) {
          for (const name of fs.readdirSync(runsDir)) {
            const c = path.join(runsDir, name, 'batch-state.json');
            if (!fs.existsSync(c)) continue;
            const obj = readJson(c, null);
            if (obj && obj.status === 'running') { value = obj; break; }
          }
        }
      }
      if (!value?.run_id) return json(response, 400, { ok: false, error: 'NO_RUN' });
      if (value.status !== 'running') return json(response, 409, { ok: false, error: 'NOT_RUNNING' });
      const runId = String(value.run_id);
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId) || runId.includes('..')) {
        return json(response, 400, { ok: false, error: 'INVALID_RUN_ID' });
      }
      const flag = path.join(root, 'runs', runId, 'pause.flag');
      fs.mkdirSync(path.dirname(flag), { recursive: true });
      fs.writeFileSync(flag, `${JSON.stringify({ requested_at_utc: new Date().toISOString() })}\n`);
      return json(response, 200, { ok: true, run_id: runId, when: 'stage_boundary' });
    }
    if (request.method === 'POST' && url.pathname === '/api/resume') {
      if (!enableRunControls) return json(response, 403, { ok: false, error: 'RUN_CONTROLS_DISABLED' });
      const value = runStatePath ? readJson(runStatePath, null) : null;
      if (!value?.run_id) return json(response, 400, { ok: false, error: 'NO_RUN' });
      const runId = String(value.run_id);
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId) || runId.includes('..')) {
        return json(response, 400, { ok: false, error: 'INVALID_RUN_ID' });
      }
      const targetTasks = Array.isArray(value.target_tasks) && value.target_tasks.length ? value.target_tasks : null;
      const resumeStages = targetTasks
        ? ['frames', 'match', 'image_search', 'leads', 'segments']
        : ['scan', 'ingest', 'frames', 'match', 'image_search', 'leads', 'segments'];
      const result = startRunner({ runId, stages: resumeStages, tasks: targetTasks, resume: true });
      if (result.error) {
        return json(response, result.error === 'RUN_LOCK_BUSY' ? 409 : 500,
          { ok: false, error: result.error });
      }
      return json(response, 200, result);
    }
    response.writeHead(404); response.end('not found');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      const warmupTimer = setTimeout(() => {
        try { getResultsPayload(); } catch { /* ignore warmup failure */ }
      }, 15);
      warmupTimer.unref?.();
      server.once('close', () => clearTimeout(warmupTimer));
      resolve(server);
    });
  });
}

export function mikeWorkbenchAddress(server) {
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}
