/**
 * Four-level cloud drive deduplication and hygiene engine (L1-L4) over drive-state.sqlite.
 *
 * Levels:
 * - L1: Exact SHA-1 + size duplicates, honoring Actress/_index/co-star-links.json whitelists.
 * - L2: Semantic / scene_id multi-version duplicates (resolution -> size -> canonical name).
 * - L3: My Twitter confirmed clips subsumed by Actress/ complete scenes.
 * - L4: Structure hygiene (empty folders, sample trailers, promo txt/url files, image-only non-protected dirs, root strays).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { upsertDedupGroup } from './drive-state.mjs';
import { createNameParser } from './name-parse.mjs';

export const TRASH_ISOLATION_FOLDERS = {
  L1: ['_trash', '去重隔离', 'L1-物理重复'],
  L2: ['_trash', '去重隔离', 'L2-低清旧版'],
  L3: ['_trash', '去重隔离', 'L3-已覆盖片段'],
  L4: ['_trash', '去重隔离', 'L4-结构整理'],
};

const PROTECTED_SEGMENTS = new Set([
  'illustrations',
  "⚪'s games",
  'hegre-art.com',
  'iphone',
  '种子',
]);

const KNOWN_MANAGED_ROOTS = new Set([
  'actress',
  'my twitter',
  'my pack',
  'pack from shared',
  '片库补全',
  '_trash',
]);

const VIDEO_EXT_RE = /\.(?:mp4|m4v|mkv|avi|mov|wmv|mpg|mpeg|ts|webm|flv)$/i;
const IMAGE_EXT_RE = /\.(?:jpg|jpeg|png|webp|gif|bmp|avif)$/i;
const JUNK_DOC_RE = /\.(?:txt|url|htm|html|nfo|torrent|mht|mhtml)$/i;
const SAMPLE_NAME_RE = /(?:^|[\s._\-\[\(])(?:sample|trailer|preview|teaser)(?:$|[\s._\-\]\)])/i;
const DUPLICATE_SUFFIX_RE = /(?:_\d+|\(\d+\)|\bcopy\b)(?=\.[^.]+$|$)/i;

function normalizeActorKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function stableGroupHash(prefix, key) {
  return `${prefix}:${crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 16)}`;
}

export function extractActressFolder(filePath) {
  const parts = String(filePath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length >= 3 && parts[0].toLowerCase() === 'actress') {
    const sub = parts[1];
    if (sub && sub !== '_index' && sub !== '_trash') return sub;
  }
  return null;
}

export function isProtectedPath(filePath) {
  const parts = String(filePath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length) return false;
  if (parts[0].toLowerCase() === '_trash') return true;
  for (const seg of parts) {
    if (PROTECTED_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  if (parts.length >= 2 && parts[0].toLowerCase() === 'actress' && parts[1] === '_index') {
    return true;
  }
  return false;
}

/**
 * Load co-star whitelist links from data/cloud-organize/co-star-links*.json.
 */
export function loadCoStarWhitelist(root) {
  const dir = path.join(root, 'data/cloud-organize');
  const canonical = path.join(dir, 'co-star-links.json');
  let chosen = fs.existsSync(canonical) ? canonical : null;
  if (!chosen && fs.existsSync(dir)) {
    const candidates = fs.readdirSync(dir)
      .filter(f => /^co-star-links(?:-[^.]+)?\.json$/i.test(f))
      .sort()
      .reverse();
    if (candidates.length) chosen = path.join(dir, candidates[0]);
  }
  const actorSets = [];
  const sceneIds = new Set();
  const fileIds = new Set();
  if (chosen && fs.existsSync(chosen)) {
    try {
      const payload = JSON.parse(fs.readFileSync(chosen, 'utf8'));
      for (const link of payload?.links || []) {
        const actors = (link?.actors || []).map(normalizeActorKey).filter(Boolean);
        if (actors.length >= 2) actorSets.push(new Set(actors));
        if (link?.scene_id) sceneIds.add(String(link.scene_id));
        if (link?.source_file_id) fileIds.add(String(link.source_file_id));
      }
    } catch { /* ignore malformed whitelist */ }
  }
  return { sourceFile: chosen, actorSets, sceneIds, fileIds };
}

function isCoStarWhitelistedPair(files, whitelist, linkedSceneIds = []) {
  const actorFolders = files.map(f => extractActressFolder(f.path));
  if (actorFolders.some(a => !a)) return false;
  // Same actor folder having multiple copies is NOT a co-star whitelist exemption.
  const distinctActors = new Set(actorFolders.map(normalizeActorKey));
  if (distinctActors.size < 2 || distinctActors.size < files.length) return false;

  if (files.some(f => whitelist?.fileIds?.has(f.file_id))) return true;
  if (linkedSceneIds.some(sid => whitelist?.sceneIds?.has(sid))) return true;

  for (const linkSet of whitelist?.actorSets || []) {
    let allInSet = true;
    for (const actor of distinctActors) {
      if (!linkSet.has(actor)) { allInSet = false; break; }
    }
    if (allInSet) return true;
  }
  return false;
}

export function scoreFilePriority(file) {
  const p = String(file.path || '').replace(/\\/g, '/');
  const low = p.toLowerCase();
  let score = 0;
  if (low.startsWith('actress/') && !low.startsWith('actress/_index/')) score += 1000;
  else if (low.startsWith('片库补全/')) score += 800;
  else if (low.startsWith('my twitter/') && !low.includes('已由完整片覆盖')) score += 600;
  else if (low.startsWith('my pack/') || low.startsWith('pack from shared/')) score += 300;
  else score += 100;

  const height = Number(file.height) || 0;
  score += Math.min(height, 4320) * 0.25;
  if (DUPLICATE_SUFFIX_RE.test(file.name || '')) score -= 60;
  // Slightly prefer shorter cleaner paths / canonical dashed names
  if (String(file.name || '').includes(' - ')) score += 20;
  return score;
}

function parentFolderPath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(0, idx) : '';
}

function serializeGroupMember(file) {
  return {
    file_id: file.file_id,
    parent_id: file.parent_id ?? null,
    name: file.name,
    path: file.path,
    size: Number(file.size) || 0,
    sha1: file.sha1 || null,
    height: Number(file.height) || 0,
    width: Number(file.width) || 0,
    duration: Number(file.duration) || 0,
    priority: scoreFilePriority(file),
  };
}

/**
 * L1: Exact SHA-1 + size duplicates.
 */
export function detectL1ExactDuplicates(driveDb, { whitelist = { actorSets: [], sceneIds: new Set(), fileIds: new Set() } } = {}) {
  const rows = driveDb.prepare(`
    SELECT f.*, sc.scene_id AS linked_scene_id
    FROM cloud_files f
    LEFT JOIN scene_cloud sc ON sc.file_id = f.file_id
    WHERE f.trashed = 0 AND f.kind = 'file'
      AND f.sha1 IS NOT NULL AND TRIM(f.sha1) != '' AND f.size > 0
      AND f.path NOT LIKE '_trash/%'
  `).all();

  const byHashSize = new Map();
  for (const r of rows) {
    const key = `${String(r.sha1).trim().toUpperCase()}:${Number(r.size)}`;
    let bucket = byHashSize.get(key);
    if (!bucket) {
      bucket = new Map();
      byHashSize.set(key, bucket);
    }
    const existing = bucket.get(r.file_id);
    if (!existing) {
      bucket.set(r.file_id, { row: r, sceneIds: r.linked_scene_id ? [r.linked_scene_id] : [] });
    } else if (r.linked_scene_id) {
      existing.sceneIds.push(r.linked_scene_id);
    }
  }

  const groups = [];
  for (const [keyHash, byFile] of byHashSize) {
    if (byFile.size < 2) continue;
    const members = [];
    const sceneIds = [];
    for (const entry of byFile.values()) {
      members.push(entry.row);
      sceneIds.push(...entry.sceneIds);
    }
    if (members.length < 2) continue;
    // Skip files inside protected zones completely
    if (members.every(m => isProtectedPath(m.path))) continue;

    members.sort((a, b) => scoreFilePriority(b) - scoreFilePriority(a)
      || String(a.path).localeCompare(String(b.path)));
    const keeper = members[0];
    const extras = members.slice(1).filter(m => !isProtectedPath(m.path));
    if (!extras.length) continue;

    const whitelisted = isCoStarWhitelistedPair(members, whitelist, sceneIds);
    let safety = 'plan_only';
    let subtype = 'cross_folder_duplicate';
    if (whitelisted) {
      safety = 'whitelisted';
      subtype = 'whitelisted_costar';
    } else {
      const sameFolderCount = new Set(members.map(m => parentFolderPath(m.path))).size;
      const distinctActressDirs = members.filter(m => extractActressFolder(m.path));
      if (sameFolderCount === 1) {
        safety = 'safe_auto';
        subtype = 'same_folder_duplicate';
      } else if (
        distinctActressDirs.length === members.length &&
        new Set(distinctActressDirs.map(m => normalizeActorKey(extractActressFolder(m.path)))).size === members.length
      ) {
        // Different Actress/<Actor>/ directories not yet in co-star-links -> manual review instead of auto-isolate
        safety = 'needs_review';
        subtype = 'unlinked_cross_actor_duplicate';
      } else if (scoreFilePriority(keeper) >= 1000 && extras.every(e => scoreFilePriority(e) < 600)) {
        // Canonical Actress/ copy clearly supersedes My Pack / Pack From Shared / root
        safety = 'safe_auto';
        subtype = 'staging_superseded_by_actress';
      }
    }

    const reclaimable = safety === 'whitelisted'
      ? 0
      : extras.reduce((sum, item) => sum + (Number(item.size) || 0), 0);

    groups.push({
      group_id: stableGroupHash('L1', keyHash),
      level: 'L1',
      subtype,
      safety,
      key_hash: keyHash,
      keep_file_id: keeper.file_id,
      status: safety === 'whitelisted' ? 'whitelisted' : 'open',
      reclaimable_bytes: reclaimable,
      keeper: serializeGroupMember(keeper),
      targets: safety === 'whitelisted' ? [] : extras.map(serializeGroupMember),
      members: members.map(serializeGroupMember),
      target_trash_folder: TRASH_ISOLATION_FOLDERS.L1.join('/'),
    });
  }
  return groups;
}

/**
 * L2: Same-scene / equivalent-scene resolution or semantic version duplicates.
 */
export function detectL2QualityDuplicates(driveDb, { explorerDb = null, whitelist = { actorSets: [], sceneIds: new Set(), fileIds: new Set() } } = {}) {
  const linkedRows = driveDb.prepare(`
    SELECT sc.scene_id, sc.tier, sc.score,
           f.file_id, f.parent_id, f.name, f.path, f.size, f.sha1, f.duration, f.width, f.height
    FROM scene_cloud sc
    JOIN cloud_files f ON f.file_id = sc.file_id
    WHERE f.trashed = 0 AND f.kind = 'file'
      AND f.path NOT LIKE '_trash/%'
      AND f.path NOT LIKE 'My Twitter/%'
  `).all();

  let eqMap = new Map();
  let parser = null;
  if (explorerDb) {
    try {
      const hasEq = explorerDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scene_equivalents'").get();
      if (hasEq) {
        for (const r of explorerDb.prepare('SELECT scene_id, group_id FROM scene_equivalents').all()) {
          eqMap.set(r.scene_id, r.group_id);
        }
      }
      const scenes = explorerDb.prepare('SELECT DISTINCT studio_name FROM scenes WHERE studio_name IS NOT NULL').all();
      parser = createNameParser({
        studios: scenes.map(s => ({ name: s.studio_name })),
      });
    } catch { /* explorer optional */ }
  }

  // Group linked files by canonical cluster key (scene_equivalents group or scene_id)
  const byCluster = new Map();
  for (const row of linkedRows) {
    if (isProtectedPath(row.path)) continue;
    const key = eqMap.get(row.scene_id) || row.scene_id;
    if (!byCluster.has(key)) byCluster.set(key, new Map());
    byCluster.get(key).set(row.file_id, row);
  }

  // Also check unlinked Actress/ & 片库补全/ files that parse to identical (studio + title + date)
  const unlinked = driveDb.prepare(`
    SELECT f.file_id, f.parent_id, f.name, f.path, f.size, f.sha1, f.duration, f.width, f.height
    FROM cloud_files f
    LEFT JOIN scene_cloud sc ON sc.file_id = f.file_id
    WHERE f.trashed = 0 AND f.kind = 'file' AND sc.file_id IS NULL
      AND (f.path LIKE 'Actress/%' OR f.path LIKE '片库补全/%')
      AND f.path NOT LIKE 'Actress/_index/%'
  `).all();
  if (unlinked.length) {
    const pHelper = parser || createNameParser({});
    for (const file of unlinked) {
      if (!VIDEO_EXT_RE.test(file.name || '') || isProtectedPath(file.path)) continue;
      const parsed = pHelper.parseName(file.name);
      if (parsed?.studio && parsed?.title && parsed.title.length >= 6) {
        const semKey = `sem:${parsed.studio.toLowerCase()}|${parsed.title.toLowerCase()}|${parsed.date || ''}`;
        if (!byCluster.has(semKey)) byCluster.set(semKey, new Map());
        byCluster.get(semKey).set(file.file_id, { ...file, scene_id: semKey });
      }
    }
  }

  const groups = [];
  for (const [clusterKey, fileMap] of byCluster) {
    const members = [...fileMap.values()];
    if (members.length < 2) continue;

    // If all members are exact-SHA clones in L1, let L1 handle them instead of double-counting
    const shaKeys = new Set(members.map(m => `${String(m.sha1 || '').toUpperCase()}:${m.size}`));
    if (shaKeys.size === 1 && members[0].sha1) continue;

    // Sort: resolution (height) -> size -> pathPriority
    members.sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0)
      || (Number(b.size) || 0) - (Number(a.size) || 0)
      || scoreFilePriority(b) - scoreFilePriority(a));

    const keeper = members[0];
    const sceneIds = [...new Set(members.map(m => m.scene_id).filter(Boolean))];
    // Exempt equal-resolution co-star copies across distinct Actress/<Actor>/ directories
    const allEqualHeight = members.every(m => (Number(m.height) || 0) === (Number(keeper.height) || 0));
    if (allEqualHeight && isCoStarWhitelistedPair(members, whitelist, sceneIds)) {
      continue;
    }

    const extras = members.slice(1).filter(m => !isProtectedPath(m.path));
    if (!extras.length) continue;

    const reclaimable = extras.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
    groups.push({
      group_id: stableGroupHash('L2', clusterKey),
      level: 'L2',
      subtype: members.some(m => (Number(m.height) || 0) < (Number(keeper.height) || 0)) ? 'lower_resolution_superseded' : 'semantic_scene_duplicate',
      safety: 'plan_only',
      key_hash: String(clusterKey),
      keep_file_id: keeper.file_id,
      status: 'open',
      reclaimable_bytes: reclaimable,
      keeper: serializeGroupMember(keeper),
      targets: extras.map(serializeGroupMember),
      members: members.map(serializeGroupMember),
      target_trash_folder: TRASH_ISOLATION_FOLDERS.L2.join('/'),
    });
  }
  return groups;
}

/**
 * L3: Confirmed My Twitter clips that are subsumed by an Actress/ or 片库补全/ complete video.
 */
export function detectL3SubsumedClips(driveDb, { root, resultsFile = null } = {}) {
  const resPath = resultsFile || path.join(root, 'runs/twitter-match-current/results.json');
  if (!fs.existsSync(resPath)) return [];

  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(resPath, 'utf8'));
  } catch {
    return [];
  }
  const tasks = Array.isArray(payload?.tasks) ? payload.tasks : [];
  if (!tasks.length) return [];

  const sceneRows = driveDb.prepare(`
    SELECT sc.scene_id, f.file_id, f.parent_id, f.name, f.path, f.size, f.sha1, f.duration, f.width, f.height
    FROM scene_cloud sc
    JOIN cloud_files f ON f.file_id = sc.file_id
    WHERE f.trashed = 0 AND f.kind = 'file'
      AND (f.path LIKE 'Actress/%' OR f.path LIKE '片库补全/%')
      AND f.path NOT LIKE 'Actress/_index/%'
  `).all();
  const completeByScene = new Map();
  for (const r of sceneRows) {
    if (!completeByScene.has(r.scene_id)) completeByScene.set(r.scene_id, r);
  }
  if (!completeByScene.size) return [];

  const twitterFiles = driveDb.prepare(`
    SELECT file_id, parent_id, name, path, size, sha1, duration, width, height
    FROM cloud_files
    WHERE trashed = 0 AND kind = 'file'
      AND (path LIKE 'My Twitter/%' OR path LIKE '%/My Twitter/%')
      AND path NOT LIKE '%已由完整片覆盖%'
      AND path NOT LIKE '_trash/%'
  `).all();
  const byFileId = new Map(twitterFiles.map(f => [f.file_id, f]));
  const bySha1 = new Map();
  const byName = new Map();
  for (const f of twitterFiles) {
    const sha = String(f.sha1 || '').trim().toUpperCase();
    if (sha) {
      if (!bySha1.has(sha)) bySha1.set(sha, []);
      bySha1.get(sha).push(f);
    }
    const k = String(f.name || '').toLowerCase();
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(f);
  }

  const groups = [];
  for (const task of tasks) {
    const labelsFile = path.join(root, 'data/twitter-match/labels', `${task.task_id}.json`);
    let labelDoc = null;
    if (fs.existsSync(labelsFile)) {
      try { labelDoc = JSON.parse(fs.readFileSync(labelsFile, 'utf8')); } catch { /* ignore */ }
    }
    const isConfirmed = labelDoc?.label === 'correct' || Boolean(task.auto?.auto_scene_match);
    if (!isConfirmed) continue;
    const sceneId = labelDoc?.scene_id || task.vlm?.matched_scene_id || task.auto?.scene_id || task.best?.scene_id;
    if (!sceneId || !completeByScene.has(sceneId)) continue;

    const keeper = completeByScene.get(sceneId);
    const clipMatches = [];
    const matchedIds = new Set();
    const addClip = fileRow => {
      if (!fileRow || matchedIds.has(fileRow.file_id)) return;
      matchedIds.add(fileRow.file_id);
      clipMatches.push(fileRow);
    };
    const fileId = task.file_id || labelDoc?.file_id || null;
    if (fileId && byFileId.has(fileId)) addClip(byFileId.get(fileId));
    const taskSha = String(task.sha1 || labelDoc?.sha1 || '').trim().toUpperCase();
    if (!clipMatches.length && taskSha && bySha1.has(taskSha)) {
      for (const f of bySha1.get(taskSha)) addClip(f);
    }
    const taskName = task.name || task.task_name || null;
    if (!clipMatches.length && taskName && byName.has(String(taskName).toLowerCase())) {
      for (const f of byName.get(String(taskName).toLowerCase())) addClip(f);
    }
    if (!clipMatches.length) {
      for (const f of twitterFiles) {
        if (String(f.name || '').includes(task.task_id)) addClip(f);
      }
    }
    if (!clipMatches.length) continue;

    const reclaimable = clipMatches.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
    groups.push({
      group_id: stableGroupHash('L3', `${task.task_id}:${sceneId}`),
      level: 'L3',
      subtype: 'subsumed_by_complete',
      safety: 'plan_only',
      key_hash: `${task.task_id}:${sceneId}`,
      keep_file_id: keeper.file_id,
      status: 'open',
      reclaimable_bytes: reclaimable,
      task_id: task.task_id,
      scene_id: sceneId,
      keeper: serializeGroupMember(keeper),
      targets: clipMatches.map(serializeGroupMember),
      members: [serializeGroupMember(keeper), ...clipMatches.map(serializeGroupMember)],
      target_trash_folder: TRASH_ISOLATION_FOLDERS.L3.join('/'),
    });
  }
  return groups;
}

/**
 * L4: Structure hygiene & junk cleanup respecting protected zones.
 */
export function detectL4Hygiene(driveDb) {
  const allActive = driveDb.prepare(`
    SELECT file_id, parent_id, name, path, kind, size, sha1, duration, width, height
    FROM cloud_files
    WHERE trashed = 0 AND path NOT LIKE '_trash/%'
  `).all();

  const folders = allActive.filter(r => r.kind === 'folder' && !isProtectedPath(r.path));
  const files = allActive.filter(r => r.kind !== 'folder');
  const groups = [];

  // 1. Empty folders (zero active descendant files or folders)
  const parentCounts = new Map();
  const nonEmptyFolderPaths = new Set();
  for (const r of allActive) {
    if (r.parent_id) parentCounts.set(r.parent_id, (parentCounts.get(r.parent_id) || 0) + 1);
    const parts = String(r.path || '').toLowerCase().split('/').filter(Boolean);
    let acc = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      nonEmptyFolderPaths.add(acc);
    }
  }
  for (const folder of folders) {
    const lowPath = String(folder.path || '').toLowerCase();
    if (KNOWN_MANAGED_ROOTS.has(lowPath)) continue; // never mark top-level managed roots as empty junk
    const directChildren = parentCounts.get(folder.file_id) || 0;
    if (directChildren === 0 && !nonEmptyFolderPaths.has(lowPath)) {
      groups.push({
        group_id: stableGroupHash('L4', `empty:${folder.file_id}`),
        level: 'L4',
        subtype: 'empty_folder',
        safety: 'safe_auto',
        key_hash: folder.file_id,
        keep_file_id: null,
        status: 'open',
        reclaimable_bytes: 0,
        keeper: null,
        targets: [serializeGroupMember(folder)],
        members: [serializeGroupMember(folder)],
        target_trash_folder: TRASH_ISOLATION_FOLDERS.L4.join('/'),
      });
    }
  }

  // 2. Sample trailers & promo txt/nfo/html spam outside protected zones
  for (const f of files) {
    if (isProtectedPath(f.path)) continue;
    const name = String(f.name || '');
    const size = Number(f.size) || 0;
    if (VIDEO_EXT_RE.test(name) && SAMPLE_NAME_RE.test(name) && size > 0 && size <= 120 * 1024 * 1024) {
      groups.push({
        group_id: stableGroupHash('L4', `sample:${f.file_id}`),
        level: 'L4',
        subtype: 'sample_clip',
        safety: 'plan_only',
        key_hash: f.file_id,
        keep_file_id: null,
        status: 'open',
        reclaimable_bytes: size,
        keeper: null,
        targets: [serializeGroupMember(f)],
        members: [serializeGroupMember(f)],
        target_trash_folder: TRASH_ISOLATION_FOLDERS.L4.join('/'),
      });
    } else if (JUNK_DOC_RE.test(name) && size <= 5 * 1024 * 1024 && /rarbg|readme|torrent|promo|advert|www\./i.test(name)) {
      groups.push({
        group_id: stableGroupHash('L4', `junk:${f.file_id}`),
        level: 'L4',
        subtype: 'ad_or_txt_junk',
        safety: 'plan_only',
        key_hash: f.file_id,
        keep_file_id: null,
        status: 'open',
        reclaimable_bytes: size,
        keeper: null,
        targets: [serializeGroupMember(f)],
        members: [serializeGroupMember(f)],
        target_trash_folder: TRASH_ISOLATION_FOLDERS.L4.join('/'),
      });
    }
  }

  // 3. Image-only folders outside Actress/ and protected zones
  const filesByDir = new Map();
  for (const f of files) {
    if (isProtectedPath(f.path)) continue;
    const dir = parentFolderPath(f.path);
    if (!dir) continue;
    if (!filesByDir.has(dir)) filesByDir.set(dir, []);
    filesByDir.get(dir).push(f);
  }
  for (const folder of folders) {
    const dirFiles = filesByDir.get(folder.path) || [];
    if (!dirFiles.length) continue;
    const hasVideo = dirFiles.some(f => VIDEO_EXT_RE.test(f.name || ''));
    const allImgsOrText = dirFiles.every(f => IMAGE_EXT_RE.test(f.name || '') || JUNK_DOC_RE.test(f.name || ''));
    if (!hasVideo && allImgsOrText && !String(folder.path).toLowerCase().startsWith('actress/')) {
      const bytes = dirFiles.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
      groups.push({
        group_id: stableGroupHash('L4', `imgonly:${folder.file_id}`),
        level: 'L4',
        subtype: 'image_only_folder',
        safety: 'plan_only',
        key_hash: folder.file_id,
        keep_file_id: null,
        status: 'open',
        reclaimable_bytes: bytes,
        keeper: null,
        targets: [serializeGroupMember(folder)],
        members: [serializeGroupMember(folder)],
        target_trash_folder: TRASH_ISOLATION_FOLDERS.L4.join('/'),
      });
    }
  }

  return groups;
}

/**
 * Run complete L1-L4 audit and optionally persist open clusters into dedup_groups.
 */
export function runFullDedupAudit(driveDb, {
  root = process.cwd(),
  explorerDb = null,
  resultsFile = null,
  persist = true,
  now = new Date().toISOString(),
} = {}) {
  const whitelist = loadCoStarWhitelist(root);
  const l1 = detectL1ExactDuplicates(driveDb, { whitelist });
  const l2 = detectL2QualityDuplicates(driveDb, { explorerDb, whitelist });
  const l3 = detectL3SubsumedClips(driveDb, { root, resultsFile });
  const l4 = detectL4Hygiene(driveDb);
  const groups = [...l1, ...l2, ...l3, ...l4];

  if (persist) {
    const existingById = new Map(
      driveDb.prepare('SELECT group_id, status FROM dedup_groups').all().map(r => [r.group_id, r.status])
    );
    const activeIds = new Set();
    driveDb.exec('BEGIN IMMEDIATE');
    try {
      for (const g of groups) {
        activeIds.add(g.group_id);
        const prevStatus = existingById.get(g.group_id);
        const finalStatus = prevStatus === 'dismissed' ? 'dismissed' : g.status;
        upsertDedupGroup(driveDb, {
          group_id: g.group_id,
          level: g.level,
          key_hash: g.key_hash,
          keep_file_id: g.keep_file_id,
          status: finalStatus,
          reclaimable_bytes: g.reclaimable_bytes,
          evidence: {
            subtype: g.subtype,
            safety: g.safety,
            target_trash_folder: g.target_trash_folder,
            keeper: g.keeper,
            targets: g.targets,
            members: g.members,
            task_id: g.task_id || null,
            scene_id: g.scene_id || null,
          },
          updated_at: now,
        }, { now });
      }
      // Mark disappeared open groups as resolved
      for (const [gid, prevStatus] of existingById) {
        if (!activeIds.has(gid) && prevStatus === 'open') {
          driveDb.prepare('UPDATE dedup_groups SET status = ?, updated_at = ? WHERE group_id = ?')
            .run('resolved', now, gid);
        }
      }
      driveDb.exec('COMMIT');
    } catch (error) {
      driveDb.exec('ROLLBACK');
      throw error;
    }
  }

  const byLevel = level => groups.filter(g => g.level === level);
  const sumBytes = arr => arr.reduce((sum, g) => sum + (Number(g.reclaimable_bytes) || 0), 0);
  const summary = {
    L1: {
      total_groups: l1.length,
      whitelisted_costar: l1.filter(g => g.subtype === 'whitelisted_costar').length,
      actionable_groups: l1.filter(g => g.safety !== 'whitelisted').length,
      safe_auto_groups: l1.filter(g => g.safety === 'safe_auto').length,
      reclaimable_bytes: sumBytes(l1),
    },
    L2: { total_groups: l2.length, reclaimable_bytes: sumBytes(l2) },
    L3: { total_groups: l3.length, reclaimable_bytes: sumBytes(l3) },
    L4: {
      total_groups: l4.length,
      safe_auto_groups: l4.filter(g => g.safety === 'safe_auto').length,
      reclaimable_bytes: sumBytes(l4),
    },
    total_actionable_groups: groups.filter(g => g.safety !== 'whitelisted').length,
    total_reclaimable_bytes: sumBytes(groups),
  };
  return { generated_at: now, summary, groups };
}
