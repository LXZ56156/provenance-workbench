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
import { openCatalogDb } from './catalog-db.mjs';
import { loadSceneCloudMap, openDriveState } from './drive-state.mjs';
import { readCli } from './pikpak-cli.mjs';
import { clearSceneFeedback, feedbackForTask, recordLabelFeedback } from './search-feedback.mjs';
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
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temporary, file);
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

function html(pageTitle = 'Mike 强匹配', { runControls = false } = {}) {
  const runCard = runControls
    ? '<details id="runControlsDetails" class="side-collapse"><summary class="side-collapse-head"><span class="side-collapse-title"><span class="status-dot" id="runPulseDot"></span>全自动链路</span><span id="runStateQuick" class="muted tabular-nums">就绪</span></summary><div id="runSummary" class="side-collapse-body"><div id="runState" class="muted">全自动链路：加载中…</div><details id="runStagesDetails" class="run-stages-box"><summary id="runStagesSummary">阶段进度</summary><div id="runStages"></div></details><div id="runBar"><details class="run-settings"><summary>运行设置</summary><div id="runFields"><label class="muted">图搜批次 <input id="imageLimit" type="number" value="20" min="0" max="500" style="width:62px"></label><label class="muted">并发上限 <input id="imageConcurrency" type="number" value="20" min="1" max="20" style="width:50px"></label><label class="muted"><input id="adaptiveEnabled" type="checkbox" checked> 自适应</label><label class="muted">线索并发 <input id="leadsConcurrency" type="number" value="2" min="1" max="4" style="width:50px"></label><label class="muted">模式 <select id="runMode"><option value="precision_max" selected>Precision-Max</option><option value="fast">Fast</option></select></label><label class="muted"><input id="runFilteredOnly" type="checkbox"> 仅当前筛选</label></div></details><div id="runActions"><button id="runAll" class="v8-btn primary sm">一键运行 / 刷新</button><button id="runPause" class="v8-btn sm">暂停</button><button id="runResume" class="v8-btn sm">继续</button><button id="runLog" class="v8-btn ghost sm">日志</button><button id="approvalDraft" class="v8-btn sm">审批草稿</button><button id="mineReruns" class="v8-btn sm" title="挖掘具备突破机会的可重跑任务">挖掘重跑</button></div></div></div></details>'
    : '';
  const runHelp = runControls
    ? '<p><b>运行控制</b><br>左侧“全自动链路”执行 扫描→入库→抽帧→匹配→图搜→外部线索→合集分段；暂停在阶段边界生效；所有标定只写本地，不改云盘。按 <kbd>R</kbd> 仅重跑当前任务。</p>'
    : '';
  const titleHtml = escapeHtml(pageTitle);
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${titleHtml}</title>
<link rel="stylesheet" href="/shared/ui-kit.css">
<style>
:root{--stage-card-bg:var(--surface-2)}
*{box-sizing:border-box}
body{margin:0;color:var(--ink);font-size:13.5px;line-height:1.5}
body.lb-open{overflow:hidden}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}

main{max-width:1680px;margin:0 auto;padding:14px 18px 28px;display:grid;grid-template-columns:304px minmax(0,1fr);gap:16px;align-items:start}
main>div{min-width:0}
h1{font-size:15px;font-weight:700;margin:0;letter-spacing:-.01em}
h2{font-size:18px;font-weight:750;margin:0;letter-spacing:-.015em}
h3{font-size:13.5px;font-weight:700;margin:0 0 8px;letter-spacing:-.01em}
.muted{color:var(--muted);font-size:12px}
.card{background:var(--panel);border:1px solid var(--line-soft);border-radius:var(--radius);padding:14px}

button{background:var(--panel-2);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:6px 12px;margin:0;cursor:pointer;font-size:12.5px;font-weight:600;display:inline-flex;align-items:center;justify-content:center;gap:5px;transition:background .15s,border-color .15s,color .15s,filter .15s}
button:hover:not(:disabled){border-color:var(--line-strong);background:var(--panel-3)}
button.primary{background:var(--accent);color:#140d04;border-color:transparent}
button.primary:hover:not(:disabled){background:var(--accent-hover);color:#140d04}
button.secondary{background:var(--panel-2);color:var(--ink);border:1px solid var(--line);font-weight:550}
button.secondary:hover:not(:disabled){border-color:var(--line-strong);background:var(--panel-3);color:var(--ink)}
button.save,button.success{background:var(--ok);color:#04160f;border-color:transparent}
button.save:hover:not(:disabled),button.success:hover:not(:disabled){filter:brightness(1.08);color:#04160f}
button.danger-outline{background:var(--bad-soft);color:var(--bad);border:1px solid color-mix(in srgb,var(--bad) 36%,transparent)}
button.danger-outline:hover:not(:disabled){background:var(--bad);color:#fff;border-color:transparent}
button.ghost{background:transparent;border-color:transparent;color:var(--muted)}
button.ghost:hover:not(:disabled){background:var(--pill-bg);color:var(--ink)}
button:disabled{opacity:.45;cursor:not-allowed}
button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible{outline:2px solid var(--accent);outline-offset:2px}

/* Left Queue Column */
.left-col{display:flex;flex-direction:column;gap:8px;height:calc(100vh - 82px);position:sticky;top:68px;min-width:0}
.queue-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 2px}
.queue-head-meta{font-size:11.5px;color:var(--muted);font-variant-numeric:tabular-nums}
.queue-meter{height:3px;border-radius:999px;background:var(--line-soft);overflow:hidden;flex-shrink:0}
.queue-meter-fill{height:100%;width:0;background:linear-gradient(90deg,var(--accent),var(--ok));transition:width .3s var(--ease)}

.side-collapse{background:var(--panel);border:1px solid var(--line-soft);border-radius:10px;padding:0;flex-shrink:0;overflow:hidden}
.side-collapse-head{list-style:none;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 11px;font-size:12px;font-weight:600;user-select:none}
.side-collapse-head::-webkit-details-marker{display:none}
.side-collapse-head:hover{background:var(--panel-2)}
.side-collapse-title{display:inline-flex;align-items:center;gap:7px;white-space:nowrap}
.status-dot{width:7px;height:7px;border-radius:50%;background:var(--dim);flex-shrink:0}
.status-dot.running{background:var(--accent);box-shadow:0 0 8px var(--accent);animation:pulse 1.3s infinite}
.status-dot.complete{background:var(--ok)}
.status-dot.error{background:var(--bad)}
.side-collapse-body{padding:8px 11px 10px;border-top:1px solid var(--line-soft);max-height:42vh;overflow:auto}

.side-tools{display:flex;flex-direction:column;gap:6px;flex-shrink:0}
.v7-search-wrap{position:relative;display:flex;align-items:center}
.side-tools input#search{width:100%;height:34px;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:9px;padding:0 28px 0 11px;font-size:12.5px}
.side-tools input#search:focus{border-color:var(--accent)}
.search-clear-btn{position:absolute;right:5px;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--muted);font-size:15px}
.search-clear-btn:hover{color:var(--ink);background:var(--pill-bg)}
.filter-row{display:grid;grid-template-columns:1fr auto;gap:6px;align-items:center}
#stageFilter{width:100%;height:30px;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:0 8px;font-size:12px}
.prov-chips{display:flex;flex-wrap:wrap;gap:4px}
.prov-chip{height:24px;padding:0 8px;border-radius:999px;border:1px solid var(--line-soft);background:var(--panel);color:var(--muted);font-size:11px;font-weight:550;gap:4px}
.prov-chip:hover{color:var(--ink);border-color:var(--line-strong)}
.prov-chip.active{background:var(--accent-soft);border-color:color-mix(in srgb,var(--accent) 55%,var(--line));color:var(--accent);font-weight:650}
.prov-chip.hot.active{background:var(--warn-soft);border-color:var(--warn);color:var(--warn)}
.side-toggles{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:1px 2px}
.check{display:inline-flex;align-items:center;gap:5px;color:var(--muted);font-size:11.5px;cursor:pointer;user-select:none}
.check input{accent-color:var(--accent);margin:0}
.nav{display:grid;grid-template-columns:auto auto 1fr;gap:5px}
.nav button{height:28px;padding:0 9px;font-size:11.5px;border-radius:7px}

#list{flex:1 1 auto;min-height:180px;overflow:auto;padding:4px;list-style:none;margin:0;background:var(--panel);border:1px solid var(--line-soft);border-radius:var(--radius)}
#list li{position:relative;padding:8px 10px 8px 13px;border-radius:8px;margin-bottom:2px;cursor:pointer;transition:background .12s;border:1px solid transparent}
#list li::before{content:'';position:absolute;left:4px;top:9px;bottom:9px;width:3px;border-radius:999px;background:var(--line)}
#list li.st-ok::before{background:var(--ok)}
#list li.st-auto::before{background:var(--accent)}
#list li.st-bad::before{background:var(--bad)}
#list li.st-ignored::before{background:var(--dim);opacity:.5}
#list li:hover{background:var(--panel-2)}
#list li.active{background:color-mix(in srgb,var(--accent) 13%,var(--panel-2));border-color:color-mix(in srgb,var(--accent) 36%,var(--line))}
.li-top{display:flex;align-items:center;justify-content:space-between;gap:6px}
.li-id{font-family:ui-monospace,"Cascadia Code",Consolas,monospace;font-size:12px;font-weight:700;color:var(--ink)}
.li-tags{display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap;justify-content:flex-end}
.li-sub{display:block;margin-top:3px;font-size:11.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

.queue-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 2px;flex-shrink:0}
#progress{margin:0;font-size:11px;color:var(--dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* Right Detail Stage */
#detail{padding:16px 18px 22px;display:flex;flex-direction:column;gap:14px}
.wb-task-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;padding-bottom:12px;border-bottom:1px solid var(--line-soft)}
.wb-task-title-wrap{display:flex;flex-direction:column;gap:5px;min-width:0;flex:1}
.wb-task-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.wb-task-id{font-family:ui-monospace,"Cascadia Code",Consolas,monospace;font-size:19px;font-weight:800;letter-spacing:-.02em}
.wb-task-meta{display:flex;align-items:center;gap:6px 12px;flex-wrap:wrap;font-size:12px;color:var(--muted)}
.wb-task-meta span{display:inline-flex;align-items:center;gap:4px}
.wb-task-actions{display:flex;align-items:center;gap:6px;flex-shrink:0}
.wb-task-actions>button,.wb-task-actions .v8-menu-wrap>button{height:32px}

/* Decision Focus Dock */
.decision-card{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:12px;background:var(--panel-2);border:1px solid var(--line);box-shadow:var(--shadow-sm)}
.decision-card.has-conflict{border-left:3px solid var(--bad);background:color-mix(in srgb,var(--bad) 5%,var(--panel-2))}
.decision-card.is-confirmed{border-left:3px solid var(--ok);background:color-mix(in srgb,var(--ok) 6%,var(--panel-2))}
.decision-main{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap}
.decision-target{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1 1 320px}
.decision-target-line{display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:14px;font-weight:700;color:var(--ink)}
.decision-target-sub{display:flex;align-items:center;gap:6px 10px;flex-wrap:wrap;font-size:12px;color:var(--muted)}
.decision-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex-shrink:0}
.decision-actions button{height:36px;padding:0 14px;font-size:13px;border-radius:9px}
.decision-actions kbd{font-family:ui-monospace,Consolas,monospace;font-size:10.5px;padding:1px 5px;border-radius:4px;border:1px solid rgba(255,255,255,.22);background:rgba(0,0,0,.18);color:inherit;margin-left:2px}
.decision-actions .secondary kbd{border-color:var(--line);background:var(--surface-2);color:var(--muted)}
.decision-note-bar{padding:8px 11px;border-radius:8px;font-size:12px;line-height:1.5;background:var(--surface-2);border:1px solid var(--line-soft);color:var(--muted)}
.decision-note-bar b{color:var(--ink)}
.conflict-banner{padding:9px 12px;border-radius:9px;border:1px solid color-mix(in srgb,var(--bad) 45%,var(--line));background:var(--bad-soft);font-size:12px;line-height:1.55}
.conflict-banner b{color:var(--bad)}
.conflict-banner ul{margin:4px 0 0;padding-left:18px}
.conflict-banner .hint{color:var(--muted);margin-top:4px}

/* Darkroom Comparison Stage */
.compare-sticky-wrap{background:var(--surface-2);border:1px solid var(--line-soft);border-radius:14px;padding:12px 14px;transition:box-shadow .2s}
.compare-sticky-wrap.pinned{position:sticky;top:64px;z-index:25;background:color-mix(in srgb,var(--panel) 96%,transparent);backdrop-filter:blur(12px);border-color:color-mix(in srgb,var(--accent) 55%,var(--line));box-shadow:var(--shadow)}
.compare-sticky-wrap.pinned .pair img{height:clamp(190px,30vh,310px)}
.compare-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px}
.compare-head h3{margin:0;font-size:13px;font-weight:650;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:52ch}
.pairnav{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11.5px;color:var(--muted)}
.pairnav-group{display:inline-flex;align-items:center;gap:3px;padding:2px 4px 2px 8px;border-radius:8px;background:var(--panel);border:1px solid var(--line-soft)}
.pairnav-group b{color:var(--ink);font-variant-numeric:tabular-nums}
.pairnav button{height:24px;min-width:24px;padding:0 6px;font-size:11.5px;border-radius:6px;background:transparent;border-color:transparent;color:var(--muted)}
.pairnav button:hover{background:var(--panel-2);color:var(--ink);border-color:transparent}
.pairnav button.pin-active{background:var(--accent-soft);color:var(--accent);border-color:color-mix(in srgb,var(--accent) 40%,transparent)}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.pair figure{margin:0;min-width:0;display:flex;flex-direction:column;gap:5px}
.pair-frame{position:relative;border-radius:10px;overflow:hidden;background:#050608;border:1px solid var(--line-soft)}
.pair img{width:100%;height:min(46vh,480px);object-fit:contain;display:block;background:#050608;border-radius:10px;border:1px solid var(--line-soft)}
.pair figcaption{display:flex;align-items:center;justify-content:space-between;color:var(--muted);font-size:11.5px;padding:0 2px}
.pair-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;height:min(46vh,480px);background:#050608;color:var(--muted);border-radius:10px;border:1px dashed var(--line);text-align:center;padding:20px}
.strip{display:flex;gap:5px;overflow-x:auto;padding:2px 0;scrollbar-width:thin}
.strip img{height:48px;width:78px;object-fit:cover;border-radius:6px;border:2px solid transparent;opacity:.62;cursor:pointer;flex:0 0 auto;background:#050608;transition:opacity .12s,border-color .12s,transform .12s}
.strip img:hover{opacity:.95}
.strip img.active{border-color:var(--accent);opacity:1}

/* Segment Strip */
.seg-strip-wrap{display:flex;align-items:center;gap:6px}
.seg-nav-btn{height:30px;width:30px;padding:0;flex:0 0 auto;border-radius:8px}
.seg-strip{flex:1;display:flex;gap:5px;overflow-x:auto;padding:2px 0;scrollbar-width:thin}
.seg-pill{flex:0 0 auto;display:inline-flex;align-items:center;gap:4px;height:30px;padding:0 11px;border-radius:999px;border:1px solid var(--line);background:var(--panel-2);color:var(--muted);font-size:12px;font-variant-numeric:tabular-nums;cursor:pointer;user-select:none;transition:all .15s}
.seg-pill:hover{border-color:var(--line-strong);color:var(--ink)}
.seg-pill.active{border-color:var(--accent);background:var(--accent-soft);color:var(--accent);font-weight:700}
.seg-pill.ok{border-color:color-mix(in srgb,var(--ok) 55%,var(--line));color:var(--ok)}
.seg-pill.bad{border-color:color-mix(in srgb,var(--bad) 55%,var(--line));color:var(--bad)}

/* Target Frames Strip */
.section-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px;flex-wrap:wrap}
.section-head h3{margin:0;display:inline-flex;align-items:center;gap:8px;font-size:13.5px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(132px,1fr));gap:8px}
.grid img{width:100%;aspect-ratio:16/9;object-fit:cover;background:#050608;border-radius:8px;border:2px solid transparent;transition:border-color .15s,transform .15s}
.grid img:hover{border-color:var(--line-strong);transform:translateY(-1px)}
.grid img.active{border-color:var(--accent)}

/* Candidate Gallery */
.cand-card-list{display:flex;flex-direction:column;gap:10px}
.cand-card{background:var(--surface-2);border:1px solid var(--line-soft);border-radius:12px;padding:12px 14px;transition:border-color .15s,background .15s}
.cand-card:hover{border-color:var(--line-strong)}
.cand-card.selected{border-color:color-mix(in srgb,var(--accent) 65%,var(--line));background:color-mix(in srgb,var(--accent) 4%,var(--panel))}
.cand-card.confirmed-correct{border-color:var(--ok)!important;background:color-mix(in srgb,var(--ok) 7%,var(--panel))!important;box-shadow:0 0 0 1px color-mix(in srgb,var(--ok) 35%,transparent)}
.cand-card.rejected{border-style:dashed;border-color:color-mix(in srgb,var(--bad) 50%,var(--line))!important;opacity:.62}
.cand-card.dimmed{opacity:.48;transition:opacity .18s}
.cand-card.dimmed:hover{opacity:.85}
.cand-card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:8px}
.cand-card-title{font-size:13.5px;font-weight:700;display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
.cand-index{font-family:ui-monospace,Consolas,monospace;font-size:12px;font-weight:700;color:var(--muted);background:var(--panel-2);border:1px solid var(--line-soft);border-radius:6px;padding:1px 6px}
.cand-card.selected .cand-index{color:var(--accent);border-color:color-mix(in srgb,var(--accent) 45%,var(--line));background:var(--accent-soft)}
.cand-card-actions{display:flex;align-items:center;gap:5px;flex-wrap:wrap;flex-shrink:0}
.cand-card-actions button,.cand-card-actions a{height:28px;padding:0 10px;font-size:12px;border-radius:7px}
.cand-card-meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11.5px;color:var(--muted);margin-bottom:8px}
.cand-card-previews{display:grid;grid-template-columns:repeat(auto-fill,minmax(136px,1fr));gap:7px}
.cand-card-previews img{width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:7px;background:#050608;cursor:pointer;border:2px solid transparent;transition:border-color .15s,transform .15s}
.cand-card-previews img:hover{border-color:var(--accent);transform:scale(1.02)}
.cand-card-previews img.active{border-color:var(--accent)}
.eq-alias-banner{color:var(--warn);background:var(--warn-soft);border:1px solid color-mix(in srgb,var(--warn) 30%,transparent);padding:5px 9px;border-radius:7px;font-size:11.5px;margin-bottom:8px}
.cand-fold-row{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.cand-tech,.cand-vlm{font-size:12px}
.cand-tech summary,.cand-vlm summary{cursor:pointer;color:var(--muted);font-size:11.5px;user-select:none}
.cand-tech summary:hover,.cand-vlm summary:hover{color:var(--ink)}
.cand-tech .tech-grid{display:flex;flex-wrap:wrap;gap:6px 14px;padding:6px 0 2px;font-size:11.5px;color:var(--muted)}
.cand-tech .tech-grid b{color:var(--ink)}
.rejected-block{margin-top:6px;padding-top:12px;border-top:1px dashed var(--line)}
.rejected-block h3{color:var(--muted);font-size:12.5px}
.cand-card.rejected-history{border-style:dashed;border-color:color-mix(in srgb,var(--bad) 35%,var(--line));opacity:.85}
.cand-card.rejected-history .cand-card-previews img{filter:grayscale(45%)}
.preview-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;min-height:84px;padding:10px;border:1px dashed var(--line);border-radius:8px;color:var(--muted);font-size:12px;text-align:center}
.preview-empty b{color:var(--bad)}
.btn-cand-8791{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 9px;font-size:11.5px;font-weight:600;border-radius:7px;border:1px solid var(--line);background:var(--panel);color:var(--muted);text-decoration:none}
.btn-cand-8791:hover{border-color:var(--accent);color:var(--accent);text-decoration:none}

/* Badges (Refined, Low-Noise) */
.badge{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;line-height:1.4;background:var(--pill-bg);color:var(--muted);border:1px solid var(--line-soft);white-space:nowrap}
.badge.ok{background:var(--ok-soft);color:var(--ok);border-color:color-mix(in srgb,var(--ok) 30%,transparent)}
.badge.review{background:var(--warn-soft);color:var(--warn);border-color:color-mix(in srgb,var(--warn) 30%,transparent)}
.badge.bad{background:var(--bad-soft);color:var(--bad);border-color:color-mix(in srgb,var(--bad) 30%,transparent)}
.badge.stage{background:var(--accent-soft);color:var(--accent);border-color:color-mix(in srgb,var(--accent) 30%,transparent)}
.badge.info{background:var(--info-soft);color:var(--info);border-color:color-mix(in srgb,var(--info) 30%,transparent)}
.badge.studio{background:var(--panel-2);color:var(--ink);border-color:var(--line);font-family:ui-monospace,Consolas,monospace;font-size:10.5px}
.selection-badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;background:var(--accent-soft);color:var(--accent);font-size:11px;font-weight:700}

/* Notes & Audit Drawer */
.notes-panel{background:var(--surface-2);border:1px solid var(--line-soft);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:8px}
.notes-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.note-chips{display:flex;flex-wrap:wrap;gap:5px}
.note-chip{height:25px;padding:0 9px;border-radius:999px;background:var(--panel);color:var(--muted);border:1px solid var(--line-soft);font-size:11.5px;font-weight:500}
.note-chip:hover{color:var(--accent);border-color:color-mix(in srgb,var(--accent) 45%,var(--line));background:var(--accent-soft)}
textarea#notes{width:100%;min-height:72px;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:9px;padding:9px 11px;font:inherit;resize:vertical}
textarea#notes:focus{border-color:var(--accent)}
.savebar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
#saveStatus{font-size:11.5px;color:var(--dim);margin-left:auto}
.result-box summary{cursor:pointer;color:var(--dim);font-size:11.5px}
pre{white-space:pre-wrap;word-break:break-word;font-size:11.5px;background:var(--panel);border:1px solid var(--line-soft);border-radius:8px;padding:10px;margin:6px 0 0}

.audit-drawer{border:1px solid var(--line-soft);border-radius:12px;padding:10px 14px;background:var(--surface-2)}
.audit-drawer summary{cursor:pointer;font-weight:600;font-size:12px;color:var(--muted);user-select:none}
.audit-drawer summary:hover{color:var(--ink)}
.external-leads{display:flex;flex-direction:column;gap:8px;margin:8px 0 12px}
.external-lead{display:grid;grid-template-columns:96px 1fr;gap:10px;padding:10px;border:1px solid var(--line-soft);border-radius:10px;background:var(--panel)}
.external-lead img{width:96px;height:60px;object-fit:cover;border-radius:6px;background:#050608}
.external-lead .lead-links{font-size:12px;line-height:1.5;word-break:break-all}
.feedback{border:1px solid var(--line-soft);border-radius:9px;padding:9px 11px;margin:8px 0;background:var(--panel);font-size:12px}
.feedback .mono{word-break:break-all;font-family:ui-monospace,Consolas,monospace;font-size:11px}

/* Pipeline & Batch widgets inside left collapses */
#batchBar,#runTotalBar{height:5px;background:var(--line-soft);border-radius:999px;overflow:hidden;margin:6px 0}
#batchFill,#runTotalFill{height:100%;width:0;background:linear-gradient(90deg,var(--accent),var(--ok));transition:width .35s}
#runBar{display:flex;flex-direction:column;gap:8px;margin-top:8px}
#runFields{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:6px}
#runFields label{display:flex;align-items:center;gap:5px;white-space:nowrap}
#runFields input[type=number],#runFields select{margin-left:auto;padding:2px 6px;border:1px solid var(--line);border-radius:6px;background:var(--surface-2);color:var(--ink);font-size:11.5px}
#runActions{display:flex;flex-wrap:wrap;gap:5px}
#runState{font-size:11.5px;line-height:1.5;overflow-wrap:anywhere}
.run-top{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.run-pill,.batch-pill{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:700;background:var(--accent-soft);color:var(--accent)}
.run-pill.running,.batch-pill.running{animation:pulse 1.4s infinite}
.run-pill.complete,.batch-pill.complete{background:var(--ok-soft);color:var(--ok)}
.run-pill.error,.batch-pill.error{background:var(--bad-soft);color:var(--bad)}
.run-pill.paused,.batch-pill.partial{background:var(--warn-soft);color:var(--warn)}
.run-meta,.batch-sub{font-size:11px;color:var(--muted)}
#runCurrent{margin-top:5px;font-size:11px;color:var(--accent);overflow-wrap:anywhere}
#runStages{display:flex;flex-direction:column;gap:4px;margin-top:6px}
.stage-card{border:1px solid var(--line-soft);border-radius:8px;padding:5px 8px;background:var(--surface-2);min-width:0}
.stage-head{display:flex;align-items:center;gap:6px;font-size:11.5px}
.stage-head b{font-weight:650;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.stage-dot{width:7px;height:7px;border-radius:50%;background:var(--line-strong);flex:0 0 auto}
.stage-state,.stage-pct{font-size:10.5px;color:var(--muted);font-variant-numeric:tabular-nums}
.stage-detail{display:block;color:var(--muted);font-size:11px;margin-top:2px;overflow-wrap:anywhere}
.stage-card .meter{height:4px;background:var(--line-soft);border-radius:999px;overflow:hidden;margin-top:4px}
.stage-card .meter i{display:block;height:100%;width:0;background:var(--accent);transition:width .3s}
.stage-card.running .stage-dot{background:var(--accent);animation:pulse 1.2s infinite}
.stage-card.complete .stage-dot,.stage-card.complete .meter i{background:var(--ok)}
.stage-card.error .stage-dot,.stage-card.error .meter i{background:var(--bad)}
.stage-card.skipped{opacity:.5}
.run-settings,.run-stages-box,.run-detail{margin-top:6px;border:1px solid var(--line-soft);border-radius:8px;padding:5px 8px;background:var(--surface-2)}
.run-settings summary,.run-stages-box summary,.run-detail summary{cursor:pointer;font-size:11.5px;color:var(--muted)}
.run-task{margin:4px 0 0 6px}
.frame-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:3px 0 3px 10px;border-left:2px solid var(--line);margin:2px 0;font-size:11.5px}
.frame-row.failed{border-left-color:var(--bad)}
.tiles{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px;margin-top:6px}
.tile{border:1px solid var(--line-soft);border-radius:8px;padding:5px 7px;background:var(--surface-2)}
.tile b{display:block;font-size:14px;font-variant-numeric:tabular-nums;line-height:1.15}
.tile span{font-size:10.5px;color:var(--muted)}
.tile.ok b{color:var(--ok)}.tile.review b{color:var(--warn)}.tile.bad b{color:var(--bad)}

/* Segment table */
table{width:100%;border-collapse:collapse}
td,th{padding:8px 10px;border-bottom:1px solid var(--line-soft);text-align:left;font-size:12px;vertical-align:top}
thead th{position:sticky;top:0;background:var(--th-bg);color:var(--muted);font-weight:600;z-index:1}
.scroll{overflow:auto;max-width:100%;max-height:66vh;border:1px solid var(--line-soft);border-radius:10px;background:var(--surface-2)}
.minipair{display:flex;gap:5px}
.minipair img{width:200px;height:112px;object-fit:contain;border-radius:6px;background:#050608}
.minipair img:hover{outline:2px solid var(--accent)}
.seg-actions button{height:26px;padding:0 8px;font-size:11.5px;margin:2px 3px 2px 0}
.seg-notes{width:165px;font-size:12px;padding:5px 7px;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:7px;margin-bottom:4px}
tr.focused td{background:color-mix(in srgb,var(--accent) 8%,transparent)}
details.audit summary{cursor:pointer;color:var(--muted);font-size:11.5px}
details.audit div{color:var(--muted);font-size:11.5px;margin-top:3px;max-width:520px}
.guardrail-collapsed{border:1px dashed var(--line);border-radius:8px;padding:5px 10px;font-size:12px}
.guardrail-collapsed summary{cursor:pointer;color:var(--muted)}

/* Ignore Hold & Zoom */
#ignoreTask.holding{background:var(--bad-soft)!important;color:var(--bad)!important}
.zoomable{cursor:zoom-in}
kbd{display:inline-block;font-family:ui-monospace,Consolas,monospace;border:1px solid var(--line);border-radius:5px;padding:1px 5px;font-size:11px;background:var(--surface-2);color:var(--muted);margin:0 1px}

/* Fullscreen Lightbox */
.lb{position:fixed;inset:0;background:rgba(5,7,11,.96);z-index:1000;display:flex;flex-direction:column;color:#f1f4f9}
.lb[hidden],.modal[hidden],.toast[hidden]{display:none!important}
.lb-bar{display:flex;align-items:center;gap:8px;padding:10px 14px;background:rgba(15,18,26,.92);border-bottom:1px solid rgba(255,255,255,.08);flex-wrap:wrap}
.lb-bar button{height:28px;padding:0 10px;font-size:12px;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.12);color:#fff}
.lb-bar button:hover{background:rgba(255,255,255,.16);border-color:rgba(255,255,255,.25)}
.lb-bar .spacer{flex:1}
.lb-body{flex:1;display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:8px;min-height:0}
.lb-body.single{grid-template-columns:1fr}
.lb-figure{margin:0;display:flex;flex-direction:column;min-width:0;min-height:0}
.lb-panel{overflow:auto;background:#000;border-radius:8px;display:flex;align-items:flex-start;justify-content:center;min-height:0;max-height:calc(100vh - 116px);cursor:grab}
.lb-panel img{display:block;width:100%;height:auto;user-select:none;pointer-events:none}
.lb-figure figcaption{color:#94a3b8;font-size:12px;padding:5px 6px}
.lb-chips{display:flex;gap:4px;overflow-x:auto;max-width:46vw;scrollbar-width:thin}
.lb-chip{height:24px;padding:0 9px;font-size:11.5px;background:rgba(255,255,255,.07);color:#cbd5e1;border:1px solid rgba(255,255,255,.14);border-radius:999px;cursor:pointer;flex:0 0 auto}
.lb-chip.ok{border-color:#10b981;color:#34d399}
.lb-chip.bad{border-color:#ef4444;color:#f87171}
.lb-chip.review{border-color:#f59e0b;color:#fbbf24}
.lb-chip.active{background:var(--accent);color:#140d04;border-color:var(--accent);font-weight:700}
.lb-body.compare .lb-panel{max-height:calc(100vh - 206px)}
.lb-strip{display:flex;gap:5px;overflow-x:auto;padding:5px 6px;background:#080a0f;border-top:1px solid rgba(255,255,255,.08);scrollbar-width:thin}
.lb-strip img{height:52px;width:auto;min-width:70px;object-fit:cover;border-radius:4px;border:2px solid transparent;opacity:.65;cursor:pointer;flex:0 0 auto}
.lb-strip img:hover{opacity:1}
.lb-strip img.active{border-color:var(--accent);opacity:1}
.lb-empty{display:flex;align-items:center;justify-content:center;color:#64748b;font-size:13px;min-height:240px;flex:1}

.modal{position:fixed;inset:0;background:rgba(5,7,12,.72);backdrop-filter:blur(6px);z-index:1100;display:flex;align-items:center;justify-content:center;padding:16px}
.modal-card{background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:var(--radius-lg);max-width:680px;width:100%;max-height:86vh;overflow:auto;padding:20px 22px;box-shadow:var(--shadow-lg)}
.toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:var(--panel-2);color:var(--ink);border:1px solid var(--line);padding:9px 18px;border-radius:999px;z-index:1200;font-size:13px;font-weight:550;box-shadow:var(--shadow);pointer-events:none}
@keyframes pulse{0%{opacity:1}50%{opacity:.4}100%{opacity:1}}
.pulse{animation:pulse 1.3s infinite ease-in-out}
@keyframes spin{100%{transform:rotate(360deg)}}
.spin{display:inline-block;animation:spin 1s linear infinite}

@media(max-width:980px){main{grid-template-columns:1fr;padding:12px}.left-col{height:auto;position:static}.lb-body{grid-template-columns:1fr}.pair{grid-template-columns:1fr}.minipair img{width:150px;height:84px}}
</style></head><body>
<header class="v7-topbar">
  <div class="v7-brand">
    <span class="v7-brand-mark">T</span>
    <span>${titleHtml}</span>
  </div>
  <div class="v7-svc-links">
    <nav class="v8-switcher" aria-label="三端工作区">
      <span class="v7-svc-pill active"><span class="v7-dot up" id="dot8790"></span>工作台</span>
      <a class="v7-svc-pill svc-link" data-svc-port="8791" href="http://127.0.0.1:8791/" target="_blank" rel="noopener"><span class="v7-dot" id="dot8791"></span>片库检索</a>
      <a class="v7-svc-pill svc-link" data-svc-port="8792" href="http://127.0.0.1:8792/" target="_blank" rel="noopener"><span class="v7-dot" id="dot8792"></span>网盘管家</a>
    </nav>
    <button type="button" id="launchAllServicesBtn" class="v8-launch-pill all-online" title="探活并拉起未启动服务"><span class="v8-ico"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 4 14 11 14 10 22 20 10 13 10 13 2"/></svg></span><span class="v8-launch-label">唤醒</span></button>
    <button type="button" class="v8-cmdk-trigger" data-v8-cmdk-open title="跨端快速切换与搜索 (Ctrl+K)"><span class="v8-cmdk-label">快搜</span><kbd>Ctrl K</kbd></button>
    <button type="button" id="themeBtn" class="v7-theme-btn" title="切换明暗主题">◐</button>
  </div>
</header>
<main>
<aside class="left-col">
  <div class="queue-head">
    <h1>任务队列</h1>
    <span class="queue-head-meta" id="summary">加载中…</span>
  </div>
  <div class="queue-meter"><div class="queue-meter-fill" id="queueMeterFill"></div></div>
  ${runCard}
  <details id="batchSummary" class="side-collapse" style="display:none"><summary class="side-collapse-head"><span class="side-collapse-title" id="batchTitle">批次</span><span id="batchStatus" class="batch-pill">…</span></summary><div class="side-collapse-body"><div id="batchCounts" class="batch-sub">批次加载中…</div><div id="batchBar"><div id="batchFill"></div></div><div id="batchTiles" class="tiles"></div></div></details>
  <div class="side-tools">
    <div class="v7-search-wrap"><input id="search" placeholder="搜索任务 ID / 演员 / 标题 ( / )"><button type="button" id="searchClear" class="search-clear-btn" title="清空搜索" hidden>×</button></div>
    <div class="filter-row">
      <select id="stageFilter"><option value="">全部状态</option><option value="auto_accept">自动建议</option><option value="needs_review">待复核</option><option value="__compilation">合集任务</option><option value="__has_notes">有人工备注</option><option value="__wrong_or_partial">标错 / 部分 / 存疑</option><option value="blocked_no_frames">缺帧</option><option value="blocked_no_candidates">无候选</option><option value="abstain">无结论</option><option value="error">错误</option><option value="__feedback_wrong">已否决候选</option><option value="__ignored">已忽略</option><option value="__prov_in_catalog">归属: 本库命中</option><option value="__prov_suspected_local">归属: 疑似漏录</option><option value="__prov_external_commercial">归属: 外厂商业</option><option value="__prov_amateur_misc">归属: 业余/未分类</option></select>
    </div>
    <div id="provChips" class="prov-chips"></div>
    <div class="side-toggles">
      <label class="check"><input id="onlyUnreviewed" type="checkbox"> 仅未标</label>
      <label class="check"><input id="autoNext" type="checkbox"> 评完跳下一条</label>
    </div>
    <div class="nav"><button id="prevTask" class="secondary" title="上一个任务 (K)">←</button><button id="nextTask" class="secondary" title="下一个任务 (J)">→</button><button id="nextUnreviewed" class="secondary" title="跳到下一个未标任务 (U)">下一个未标</button></div>
  </div>
  <ul id="list"></ul>
  <div class="queue-foot"><p id="progress"></p><button id="helpButton" class="ghost" style="height:24px;padding:0 7px;font-size:11.5px" title="快捷键与操作说明 (?)">快捷键 ?</button></div>
</aside>
<div><div class="card" id="detail"><p class="muted">选择左侧任务开始复核</p></div></div>
</main>
<div id="lightbox" class="lb" hidden><div class="lb-bar"><b id="lbCaption">对比大图</b><span id="lbChips" class="lb-chips"></span><span class="spacer"></span><button id="lbZoomOut">−</button><span id="lbZoomLabel">100%</span><button id="lbZoomIn">+</button><button id="lbFit">适应 0</button><button id="lbClose">关闭 Esc</button></div><div class="lb-body" id="lbBody"></div></div>
<div id="help" class="modal" hidden><div class="modal-card"><h2 style="margin-bottom:12px">快捷键与比对指南</h2>
<p><b>对比顺序</b>：场景（背景 / 家具 / 光线） → 人物（发型 / 纹身 / 体型） → 服饰（颜色 / 款式）。</p>
<p><b>评分</b>：<kbd>1</kbd> 确认正确 · <kbd>2</kbd> / <kbd>W</kbd> 否决 · <kbd>3</kbd> 存疑（合集模式下作用于当前分段；否决的候选保留在列表底部可随时撤销恢复）。</p>
<p><b>导航</b>：<kbd>J</kbd>/<kbd>K</kbd> 下一条/上一条 · <kbd>U</kbd> 下一个未标 · <kbd>←</kbd>/<kbd>→</kbd> 切目标帧（合集切段） · <kbd>,</kbd>/<kbd>.</kbd> 切候选图 · <kbd>[</kbd>/<kbd>]</kbd> 切候选/分段 · <kbd>E</kbd> 全屏连续对比 · <kbd>R</kbd> 重跑当前任务 · <kbd>S</kbd> / <kbd>Ctrl+S</kbd> 保存备注 · <kbd>/</kbd> 搜索 · <kbd>Ctrl+K</kbd> 跨端命令面板。</p>
${runHelp}
<p><b>大图对比器</b>：<kbd>+</kbd>/<kbd>-</kbd> 缩放 · <kbd>0</kbd> 适应宽度 · 滚轮缩放、拖动平移 · <kbd>Esc</kbd> 关闭并同步主画面。</p>
<div style="display:flex;justify-content:flex-end;margin-top:16px"><button id="helpClose" class="primary">知道了</button></div></div></div>
<div id="toast" class="toast" hidden></div>
<script src="/shared/ui-kit.js"></script>
<script>
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ico=(name,size=14)=>(typeof window!=='undefined'&&window.PikPakUI?.icon)?window.PikPakUI.icon(name,size):'';
const img=p=>'/api/image?path='+encodeURIComponent(p);
const fmtTime=value=>Number(value).toFixed(1).replace(/\.0$/,'');
const LABEL_TEXT={correct:'正确',wrong:'错误',partial:'部分正确',unsure:'存疑',unreviewed:'待复核'};
let data=null,current=null,selectedScene=null,dirty=false,savedLabel=null,showToken=0;
let focusedSegment=null,filteredTasks=[],zoom=1,lbImages=[],lbTitle='',lbCompare=null;
let dragging=null,toastTimer=null,segmentDrafts={};
let batchState=null,batchTaskMap=new Map(),lastBatchStamp=null,batchTimer=null;
let runState=null,runTimer=null;
let frameIndex=0,previewIndex=0,pinCompare=false;
try{pinCompare=localStorage.getItem('mike-workbench-pin-compare')==='1';}catch{}
if (typeof window !== 'undefined') {
  window.getWorkbench = () => ({ data, current, selectedScene, savedLabel, focusedSegment });
}

function frameSecondsFromPath(value){
  const match=String(value||'').match(/-(\d+(?:\.\d+)?)s\.(?:png|jpe?g|webp)$/i);
  return match?Number(match[1]):null;
}
function frameAt(){
  const frames=current?.frames||[];
  if(!frames.length)return null;
  const index=Math.max(0,Math.min(frameIndex,frames.length-1));
  return {path:frames[index],index,total:frames.length,seconds:frameSecondsFromPath(frames[index])};
}
function previewList(candidate){return (candidate?.previews||[]).filter(Boolean);}
function previewAt(candidate){
  const list=previewList(candidate);
  if(!list.length)return null;
  const index=Math.max(0,Math.min(previewIndex,list.length-1));
  return {path:list[index],index,total:list.length};
}
function currentSegmentMatch(){
  const segment=segList(current).find(item=>String(Number(item.start_seconds))===focusedSegment);
  return segment?.match||null;
}
function activeCandidate(){
  if(current?.compilation)return currentSegmentEffectiveMatch();
  return (current?.candidates||[]).find(item=>item.scene_id===selectedScene)||current?.best||null;
}
function clampFramePreview(candidate){
  const frame=current?.compilation?currentSegmentFrame():frameAt();
  if(frame)frameIndex=frame.index;else frameIndex=0;
  const preview=previewAt(candidate);if(preview)previewIndex=preview.index;else previewIndex=0;
}

const zoomable=(src,caption,compareSrc,compareCaption)=>'class="zoomable" loading="lazy" data-src="'+esc(src)+'" data-caption="'+esc(caption||'')+'"'+(compareSrc?' data-compare-src="'+esc(compareSrc)+'" data-compare-caption="'+esc(compareCaption||'')+'"':'');

function showToast(text,kind=''){if(typeof window!=='undefined'&&window.PikPakUI?.toast){window.PikPakUI.toast(text,kind||'info');return;}const el=document.getElementById('toast');if(!el)return;el.textContent=text;el.className='toast'+(kind?' '+kind:'');el.hidden=false;if(toastTimer)clearTimeout(toastTimer);toastTimer=setTimeout(()=>{el.hidden=true;},kind==='bad'?3500:kind==='warn'?2800:2100);}

function segmentLabelCurrent(task,seg){
  const key=String(Number(seg.start_seconds));
  const saved=task.segmentLabels?.[key];
  if(!task.userSegments||!task.userSegments[key])return false;
  return !(saved?.audit_title&&seg.match?.title&&saved.audit_title!==seg.match.title);
}
function taskReviewed(task){
  if(task.ignored)return true;
  if(task.compilation)return segList(task).length>0&&segList(task).every(seg=>segmentLabelCurrent(task,seg));
  return Boolean(task.userLabel);
}
function batchInfo(task){return batchTaskMap.get(task?.task_id)||task||null;}
function stageBadge(task){
  const info=batchInfo(task);
  if(!info?.stage_text)return '';
  const percent=info.progress!=null&&info.progress<100?' '+info.progress+'%':'';
  const text=info.stage==='auto_accept'?'自动建议（待确认）':info.stage_text;
  return '<span class="badge stage">'+esc(text+percent)+'</span>';
}
function renderBatch(){
  const box=document.getElementById('batchSummary');
  if(!box)return;
  if(!batchState){box.style.display='none';return;}
  box.style.display='';
  const counts=batchState.counts||{};
  const statusText={running:'运行中',complete:'已完成',partial:'部分完成',error:'错误',starting:'启动中'}[batchState.status]||batchState.status||'';
  const title=document.getElementById('batchTitle');
  if(title)title.textContent='批次 '+String(batchState.run_id||'');
  const progress=Number(counts.total)?Math.round(Number(counts.done||0)/Number(counts.total)*100):Number(batchState.progress||0);
  const status=document.getElementById('batchStatus');
  if(status){status.className='batch-pill '+String(batchState.status||'');status.textContent=statusText+' '+progress+'%';}
  const target=document.getElementById('batchCounts');
  if(target)target.innerHTML='共 '+esc(counts.total??0)+' 个任务 · 已完成 '+esc(counts.done??0)+
    ' · 待复核 '+esc(counts.needs_review??0)+' · 自动建议 '+esc(counts.auto_accept??0);
  const fill=document.getElementById('batchFill');
  if(fill)fill.style.width=progress+'%';
  const tiles=document.getElementById('batchTiles');
  if(tiles)tiles.innerHTML=[
    ['自动建议',counts.auto_accept??0,'ok'],['待复核',counts.needs_review??0,'review'],
    ['无候选',counts.blocked_no_candidates??0,'review'],['缺帧',counts.blocked_no_frames??0,'review'],
    ['无结论',counts.abstain??0,'review'],['错误',counts.error??0,'bad']
  ].map(([label,value,tone])=>'<div class="tile '+tone+'"><b>'+esc(value)+'</b><span>'+esc(label)+'</span></div>').join('');
}
async function loadBatchState(){
  try{
    const value=await fetch('/api/batch-state').then(response=>response.json());
    batchState=value?.enabled?value:null;
    batchTaskMap=new Map((batchState?.tasks||[]).map(task=>[task.task_id,task]));
    renderBatch();
    return batchState;
  }catch{return null;}
}
async function syncResults(){
  try{
    const results=await fetch('/api/results').then(response=>response.json());
    const cache=new Map((data?.tasks||[]).map(task=>[task.task_id,task]));
    for(const task of results.tasks||[]){
      const old=cache.get(task.task_id);
      if(old){
        task.userLabel=old.userLabel;task.userNotes=old.userNotes;
        task.userSegments=old.userSegments;task.segmentLabels=old.segmentLabels;
      }
    }
    const hasDraft=dirty||Object.keys(segmentDrafts).length>0;
    data=results;
    if(current&&!hasDraft){
      const fresh=data.tasks.find(task=>task.task_id===current.task_id);
      if(fresh){
        fresh.savedNotes=current.savedNotes;fresh.pendingLabel=current.pendingLabel;
        fresh.userLabel=current.userLabel;fresh.userNotes=current.userNotes;
        current=fresh;
        const selected=(current.candidates||[]).find(candidate=>candidate.scene_id===selectedScene);
        if(!selected)selectedScene=current.best?.scene_id||null;
      }
    }
    renderList();
    syncRunSegmentsFromResults();
    if(current&&!hasDraft)renderDetail();
  }catch{}
}
function pollBatch(){
  if(batchTimer)clearTimeout(batchTimer);
  if(!batchState||['complete','partial','error'].includes(batchState.status))return;
  batchTimer=setTimeout(async()=>{
    const previousStamp=lastBatchStamp;
    const state=await loadBatchState();
    if(state&&state.updated_at_utc!==previousStamp){
      lastBatchStamp=state.updated_at_utc;
      await syncResults();
    }
    pollBatch();
  },batchState?.status==='running'?2000:5000);
}
function formatDuration(ms){
  if(!Number.isFinite(ms)||ms<0)return '';
  const total=Math.round(ms/1000);
  const hours=Math.floor(total/3600),minutes=Math.floor((total%3600)/60),seconds=total%60;
  if(hours)return hours+'h '+String(minutes).padStart(2,'0')+'m';
  if(minutes)return minutes+'m '+String(seconds).padStart(2,'0')+'s';
  return seconds+'s';
}
function stageElapsed(stage){
  if(!stage?.started_at_utc)return '';
  const start=Date.parse(stage.started_at_utc);
  const end=stage.finished_at_utc?Date.parse(stage.finished_at_utc):Date.now();
  if(!Number.isFinite(start)||!Number.isFinite(end))return '';
  return formatDuration(end-start);
}
function stagePercent(name,stage){
  if(!stage)return 0;
  if(name==='frames'&&stage.selected!=null){
    const selected=Number(stage.selected||0);return selected?Math.min(100,Math.round(Number(stage.prepared||0)/selected*100)):(stage.status==='complete'?100:0);
  }
  if(name==='match'&&stage.batch_state?.progress!=null)return Number(stage.batch_state.progress||0);
  if(name==='image_search'&&stage.tasks_selected!=null){
    const selected=Number(stage.tasks_selected||0);return selected?Math.min(100,Math.round(Number(stage.tasks_complete||0)/selected*100)):(stage.status==='complete'?100:0);
  }
  if(stage.progress!=null)return Number(stage.progress||0);
  if(['complete','dry_run','complete_no_eligible'].includes(stage.status))return 100;
  if(['error','blocked','paused'].includes(stage.status))return 100;
  return stage.status==='running'?5:0;
}
const STAGE_LABELS={scan:'扫描',ingest:'入库',frames:'抽帧',match:'匹配',image_search:'图搜',leads:'线索',segments:'分段'};
const STAGE_STATUS_LABELS={pending:'未开始',running:'运行中',complete:'完成',dry_run:'试运行',
  complete_no_eligible:'无任务',error:'错误',paused:'暂停',blocked:'阻断',incomplete:'未完整'};
function stageDetail(name,stage){
  const status=stage?.status||'pending';
  let count='';
  if(name==='frames'&&stage?.selected!=null)count=Number(stage.prepared||0)+'/'+Number(stage.selected||0)
    +(stage.blocked?' · 阻断 '+Number(stage.blocked||0):'');
  if(name==='match'&&stage?.batch_state?.counts)count='auto '+Number(stage.batch_state.counts.auto_accept||0)+' / review '+Number(stage.batch_state.counts.needs_review||0);
  if(name==='image_search'&&stage?.tasks_selected!=null)count=Number(stage.tasks_complete||0)+'/'+Number(stage.tasks_selected||0)
    +(stage.frame_jobs_total!=null?' · 帧 '+Number(stage.frame_jobs_done||0)+'/'+Number(stage.frame_jobs_total):'')
    +(stage.active_frames!=null?' · 活跃 '+Number(stage.active_frames||0)+'/'+Number(stage.adaptive_limit||stage.image_concurrency||0):'')
    +(stage.current_task?' · 当前 '+stage.current_task:'')
    +(stage.feedback_excluded?' · 排除 '+Number(stage.feedback_excluded):'')
    +(stage.no_official_match?' · 无官方 '+Number(stage.no_official_match):'')
    +(stage.errors?' · 错误 '+Number(stage.errors):'');
  if(name==='leads'&&stage?.official_found!=null)count='官方 '+Number(stage.official_found||0);
  if(name==='segments'&&stage?.segments!=null)count=Number(stage.tasks_compilation||0)+' 合集 · '+Number(stage.segments||0)+' 段'
    +(stage.auto_segments!=null?' · auto '+Number(stage.auto_segments||0):'')
    +(stage.feedback_excluded?' · 排除 '+Number(stage.feedback_excluded):'');
  const base=STAGE_STATUS_LABELS[status]||status;
  return count?base+' · '+count:base;
}
function syncRunSegmentsFromResults(){
  if(!runState||!data||runState.stages?.segments)return;
  const compilationTasks=(data.tasks||[]).filter(task=>task.compilation);
  if(!compilationTasks.length)return;
  const allSegments=compilationTasks.flatMap(task=>segList(task));
  runState.stages={...(runState.stages||{}),segments:{status:'complete',
    tasks_compilation:compilationTasks.length,segments:allSegments.length,
    auto_segments:allSegments.filter(seg=>seg.match?.auto_scene_match).length,
    review_segments:allSegments.filter(seg=>seg.match&&!seg.match.auto_scene_match).length}};
  renderRun();
}
function engineStatusText(frame){
  const names={google_lens:'Lens',yandex:'Yandex'};
  const listText=(frame.engines||[]).map(engine=>(names[engine.engine]||engine.engine)+':'+(engine.status||'?'));
  const blocked=(frame.blocked_engines||[]).map(engine=>(names[engine.engine]||engine.engine)+' 阻断:'+(engine.status||'?'));
  return [...listText, ...blocked].join(' · ')||'无引擎记录';
}
function renderImageDetail(detail){
  const tasks=(detail.tasks||[]).map(task=>{
    const reasonCounts={};
    for(const frame of task.frames||[]){
      const reason=frame.error||frame.blocked_reason||null;
      if(reason)reasonCounts[reason]=(reasonCounts[reason]||0)+1;
    }
    const reasonSummary=Object.entries(reasonCounts)
      .map(([reason,count])=>esc(String(reason).slice(0,70))+' ×'+count).join(' · ');
    const frames=(task.frames||[]).map((frame,index)=>{
      const time=frame.time_seconds!=null?fmtTime(frame.time_seconds)+'s':'帧 '+(index+1);
      const failed=Boolean(frame.error||frame.blocked_reason||(frame.status&&frame.status!=='complete'));
      return '<div class="frame-row'+(failed?' failed':'')+'"><span class="frame-time">'+esc(time)+'</span>'+
        '<span class="badge '+(failed?'review':'ok')+'">'+esc(frame.status||'-')+'</span>'+
        '<span class="muted">'+esc(engineStatusText(frame))+'</span>'+
        (frame.matches?'<span class="badge ok">match '+frame.matches+'</span>':'')+
        '</div>';
    }).join('')||'<div class="muted">无帧</div>';
    return '<details class="run-task"'+(task.status!=='complete'?' open':'')+'><summary>'+
      esc(task.task_id||'-')+' · '+esc(task.status||'-')+' · '+(task.frames||[]).length+' 帧'+
      (reasonSummary?' · 失败原因 '+reasonSummary:'')+'</summary>'+frames+'</details>';
  }).join('');
  const imageOpen=runState?.stages?.image_search?.status==='running'||Number(detail.error_count||0)>0;
  return '<details class="run-detail"'+(imageOpen?' open':'')+'><summary>图搜帧明细（'+
    Number(detail.tasks.length||0)+' 任务 · 错误 '+Number(detail.error_count||0)+
    (detail.stop_reason?' · 停止原因 '+esc(detail.stop_reason):'')+'）</summary>'+tasks+'</details>';
}
function renderRun(){
  const target=document.getElementById('runState');if(!target)return;
  const stagesBox=document.getElementById('runStages');
  const quick=document.getElementById('runStateQuick');
  const dot=document.getElementById('runPulseDot');
  if(!runState){
    target.textContent='全自动链路就绪';
    if(stagesBox)stagesBox.innerHTML='';
    if(quick)quick.textContent='就绪';
    if(dot)dot.className='status-dot';
    const stagesSummary=document.getElementById('runStagesSummary');
    if(stagesSummary)stagesSummary.textContent='阶段进度';
    return;
  }
  const stageNames=['scan','ingest','frames','match','image_search','leads','segments'];
  const status=String(runState.status||'');
  if(dot)dot.className='status-dot '+(status==='running'?'running':status==='complete'?'complete':status==='error'?'error':'');
  const statusText={running:'运行中',complete:'已完成',paused:'已暂停',error:'错误'}[status]||status;
  const targetTasks=Array.isArray(runState.target_tasks)?runState.target_tasks:[];
  const rerunMode=targetTasks.length>0;
  const activeStageNames=rerunMode?['frames','match','image_search','leads','segments']:stageNames;
  const runningStage=activeStageNames.find(name=>runState.stages?.[name]?.status==='running');
  const completedCount=activeStageNames.filter(name=>['complete','dry_run','complete_no_eligible'].includes(runState.stages?.[name]?.status)).length;
  const overall=Math.round(activeStageNames.reduce((sum,name)=>sum+stagePercent(name,runState.stages?.[name]),0)/activeStageNames.length)||0;
  const started=runState.started_at_utc?Date.parse(runState.started_at_utc):NaN;
  const ended=runState.finished_at_utc?Date.parse(runState.finished_at_utc):(status==='running'?Date.now():NaN);
  const elapsed=Number.isFinite(started)&&Number.isFinite(ended)?formatDuration(ended-started):'';
  const image=runState.stages?.image_search;
  const framesText=image&&image.frame_jobs_total!=null?Number(image.frame_jobs_done||0)+'/'+Number(image.frame_jobs_total)+' 帧':'';
  const blockedStages=status==='complete'?stageNames.filter(name=>['blocked','error'].includes(runState.stages?.[name]?.status)).map(name=>STAGE_LABELS[name]):[];
  if(quick)quick.textContent=status==='running'
    ?('● '+(runningStage?STAGE_LABELS[runningStage]:'运行中')+' '+overall+'%'+(framesText?' · '+framesText:'')+(targetTasks[0]?' · '+targetTasks[0]:''))
    :(statusText+(elapsed?' · '+elapsed:'')+(targetTasks.length?' · 重跑 '+targetTasks[0]:''));
  const top='<div class="run-top"><span class="run-pill '+esc(status)+'">'+esc(statusText)+'</span>'+
    '<span class="run-meta">'+esc(runState.run_id||'')+'</span>'+
    (elapsed?'<span class="run-meta">用时 '+esc(elapsed)+'</span>':'')+
    (targetTasks.length?'<span class="run-meta">目标 '+esc(targetTasks.join('、'))+'</span>':'')+'</div>';
  const bar='<div id="runTotalBar" title="总进度 '+overall+'%"><div id="runTotalFill" style="width:'+overall+'%"></div></div>';
  const currentStage=runningStage?runState.stages[runningStage]:null;
  const current=runningStage
    ?'<div id="runCurrent">▶ 当前：'+esc(STAGE_LABELS[runningStage])+' · '+esc(stageDetail(runningStage,currentStage))+'</div>'
    :'';
  const health=blockedStages.length?'<div class="run-meta" style="color:var(--warn);margin-top:4px">⚠️ '+esc(blockedStages.join('、'))+' 有阻断</div>':'';
  const error=runState.error?('<div style="color:var(--bad);margin-top:4px">'+esc(runState.error.code||'')+' '+esc(runState.error.message||'')+'</div>'):'';
  const metrics=status==='running'&&image?('<div class="run-meta" style="margin-top:4px">帧队列 '+Number(image.frame_jobs_done||0)+'/'+Number(image.frame_jobs_total||0)+
    ' · 活跃帧 '+Number(image.active_frames||0)+'/'+Number(image.adaptive_limit||image.image_concurrency||0)+
    (image.current_task?' · 当前 '+esc(image.current_task):'')+'</div>'):'';
  const detail=runState.image_search_detail;
  target.innerHTML=top+bar+current+metrics+health+error+(detail?.tasks?.length?renderImageDetail(detail):'');
  const cards=stageNames.map(name=>{
    const stage=runState.stages?.[name];
    const stageStatus=stage?.status||'pending';
    const percent=stagePercent(name,stage);
    const label=STAGE_LABELS[name]||name;
    const skipped=!stage&&targetTasks.length>0;
    const statusLabel=skipped?'未参与本次重跑':(STAGE_STATUS_LABELS[stageStatus]||stageStatus);
    const stageTime=stageElapsed(stage);
    const detail=stageDetail(name,stage);
    const showDetail=!skipped&&(stageStatus==='running'||stageStatus==='error'||stageStatus==='blocked'||stageStatus==='paused')&&detail!==statusLabel;
    return '<div class="stage-card '+esc(stageStatus)+(skipped?' skipped':'')+'" title="'+esc(label+' · '+statusLabel+(detail&&detail!==statusLabel?' · '+detail:''))+'">'+
      '<div class="stage-head"><span class="stage-dot"></span><b>'+esc(label)+'</b>'+
      '<span class="stage-state">'+esc(statusLabel)+'</span>'+
      '<span class="stage-pct">'+(skipped?'':percent+'%')+(stageTime?' · '+esc(stageTime):'')+'</span></div>'+
      (showDetail?'<span class="stage-detail">'+esc(detail)+'</span>':'')+
      '<div class="meter"><i style="width:'+(skipped?0:percent)+'%"></i></div></div>';
  }).join('');
  if(stagesBox)stagesBox.innerHTML=cards;
  const stagesSummary=document.getElementById('runStagesSummary');
  if(stagesSummary)stagesSummary.textContent='阶段进度 · 已完成 '+completedCount+'/'+activeStageNames.length+
    (runningStage?' · 当前 '+STAGE_LABELS[runningStage]:'')+
    (Number(runState.stages?.image_search?.errors||0)?' · 错误 '+Number(runState.stages.image_search.errors):'');
}
async function loadRunState(){
  try{
    const value=await fetch('/api/run-state').then(response=>response.json());
    runState=value?.enabled?value:null;renderRun();return runState;
  }catch{return null;}
}
function setRunButtons(){
  const running=runState?.status==='running';
  const paused=runState?.status==='paused';
  const isCurrentRerunning=running&&Array.isArray(runState?.target_tasks)&&runState.target_tasks.includes(current?.task_id);
  const start=document.getElementById('runAll');if(start){start.disabled=running;start.textContent=running?'运行中…':'一键运行 / 刷新';}
  const pause=document.getElementById('runPause');if(pause)pause.disabled=!running;
  const resume=document.getElementById('runResume');if(resume)resume.disabled=!paused;
  const rerun=document.getElementById('rerunTask');
  if(rerun){
    rerun.disabled=running;
    if(isCurrentRerunning)rerun.innerHTML=ico('refresh',14)+'正在重跑本任务…';
    else rerun.innerHTML=ico('refresh',14)+'重新进行本任务 (R)';
  }
}
function pollRun(){
  if(runTimer)clearTimeout(runTimer);
  runTimer=setTimeout(async()=>{
    const previousStatus=runState?.status;
    const previousRunId=runState?.run_id;
    await loadRunState();setRunButtons();syncRunSegmentsFromResults();
    if(previousStatus&&previousStatus!==runState?.status&&!['running','paused'].includes(runState?.status)){
      await loadBatchState();
      await syncResults();
      if(previousStatus==='running'&&runState?.status==='complete'){
        showToast('✅ 链路执行完成，结果已自动刷新！','ok');
      }else if(runState?.status==='error'){
        showToast('❌ 链路执行中断，请查看运行日志','bad');
      }
    }
    if(runState&&['running','paused'].includes(runState.status))pollRun();
  },runState?.status==='running'?1200:4000);
}
async function postRun(path,body){
  try{
    const response=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body||{})});
    const result=await response.json();
    if(!result.ok){
      const errMap={
        RUN_LOCK_BUSY:'后台已有任务正在执行中，请稍候再试',
        SCAN_REF_MISSING:'未找到云盘扫描基准索引',
        RUN_CONTROLS_DISABLED:'工作台运行控制未开启',
        INVALID_TASK_ID:'无效的任务 ID',
        TASK_NOT_IN_RESULTS:'该任务未在当前批次结果中',
        RUNNER_MISSING:'运行入口脚本不存在',
      };
      showToast(errMap[result.error]||('运行失败：'+(result.error||'unknown')),'bad');
      return result;
    }
    const isRerun=path.includes('rerun-task');
    showToast(isRerun?('已开始重跑 '+body.task_id+'（抽帧/匹配/图搜/线索）'):path.endsWith('/pause')?'已请求暂停（阶段边界生效）':path.endsWith('/resume')?'已继续运行':path.includes('approval-draft')?'审批草稿已生成本地 pending':'已启动全自动链路',isRerun?'info':'ok');
    const runBox=document.getElementById('runControlsDetails');
    if(runBox)runBox.open=true;
    await loadRunState();setRunButtons();pollRun();return result;
  }catch(error){showToast('运行请求失败：'+(error?.message||error),'bad');return null;}
}
async function rerunTask(){
  if(!current)return;
  const taskId=current.task_id;
  const ok=(typeof window!=='undefined'&&window.PikPakUI?.confirmModal)
    ? await window.PikPakUI.confirmModal({
        title:'重跑当前任务 '+taskId,
        message:'将按最新备注与反馈依次执行：抽帧 → 匹配 → 图搜 → 外部线索 → 分段。旧本地证据会自动备份，不会写入云盘。',
        confirmText:'立即重跑',
        tone:'primary',
      })
    : confirm('重跑 '+taskId+'：抽帧→匹配→图搜→外部线索。旧的本地证据会备份，不会写云盘。继续？');
  if(!ok)return;
  if(dirty){await postLabel('notes',{silent:true});}
  if(Object.keys(segmentDrafts).length){await saveSegmentDrafts();}
  const rerun=document.getElementById('rerunTask');
  if(rerun){rerun.disabled=true;rerun.innerHTML='<span class="spin">🔄</span> 启动中…';}
  const result=await postRun('/api/rerun-task',{task_id:taskId});
  if(result?.ok){
    if(!runState)runState={status:'running',target_tasks:[taskId]};
    else{runState.status='running';runState.target_tasks=[taskId];}
    setRunButtons();
    renderDetail();
    pollRun();
  }else{
    setRunButtons();
  }
}
function segList(task){
  if(Array.isArray(task?.segments))return task.segments;
  if(task?.segments&&typeof task.segments==='object'){
    return Object.entries(task.segments).map(([k,v])=>{
      const row=(v&&typeof v==='object')?v:{};
      const start=Number(k);const sNum=Number.isFinite(start)?start:0;
      const end=Number(row.end_seconds);const eNum=Number.isFinite(end)?end:sNum;
      const cand=row.match||((row.scene_id||row.title)?{scene_id:row.scene_id||null,title:row.title||null,studio:row.studio||null,url:row.url||null,previews:Array.isArray(row.previews)?row.previews:[],auto_scene_match:true,confidence:'high'}:null);
      return {segment_id:row.segment_id||((task?.task_id||'seg')+'-seg-'+k),start_seconds:sNum,end_seconds:eNum,frames:Array.isArray(row.frames)?row.frames:[],performers:Array.isArray(row.performers)?row.performers:[],candidates:Array.isArray(row.candidates)?row.candidates:(cand?[cand]:[]),match:cand,status:row.status||'auto_accept'};
    }).sort((a,b)=>a.start_seconds-b.start_seconds);
  }
  return [];
}
function segmentDone(task){return segList(task).filter(seg=>segmentLabelCurrent(task,seg)).length;}
function searchText(task){
  const segmentText=segList(task).map(seg=>(seg.performers||[]).join(' ')+' '+(seg.match?.title||'')).join(' ');
  const segNotes=Object.values(task.segmentLabels||{}).map(s=>s?.notes||'').join(' ');
  const external=[...(task.external_leads||[]).map(lead=>lead.title||''),
    ...((task.official_page_lookup?.leads||[]).map(lead=>lead.best?.url||''))].join(' ');
  const feedback=[...(task.search_feedback?.excluded_urls||[]),...(task.search_feedback?.excluded_terms||[])].join(' ');
  return [task.task_id,task.task_name||'',task.userNotes||'',segNotes,task.stage_text||'',task.provenance?.detected_studio||'',(task.actor_hints||[]).join(' '),task.best?.title||'',task.auto?.title||'',segmentText,external,feedback].join(' ').toLowerCase();
}
const PROV_FILTER_MAP = {
  __prov_in_catalog: 'in_catalog_matched',
  __prov_suspected_local: 'suspected_local_studio',
  __prov_external_commercial: 'external_commercial_studio',
  __prov_amateur_misc: 'amateur_or_miscellaneous',
};
function provClassOf(task){
  const p=task?.provenance;
  return p?(p.provenance_class||p.primary_class||''):'';
}
function provBadge(task){
  const p=task?.provenance;
  const cls=provClassOf(task);
  if(!cls)return '';
  const stName=p.detected_studio||p.studio||'';
  const st=stName?(' · '+esc(stName)):'';
  if(cls==='in_catalog_matched')return '<span class="badge ok">本库'+st+'</span>';
  if(cls==='suspected_local_studio')return '<span class="badge review">疑似漏录'+st+'</span>';
  if(cls==='external_commercial_studio')return '<span class="badge info">外厂'+st+'</span>';
  const sub=p.sub_class==='amateur_creator'?'个人/业余':'未分类';
  return '<span class="badge">'+sub+'</span>';
}
function renderList(){
  const query=(document.getElementById('search')?.value||'').trim().toLowerCase();
  const onlyUn=Boolean(document.getElementById('onlyUnreviewed')?.checked);
  const stage=(document.getElementById('stageFilter')?.value||'');
  const provChipsEl=document.getElementById('provChips');
  if(provChipsEl){
    const counts={
      __prov_in_catalog:0,
      __prov_suspected_local:0,
      __prov_external_commercial:0,
      __prov_amateur_misc:0,
    };
    for(const task of data.tasks||[]){
      const cls=provClassOf(task);
      if(cls==='in_catalog_matched')counts.__prov_in_catalog+=1;
      else if(cls==='suspected_local_studio')counts.__prov_suspected_local+=1;
      else if(cls==='external_commercial_studio')counts.__prov_external_commercial+=1;
      else if(cls)counts.__prov_amateur_misc+=1;
    }
    const suspectedUnrev=(data.tasks||[]).filter(t=>provClassOf(t)==='suspected_local_studio'&&!taskReviewed(t)).length;
    const isHotCombo=stage==='__prov_suspected_local'&&onlyUn;
    const items=[
      ['__prov_in_catalog','本库 '+counts.__prov_in_catalog],
      ['__prov_suspected_local','漏录 '+counts.__prov_suspected_local],
      ['__prov_external_commercial','外厂 '+counts.__prov_external_commercial],
      ['__prov_amateur_misc','业余 '+counts.__prov_amateur_misc],
    ];
    provChipsEl.innerHTML=items.map(([key,label])=>'<button type="button" class="prov-chip'+(stage===key?' active':'')+'" data-prov-filter="'+key+'">'+label+'</button>').join('')
      +'<button type="button" class="prov-chip hot'+(isHotCombo?' active':'')+'" data-hot-combo="1" title="筛选：疑似漏录且尚未复核">高潜待审 '+suspectedUnrev+'</button>';
    for(const btn of (typeof provChipsEl.querySelectorAll==='function'?provChipsEl.querySelectorAll('[data-prov-filter]'):[])){
      btn.onclick=()=>{
        const sel=document.getElementById('stageFilter');
        if(!sel)return;
        sel.value=(sel.value===btn.dataset.provFilter)?'':btn.dataset.provFilter;
        renderList();
      };
    }
    const hotBtn=typeof provChipsEl.querySelector==='function'?provChipsEl.querySelector('[data-hot-combo]'):null;
    if(hotBtn){
      hotBtn.onclick=()=>{
        const sel=document.getElementById('stageFilter');
        const un=document.getElementById('onlyUnreviewed');
        if(!sel||!un)return;
        if(sel.value==='__prov_suspected_local'&&un.checked){sel.value='';un.checked=false;}
        else{sel.value='__prov_suspected_local';un.checked=true;}
        renderList();
      };
    }
  }
  filteredTasks=(data.tasks||[]).filter(task=>{
    const info=batchInfo(task);
    const provTarget=PROV_FILTER_MAP[stage];
    const stageMatch=stage==='__feedback_wrong'
      ?Number(task.search_feedback?.counts?.wrong||0)>0
      :stage==='__compilation'?Boolean(task.compilation||segList(task).length>1||/(合集|分段不彻底|拼接|compilation|pmv)/i.test(task.userNotes||''))
      :stage==='__has_notes'?Boolean((task.userNotes||'').trim()||Object.values(task.segmentLabels||{}).some(s=>(s?.notes||'').trim()))
      :stage==='__wrong_or_partial'?Boolean(['wrong','partial','unsure'].includes(task.userLabel)||Object.values(task.segmentLabels||{}).some(s=>['wrong','partial','unsure'].includes(s?.label)))
      :stage==='__ignored'?Boolean(task.ignored)
      :provTarget?(provClassOf(task)===provTarget)
      :(!stage||info?.stage===stage);
    return stageMatch&&(!onlyUn||!taskReviewed(task))&&(!query||searchText(task).includes(query));
  });
  const normal=data.tasks.filter(task=>!task.compilation);
  const segments=data.tasks.filter(task=>task.compilation).flatMap(task=>segList(task));
  const labeledTasks=normal.filter(task=>task.userLabel).length;
  const labeledSegments=data.tasks.filter(task=>task.compilation).flatMap(task=>segList(task).filter(seg=>segmentLabelCurrent(task,seg))).length;
  const totalReviewed=(data.tasks||[]).filter(taskReviewed).length;
  const pct=data.tasks.length?Math.round(totalReviewed/data.tasks.length*100):0;
  const meterFill=document.getElementById('queueMeterFill');
  if(meterFill)meterFill.style.width=pct+'%';
  document.getElementById('summary').textContent=data.tasks.length+' 个任务 · 已审 '+totalReviewed+' ('+pct+'%)';
  document.getElementById('progress').textContent='显示 '+filteredTasks.length+'/'+data.tasks.length+' · 普通 '+labeledTasks+'/'+normal.length+(segments.length?' · 分段 '+labeledSegments+'/'+segments.length:'');
  document.getElementById('list').innerHTML=filteredTasks.map(task=>{
    const stateCls=task.ignored?'st-ignored':task.conflict?'st-bad':(task.userLabel==='correct'||(task.compilation&&segmentDone(task)===segList(task).length&&segList(task).length))?'st-ok':(task.auto?.auto_scene_match||task.strong_local)?'st-auto':'';
    const primaryTag=task.ignored
      ?'<span class="badge">已忽略</span>'
      :task.conflict
        ?'<span class="badge bad">冲突</span>'
        :task.compilation
          ?'<span class="badge review">分段 '+segmentDone(task)+'/'+segList(task).length+'</span>'
          :(task.userLabel&&task.userLabel!=='unreviewed'
            ?'<span class="badge '+(task.userLabel==='correct'?'ok':'review')+'">'+(LABEL_TEXT[task.userLabel]||task.userLabel)+'</span>'
            :stageBadge(task));
    const subtitle=task.compilation
      ?'合集 · '+segList(task).length+' 段'
      :(task.auto?.auto_scene_match?task.auto.title:((task.best?.title||'无候选')+(task.best?.low_confidence?' · 低置信':'')));
    return '<li class="'+stateCls+'" data-id="'+esc(task.task_id)+'"><div class="li-top"><span class="li-id">'+esc(task.task_id)+'</span><span class="li-tags">'+primaryTag+'</span></div><span class="li-sub">'+esc(subtitle)+'</span></li>';
  }).join('')||'<li class="muted" style="padding:18px;text-align:center">没有匹配的任务</li>';
  for(const li of document.querySelectorAll('#list li')){
    li.onclick=()=>show(li.dataset.id);
    li.classList.toggle('active',Boolean(current&&li.dataset.id===current.task_id));
  }
}

function nextTask(step){
  if(!filteredTasks.length)return;
  const index=filteredTasks.findIndex(task=>task.task_id===current?.task_id);
  if(index>=0){
    const next=filteredTasks[(index+step+filteredTasks.length)%filteredTasks.length];
    show(next.task_id);return;
  }
  // 当前任务可能因刚标记而被过滤条件隐藏（如“只看未标”）：
  // 按完整任务顺序跳到它之后（step>0）或之前（step<0）的第一个可见任务，而不是回到列表开头。
  const pos=new Map((data.tasks||[]).map((task,i)=>[task.task_id,i]));
  const base=pos.get(current?.task_id);
  if(base==null){show(filteredTasks[0].task_id);return;}
  const visible=filteredTasks.filter(task=>pos.has(task.task_id));
  const after=visible.find(task=>pos.get(task.task_id)>base);
  const before=visible.filter(task=>pos.get(task.task_id)<base).pop();
  const target=step>0?(after||visible[0]):(before||visible[visible.length-1]);
  if(target)show(target.task_id);
}
function nextUnreviewed(){
  const pool=data.tasks.filter(task=>!taskReviewed(task));
  if(!pool.length){showToast('全部已标');return;}
  const index=pool.findIndex(task=>task.task_id===current?.task_id);
  const next=pool[(index+1)%pool.length];
  show(next.task_id);
}

async function postLabel(label,{silent=false,taskId=null,notes=null}={}){
  const id=taskId||current?.task_id;if(!id)return null;
  if(current?.compilation&&label!=='notes')return null;
  const noteValue=notes!=null?notes:(document.getElementById('notes')?.value||'');
  const response=await fetch('/api/label',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({task_id:id,label,scene_id:selectedScene,notes:noteValue})});
  const result=await response.json();
  if(!silent){
    if(!result.ok){document.getElementById('saveStatus').textContent='保存失败：'+(result.error||'unknown');return result;}
    savedLabel=result.label;
    if(current&&current.task_id===id){
      current.savedNotes=result.notes||'';current.pendingLabel=Boolean(result.pending_label);
      current.userLabel=result.pending_label?null:(result.label||null);current.userNotes=result.notes||'';
      if(result.feedback)current.search_feedback={...(current.search_feedback||{}),...result.feedback};
    }
    dirty=false;renderList();renderDetail();
    const feedbackBlock=document.getElementById('feedbackBlock');
    if(feedbackBlock)feedbackBlock.innerHTML=feedbackHtml();
    const line=document.getElementById('savedLabelLine');
    if(line)line.textContent=current?.compilation
      ?'备注已保存（合集整体备注）'
      :(result.pending_label?'备注已保存（尚未选择结论）':'当前结论：'+(LABEL_TEXT[result.label]||result.label));
    document.getElementById('saveStatus').textContent='已保存 '+new Date().toLocaleTimeString();
    const resultBox=document.getElementById('result');if(resultBox)resultBox.textContent=JSON.stringify(result,null,2);
    showToast(label==='notes'?'备注已保存':'已保存：'+(LABEL_TEXT[result.label]||result.label));
    if(result.results_updated){await syncResults();}
    if(label!=='notes'&&!current?.compilation&&document.getElementById('autoNext')?.checked)nextTask(1);
  }
  return result;
}
async function setIgnored(ignored){
  if(!current)return;
  const response=await fetch('/api/ignore',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({task_id:current.task_id,ignored})});
  const result=await response.json();
  if(!result.ok){showToast('操作失败：'+(result.error||'unknown'));return;}
  for(const task of data.tasks||[])if(task.task_id===current.task_id)task.ignored=ignored;
  current.ignored=ignored;
  renderList();renderDetail();
  showToast(ignored?'已忽略：不参与默认批次（云盘未改动）':'已恢复：重新进入默认批次');
}
async function saveNotesSilent(){
  if(!dirty||!current)return true;
  try{
    const result=await postLabel('notes',{silent:true,taskId:current.task_id});
    if(result?.ok){dirty=false;return true;}
    return false;
  }catch{return false;}
}

async function show(id){
  if(current&&dirty){
    const savedNotes=await saveNotesSilent();
    if(!savedNotes){showToast('备注保存失败，未切换任务');return;}
  }
  if(current?.compilation&&Object.keys(segmentDrafts).length){
    const savedDrafts=await saveSegmentDrafts();
    if(!savedDrafts)return;
  }
  const task=(data.tasks||[]).find(item=>item.task_id===id);if(!task)return;
  const token=++showToken;
  const [label,savedSegments]=await Promise.all([
    fetch('/api/label?task_id='+encodeURIComponent(id)).then(r=>r.json()).catch(()=>({})),
    fetch('/api/segment-labels?task_id='+encodeURIComponent(id)).then(r=>r.json()).catch(()=>({segments:{}})),
  ]);
  if(token!==showToken)return;
  // An unreviewed task can still carry a remembered candidate id; in that case
  // the fresh machine verdict / note ground truth should own the default focus.
  const hasVerdict=label.label&&label.label!=='unreviewed'&&!label.pending_label;
  const savedScene=hasVerdict&&label.scene_id&&(task.candidates||[]).some(c=>c.scene_id===label.scene_id)
    ?label.scene_id:null;
  current=task;selectedScene=savedScene||task.best?.scene_id||null;
  frameIndex=0;previewIndex=0;
  current.savedNotes=label.notes||'';current.pendingLabel=Boolean(label.pending_label);
  current.userLabel=(label.pending_label||label.label==='unreviewed')?null:(label.label||task.userLabel||null);
  current.segmentLabels=savedSegments.segments||{};
  current.userSegments={};
  for(const [start,value] of Object.entries(current.segmentLabels))if(!value?.pending_label)current.userSegments[start]=value.label||null;
  if(current.compilation){
    const segments=segList(current);
    const first=segments.find(seg=>!current.userSegments[String(Number(seg.start_seconds))])||segments[0];
    focusedSegment=first?String(Number(first.start_seconds)):null;
  }else focusedSegment=null;
  savedLabel=label.label||null;dirty=false;segmentDrafts={};
  try{localStorage.setItem('mike-workbench-last-task',id);}catch{}
  try{if(typeof location!=='undefined'&&typeof history!=='undefined'&&typeof history.replaceState==='function'){const u=new URL(location.href);if(u.searchParams.get('task')!==id){u.searchParams.set('task',id);history.replaceState(null,'',u);}}}catch{}
  renderList();
  renderDetail();
  scrollActiveListItem();
  focusBigCompare(false);
}

function scrollActiveListItem(){
  const list=document.getElementById('list');
  if(!list||typeof list.querySelector!=='function'||typeof list.getBoundingClientRect!=='function')return;
  const item=list.querySelector('li.active');
  if(!item||typeof item.getBoundingClientRect!=='function')return;
  const listRect=list.getBoundingClientRect();
  const itemRect=item.getBoundingClientRect();
  if(itemRect.top<listRect.top)list.scrollTop-=listRect.top-itemRect.top+4;
  else if(itemRect.bottom>listRect.bottom)list.scrollTop+=itemRect.bottom-listRect.bottom+4;
}

function statusBadges(){
  const task=current;
  const parts=[];
  if(task.conflict)parts.push('<span class="badge bad">结论冲突</span>');
  if(task.ignored)parts.push('<span class="badge">已忽略</span>');
  else if(task.compilation)parts.push('<span class="badge stage">合集 '+segmentDone(task)+'/'+segList(task).length+'</span>');
  else if(task.userLabel&&task.userLabel!=='unreviewed')parts.push('<span class="badge '+(task.userLabel==='correct'?'ok':'review')+'">'+(LABEL_TEXT[task.userLabel]||task.userLabel)+'</span>');
  else{const sb=stageBadge(task);if(sb)parts.push(sb);}
  const pb=provBadge(task);if(pb)parts.push(pb);
  if(current.cloud_coverage?.complete_in_cloud)parts.push('<span class="badge ok">云盘已有正片</span>');
  return parts.join('');
}
function segmentBadges(match){
  if(!match)return '<span class="badge review">无候选</span>';
  const vdec = match.vlm?.decision || null;
  const segVlm = vdec
    ? '<span class="badge ' + (vdec.verdict === 'EXACT_MATCH' ? 'ok' : (vdec.verdict === 'REJECTED' ? 'bad' : 'review')) + '">VLM ' + esc(vdec.verdict) + (vdec.confidence != null ? ' ' + Math.round(Number(vdec.confidence) * 100) + '%' : '') + '</span>'
    : '';
  return segVlm+
    (match.visual_mismatch?'<span class="badge bad">视觉冲突</span>':'')+
    (match.auto_scene_match?'<span class="badge ok">自动匹配</span>':'')+
    (match.feedback_excluded?'<span class="badge">已排除 '+Number(match.feedback_excluded)+'</span>':'');
}
function notesBlock(withLabels){
  const line=withLabels
    ?(current.pendingLabel?'备注已存':savedLabel?'当前结论：'+(LABEL_TEXT[savedLabel]||savedLabel):'待判定')
    :'合集整体备注（逐段判定在上方分段表）';
  const placeholder=withLabels?'补充真值线索、排除演员/厂牌或复核说明（切换任务自动保存）':'合集整体备注（可选）';
  const noteChipsHtml=withLabels
    ? '<div class="note-chips">' +
        '<button type="button" class="note-chip" data-note-insert="业余自拍/非厂牌">+ 业余/非厂牌</button>' +
        '<button type="button" class="note-chip" data-note-insert="合集/多个视频拼接">+ 合集/多段</button>' +
        '<button type="button" class="note-chip" data-note-insert="不是">+ 排除演员</button>' +
        '<button type="button" class="note-chip" data-note-insert="片商不是">+ 排除厂牌</button>' +
        '<button type="button" class="note-chip" data-note-insert="正解是 片商-标题-Scene 01-演员-2026.01.01">+ 标准正解模板</button>' +
      '</div>'
    : '';
  return '<section class="notes-panel"><div class="notes-head"><h3>'+(withLabels?'复核备注':'合集整体备注')+'</h3><span class="muted" id="savedLabelLine">'+esc(line)+'</span></div>'+
    noteChipsHtml+
    '<textarea id="notes" placeholder="'+esc(placeholder)+'">'+esc(current.savedNotes||'')+'</textarea>'+
    '<div class="savebar"><button id="saveNotes" class="secondary">保存备注 <kbd>S</kbd></button>'+
    '<span id="saveStatus">'+(dirty?'未保存':'已保存')+'</span></div>'+
    (withLabels?'<details class="result-box"><summary>调试 JSON</summary><pre id="result">'+esc(JSON.stringify({label:savedLabel,notes:current.savedNotes||'',cloud_writes:0},null,2))+'</pre></details>':'<pre id="result" style="display:none"></pre>')+
    '</section>';
}
function segmentTable(){
  const rows=segList(current).map(segment=>{
    const key=String(Number(segment.start_seconds));
    const saved=current.segmentLabels[key];
    let effectiveMatch = segment.match;
    if (saved?.label === 'correct') {
      const foundCand = (segment.candidates || []).find(c =>
        (saved.scene_id && (c.scene_id === saved.scene_id || c.auto_scene_id === saved.scene_id)) ||
        (saved.audit_title && c.title === saved.audit_title)
      );
      if (foundCand) {
        effectiveMatch = foundCand;
      } else if (saved.audit_title) {
        effectiveMatch = {
          title: saved.audit_title,
          url: saved.candidate_url || segment.match?.url || '',
          scene_id: saved.scene_id || '',
          previews: (segment.match && (segment.match.scene_id === saved.scene_id || segment.match.title === saved.audit_title))
            ? segment.match.previews : (segment.candidates?.[0]?.previews || []),
          audit_note: '用户确认权威正解（已锁定）'
        };
      }
    }

    const frame=(segment.frames||[])[0];
    const previews=effectiveMatch?.previews||[];
    const previewPosition=(key===focusedSegment&&previews.length)
      ?Math.min(previewIndex,previews.length-1):0;
    const preview=previews[previewPosition];
    const startLabel=fmtTime(segment.start_seconds);
    const allCompare=previews.length>1
      ?'<button class="secondary" data-seg-compare="'+key+'">全部 '+previews.length+' 张</button>':'';
    let pair = '';
    if (frame && preview) {
      pair = '<div class="minipair">' +
        '<img src="'+img(frame)+'" '+zoomable(frame,'目标帧 '+startLabel+'s',preview,'候选：'+(effectiveMatch?.title||''))+' alt="target">' +
        '<img src="'+img(preview)+'" '+zoomable(preview,'候选：'+(effectiveMatch?.title||'')+' 图 '+(previewPosition+1)+'/'+previews.length,frame,'目标帧 '+startLabel+'s')+' alt="candidate">' +
        '</div>' +
        '<div class="muted">目标帧 · 候选图 '+(previewPosition+1)+'/'+previews.length+(key===focusedSegment?'（,/. 切图）':'')+' '+allCompare+'</div>';
    } else if (frame) {
      pair = '<div class="minipair">' +
        '<img src="'+img(frame)+'" '+zoomable(frame,'目标帧 '+startLabel+'s',null,'')+' alt="target">' +
        '<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;background:color-mix(in srgb,var(--line) 25%,transparent);border:1px dashed var(--line);border-radius:6px;padding:8px;font-size:11px;color:var(--muted);min-width:130px;min-height:90px;text-align:center">' +
          (saved?.label === 'wrong' ? '<span style="color:var(--bad);font-weight:bold;margin-bottom:4px">❌ 候选已被否决</span><span style="font-size:10px;color:var(--muted)">目标帧始终保留供对比</span>' : '<span style="color:var(--muted)">暂无对照候选图</span><span style="font-size:10px">目标帧保留</span>') +
        '</div>' +
        '</div>' +
        '<div class="muted">目标帧（'+startLabel+'s）· 暂无候选图</div>';
    } else {
      pair = '<span class="muted">无目标帧</span>';
    }

    const isConflict=saved?.label!=='correct'&&saved?.audit_title&&effectiveMatch?.title&&saved.audit_title!==effectiveMatch.title;
    const savedBadge=saved
      ?(saved.label === 'correct'
        ?'<span class="badge ok">你已标：正确（权威锁定）</span>'
        :(isConflict
          ?'<span class="badge review">旧结论已失效（候选已更换）</span>'
          :(saved.pending_label?'<span class="badge review">备注已存（未判定）</span>':'<span class="badge review">你已标：'+(LABEL_TEXT[saved.label]||saved.label)+'</span>')))
      :'';

    let candInfo = '';
    if (effectiveMatch?.title) {
      const offLink = effectiveMatch.url ? ' <a href="'+esc(effectiveMatch.url)+'" target="_blank" rel="noopener">官方页</a>' : '';
      candInfo = '<div style="font-weight:600;font-size:13px">' + esc(effectiveMatch.title) + offLink + '</div>';
    } else if (saved?.audit_title && saved.label === 'wrong') {
      const offLink = saved.candidate_url ? ' <a href="'+esc(saved.candidate_url)+'" target="_blank" rel="noopener">原官方页</a>' : '';
      candInfo = '<div style="color:var(--muted);font-size:12px">原候选：<del>' + esc(saved.audit_title) + '</del>' + offLink + '</div>' +
        '<div style="color:var(--bad);font-weight:bold;font-size:12px;margin:2px 0">❌ 你已否决此候选（暂无其它候选）</div>';
    } else {
      candInfo = '<div class="muted">（当前无候选，待补充）</div>';
    }

    let verdictHistory = '';
    const rejectedList=Array.isArray(segment.rejected_candidates)?segment.rejected_candidates:[];
    if(rejectedList.length){
      verdictHistory += '<div style="font-size:11px;margin-top:4px"><b style="color:var(--bad)">已否决（'+rejectedList.length+'）：</b>'+
        rejectedList.map(c=>'<span style="display:inline-flex;align-items:center;gap:4px;margin:2px 8px 2px 0"><del style="color:var(--muted)">'+
          esc(c.title||c.scene_id||'候选')+'</del><button class="secondary restore-btn" data-task="'+esc(current.task_id)+'" data-start="'+key+
          '" data-scene="'+esc(c.scene_id||'')+'" style="padding:1px 6px;font-size:10px;color:var(--ok);border-color:var(--ok);margin:0" title="恢复此候选并撤销否决">↩ 恢复</button></span>').join('')+'</div>';
    }
    if (saved?.label === 'wrong' && saved.audit_title && segment.match?.title && segment.match.title !== saved.audit_title
        && !rejectedList.some(c=>c.title===saved.audit_title)) {
      verdictHistory += '<div style="font-size:11px;color:var(--bad);margin-top:3px">已否决上一候选：<del>' + esc(saved.audit_title) + '</del></div>';
    }
    if (saved?.notes) {
      verdictHistory += '<div style="font-size:11px;color:var(--ink);background:color-mix(in srgb,var(--line) 30%,transparent);border-radius:4px;padding:3px 6px;margin-top:3px">📝 备注：' + esc(saved.notes) + '</div>';
    }

    const note=segment.match?.audit_note?'<details class="audit"><summary>审计说明</summary><div>'+esc(segment.match.audit_note)+'</div></details>':'';
    const focused=focusedSegment===key?' class="focused"':'';
    return '<tr data-segment="'+key+'"'+focused+'>' +
      '<td>'+esc(startLabel)+'–'+esc(fmtTime(segment.end_seconds))+'s</td>' +
      '<td>'+esc((segment.performers||[]).join(', ')||'-')+'<br><span class="muted">'+esc((segment.studios||[]).join(', ')||'-')+'</span></td>' +
      '<td>'+pair+'</td>' +
      '<td>'+candInfo+segmentBadges(segment.match)+savedBadge+'<br><span class="muted">auto '+esc(segment.match?.auto_score!=null?segment.match.auto_score.toFixed(3):'-')+' · margin '+esc(segment.match?.auto_margin!=null?segment.match.auto_margin.toFixed(3):'-')+'</span>'+verdictHistory+note+'</td>' +
      '<td class="seg-actions"><input class="seg-notes" data-start="'+key+'" placeholder="这段备注（可选）" value="'+esc(segmentDrafts[key]??saved?.notes??'')+'"><div><button data-seg-label="correct" data-start="'+key+'">正确</button><button data-seg-label="wrong" data-start="'+key+'">有问题</button><button data-seg-label="unsure" data-start="'+key+'">存疑</button></div></td>' +
      '</tr>';
  }).join('');
  return '<h3>分段复核（每段单独判断；[ ] 选段，1/2/3 评分）</h3><div class="scroll"><table><thead><tr><th>时间</th><th>演员/厂牌</th><th>对照（目标 / 候选，点击放大）</th><th>候选与状态</th><th>你的结论</th></tr></thead><tbody>'+rows+'</tbody></table></div>';
}
function candidateStatusText(c){
  return c.lead_review_only?'image lead':c.strong_eligible?'strong':c.auto_scene_match?'auto':
    c.review_match?'review match':c.segment_review?'segment review':c.single_frame_review?'single frame':'review';
}
function candidateTable(){
  const list = current.candidates || [];
  const selectedIndex = list.findIndex(c => c.scene_id === selectedScene);
  const head = '<div class="section-head">' +
    '<h3>候选作品画廊 <span class="badge">' + list.length + '</span>' +
    (selectedIndex >= 0 ? '<span class="selection-badge">当前比对 #' + (selectedIndex + 1) + '</span>' : '') +
    '</h3>' +
    '</div>';

  if (!list.length) {
    return head + '<div class="preview-empty">暂无候选记录</div>' + rejectedCandidatesHtml();
  }

  const userConfirmedScene = (savedLabel === 'correct') ? (selectedScene || current.userSceneId || current.best?.scene_id) : null;
  const userRejectedScene = (savedLabel === 'wrong') ? (selectedScene || current.userSceneId) : null;

  const cards = list.map((c, index) => {
    const isConfirmed = Boolean(userConfirmedScene && c.scene_id === userConfirmedScene);
    const isRejected = Boolean(userRejectedScene && c.scene_id === userRejectedScene);
    const isOtherDimmed = Boolean(userConfirmedScene && !isConfirmed);
    const isSel = c.scene_id === selectedScene || (!selectedScene && index === 0);

    let cardStateClass = '';
    if (isConfirmed) cardStateClass = 'confirmed-correct';
    else if (isRejected) cardStateClass = 'rejected';
    else if (isOtherDimmed) cardStateClass = 'dimmed';
    else if (isSel) cardStateClass = 'selected';

    const previews = c.previews || [];
    const cv = c.vlm || null;
    const prevImages = previews.length ? previews.map((p, pidx) => {
      const isImgActive = isSel && previewIndex === pidx;
      return '<img src="' + img(p) + '" data-role="cand-gallery-img" data-scene="' + esc(c.scene_id) + '" data-pindex="' + pidx + '" data-src="' + esc(p) + '" class="zoomable' + (isImgActive ? ' active' : '') + '" title="点击设为对照大图" loading="lazy" alt="preview">';
    }).join('') : '<div class="preview-empty"><b>暂无本地预览图</b><span>可重跑任务尝试回填</span></div>';

    let actionButtons = '';
    if (isConfirmed) {
      actionButtons = '<span class="badge ok">已确认正解</span>' +
        '<button class="btn-card-action ghost" data-action="unsure" data-scene="' + esc(c.scene_id) + '" title="撤销锁定">撤销</button>';
    } else if (isRejected) {
      actionButtons = '<span class="badge bad">已否决</span>' +
        '<button class="btn-card-action secondary" data-action="unsure" data-scene="' + esc(c.scene_id) + '" title="撤销否决并恢复">恢复</button>';
    } else if (isOtherDimmed) {
      actionButtons = '<button class="btn-card-action secondary" data-action="correct" data-scene="' + esc(c.scene_id) + '">改选正解</button>';
    } else {
      const vlmRejected = cv?.verdict === 'REJECTED';
      const compareBtn = isSel ? '' : '<button class="secondary btn-select-cand" data-scene="' + esc(c.scene_id) + '">比对</button>';
      actionButtons = compareBtn +
        '<button class="btn-card-action ' + (vlmRejected ? 'secondary' : 'save') + '" data-action="correct" data-scene="' + esc(c.scene_id) + '"' +
        ' title="' + (vlmRejected ? 'VLM 判为排除，请核对后确认' : '确认此候选 (1)') + '">' +
        ico('check', 13) + (vlmRejected ? '仍确认' : '确认') + '</button>' +
        '<button class="btn-card-action danger-outline" data-action="wrong" data-scene="' + esc(c.scene_id) + '" title="否决并排除此候选 (2)">' + ico('x', 13) + '否决</button>';
    }
    const cand8791Btn = c.scene_id
      ? '<a class="btn-cand-8791 svc-link" data-svc-port="8791" href="http://127.0.0.1:8791/?scene=' + encodeURIComponent(c.scene_id) + '" target="_blank" rel="noopener" title="在 8791 片库检索查看高清剧照与云盘状态">' + ico('film', 13) + '片库</a>'
      : '';
    actionButtons += cand8791Btn;

    const officialLink = c.url ? '<a class="btn-cand-8791" href="' + esc(c.url) + '" target="_blank" rel="noopener" title="打开官方页面">' + ico('external', 12) + '</a>' : '';
    const studioDisplay = c.studio || (c.scene_id && c.scene_id.includes(':') ? c.scene_id.split(':')[0] : '') || '未知';
    const tv = current?.vlm || null;
    const isVlmMatch = Boolean(cv?.verdict === 'EXACT_MATCH' || (tv?.matched_scene_id && tv.matched_scene_id === c.scene_id && tv?.verdict !== 'NONE_MATCH'));
    const pairGuardBadge = cv?.guardrail_triggered
      ? '<span class="badge review" title="触发护栏">' + esc(cv.guardrail_triggered) + '</span>'
      : '';
    const signalBadge = (cv
      ? (isVlmMatch
          ? '<span class="badge ok">VLM 命中' + (cv.confidence != null ? ' ' + Math.round(Number(cv.confidence) * 100) + '%' : '') + '</span>'
          : '<span class="badge bad">VLM 排除</span>')
      : '') + pairGuardBadge;
    const warnBadge = (c.preview_low_res || (c.max_preview_width > 0 && c.max_preview_width < 240))
      ? '<span class="badge review" title="缩略图宽度低于 240px">低清图</span>'
      : c.studio_set_trap_risk
        ? '<span class="badge review" title="同厂牌相似布景风险">同布景风险</span>'
        : previews.length < 2
          ? '<span class="badge review">仅 ' + previews.length + ' 图</span>'
          : '';
    const fatalSummary = (Array.isArray(cv?.fatal_contradictions) && cv.fatal_contradictions.length)
      ? '<div class="decision-note-bar" style="border-color:color-mix(in srgb,var(--bad) 40%,var(--line));color:var(--bad);margin-bottom:8px"><b>冲突：</b>' + cv.fatal_contradictions.map(esc).join(' · ') + '</div>'
      : '';
    const garment = cv?.garment_verification || null;
    const garmentText = garment
      ? '<div><b>服饰专项：</b>' +
          (garment.garment_match === false ? '<span style="color:var(--bad);font-weight:600">不一致</span>'
            : garment.garment_match === true ? '<span style="color:var(--ok);font-weight:600">一致</span>' : '未确认') +
          (garment.color_match === false ? ' · 颜色不符' : '') +
          (garment.style_match === false ? ' · 款式不符' : '') +
          (garment.material_match === false ? ' · 材质不符' : '') +
          (garment.accessory_match === false ? ' · 配饰不符' : '') +
          (garment.target_outfit ? '<div><b>目标：</b>' + esc(garment.target_outfit) + '</div>' : '') +
          (Array.isArray(garment.candidate_outfits) && garment.candidate_outfits.length
            ? '<div><b>候选：</b>' + garment.candidate_outfits.map(esc).join(' · ') + '</div>' : '') +
          (Array.isArray(garment.differences) && garment.differences.length
            ? '<div style="color:var(--bad)"><b>差异：</b>' + garment.differences.map(esc).join(' · ') + '</div>' : '') +
        '</div>'
      : '';
    const vlmDetailHtml = cv
      ? '<details class="cand-vlm"><summary>VLM 取证详情</summary>' +
          '<div class="decision-note-bar" style="margin-top:6px">' +
            (cv.face_hair_makeup ? '<div><b>面容/妆发：</b>' + esc(cv.face_hair_makeup) + '</div>' : '') +
            (cv.tattoo_and_marks ? '<div><b>纹身/印记：</b>' + esc(cv.tattoo_and_marks) + '</div>' : '') +
            garmentText +
            (!garment && cv.outfit_and_accessories ? '<div><b>服饰/配饰：</b>' + esc(cv.outfit_and_accessories) + '</div>' : '') +
            (cv.background_set_trap ? '<div><b>布景排查：</b>' + esc(cv.background_set_trap) + '</div>' : '') +
            (!garment && Array.isArray(cv.per_image_findings) && cv.per_image_findings.length
              ? '<div><b>逐图核对：</b>' + cv.per_image_findings.map(esc).join(' · ') + '</div>' : '') +
          '</div></details>'
      : '';

    const faceTxt = c.face_similarity != null
      ? Number(c.face_similarity).toFixed(3)
      : (c.face_index_sim != null ? '库:' + Number(c.face_index_sim).toFixed(3) : '-');
    const geomTxt = c.fg_inliers != null
      ? '前景' + c.fg_inliers + ' / 背景' + (c.bg_inliers ?? 0) + ' (总' + (c.ransac_inliers ?? 0) + ')'
      : String(c.ransac_inliers ?? '-');

    return '<div class="cand-card ' + cardStateClass + '" data-cand-card="' + esc(c.scene_id) + '">' +
      '<div class="cand-card-head">' +
        '<div class="cand-card-title">' +
          '<span class="cand-index">#' + (index + 1) + '</span>' +
          '<span class="badge studio">' + esc(studioDisplay) + '</span>' +
          '<span>' + esc(c.title || '无标题') + '</span>' +
          signalBadge + warnBadge +
        '</div>' +
        '<div class="cand-card-actions">' + actionButtons + officialLink + '</div>' +
      '</div>' +
      fatalSummary +
      (Array.isArray(c.equivalent_aliases) && c.equivalent_aliases.length
        ? '<div class="eq-alias-banner">同场别名：' +
          c.equivalent_aliases.map(al => '[' + esc(al.studio_id) + '] ' + esc(al.title) + (al.date_iso ? ' (' + esc(al.date_iso) + ')' : '')).join(' ｜ ') +
          '</div>'
        : '') +
      '<div class="cand-card-previews">' + prevImages + '</div>' +
      '<div class="cand-fold-row">' +
        '<details class="cand-tech"><summary>指标 · 得分 ' + (c.score != null ? Number(c.score).toFixed(2) : '-') + ' · ' + previews.length + ' 图</summary><div class="tech-grid">' +
          '<span><b>ID</b> <code>' + esc(c.scene_id || '-') + '</code></span>' +
          (c.qwen_rerank_score != null ? '<span><b>Qwen</b> ' + Number(c.qwen_rerank_score).toFixed(3) + '</span>' : '') +
          '<span><b>人脸</b> ' + esc(faceTxt) + '</span>' +
          '<span><b>几何</b> ' + esc(geomTxt) + '</span>' +
          (c.garment_outfit_sim != null ? '<span><b>服饰</b> ' + Number(c.garment_outfit_sim).toFixed(2) + '</span>' : '') +
          (c.dino_similarity != null ? '<span><b>DINO</b> ' + Number(c.dino_similarity).toFixed(3) + '</span>' : '') +
        '</div></details>' +
        vlmDetailHtml +
      '</div>' +
    '</div>';
  }).join('');

  return head + '<div class="cand-card-list">' + cards + '</div>' + rejectedCandidatesHtml();
}
function rejectedCandidatesHtml(){
  const list=Array.isArray(current?.rejected_candidates)?current.rejected_candidates:[];
  if(!list.length)return '';
  const cards=list.map(c=>{
    const previews=Array.isArray(c.previews)?c.previews:[];
    const studio=c.studio||(c.scene_id&&c.scene_id.includes(':')?c.scene_id.split(':')[0]:'')||'未知';
    const previewHtml=previews.length
      ?'<div class="cand-card-previews">'+previews.map(path=>'<img src="'+img(path)+'" data-role="candidate" data-src="'+esc(path)+'" data-caption="'+esc(c.title||'')+'" class="zoomable" loading="lazy" alt="rejected preview">').join('')+'</div>'
      :'';
    return '<div class="cand-card rejected-history">' +
      '<div class="cand-card-head">' +
        '<div class="cand-card-title">' +
          '<span class="badge bad">已否决</span>' +
          '<span class="badge studio">' + esc(studio) + '</span>' +
          '<span style="text-decoration:line-through;opacity:.75">' + esc(c.title || '无标题') + '</span>' +
        '</div>' +
        '<div class="cand-card-actions">' +
          '<button class="secondary restore-btn" data-task="' + esc(current.task_id) + '" data-scene="' + esc(c.scene_id || '') + '" title="撤销否决并恢复">' + ico('undo', 13) + '恢复</button>' +
        '</div>' +
      '</div>' +
      previewHtml +
    '</div>';
  }).join('');
  return '<div class="rejected-block"><h3>已否决候选 <span class="badge">' + list.length + '</span></h3><div class="cand-card-list">' + cards + '</div></div>';
}
function selectedPreview(){
  const candidate=selectedCandidate();
  const list=previewList(candidate);
  const active=Math.max(0,Math.min(previewIndex,list.length-1));
  const images=list.map((path,index)=>'<img src="'+img(path)+'" data-role="preview-set" data-index="'+index+'" data-src="'+esc(path)+'" class="zoomable'+(index===active?' active':'')+'" loading="lazy" alt="candidate preview">').join('');
  return '<h3>所选候选：<span id="selectedTitle">'+esc(candidate?.title||'无')+'</span> <span class="muted">（'+list.length+' 张预览；点击任意一张设为右侧对照图）</span></h3><div class="grid" id="selectedPreviews">'+(images||'<p class="muted">该候选没有 preview。</p>')+'</div>';
}
function targetGrid(){
  const isComp = Boolean(current.compilation);
  let frames = [];
  let titlePrefix = '目标帧';
  if (isComp) {
    const segment = segList(current).find(item=>String(Number(item.start_seconds))===focusedSegment);
    if (segment && segment.frames && segment.frames.length) {
      frames = segment.frames;
      titlePrefix = fmtTime(segment.start_seconds) + 's 分段帧';
    } else {
      frames = current.frames || [];
    }
  } else {
    frames = current.frames || [];
  }
  const active = Math.max(0, Math.min(frameIndex, frames.length - 1));
  return '<div class="section-head"><h3>' + titlePrefix + ' <span class="badge">' + frames.length + '</span></h3></div>' +
    '<div class="grid">' + frames.map((path, index) =>
      '<img src="' + img(path) + '" data-role="target-set" data-index="' + index + '" data-src="' + esc(path) + '" class="zoomable' + (index === active ? ' active' : '') + '" loading="lazy" alt="frame">'
    ).join('') + '</div>';
}
function selectedCandidate(){
  return (current?.candidates||[]).find(item=>item.scene_id===selectedScene)||current?.best||null;
}
function thumbStripHtml(paths,active,role){
  if(!paths||!paths.length)return '';
  return '<div class="strip">'+paths.map((path,index)=>'<img src="'+img(path)+'" data-role="'+role+'" data-index="'+index+'" data-src="'+esc(path)+'" class="zoomable'+(index===active?' active':'')+'" loading="lazy" alt="thumb">').join('')+'</div>';
}
function pairNavHtml(frame,preview,candidate){
  const isComp=Boolean(current?.compilation);
  const candidates=current?.candidates||[];
  const segments=isComp?segList(current):[];
  const segIndex=segments.findIndex(item=>String(Number(item.start_seconds))===focusedSegment);
  const candIndex=candidates.findIndex(item=>item.scene_id===(candidate?.scene_id||selectedScene));
  const candNav=isComp
    ?'<span class="pairnav-group">段 <b id="segPos">'+(segIndex>=0?segIndex+1:'-')+'</b>/'+segments.length+
      '<button id="segPrev" title="上一分段 [ / ←">◀</button><button id="segNext" title="下一分段 ] / →">▶</button></span>'
    :'<span class="pairnav-group">候选 <b id="candPos">'+(candIndex>=0?candIndex+1:'-')+'</b>/'+candidates.length+
      '<button id="candPrev" title="上一候选 [">◀</button><button id="candNext" title="下一候选 ]">▶</button></span>';
  return '<div class="pairnav">'+
    '<span class="pairnav-group">帧 <b id="framePos">'+(frame?frame.index+1:0)+'/'+(frame?frame.total:0)+'</b>'+(frame&&frame.seconds!=null?' · '+fmtTime(frame.seconds)+'s':'')+
    '<button id="framePrev" title="上一帧 ←">◀</button><button id="frameNext" title="下一帧 →">▶</button></span>'+
    '<span class="pairnav-group">图 <b id="previewPos">'+(preview?preview.index+1:0)+'/'+(preview?preview.total:0)+'</b>'+
    '<button id="previewPrev" title="上一张候选图 ,">◀</button><button id="previewNext" title="下一张候选图 .">▶</button></span>'+
    candNav+
    '<button id="openCompareBtn" title="全屏连续对比 (E)">'+ico('expand',13)+'全屏</button>'+
    '<button id="togglePinCompare" class="'+(pinCompare?'pin-active':'')+'" title="吸顶固定对比区">'+ico('pin',13)+(pinCompare?'已吸顶':'吸顶')+'</button>'+
    '</div>';
}
function currentSegmentEffectiveMatch(seg) {
  const segment = seg || segList(current).find(item=>String(Number(item.start_seconds))===focusedSegment);
  if (!segment) return null;
  const key = String(Number(segment.start_seconds));
  const saved = current?.segmentLabels?.[key];
  let effectiveMatch = segment.match;
  if (saved?.label === 'correct') {
    const foundCand = (segment.candidates || []).find(c =>
      (saved.scene_id && (c.scene_id === saved.scene_id || c.auto_scene_id === saved.scene_id)) ||
      (saved.audit_title && c.title === saved.audit_title)
    );
    if (foundCand) return foundCand;
    if (saved.audit_title) {
      return {
        title: saved.audit_title,
        url: saved.candidate_url || segment.match?.url || '',
        scene_id: saved.scene_id || '',
        previews: (segment.match && (segment.match.scene_id === saved.scene_id || segment.match.title === saved.audit_title))
          ? segment.match.previews : (segment.candidates?.[0]?.previews || []),
        audit_note: '用户确认权威正解（已锁定）'
      };
    }
  }
  return effectiveMatch;
}

function currentSegmentFrame() {
  const segment = segList(current).find(item=>String(Number(item.start_seconds))===focusedSegment);
  if (!segment) return frameAt();
  const segFrames = segment.frames || [];
  if (!segFrames.length) return frameAt();
  const index = Math.max(0, Math.min(frameIndex, segFrames.length - 1));
  return { path: segFrames[index], index, total: segFrames.length, seconds: segment.start_seconds };
}

function comparePairHtml(candidate){
  const isComp = Boolean(current?.compilation);
  const frame = isComp ? currentSegmentFrame() : frameAt();
  const preview = previewAt(candidate);
  const evidence = preview?.path || ((candidate?.sprite?.evidence_paths || [])[0]);
  const nav = pairNavHtml(frame, preview, candidate);
  let framePaths = current.frames || [];
  if (isComp) {
    const segment = segList(current).find(item=>String(Number(item.start_seconds))===focusedSegment);
    if (segment && segment.frames && segment.frames.length) framePaths = segment.frames;
  }
  const frameStrip = thumbStripHtml(framePaths, frame ? frame.index : 0, 'target-set');
  const previewStrip = thumbStripHtml(previewList(candidate), preview ? preview.index : 0, 'preview-set');
  if (!frame) return '<div class="compare-head"><h3>无目标帧</h3>' + nav + '</div><p class="muted">当前任务暂无目标帧图片。</p>';
  const frameCap = '目标帧 ' + (frame.index + 1) + '/' + frame.total + (frame.seconds != null ? ' · ' + fmtTime(frame.seconds) + 's' : '');
  const segPrefix = isComp ? '【' + fmtTime(frame.seconds) + 's 分段】' : '';

  if (!evidence) {
    const noticeText = (savedLabel === 'wrong' || (isComp && current?.segmentLabels?.[focusedSegment]?.label === 'wrong'))
      ? '<b style="color:var(--bad);font-size:14px">已否决此候选</b><span class="muted">可在上方恢复或重跑</span>'
      : '<b style="font-size:14px">暂无候选对照图</b><span class="muted">目标帧已保留供核验</span>';
    return '<div class="compare-head"><h3>' + segPrefix + '目标帧 vs 暂无候选图</h3>' + nav + '</div>' +
      '<div class="pair">' +
      '<figure><img src="' + img(frame.path) + '" ' + zoomable(frame.path, frameCap, null, '') + ' alt="target frame"><figcaption><span>' + esc(frameCap) + '</span></figcaption>' + frameStrip + '</figure>' +
      '<figure><div class="pair-empty">' + noticeText + '</div><figcaption><span>无候选预览</span></figcaption></figure>' +
      '</div>';
  }

  const candCap = '候选图 ' + (preview ? preview.index + 1 : 1) + '/' + (preview ? preview.total : 1) + ' · ' + (candidate?.title || '');
  return '<div class="compare-head"><h3>' + segPrefix + esc(candidate?.title || '未选候选') + '</h3>' + nav + '</div>' +
    '<div class="pair">' +
    '<figure><img src="' + img(frame.path) + '" ' + zoomable(frame.path, frameCap, evidence, candCap) + ' alt="target frame"><figcaption><span>' + esc(frameCap) + '</span></figcaption>' + frameStrip + '</figure>' +
    '<figure><img src="' + img(evidence) + '" ' + zoomable(evidence, candCap, frame.path, frameCap) + ' alt="selected candidate"><figcaption><span>' + esc(candCap) + '</span></figcaption>' + previewStrip + '</figure>' +
    '</div>';
}
function candidateInfoHtml(candidate){
  if(!candidate)return '<p><b>当前所选候选：</b>无</p>';
  const list=current?.candidates||[];
  const index=list.findIndex(item=>item.scene_id===candidate.scene_id);
  return '<p><b>已选 #'+(index>=0?index+1:'-')+' / '+list.length+'：</b>'+esc(candidate.title||'无')+
    '<span class="selection-badge">当前对照候选</span><br><span class="muted">'+esc(candidate.cast_kind||'-')+' · '+esc(candidate.reason||'-')+'</span><br><b>官方：</b><a href="'+esc(candidate.url||'#')+'" target="_blank" rel="noopener">'+esc(candidate.url||'无')+'</a></p>';
}
function spriteEvidenceHtml(candidate){
  const paths=candidate?.sprite?.evidence_paths||[];
  return '<h3>雪碧图匹配证据</h3><div class="grid">'+(paths.map(path=>'<img src="'+img(path)+'" data-role="candidate" data-src="'+esc(path)+'" data-caption="雪碧图格子" class="zoomable" loading="lazy" alt="sprite cell">').join('')||'<p class="muted">该候选没有雪碧图证据（公开镜像/新线索候选常见）。</p>')+'</div>';
}
function normalizeLeadUrl(value){
  try{const url=new URL(String(value));url.hash='';
    for(const key of [...url.searchParams.keys()])if(/^(utm_.+|fbclid|gclid|yclid|ref|referrer)$/i.test(key))url.searchParams.delete(key);
    url.pathname=url.pathname.replace(/\\/+$/,'')||'/';return url.href;
  }catch{return String(value||'').trim();}
}
function normalizeLeadTitle(value){
  return String(value||'').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]+/g,' ').trim();
}
function leadExcluded(lead,feedback){
  const fb=feedback||{};
  const urls=new Set((fb.excluded_urls||[]).map(normalizeLeadUrl));
  const titles=new Set(fb.excluded_titles||[]);
  const scenes=new Set((fb.excluded_scene_ids||[]).map(String));
  if(!lead)return false;
  if(lead.url&&urls.has(normalizeLeadUrl(lead.url)))return true;
  if(lead.scene_id&&scenes.has(String(lead.scene_id)))return true;
  const title=normalizeLeadTitle(lead.title);
  if(title&&titles.has(title))return true;
  if(lead.url){
    const slug=normalizeLeadTitle(String(lead.url).split('/').filter(Boolean).pop()?.replace(/-/g,' '));
    if(slug&&titles.has(slug))return true;
  }
  return false;
}
function externalLeadsHtml(){
  const leads=current?.external_leads||[];
  const lookup=current?.official_page_lookup||null;
  if(!leads.length&&!lookup)return '';
  const feedback=current?.search_feedback||{};
  const byTitle=new Map((lookup?.leads||[]).map(lead=>[lead.title,lead]));
  const rows=leads.map(lead=>{
    const thumb=(lead.sources||[]).map(source=>source.thumbnail_path).find(Boolean);
    const found=byTitle.get(lead.title);
    const sourceLinks=(lead.sources||[]).map(source=>source.url).filter(Boolean).slice(0,2)
      .map(url=>'<a href="'+esc(url)+'" target="_blank" rel="noopener">'+esc(url)+'</a>').join('<br>');
    const official=(found?.official_results||[]).filter(result=>!leadExcluded(result,feedback))
      .map(result=>'<a href="'+esc(result.url)+'" target="_blank" rel="noopener">'+
      esc(result.platform_name||result.host)+' · '+esc(result.title||result.url)+'</a>').join('<br>');
    const visual=found?.best?.visual||found?.visual||null;
    const visualText=visual?' · 视觉 '+esc(visual.status)+(visual.signals?
      ' (SIFT '+esc(visual.signals.sift_inliers??'-')+'/'+esc(visual.signals.sift_good??'-')+
      ', edge '+esc(visual.signals.edge??'-')+')':'') : '';
    const status=found?'<div>官方页查询：<b>'+esc(found.status)+'</b>'+
      (found.best?' · '+esc(found.best.platform_name||found.best.host)+' · '+esc(found.best.score):'')+
      visualText+'</div>':'';
    return '<div class="external-lead">'+
      (thumb?'<img src="'+img(thumb)+'" loading="lazy" alt="external lead">':'<div></div>')+
      '<div><b>'+esc(lead.title||'无标题')+'</b>'+
      '<div class="muted">'+esc((lead.performers||[]).join(', ')||'演员未识别')+' · '+esc(lead.source_site||'-')+
      ' · lead '+esc(lead.score??'-')+'</div>'+
      '<div class="lead-links">'+sourceLinks+'</div>'+status+
      (official?'<div class="lead-links"><b>官方结果：</b><br>'+official+'</div>':'')+
      '</div></div>';
  }).join('');
  const header='<h3>外部线索 <span class="muted">（第三方来源；未确认场次）</span></h3>';
  const state=lookup&&!leads.length?'<p class="muted">官方页查询状态：'+esc(lookup.status||'-')+'</p>':'';
  const best=lookup?.best&&!leadExcluded(lookup.best,feedback)?lookup.best:null;
  const bestLine=best?'<p><b>最佳官方页：</b><a href="'+esc(best.url)+'" target="_blank" rel="noopener">'+
    esc(best.platform_name||best.host||best.url)+' · '+esc(best.title||best.url)+'</a> · score '+esc(best.score)+
    (best.watermark_profile?' · 官方 profile（具体帖子未打开）':'')+
    (best.visual_status?' · 视觉 '+esc(best.visual_status):'')+'</p>':'';
  const partial=lookup?.partial?'<p class="muted">本次查询未完整结束；主结果未被覆盖，partial 状态见运行摘要。</p>':'';
  return header+state+bestLine+partial+'<div class="external-leads">'+rows+'</div>';
}
function feedbackHtml(){
  const feedback=current?.search_feedback;
  const counts=feedback?.counts||{};
  const wrong=Number(counts.wrong||0), correct=Number(counts.correct||0);
  if(!wrong&&!correct)return '<div class="feedback muted">尚无候选否决记录。判错后，重跑会自动排除该候选 URL/场次，并把否决词作为搜索方向提示。</div>';
  const urls=(feedback?.excluded_urls||[]).slice(0,3).map(url=>'<div class="mono">'+esc(url)+'</div>').join('');
  const terms=(feedback?.excluded_terms||[]).slice(0,8).map(term=>'<span class="badge review">'+esc(term)+'</span>').join('');
  const providers=(feedback?.wrong_providers||[]).map(provider=>'<span class="badge review">否决 '+esc(provider)+'</span>').join('');
  return '<h3>候选反馈 / 搜索方向</h3><div class="feedback"><b>已否决 '+wrong+' 个候选</b> · 已确认 '+correct+' 个'+
    (providers?'<br>'+providers:'')+
    (urls?'<br><span class="muted">重跑排除：</span>'+urls:'')+
    (terms?'<br><span class="muted">方向提示词：</span>'+terms:'')+
    '<div class="muted" style="margin-top:5px">“重新进行”会从抽帧、匹配、图搜到外部线索重跑当前任务；不会写云盘。</div></div>';
}

function candidateIndexOf(sceneId) {
  return (current?.candidates || []).findIndex(candidate => candidate.scene_id === sceneId);
}
function candidateSourceLabel(candidate) {
  if (!candidate) return '';
  if (candidate.user_ground_truth || candidate.source === 'user_note_ground_truth') return '你的备注真值';
  if (candidate.lead_review_only || candidate.cast_kind === 'public_mirror') return '图搜线索';
  if (candidate.strong_eligible) return '几何+人脸强匹配';
  if (candidate.auto_scene_match) return '视觉匹配';
  if (candidate.review_match) return '视觉匹配（待复核）';
  if (candidate.cast_kind === 'face_index_recall') return '人脸召回';
  return '候选召回';
}
function conflictView() {
  if (current?.conflict?.type) return current.conflict;
  const best = current?.best;
  const tv = current?.vlm;
  if (!best || !tv || !tv.matched_scene_id) return null;
  const candidates = current?.candidates || [];
  const matched = candidates.find(candidate => candidate.scene_id === tv.matched_scene_id) || null;
  const bestVlm = best.vlm || candidates.find(candidate => candidate.scene_id === best.scene_id)?.vlm || null;
  const signals = [];
  if (tv.matched_scene_id !== best.scene_id && tv.verdict === 'EXACT_MATCH') signals.push('vlm_matched_other_candidate');
  if (bestVlm?.verdict === 'REJECTED') signals.push('candidate_vlm_rejected');
  if (!signals.length) return null;
  return {
    type: 'user_ground_truth_vs_vlm',
    user_ground_truth: { scene_id: best.scene_id, title: best.title },
    vlm_matched: { scene_id: tv.matched_scene_id, title: matched?.title || tv.matched_title,
      verdict: tv.verdict, confidence: tv.confidence,
      previews: (matched?.previews || []).length },
    candidate_vlm: { scene_id: best.scene_id, title: best.title,
      verdict: bestVlm?.verdict,
      fatal_contradictions: bestVlm?.fatal_contradictions || [] },
    signals,
  };
}
function conflictBannerHtml() {
  const info = conflictView();
  if (!info) return '';
  const gt = info.user_ground_truth || {};
  const vm = info.vlm_matched || {};
  const cv = info.candidate_vlm || {};
  const gtIndex = candidateIndexOf(gt.scene_id);
  const vlmIndex = candidateIndexOf(vm.scene_id);
  const gtLabel = (gtIndex >= 0 ? '#' + (gtIndex + 1) + ' ' : '') + (gt.title || gt.scene_id || '-');
  const vlmLabel = (vlmIndex >= 0 ? '#' + (vlmIndex + 1) + ' ' : '') + (vm.title || vm.scene_id || '-');
  const signals = Array.isArray(info.signals) ? info.signals : [];
  return '<div class="conflict-banner"><b>⚠️ 结论冲突，需你二次确认</b><ul>' +
    '<li>你的备注锁定：<b>' + esc(gtLabel) + '</b></li>' +
    (vm.scene_id ? '<li>VLM 终审匹配：<b>' + esc(vlmLabel) + '</b>（' + esc(vm.verdict || '-') +
      (vm.confidence != null ? ' · ' + Math.round(Number(vm.confidence) * 100) + '%' : '') +
      (vm.previews != null ? ' · ' + Number(vm.previews) + ' 张预览' : '') + '）</li>' : '') +
    (cv.verdict ? '<li>备注候选的候选级 VLM：<b>' + esc(cv.verdict) + '</b>' +
      (Array.isArray(cv.fatal_contradictions) && cv.fatal_contradictions.length
        ? ' · 致命冲突：' + cv.fatal_contradictions.map(esc).join(' · ') : '') + '</li>' : '') +
    (signals.includes('vlm_preview_insufficient') ? '<li>VLM 匹配候选的预览图不足 2 张，视觉结论强度有限。</li>' : '') +
    '</ul><div class="hint">系统不会自动收口：请先对比 ' +
    (gtIndex >= 0 ? '#' + (gtIndex + 1) : '备注候选') + (vlmIndex >= 0 ? ' 与 #' + (vlmIndex + 1) : '') +
    '，再按 1（确认备注）/ 2（否决）/ 3（存疑）。</div></div>';
}

function decisionCardHtml(isCompilation) {
  if (isCompilation) {
    const segment = segList(current).find(item => String(Number(item.start_seconds)) === focusedSegment);
    const saved = focusedSegment ? current.segmentLabels[focusedSegment] : null;
    const modelCand = segment?.match || null;
    const titleHtml = modelCand?.title
      ? '<span>' + esc(modelCand.title) + '</span>'
      : '<span class="muted">当前分段无候选</span>';

    let statusPill = '<span class="badge">待判定</span>';
    let restoreBtn = '';
    if (saved?.label === 'correct') {
      statusPill = '<span class="badge ok">已确认正解</span>';
    } else if (saved?.label === 'wrong') {
      statusPill = '<span class="badge bad">已否决</span>';
      const restoreScene = saved.scene_id || saved.auto_scene_id || '';
      restoreBtn = '<button class="secondary btn-restore-current" data-task="' + esc(current.task_id) + '" data-start="' + esc(focusedSegment) + '" data-scene="' + esc(restoreScene) + '">' + ico('undo', 13) + '恢复候选</button>';
    } else if (saved?.label === 'unsure') {
      statusPill = '<span class="badge review">存疑</span>';
    }

    const segVdec = modelCand?.vlm?.decision || null;
    const vlmPill = segVdec
      ? '<span class="badge ' + (segVdec.verdict === 'EXACT_MATCH' ? 'ok' : (segVdec.verdict === 'REJECTED' ? 'bad' : 'review')) + '">VLM ' + esc(segVdec.verdict || '-') + (segVdec.confidence != null ? ' ' + Math.round(Number(segVdec.confidence) * 100) + '%' : '') + '</span>'
      : '';
    const vlmReason = segVdec?.reason ? '<div class="decision-note-bar"><b>VLM：</b>' + esc(segVdec.reason) + '</div>' : '';

    return '<div class="decision-card' + (saved?.label === 'correct' ? ' is-confirmed' : '') + '">' +
      '<div class="decision-main">' +
        '<div class="decision-target">' +
          '<div class="decision-target-line"><span class="badge stage">' + esc(focusedSegment || 0) + 's 段</span>' + titleHtml + vlmPill + statusPill + '</div>' +
          '<div class="decision-target-sub"><span>演员 ' + esc((segment?.performers || []).join(', ') || '-') + '</span>' +
            (modelCand?.url ? '<a href="' + esc(modelCand.url) + '" target="_blank" rel="noopener">官方页</a>' : '') + '</div>' +
        '</div>' +
        '<div class="decision-actions">' +
          restoreBtn +
          '<button class="success btn-quick-seg" data-start="' + esc(focusedSegment) + '" data-label="correct">' + ico('check', 14) + '确认 <kbd>1</kbd></button>' +
          '<button class="danger-outline btn-quick-seg" data-start="' + esc(focusedSegment) + '" data-label="wrong">' + ico('x', 14) + '否决 <kbd>2</kbd></button>' +
          '<button class="secondary btn-quick-seg" data-start="' + esc(focusedSegment) + '" data-label="unsure">存疑 <kbd>3</kbd></button>' +
        '</div>' +
      '</div>' +
      vlmReason +
    '</div>';
  }

  const tv = current.vlm || null;
  const sel = selectedCandidate();
  const cands = current.candidates || [];
  const selIdx = cands.findIndex(c => c.scene_id === (sel?.scene_id || selectedScene));
  const conflictBanner = conflictBannerHtml();
  const hasConflict = Boolean(conflictBanner || current.provenance?.watermark_conflict);

  const prov = current?.provenance || null;
  const provCls = prov ? (prov.provenance_class || prov.primary_class || '') : '';
  const provStudio = prov ? (prov.detected_studio || prov.studio || '') : '';
  const searchQuery8791 = sel?.title || current.auto?.title || provStudio || (current.actor_hints || [])[0] || current.task_id;
  const targetSceneId8791 = sel?.scene_id || current.vlm?.matched_scene_id || current.auto?.scene_id || null;
  const url8791 = targetSceneId8791
    ? 'http://127.0.0.1:8791/?scene=' + encodeURIComponent(targetSceneId8791)
    : 'http://127.0.0.1:8791/?scope=all&q=' + encodeURIComponent(searchQuery8791);
  const needComplete8791 = Boolean((provCls === 'in_catalog_matched' || provCls === 'suspected_local_studio' || sel?.scene_id) && !current.cloud_coverage?.complete_in_cloud);
  const deepLink8791 = needComplete8791
    ? '<a class="btn-cand-8791 svc-link" data-svc-port="8791" href="' + url8791 + '" target="_blank" rel="noopener">' + ico('film', 13) + (targetSceneId8791 ? '片库详情' : '去片库检索') + '</a>'
    : '';

  const vlmPill = String(tv?.source || '').startsWith('vlm_judge')
    ? '<span class="badge ' + (tv.verdict === 'EXACT_MATCH' ? 'ok' : (tv.verdict === 'NONE_MATCH' ? 'bad' : 'review')) + '">VLM ' + esc(tv.verdict || '-') + (tv.pairwise ? ' · 1v1高精' : '') + (tv.confidence != null ? ' ' + Math.round(Number(tv.confidence) * 100) + '%' : '') + '</span>' +
      (tv.guardrail_triggered ? '<span class="badge review">' + esc(tv.guardrail_triggered) + '</span>' : '')
    : '';
  const targetMismatch = Boolean(tv?.matched_scene_id && sel?.scene_id && tv.matched_scene_id !== sel.scene_id);
  const mismatchPill = targetMismatch ? '<span class="badge review">与 VLM 目标不同</span>' : '';
  const lowConfPill = (sel?.low_confidence || sel?.confidence === 'low') ? '<span class="badge review">低置信</span>' : '';
  const wmPill = prov?.watermark_conflict ? '<span class="badge bad">水印冲突: ' + esc(prov.watermark_text || '-') + '</span>' : '';

  let actionCluster = '';
  if (savedLabel === 'correct') {
    actionCluster = '<span class="badge ok" style="padding:6px 12px;font-size:12.5px">' + ico('check', 14) + '已确认正解</span>' +
      '<button id="wrong" class="danger-outline" title="改判否决 (2)">否决 <kbd>2</kbd></button>' +
      '<button id="unsure" class="secondary" title="改判存疑 (3)">撤销 <kbd>3</kbd></button>';
  } else if (savedLabel === 'wrong') {
    const restoreScene = selectedScene || (current.best?.scene_id) || '';
    actionCluster = '<span class="badge bad" style="padding:6px 12px;font-size:12.5px">已否决</span>' +
      '<button class="success btn-restore-current" data-task="' + esc(current.task_id) + '" data-scene="' + esc(restoreScene) + '">' + ico('undo', 14) + '恢复候选</button>' +
      '<button id="correct" class="secondary">确认 <kbd>1</kbd></button>' +
      '<button id="unsure" class="secondary">存疑 <kbd>3</kbd></button>';
  } else {
    actionCluster = '<button id="correct" class="success" title="确认当前候选为正解 (1)">' + ico('check', 14) + '确认 <kbd>1</kbd></button>' +
      '<button id="wrong" class="danger-outline" title="否决当前候选 (2 / W)">' + ico('x', 14) + '否决 <kbd>2</kbd></button>' +
      '<button id="unsure" class="secondary" title="标记存疑 (3)">存疑 <kbd>3</kbd></button>';
  }

  const vlmReasonHtml = (String(tv?.source || '').startsWith('vlm_judge') && (tv.reason || (Array.isArray(tv.confirmed_anchors) && tv.confirmed_anchors.length)))
    ? '<div class="decision-note-bar">' +
        (Array.isArray(tv.confirmed_anchors) && tv.confirmed_anchors.length ? '<b>锚点：</b>' + tv.confirmed_anchors.map(esc).join(' · ') + (tv.reason ? '<br>' : '') : '') +
        (tv.reason ? esc(tv.reason) : '') +
      '</div>'
    : '';
  const collapseNotes = Boolean(savedLabel === 'correct' && current.cloud_coverage?.complete_in_cloud && (conflictBanner || vlmReasonHtml));
  const detailNotes = collapseNotes
    ? '<details class="guardrail-collapsed"><summary>模型对照注记（已确认且已有正片）</summary>' + conflictBanner + vlmReasonHtml + '</details>'
    : (conflictBanner + vlmReasonHtml);

  const subMeta = [
    sel ? candidateSourceLabel(sel) : '',
    sel?.cast_kind && sel.cast_kind !== '-' ? sel.cast_kind : '',
    prov?.watermark_text ? ('水印 ' + prov.watermark_text) : '',
    cands.length ? ('共 ' + cands.length + ' 个候选') : '无候选',
  ].filter(Boolean).map(esc).join(' · ');

  return '<div class="decision-card' + (hasConflict ? ' has-conflict' : (savedLabel === 'correct' ? ' is-confirmed' : '')) + '">' +
    '<div class="decision-main">' +
      '<div class="decision-target">' +
        '<div class="decision-target-line">' +
          (sel ? '<span class="cand-index">#' + (selIdx >= 0 ? selIdx + 1 : 1) + '</span>' : '') +
          '<span>' + esc(sel?.title || '暂无匹配候选') + '</span>' +
          vlmPill + mismatchPill + lowConfPill + wmPill +
        '</div>' +
        '<div class="decision-target-sub">' +
          '<span>' + subMeta + '</span>' +
          deepLink8791 +
          (sel?.url ? '<a href="' + esc(sel.url) + '" target="_blank" rel="noopener">官方页</a>' : '') +
        '</div>' +
      '</div>' +
      '<div class="decision-actions">' + actionCluster + '</div>' +
    '</div>' +
    detailNotes +
  '</div>';
}

function segmentStripHtml() {
  if (!current.compilation) return '';
  const segments = segList(current);
  const pills = segments.map((seg, idx) => {
    const key = String(Number(seg.start_seconds));
    const saved = current.segmentLabels[key];
    const isAct = key === focusedSegment;
    let statusClass = '';
    let icon = '';
    if (saved?.label === 'correct') { statusClass = 'ok'; icon = ' ✓'; }
    else if (saved?.label === 'wrong') { statusClass = 'bad'; icon = ' ✗'; }
    else if (saved?.label === 'unsure') { statusClass = 'review'; icon = ' ?'; }
    const title = '分段 ' + Number(seg.start_seconds).toFixed(0) + 's–' + fmtTime(seg.end_seconds) + 's（' + (seg.match?.title || '无候选') + '）';
    return '<div class="seg-pill ' + (isAct ? 'active' : '') + ' ' + statusClass + '" data-seg-key="' + key + '" title="' + esc(title) + '" role="button" tabindex="0">' +
      '<b>' + Number(seg.start_seconds).toFixed(0) + 's</b>' + icon +
    '</div>';
  }).join('');
  return '<div class="seg-strip-wrap">' +
    '<button class="secondary seg-nav-btn" data-seg-nav="-1" title="上一分段 [">◀</button>' +
    '<div class="seg-strip">' + pills + '</div>' +
    '<button class="secondary seg-nav-btn" data-seg-nav="1" title="下一分段 ]">▶</button>' +
  '</div>';
}

function auditDrawerHtml(selected) {
  return '<details class="audit-drawer">' +
    '<summary>底层算法证据与外部线索（雪碧图 / 外部线索 / 反馈）</summary>' +
    '<div style="margin-top:10px">' +
      spriteEvidenceHtml(selected) +
      externalLeadsHtml() +
      feedbackHtml() +
    '</div>' +
  '</details>';
}

function renderDetail(){
  const isCompilation=Boolean(current.compilation);
  const isCurrentRerunning=runState?.status==='running'&&Array.isArray(runState?.target_tasks)&&runState.target_tasks.includes(current.task_id);
  const rerunBadge=isCurrentRerunning?'<span class="badge stage pulse">重跑中…</span>':'';
  const srcFile=current.source_cloud_file||null;
  const playSourceBtn=srcFile?.file_id
    ?'<button id="playSourceBtn" class="secondary" data-file-id="'+esc(srcFile.file_id)+'" title="PotPlayer 核验原片">'+ico('play',13)+'播原片</button>'
    :'';
  const locate8792Item=(srcFile?.name||current.sha1)
    ?'<a class="v8-menu-item svc-link" data-svc-port="8792" href="http://127.0.0.1:8792/?tab=browse&q='+encodeURIComponent(srcFile?.name||current.task_id)+'" target="_blank" rel="noopener">'+ico('folder',14)+'在网盘管家定位原文件</a>'
    :'';
  const rerunItem=document.getElementById('runAll')
    ?'<button type="button" id="rerunTask" class="v8-menu-item" '+(runState?.status==='running'?'disabled':'')+'>'+ico('refresh',14)+(isCurrentRerunning?'正在重跑本任务…':'重新进行本任务 (R)')+'</button>'
    :'';
  const ignoreItem='<button type="button" id="ignoreTask" class="v8-menu-item danger'+(current.ignored?'':' hold')+'" title="'+(current.ignored?'恢复到默认队列':'长按 1.5 秒移出待办，不删云盘')+'">'+ico(current.ignored?'undo':'trash',14)+(current.ignored?'恢复此任务':'长按 1.5s 忽略任务')+'</button>';
  const moreMenu='<div class="v8-menu-wrap"><button type="button" id="moreActionsBtn" class="secondary" style="width:32px;padding:0" title="更多操作" aria-label="更多操作">'+ico('more',15)+'</button><div id="moreActionsMenu" class="v8-menu-pop" hidden>'+locate8792Item+rerunItem+(locate8792Item||rerunItem?'<div class="v8-menu-sep"></div>':'')+ignoreItem+'</div></div>';

  const actors=(current.actor_hints||[]);
  const actorText=actors.slice(0,5).join(', ')+(actors.length>5?' 等'+actors.length+'人':'');
  const metaParts=[
    current.frame_count+' 帧',
    actorText?('演员 '+actorText):'',
    (current.ocr_brands||[]).length?('OCR '+(current.ocr_brands||[]).join(', ')):'',
    srcFile?.path?srcFile.path:'',
  ].filter(Boolean);
  const header='<div class="wb-task-head"><div class="wb-task-title-wrap"><div class="wb-task-title-row"><span class="wb-task-id">'+esc(current.task_id)+'</span>'+statusBadges()+rerunBadge+'</div><div class="wb-task-meta">'+metaParts.map(p=>'<span>'+esc(p)+'</span>').join('')+'</div></div><div class="wb-task-actions">'+playSourceBtn+moreMenu+'</div></div>';

  const decisionBanner = '<div id="decisionHost">' + decisionCardHtml(isCompilation) + '</div>';
  const stickyClass = 'compare-sticky-wrap' + (pinCompare ? ' pinned' : '');
  let body = '';
  if(isCompilation){
    const activeSegMatch = currentSegmentEffectiveMatch();
    body = '<div id="segStripHost">' + segmentStripHtml() + '</div>' +
      '<div id="topCompare" class="' + stickyClass + '">' + comparePairHtml(activeSegMatch) + '</div>' +
      '<div id="targetGridHost">' + targetGrid() + '</div>' +
      '<div id="segTableHost">' + segmentTable() + '</div>' +
      '<div id="auditDrawerHost">' + auditDrawerHtml(activeSegMatch) + '</div>';
  } else {
    const selected = selectedCandidate();
    body = '<div id="topCompare" class="' + stickyClass + '">' + comparePairHtml(selected) + '</div>' +
      '<div id="targetGridHost">' + targetGrid() + '</div>' +
      candidateTable() +
      notesBlock(true) +
      auditDrawerHtml(selected);
  }
  document.getElementById('detail').innerHTML = header + decisionBanner + body + (isCompilation ? notesBlock(false) : '');
  bindDetailEvents(!isCompilation);
  applyFocus();
}

function bindDecisionButtons(withLabels){
  if(!withLabels)return;
  for(const [id,label] of [['correct','correct'],['wrong','wrong'],['unsure','unsure']]){
    const button=document.getElementById(id);
    if(button)button.onclick=()=>postLabel(label);
  }
}

function bindPairNav(){
  const bind=(id,handler)=>{const element=document.getElementById(id);if(element)element.onclick=handler;};
  bind('framePrev',()=>stepFrame(-1));
  bind('frameNext',()=>stepFrame(1));
  bind('previewPrev',()=>stepPreview(-1));
  bind('previewNext',()=>stepPreview(1));
  bind('candPrev',()=>cycleFocus(-1));
  bind('candNext',()=>cycleFocus(1));
  bind('segPrev',()=>cycleFocus(-1));
  bind('segNext',()=>cycleFocus(1));
  bind('openCompareBtn',()=>openCurrentCompare());
  bind('togglePinCompare',()=>{
    pinCompare=!pinCompare;
    try{localStorage.setItem('mike-workbench-pin-compare',pinCompare?'1':'0');}catch{}
    const top=document.getElementById('topCompare');
    if(top)top.classList.toggle('pinned',pinCompare);
    const btn=document.getElementById('togglePinCompare');
    if(btn){btn.classList.toggle('pin-active',pinCompare);btn.innerHTML=ico('pin',13)+(pinCompare?'已吸顶':'吸顶');}
  });
}
function focusBigCompare(smooth=true){
  if(lbCompare)return;
  const top=document.getElementById('topCompare');
  if(!top||typeof top.getBoundingClientRect!=='function'||typeof top.scrollIntoView!=='function')return;
  const viewportHeight=typeof window!=='undefined'&&window.innerHeight?window.innerHeight:800;
  const rect=top.getBoundingClientRect();
  if(rect.top>=0&&rect.top<viewportHeight*0.45)return;
  top.scrollIntoView({block:'start',behavior:smooth?'smooth':'auto'});
}
function stepFrame(step){
  const isComp = Boolean(current?.compilation);
  let frames = current?.frames || [];
  if (isComp) {
    const segment = segList(current).find(item => String(Number(item.start_seconds)) === focusedSegment);
    if (segment && segment.frames && segment.frames.length) frames = segment.frames;
  }
  if (!frames.length) return;
  frameIndex = (frameIndex + step + frames.length) % frames.length;
  updateSelected(false);
  focusBigCompare(true);
}
function stepPreview(step){
  const candidate = current?.compilation ? currentSegmentEffectiveMatch() : selectedCandidate();
  const list = previewList(candidate);
  if (!list.length) return;
  previewIndex = (previewIndex + step + list.length) % list.length;
  updateSelected(false);
  focusBigCompare(true);
}
function updateSelected(announce=false){
  const candidate = current?.compilation ? currentSegmentEffectiveMatch() : selectedCandidate();
  clampFramePreview(candidate);
  const top = document.getElementById('topCompare'); if (top) top.innerHTML = comparePairHtml(candidate);
  const info = document.getElementById('candidateInfo'); if (info) info.innerHTML = candidateInfoHtml(candidate);
  const sprite = document.getElementById('spriteEvidence'); if (sprite) sprite.innerHTML = spriteEvidenceHtml(candidate);
  const title = document.getElementById('selectedTitle'); if (title) title.textContent = candidate?.title || '无';
  const list = previewList(candidate);
  const activePreview = Math.max(0, Math.min(previewIndex, list.length - 1));
  const grid = document.getElementById('selectedPreviews');
  if (grid) grid.innerHTML = list.map((path, index) => '<img src="' + img(path) + '" data-role="preview-set" data-index="' + index + '" data-src="' + esc(path) + '" class="zoomable' + (index === activePreview ? ' active' : '') + '" loading="lazy" alt="selected candidate">').join('');
  for (const radio of document.querySelectorAll('input[name=cand]')) radio.checked = radio.value === selectedScene;
  for (const row of document.querySelectorAll('tr[data-cand-row]')) row.classList.toggle('selected', row.dataset.candRow === selectedScene);
  for (const card of document.querySelectorAll('[data-cand-card]')) {
    const isAct = card.dataset.candCard === selectedScene;
    card.classList.toggle('selected', isAct);
  }
  for (const imgEl of document.querySelectorAll('[data-role=cand-gallery-img]')) {
    const isThisCard = imgEl.dataset.scene === selectedScene;
    const isThisIdx = Number(imgEl.dataset.pindex) === activePreview;
    imgEl.classList.toggle('active', isThisCard && isThisIdx);
  }
  for (const image of document.querySelectorAll('[data-role=target-set]')) image.classList.toggle('active', Number(image.dataset.index) === frameIndex);
  for (const image of document.querySelectorAll('[data-role=preview-set]')) image.classList.toggle('active', Number(image.dataset.index) === activePreview);
  const decision=document.getElementById('decisionHost');
  if(decision){decision.innerHTML=decisionCardHtml(Boolean(current?.compilation));bindDecisionButtons(!current?.compilation);}
  bindPairNav();
  if (announce && candidate) showToast('已选择：' + (candidate.title || ''));
  if (announce) focusBigCompare(true);
}

function applyFocus(){
  for(const row of document.querySelectorAll('tr[data-segment]'))row.classList.toggle('focused',row.dataset.segment===focusedSegment);
}
function refreshCompilationViews(){
  if(!current?.compilation)return;
  const activeSegMatch=currentSegmentEffectiveMatch();
  const strip=document.getElementById('segStripHost');if(strip)strip.innerHTML=segmentStripHtml();
  const decision=document.getElementById('decisionHost');if(decision)decision.innerHTML=decisionCardHtml(true);
  const top=document.getElementById('topCompare');if(top)top.innerHTML=comparePairHtml(activeSegMatch);
  const grid=document.getElementById('targetGridHost');if(grid)grid.innerHTML=targetGrid();
  const table=document.getElementById('segTableHost');if(table)table.innerHTML=segmentTable();
  const audit=document.getElementById('auditDrawerHost');if(audit)audit.innerHTML=auditDrawerHtml(activeSegMatch);
  bindPairNav();
  bindSegmentTableEvents();
}
function focusSegment(start){
  focusedSegment=String(Number(start));
  frameIndex=0;
  previewIndex=0;
  if(current?.compilation)refreshCompilationViews();
  else renderDetail();
  focusBigCompare(true);
}

function openLightbox(images,title){
  lbCompare=null;
  const chips=document.getElementById('lbChips');if(chips)chips.innerHTML='';
  lbImages=(images||[]).filter(image=>image&&image.src);
  if(!lbImages.length)return;
  lbTitle=title||current?.task_id||'对比大图';
  zoom=1;
  renderLightbox();
  const box=document.getElementById('lightbox');box.hidden=false;
  document.body.classList.add('lb-open');
}
function renderLightbox(){
  if(lbCompare){renderCompareLightbox();return;}
  const body=document.getElementById('lbBody');
  body.className='lb-body'+(lbImages.length===1?' single':'');
  body.innerHTML=lbImages.map(image=>'<figure class="lb-figure"><div class="lb-panel"><img src="'+img(image.src)+'" alt=""></div><figcaption>'+esc(image.caption||'')+'</figcaption></figure>').join('');
  document.getElementById('lbCaption').textContent=lbTitle;
  applyZoom();
}
function lbCompareState(){
  if(!current)return null;
  if(current.compilation){
    const segments=segList(current);
    const segment=segments.find(item=>String(Number(item.start_seconds))===focusedSegment)||segments[0];
    if(!segment)return null;
    const frames=(segment.frames&&segment.frames.length)?segment.frames:(current.frames||[]);
    const candidate=currentSegmentEffectiveMatch(segment);
    const basePreviews=previewList(candidate);
    const previews=basePreviews.length?basePreviews:(candidate?.sprite?.evidence_paths||[]);
    return {mode:'segment',segments,segment,segmentIndex:segments.indexOf(segment),frames,candidate,previews,
      fi:frames.length?Math.max(0,Math.min(frameIndex,frames.length-1)):0,
      pi:previews.length?Math.max(0,Math.min(previewIndex,previews.length-1)):0};
  }
  const frames=current.frames||[];
  const candidates=current.candidates||[];
  const candidate=selectedCandidate();
  const basePreviews=previewList(candidate);
  const previews=basePreviews.length?basePreviews:(candidate?.sprite?.evidence_paths||[]);
  return {mode:'task',candidates,candidate,frames,previews,
    fi:frames.length?Math.max(0,Math.min(frameIndex,frames.length-1)):0,
    pi:previews.length?Math.max(0,Math.min(previewIndex,previews.length-1)):0};
}
function lbStripHtml(paths,active,key){
  if(!paths.length)return '';
  return '<div class="lb-strip">'+paths.map((path,index)=>'<img src="'+img(path)+'" data-'+key+'="'+index+'" class="'+(index===active?'active':'')+'" loading="lazy" alt="thumb">').join('')+'</div>';
}
function renderCompareLightbox(){
  const state=lbCompareState();
  if(!state){closeLightbox();return;}
  const body=document.getElementById('lbBody');
  body.className='lb-body compare';
  const framePath=state.frames[state.fi]||null;
  const previewPath=state.previews[state.pi]||null;
  const candTitle=state.candidate?.title||'无候选';
  const segText=state.mode==='segment'?' · '+fmtTime(state.segment.start_seconds)+'s 分段':'';
  const leftFig=framePath
    ? '<figure class="lb-figure"><div class="lb-panel"><img src="'+img(framePath)+'" alt="target frame"></div><figcaption>目标帧 '+(state.fi+1)+'/'+state.frames.length+segText+'</figcaption>'+lbStripHtml(state.frames,state.fi,'lb-frame')+'</figure>'
    : '<figure class="lb-figure"><div class="lb-panel lb-empty">当前任务无目标帧</div></figure>';
  const rightFig=previewPath
    ? '<figure class="lb-figure"><div class="lb-panel"><img src="'+img(previewPath)+'" alt="candidate preview"></div><figcaption>候选图 '+(state.pi+1)+'/'+state.previews.length+'：'+esc(candTitle)+'</figcaption>'+lbStripHtml(state.previews,state.pi,'lb-preview')+'</figure>'
    : '<figure class="lb-figure"><div class="lb-panel lb-empty">'+esc(candTitle)+' 暂无预览图</div></figure>';
  body.innerHTML=leftFig+rightFig;
  const caption=document.getElementById('lbCaption');
  const chips=document.getElementById('lbChips');
  if(state.mode==='segment'){
    caption.textContent=current.task_id+' · 分段 '+(state.segmentIndex+1)+'/'+state.segments.length+' · '+fmtTime(state.segment.start_seconds)+'s · '+candTitle;
    if(chips)chips.innerHTML=state.segments.map((segment,index)=>{
      const key=String(Number(segment.start_seconds));
      const saved=current.segmentLabels?.[key];
      const status=saved?.label==='correct'?'ok':saved?.label==='wrong'?'bad':saved?.label==='unsure'?'review':'';
      const icon=saved?.label==='correct'?' ✓':saved?.label==='wrong'?' ✗':saved?.label==='unsure'?' ?':'';
      return '<button class="lb-chip '+(status?status+' ':'')+(index===state.segmentIndex?'active':'')+'" data-lb-seg="'+index+'" title="'+esc(fmtTime(segment.start_seconds)+'s–'+fmtTime(segment.end_seconds)+'s（'+(segment.match?.title||'无候选')+'）')+'">分段 '+(index+1)+icon+'</button>';
    }).join('');
  }else{
    const candIndex=state.candidates.findIndex(item=>item.scene_id===state.candidate?.scene_id);
    caption.textContent=current.task_id+' · 候选 '+(candIndex>=0?candIndex+1:'-')+'/'+state.candidates.length+'：'+candTitle;
    if(chips)chips.innerHTML=state.candidates.map((item,index)=>'<button class="lb-chip'+(item.scene_id===state.candidate?.scene_id?' active':'')+'" data-lb-cand="'+index+'" title="'+esc(item.title||'')+'">#'+(index+1)+'</button>').join('');
  }
  applyZoom();
}
function openCompareViewer(){
  if(!current)return;
  lbCompare={mode:current.compilation?'segment':'task'};
  zoom=1;
  renderCompareLightbox();
  const box=document.getElementById('lightbox');box.hidden=false;
  document.body.classList.add('lb-open');
}
function lbStepFrame(step){
  const state=lbCompareState();if(!state||!state.frames.length)return;
  frameIndex=(state.fi+step+state.frames.length)%state.frames.length;
  renderCompareLightbox();
}
function lbStepPreview(step){
  const state=lbCompareState();if(!state||!state.previews.length)return;
  previewIndex=(state.pi+step+state.previews.length)%state.previews.length;
  renderCompareLightbox();
}
function lbStepCandidate(step){
  if(!current)return;
  if(current.compilation){
    const segments=segList(current);if(!segments.length)return;
    let index=segments.findIndex(item=>String(Number(item.start_seconds))===focusedSegment);
    if(index<0)index=0;
    const next=segments[(index+step+segments.length)%segments.length];
    focusedSegment=String(Number(next.start_seconds));
    frameIndex=0;previewIndex=0;
    renderCompareLightbox();
    return;
  }
  const candidates=current.candidates||[];if(!candidates.length)return;
  let index=candidates.findIndex(item=>item.scene_id===selectedScene);
  if(index<0)index=0;
  const next=candidates[(index+step+candidates.length)%candidates.length];
  selectedScene=next.scene_id;previewIndex=0;
  renderCompareLightbox();
}
function lbSelectCandidate(index){
  const candidate=(current?.candidates||[])[index];if(!candidate)return;
  selectedScene=candidate.scene_id;previewIndex=0;
  renderCompareLightbox();
}
function lbSelectSegment(index){
  const segment=segList(current)[index];if(!segment)return;
  focusedSegment=String(Number(segment.start_seconds));frameIndex=0;previewIndex=0;
  renderCompareLightbox();
}
function applyZoom(){
  const label=document.getElementById('lbZoomLabel');if(label)label.textContent=Math.round(zoom*100)+'%';
  for(const image of document.querySelectorAll('#lbBody .lb-panel img'))image.style.width=(zoom*100)+'%';
}
function zoomBy(factor){zoom=Math.min(4,Math.max(1,zoom*factor));applyZoom();}
function closeLightbox(){
  const wasCompare=Boolean(lbCompare);
  lbCompare=null;
  const box=document.getElementById('lightbox');if(box)box.hidden=true;
  document.body.classList.remove('lb-open');
  const chips=document.getElementById('lbChips');if(chips)chips.innerHTML='';
  const body=document.getElementById('lbBody');if(body)body.className='lb-body';
  zoom=1;
  if(wasCompare&&current){
    if(current.compilation)refreshCompilationViews();
    else updateSelected(false);
  }
}
function openHelp(){document.getElementById('help').hidden=false;}
function closeHelp(){document.getElementById('help').hidden=true;}

function handleDetailClick(event){
  const target=event.target.closest('img.zoomable');if(!target)return;
  if(target.dataset.role==='target-set'){frameIndex=Number(target.dataset.index)||0;updateSelected(false);focusBigCompare(true);return;}
  if(target.dataset.role==='preview-set'){previewIndex=Number(target.dataset.index)||0;updateSelected(false);focusBigCompare(true);return;}
  const src=target.dataset.src;if(!src)return;
  const caption=target.dataset.caption||'';
  if(target.dataset.compareSrc){
    const row=target.closest('tr[data-segment]');
    if(row&&current?.compilation&&row.dataset.segment!==focusedSegment)focusSegment(row.dataset.segment);
    openCompareViewer();
    return;
  }
  if(target.dataset.role==='candidate'){
    const frame=current?.frames?.[0];
    if(frame)openLightbox([{src:frame,caption:'目标帧'},{src,caption}],current?.task_id);
    else openLightbox([{src,caption}],current?.task_id);
    return;
  }
  if(target.dataset.role==='target'){
    let candidatePath=null,candidateCaption='候选';
    if(current?.compilation){
      const segment=segList(current).find(item=>String(Number(item.start_seconds))===focusedSegment);
      candidatePath=segment?.match?.previews?.[0]||null;
      candidateCaption='候选：'+(segment?.match?.title||'');
    }else{
      const candidate=(current?.candidates||[]).find(item=>item.scene_id===selectedScene)||current?.best;
      candidatePath=candidate?.previews?.[0]||null;
      candidateCaption='候选：'+(candidate?.title||'');
    }
    if(candidatePath)openLightbox([{src,caption},{src:candidatePath,caption:candidateCaption}],current?.task_id);
    else openLightbox([{src,caption}],current?.task_id);
  }
}

function bindDetailEvents(withLabels){
  const notes=document.getElementById('notes');
  if(notes)notes.oninput=()=>{dirty=true;document.getElementById('saveStatus').textContent='未保存';};
  for(const chip of document.querySelectorAll('.note-chip[data-note-insert]')){
    chip.onclick=()=>{
      if(!notes)return;
      const snippet=chip.dataset.noteInsert||'';
      const cur=notes.value.trim();
      notes.value=cur?(cur+'；'+snippet):snippet;
      dirty=true;
      const st=document.getElementById('saveStatus');if(st)st.textContent='未保存';
      notes.focus();
    };
  }
  const save=document.getElementById('saveNotes');
  if(save)save.onclick=()=>postLabel('notes');
  const rerun=document.getElementById('rerunTask');
  if(rerun)rerun.onclick=()=>rerunTask();
  const playSource=document.getElementById('playSourceBtn');
  if(playSource)playSource.onclick=async()=>{
    playSource.disabled=true;
    try{
      const resp=await fetch('/api/play-source',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({task_id:current.task_id,file_id:playSource.dataset.fileId||''})});
      const res=await resp.json().catch(()=>({}));
      if(resp.ok&&res.ok)showToast('已调用 PotPlayer 打开云盘原片核验','ok');
      else showToast('PotPlayer 启动失败：'+(res?.error||('HTTP '+resp.status)),'bad');
    }catch(err){showToast('PotPlayer 请求异常：'+(err?.message||err),'bad');}
    finally{playSource.disabled=false;}
  };
  const moreBtn=document.getElementById('moreActionsBtn');
  const moreMenu=document.getElementById('moreActionsMenu');
  if(moreBtn&&moreMenu){
    moreBtn.onclick=ev=>{ev.stopPropagation();moreMenu.hidden=!moreMenu.hidden;};
  }
  const ignore=document.getElementById('ignoreTask');
  if(ignore){
    if(current?.ignored){
      ignore.onclick=()=>setIgnored(false);
    }else{
      let holdTimer=null;
      const cancel=()=>{if(holdTimer){clearTimeout(holdTimer);holdTimer=null;}ignore.classList.remove('holding');};
      ignore.onclick=()=>showToast('忽略需要长按 1.5 秒（防止误触）');
      ignore.addEventListener('pointerdown',()=>{
        if(holdTimer)return;
        ignore.classList.add('holding');
        holdTimer=setTimeout(()=>{holdTimer=null;ignore.classList.remove('holding');setIgnored(true);},1500);
      });
      ignore.addEventListener('pointerup',cancel);
      ignore.addEventListener('pointerleave',cancel);
      ignore.addEventListener('pointercancel',cancel);
    }
  }
  bindDecisionButtons(withLabels);
  bindPairNav();
  for(const input of document.querySelectorAll('input[name=cand]')){
    input.onchange=()=>{selectedScene=input.value;updateSelected(true);};
  }
  for(const row of document.querySelectorAll('tr[data-cand-row]')){
    row.onclick=event=>{
      if(event.target.closest('input,a,details,summary'))return;
      selectedScene=row.dataset.candRow;updateSelected(true);
    };
  }
  for(const card of document.querySelectorAll('[data-cand-card]')){
    card.onclick=event=>{
      if(event.target.closest('button,a,img'))return;
      selectedScene=card.dataset.candCard;updateSelected(true);
    };
  }
  for(const btn of document.querySelectorAll('.btn-select-cand')){
    btn.onclick=event=>{
      event.stopPropagation();
      selectedScene=btn.dataset.scene;updateSelected(true);
    };
  }
  for(const btn of document.querySelectorAll('.btn-card-action')){
    btn.onclick=event=>{
      event.stopPropagation();
      selectedScene=btn.dataset.scene;
      const action=btn.dataset.action;
      updateSelected(false);
      postLabel(action);
    };
  }
  for(const imgEl of document.querySelectorAll('[data-role=cand-gallery-img]')){
    imgEl.onclick=event=>{
      event.stopPropagation();
      selectedScene=imgEl.dataset.scene;
      previewIndex=Number(imgEl.dataset.pindex);
      updateSelected(true);
    };
  }
  bindSegmentTableEvents();
}

function bindSegmentTableEvents(){
  for(const button of document.querySelectorAll('button[data-seg-compare]')){
    button.onclick=()=>{
      const start=button.dataset.segCompare;
      if(current?.compilation&&start!==focusedSegment)focusSegment(start);
      openCompareViewer();
    };
  }
  for(const input of document.querySelectorAll('.seg-notes')){
    input.oninput=()=>{segmentDrafts[input.dataset.start]=input.value;};
  }
  for(const button of document.querySelectorAll('button[data-seg-label]')){
    button.onclick=()=>saveSegment(button.dataset.start,button.dataset.segLabel);
  }
  for(const row of document.querySelectorAll('tr[data-segment]')){
    row.onclick=event=>{
      if(event.target.closest('button,input,textarea,select,a'))return;
      focusSegment(row.dataset.segment);
    };
  }
}

async function saveSegment(start,label){
  const input=document.querySelector('.seg-notes[data-start="'+start+'"]');
  const overall=document.getElementById('notes');
  if(overall&&overall.value!==(current.savedNotes||'')){current.savedNotes=overall.value;dirty=true;}
  const response=await fetch('/api/segment-label',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({task_id:current.task_id,start_seconds:Number(start),label,notes:input?.value??segmentDrafts[String(Number(start))]??''})});
  const result=await response.json();
  if(!result.ok){showToast('保存失败：'+(result.error||'unknown'));return;}
  const key=String(Number(start));
  delete segmentDrafts[key];
  current.segmentLabels[key]={label:result.label,notes:result.notes,pending_label:Boolean(result.pending_label)};
  if(result.pending_label)delete current.userSegments[key];
  else current.userSegments[key]=result.label;
  if(result.results_updated)await syncResults();
  const segments=segList(current);
  const index=segments.findIndex(segment=>String(Number(segment.start_seconds))===key);
  const next=segments[index+1]||null;
  if(next){focusedSegment=String(Number(next.start_seconds));frameIndex=0;previewIndex=0;}
  renderList();
  refreshCompilationViews();
  focusBigCompare(true);
  showToast('已保存：'+Number(start)+'s '+(LABEL_TEXT[label]||label));
}

async function saveSegmentDrafts(){
  if(!current?.compilation)return true;
  for(const [start,notes] of Object.entries(segmentDrafts)){
    const response=await fetch('/api/segment-label',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({task_id:current.task_id,start_seconds:Number(start),label:'notes',notes})});
    const result=await response.json();
    if(!result.ok){showToast('分段备注保存失败：'+(result.error||'unknown'));return false;}
    const key=String(Number(start));
    current.segmentLabels[key]={label:result.label,notes:result.notes,pending_label:Boolean(result.pending_label)};
    if(result.pending_label)delete current.userSegments[key];
    else current.userSegments[key]=result.label;
    delete segmentDrafts[key];
  }
  return true;
}

function cycleFocus(step){
  if(current?.compilation){
    const segments=segList(current);if(!segments.length)return;
    let index=segments.findIndex(segment=>String(Number(segment.start_seconds))===focusedSegment);
    index=(index+step+segments.length)%segments.length;
    focusSegment(segments[index].start_seconds);
  }else{
    const candidates=current?.candidates||[];if(!candidates.length)return;
    let index=candidates.findIndex(candidate=>candidate.scene_id===selectedScene);
    index=(index+step+candidates.length)%candidates.length;
    selectedScene=candidates[index].scene_id;
    updateSelected(true);
  }
}
function openCurrentCompare(){
  if(!current)return;
  openCompareViewer();
}
function applyScore(key){
  if(!current)return;
  if(current.compilation){
    const map={1:'correct',2:'wrong',3:'unsure'};
    const label=map[key];if(!label)return;
    const segments=segList(current);
    const segment=segments.find(item=>String(Number(item.start_seconds))===focusedSegment)||segments[0];
    if(segment)saveSegment(segment.start_seconds,label);
    return;
  }
  postLabel({1:'correct',2:'wrong',3:'unsure'}[key]);
}

function handleKey(event){
  const tag=event.target?.tagName;
  const typing=tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT'||event.target?.isContentEditable;
  if(event.key==='Escape'){
    const m=document.getElementById('moreActionsMenu');
    if(m&&!m.hidden){m.hidden=true;return;}
    if(!document.getElementById('lightbox').hidden)closeLightbox();
    else if(!document.getElementById('help').hidden)closeHelp();
    return;
  }
  if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){
    event.preventDefault();if(current)postLabel('notes');return;
  }
  // Never turn browser shortcuts (Ctrl+C/V/R/W/P/J/K/U...) into labels or
  // task navigation. Ctrl+S is the only intentional combination above.
  if(event.ctrlKey||event.metaKey||event.altKey)return;
  if(typing)return;
  if(!document.getElementById('lightbox').hidden){
    if(lbCompare){
      const lbKey=event.key.toLowerCase();
      if(lbKey==='+'||lbKey==='='){event.preventDefault();zoomBy(1.25);}
      else if(lbKey==='-'){event.preventDefault();zoomBy(0.8);}
      else if(lbKey==='0'){event.preventDefault();zoom=1;applyZoom();}
      else if(lbKey==='arrowleft'){event.preventDefault();lbStepFrame(-1);}
      else if(lbKey==='arrowright'){event.preventDefault();lbStepFrame(1);}
      else if(lbKey===','){event.preventDefault();lbStepPreview(-1);}
      else if(lbKey==='.'){event.preventDefault();lbStepPreview(1);}
      else if(lbKey==='['){event.preventDefault();lbStepCandidate(-1);}
      else if(lbKey===']'){event.preventDefault();lbStepCandidate(1);}
      return;
    }
    if(event.key==='+'||event.key==='='){event.preventDefault();zoomBy(1.25);}
    else if(event.key==='-'){event.preventDefault();zoomBy(0.8);}
    else if(event.key==='0'){event.preventDefault();zoom=1;applyZoom();}
    return;
  }
  if(!document.getElementById('help').hidden){if(event.key==='?'){closeHelp();event.preventDefault();}return;}
  const key=event.key.toLowerCase();
  if(key==='?'){openHelp();event.preventDefault();return;}
  if(key==='j'){nextTask(1);event.preventDefault();return;}
  if(key==='k'){nextTask(-1);event.preventDefault();return;}
  if(key==='u'){nextUnreviewed();event.preventDefault();return;}
  if(key==='w'){if(current){if(current.compilation)applyScore('2');else postLabel('wrong');}event.preventDefault();return;}
  if(key==='s'){if(current)postLabel('notes');event.preventDefault();return;}
  if(key==='r'){if(current)rerunTask();event.preventDefault();return;}
  if(key==='e'){openCurrentCompare();event.preventDefault();return;}
  if(event.key==='/'){const sb=document.getElementById('search');if(sb){event.preventDefault();sb.focus();return;}}
  if(key==='arrowleft'||key==='arrowright'){
    if(current?.compilation)cycleFocus(key==='arrowright'?1:-1);
    else stepFrame(key==='arrowright'?1:-1);
    event.preventDefault();return;
  }
  if(key===','||key==='.'){stepPreview(key==='.'?1:-1);event.preventDefault();return;}
  if(key==='['||key===']'){cycleFocus(key===']'?1:-1);event.preventDefault();return;}
  if(['1','2','3'].includes(key)){applyScore(key);event.preventDefault();}
}

async function load(){
  try{
    await loadBatchState();
    await loadRunState();
    setRunButtons();
    const [results,labels]=await Promise.all([
      fetch('/api/results').then(response=>response.json()),
      fetch('/api/labels').then(response=>response.json()).catch(()=>({labels:{}})),
    ]);
    data=results;
    syncRunSegmentsFromResults();
    for(const task of data.tasks){
      const saved=labels.labels?.[task.task_id];
      task.userLabel=(saved?.pending_label||saved?.label==='unreviewed')?null:(saved?.label||null);task.userNotes=saved?.notes||'';
      task.segmentLabels=saved?.segments||{};
      task.userSegments={};
      for(const [start,value] of Object.entries(saved?.segments||{}))if(!value?.pending_label)task.userSegments[start]=value?.label||null;
    }
    renderList();
    let urlTask=null;
    try{if(typeof location!=='undefined')urlTask=new URLSearchParams(location.search).get('task');}catch{}
    let last=null;try{last=localStorage.getItem('mike-workbench-last-task');}catch{}
    const initial=(urlTask&&data.tasks.find(task=>task.task_id===urlTask))?urlTask:((last&&data.tasks.find(task=>task.task_id===last))?last:data.tasks[0]?.task_id);
    if(initial)await show(initial);
  }catch(error){
    document.getElementById('detail').innerHTML='<p>加载失败：'+esc(error?.message||error)+'</p>';
  }
}

const searchEl=document.getElementById('search');
const searchClearEl=document.getElementById('searchClear');
if(searchEl){
  searchEl.oninput=()=>{if(searchClearEl)searchClearEl.hidden=!searchEl.value;renderList();};
}
if(searchClearEl){
  searchClearEl.onclick=()=>{if(searchEl){searchEl.value='';searchClearEl.hidden=true;renderList();searchEl.focus();}};
}
document.getElementById('onlyUnreviewed').onchange=renderList;
document.getElementById('stageFilter').onchange=renderList;
const runAllButton=document.getElementById('runAll');
if(runAllButton)runAllButton.onclick=()=>{
  const fastMode=document.getElementById('runMode')?.value==='fast';
  const filteredOnly=Boolean(document.getElementById('runFilteredOnly')?.checked);
  const payload={stages:'scan,ingest,frames,match,image_search,leads,segments',
    image_limit:Number(document.getElementById('imageLimit')?.value ?? 20),
    image_concurrency:Number(document.getElementById('imageConcurrency')?.value ?? 20),
    adaptive:document.getElementById('adaptiveEnabled')?.checked!==false,
    leads_concurrency:Number(document.getElementById('leadsConcurrency')?.value ?? 2),
    fast:fastMode};
  if(filteredOnly&&filteredTasks.length){
    payload.tasks=filteredTasks.map(t=>t.task_id).join(',');
  }
  return postRun('/api/run',payload);
};
const runPauseButton=document.getElementById('runPause');
if(runPauseButton)runPauseButton.onclick=()=>postRun('/api/pause',{});
const runResumeButton=document.getElementById('runResume');
if(runResumeButton)runResumeButton.onclick=()=>postRun('/api/resume',{});
const runLogButton=document.getElementById('runLog');
if(runLogButton)runLogButton.onclick=()=>{window.open('/api/run-log','_blank','noopener');};
const approvalButton=document.getElementById('approvalDraft');
if(approvalButton)approvalButton.onclick=async()=>{
  const res=await postRun('/api/approval-draft',{});
  if(res?.ok&&typeof window!=='undefined'&&window.PikPakUI?.openModal){
    const s=res.summary||{};
    const rows=Array.isArray(s.rows)?s.rows:[];
    const rowHtml=rows.slice(0,80).map(r=>'<div class="v7-modal-item"><span><b>'+esc(r.task_id)+'</b> · '+esc(r.label||'-')+'</span><span class="badge '+(r.status==='pending'?'ok':'review')+'">'+esc(r.status)+(r.reason?' ('+esc(r.reason)+')':'')+'</span></div>').join('')||'<div class="muted">暂无可处理标签记录</div>';
    window.PikPakUI.openModal({
      title:'审批草稿汇总（0 云盘写入）',
      width:680,
      html:'<div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:10px"><span>已标标签: <b>'+Number(s.labels||0)+'</b></span><span>正确(correct): <b>'+Number(s.correct||0)+'</b></span><span style="color:var(--ok)">待归档(pending): <b>'+Number(s.pending||0)+'</b></span><span style="color:var(--warn)">拦截: <b>'+Number(s.rejected||0)+'</b></span><span>已跳过: <b>'+Number(s.skipped||0)+'</b></span></div><div class="v7-modal-list">'+rowHtml+'</div><div class="muted" style="margin-top:10px">复核批准后可执行：<code>node scripts/research-archive-review.mjs --execute</code></div>',
      footerHtml:'<button type="button" class="v7-btn" id="v7CopyArchCmd">📋 复制归档命令</button><button type="button" class="v7-btn primary" data-v7-close>完成</button>',
      onMount:({el})=>{
        el.querySelector('#v7CopyArchCmd')?.addEventListener('click',()=>{
          try{navigator.clipboard.writeText('node scripts/research-archive-review.mjs --execute');showToast('已复制归档执行命令','ok');}catch{showToast('复制失败，请手动复制','warn');}
        });
      },
    });
  }
};
const mineRerunsButton=document.getElementById('mineReruns');
if(mineRerunsButton){
  mineRerunsButton.onclick=async()=>{
    mineRerunsButton.disabled=true;mineRerunsButton.textContent='正在挖掘…';
    try{
      const res=await fetch('/api/mine-reruns').then(r=>r.json());
      if(res.ok){
        const opps=Array.isArray(res.opportunities)?res.opportunities:[];
        showToast('🔍 挖掘完成：发现 '+res.total_opportunities+' 个高潜力可重跑任务！','ok');
        if(res.total_opportunities>0){
          if(typeof window!=='undefined'&&window.PikPakUI?.openModal){
            const listHtml=opps.slice(0,40).map((o,i)=>'<label class="v7-modal-item" style="cursor:pointer;align-items:center"><span style="display:flex;align-items:center;gap:8px"><input type="checkbox" class="v7-mine-chk" value="'+esc(o.task_id)+'" '+(i<5?'checked':'')+'><b>'+esc(o.task_id)+'</b> <span class="muted">'+esc((o.reasons||o.signals||[o.reason||'突破机会']).join?.(' · ')||o.reason||'')+'</span></span><span class="badge stage">'+(o.priority!=null?'P'+esc(o.priority):'推荐')+'</span></label>').join('');
            const m=window.PikPakUI.openModal({
              title:'高潜力重跑机会（共 '+res.total_opportunities+' 项）',
              width:680,
              html:'<p style="margin:0 0 8px">勾选希望立即定向重跑的任务（默认选中前 5 项）：</p><div class="v7-modal-list">'+listHtml+'</div>',
              footerHtml:'<button type="button" class="v7-btn" data-v7-close>取消</button><button type="button" class="v7-btn primary" id="v7RunMinedBtn">🚀 重跑所选任务</button>',
              onMount:({el,close})=>{
                el.querySelector('#v7RunMinedBtn')?.addEventListener('click',async()=>{
                  const picked=[...el.querySelectorAll('.v7-mine-chk:checked')].map(c=>c.value);
                  if(!picked.length){showToast('请至少勾选 1 个任务','warn');return;}
                  close();
                  await postRun('/api/run',{stages:'frames,match,image_search,leads,segments',tasks:picked.join(','),force:true,fresh:true});
                });
              },
            });
          } else {
            const tasks=opps.slice(0,10).map(o=>o.task_id).join(', ');
            if(confirm('挖掘到 '+res.total_opportunities+' 个具备突破机会的任务！\\nTop 优先级: '+tasks+'\\n\\n是否立即启动对前 5 个任务的一键重跑？')){
              const top5=opps.slice(0,5).map(o=>o.task_id);
              await postRun('/api/run',{stages:'frames,match,image_search,leads,segments',tasks:top5.join(','),force:true,fresh:true});
            }
          }
        }
      }else{showToast('挖掘请求失败','bad');}
    }catch(e){showToast('挖掘异常: '+(e?.message||e),'bad');}
    finally{mineRerunsButton.disabled=false;mineRerunsButton.textContent='🔍 挖掘重跑机会';}
  };
}
const autoNextBox=document.getElementById('autoNext');
try{autoNextBox.checked=localStorage.getItem('mike-workbench-auto-next')!=='0';}catch{}
autoNextBox.onchange=()=>{try{localStorage.setItem('mike-workbench-auto-next',autoNextBox.checked?'1':'0');}catch{}};
document.getElementById('prevTask').onclick=()=>nextTask(-1);
document.getElementById('nextTask').onclick=()=>nextTask(1);
document.getElementById('nextUnreviewed').onclick=nextUnreviewed;
document.getElementById('helpButton').onclick=openHelp;
document.getElementById('helpClose').onclick=closeHelp;
document.getElementById('help').onclick=event=>{if(event.target.id==='help')closeHelp();};
document.getElementById('lightbox').onclick=event=>{if(event.target.id==='lightbox')closeLightbox();};
document.getElementById('lbClose').onclick=closeLightbox;
document.getElementById('lbFit').onclick=()=>{zoom=1;applyZoom();};
document.getElementById('lbZoomIn').onclick=()=>zoomBy(1.25);
document.getElementById('lbZoomOut').onclick=()=>zoomBy(0.8);
document.getElementById('lbChips').addEventListener('click',event=>{
  if(!lbCompare)return;
  const chip=event.target.closest('[data-lb-cand],[data-lb-seg]');
  if(!chip)return;
  if(chip.dataset.lbCand!=null)lbSelectCandidate(Number(chip.dataset.lbCand));
  if(chip.dataset.lbSeg!=null)lbSelectSegment(Number(chip.dataset.lbSeg));
});
document.getElementById('lbBody').addEventListener('click',event=>{
  if(!lbCompare)return;
  const thumb=event.target.closest('.lb-strip img');
  if(!thumb)return;
  if(thumb.dataset.lbFrame!=null){frameIndex=Number(thumb.dataset.lbFrame);renderCompareLightbox();return;}
  if(thumb.dataset.lbPreview!=null){previewIndex=Number(thumb.dataset.lbPreview);renderCompareLightbox();}
});
document.getElementById('lbBody').addEventListener('wheel',event=>{event.preventDefault();zoomBy(event.deltaY<0?1.25:0.8);},{passive:false});
document.getElementById('lbBody').addEventListener('pointerdown',event=>{
  const panel=event.target.closest('.lb-panel');if(!panel)return;
  dragging={panel,startX:event.clientX,startY:event.clientY,left:panel.scrollLeft,top:panel.scrollTop};
  try{panel.setPointerCapture(event.pointerId);}catch{}
});
document.getElementById('lbBody').addEventListener('pointermove',event=>{
  if(!dragging)return;
  dragging.panel.scrollLeft=dragging.left-(event.clientX-dragging.startX);
  dragging.panel.scrollTop=dragging.top-(event.clientY-dragging.startY);
});
document.getElementById('lbBody').addEventListener('pointerup',()=>{dragging=null;});
document.getElementById('lbBody').addEventListener('pointercancel',()=>{dragging=null;});
document.getElementById('detail').addEventListener('click',handleDetailClick);
document.addEventListener('keydown',handleKey);
if(typeof window!=='undefined'){window.addEventListener('beforeunload',event=>{if(dirty||Object.keys(segmentDrafts).length){event.preventDefault();event.returnValue='备注未保存';}});}

document.addEventListener('click', async e => {
  const nav = e.target.closest('.seg-nav-btn');
  if (nav && nav.dataset.segNav) {
    cycleFocus(Number(nav.dataset.segNav));
    return;
  }
  const pill = e.target.closest('.seg-pill');
  if (pill && pill.dataset.segKey) {
    focusSegment(pill.dataset.segKey);
    return;
  }
  const qb = e.target.closest('.btn-quick-seg');
  if (qb && qb.dataset.start && qb.dataset.label) {
    saveSegment(qb.dataset.start, qb.dataset.label);
    return;
  }
  const btn = e.target.closest('.btn-restore-current, .restore-btn');
  if (btn) {
    const taskId = btn.dataset.task || current?.task_id;
    const sceneId = btn.dataset.scene || null;
    const segStart = btn.dataset.start || null;
    if (!taskId) return;
    btn.disabled = true;
    const originalText = btn.textContent;
    btn.textContent = '恢复中…';
    try {
      const res = await fetch('/api/restore-candidate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task_id: taskId, scene_id: sceneId, segment_start: segStart })
      }).then(r => r.json());
      if (res?.ok) {
        showToast('候选已成功恢复为待判定状态！', 'ok');
        await syncResults();
        await show(taskId);
      } else {
        showToast('恢复失败: ' + (res?.error || '未知错误'), 'bad');
        btn.disabled = false;
        btn.textContent = originalText;
      }
    } catch (err) {
      showToast('网络错误: ' + String(err), 'bad');
      btn.disabled = false;
      btn.textContent = originalText;
    }
  }
  const menu = document.getElementById('moreActionsMenu');
  if (menu && !menu.hidden && !e.target.closest('.v8-menu-wrap')) {
    menu.hidden = true;
  }
});

if (typeof window !== 'undefined' && window.PikPakUI) {
  window.PikPakUI.initTheme(['#themeBtn'], ['mike-workbench-theme']);
  window.PikPakUI.mountServiceLinks({ currentPort: 8790 });
}

load().finally(()=>{lastBatchStamp=batchState?.updated_at_utc||null;pollBatch();pollRun();});
</script></main></body></html>`;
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
    if (handleUiPrefsRequest(root, request, response, url.pathname)) return;
    if (request.method === 'GET' && serveSharedAsset(root, url.pathname, response)) return;
    if (request.method === 'GET' && url.pathname === '/api/results') {
      try { json(response, 200, readResults(resultsFile, root, labelsDir)); } catch (error) { json(response, 500, { error: String(error?.message || error) }); }
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/batch-state') {
      if (!batchStateFile) return json(response, 200, { enabled: false });
      const file = path.resolve(root, batchStateFile);
      const relative = path.relative(root, file);
      if (relative.startsWith('..') || path.isAbsolute(relative) || !relative.endsWith('.json')) {
        return json(response, 403, { error: 'batch state outside project' });
      }
      const value = readJson(file, null);
      if (!value) return json(response, 200, {
        enabled: true, missing: true, status: 'starting', progress: 0,
        counts: { total: 0, queued: 0, running: 0, done: 0, auto_accept: 0,
          needs_review: 0, abstain: 0, blocked_no_frames: 0, blocked_no_candidates: 0, error: 0 },
        tasks: [],
      });
      if (value.status === 'running' || value.status === 'starting') {
        const lockPath = path.join(path.dirname(file), '.batch.lock');
        const lock = readJson(lockPath, null);
        const batchAlive = Boolean(lock?.pid && processAlive(Number(lock.pid)));
        const c = value.counts || {};
        const total = Number(c.total || 0);
        const done = Number(c.done || 0);
        const queued = Number(c.queued || 0);
        const running = Number(c.running || 0);
        if (!batchAlive && total > 0 && done >= total && queued === 0 && running === 0) {
          value.status = Number(c.error || 0) > 0 ? 'partial' : 'complete';
          value.progress = 100;
          try { fs.writeFileSync(file, `${JSON.stringify(value, null, 1)}\n`); } catch {}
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
      } else if (!activeState && value) {
        const pointer = readJson(path.join(root, 'runs', '.workbench-last-rerun.json'), null);
        const rerunState = pointer?.run_state ? readJson(projectFile(root, pointer.run_state), null) : null;
        if (rerunState && (!value || String(rerunState.updated_at_utc || '') >= String(value.updated_at_utc || '') || pointer?.run_id === rerunState?.run_id)) {
          rerunState.batch_run_id = value.run_id || null;
          value = rerunState;
        }
      }
      if (value) {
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
          return json(response, 200, { ok: false, error: err?.code || String(err?.message || 'CLI_FAILED') });
        }
        const playUrl = raw?.play_url || raw?.file?.play_url;
        if (typeof playUrl !== 'string' || !/^https?:\/\//i.test(playUrl)) {
          return json(response, 200, { ok: false, error: 'PLAY_URL_MISSING' });
        }
        if (launchPlayer) {
          await launchPlayer(playUrl, potplayerExe);
        } else {
          const child = spawn(potplayerExe, [playUrl], { detached: true, stdio: 'ignore', windowsHide: true });
          child.unref();
        }
        return json(response, 200, { ok: true, launched: true, file_id: fileId });
      } catch (error) {
        return json(response, 400, { ok: false, error: String(error?.message || error) });
      }
    }
    if (request.method === 'GET' && url.pathname === '/api/services-status') {
      const services = await checkServicesStatus([8790, 8791, 8792]);
      return json(response, 200, { ok: true, services });
    }
    if (request.method === 'POST' && url.pathname === '/api/ensure-services') {
      if (!localWriteAllowed(request, server)) {
        return json(response, 403, { ok: false, error: 'local same-origin request required' });
      }
      try {
        const body = await readBody(request);
        const rawTargets = Array.isArray(body?.targets) ? body.targets : [8791, 8792];
        const services = await ensureWorkspaceServices({ root, targets: rawTargets });
        return json(response, 200, { ok: true, services });
      } catch (error) {
        return json(response, 400, { ok: false, error: String(error?.message || error) });
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/pause') {
      if (!enableRunControls) return json(response, 403, { ok: false, error: 'RUN_CONTROLS_DISABLED' });
      const value = runStatePath ? readJson(runStatePath, null) : null;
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
      const result = startRunner({ runId, stages: ['scan', 'ingest', 'frames', 'match', 'image_search', 'leads', 'segments'], resume: true });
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
      resolve(server);
    });
  });
}

export function mikeWorkbenchAddress(server) {
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}
