#!/usr/bin/env node
/**
 * PikPak Drive Manager (127.0.0.1:8792)
 *
 * Local-only web UI and REST API over data/drive-state.sqlite + official pikpak CLI:
 * - Panoramic folder browser & instant search + single-folder live sync
 * - L1-L4 dedup side-by-side audit center & safe isolation into _trash/
 * - Bulk standardize & archive assistant (explorer.sqlite + name-parse.mjs)
 * - Direct PotPlayer streaming verification (signed play URL never leaves server memory)
 * - _trash/ settlement console (restore or 2-step confirmed permanent rm) & cloud-autopilot trigger
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_DRIVE_STATE_PATH,
  appendOpsLog,
  deleteCloudFile,
  listDedupGroups,
  listOpsLog,
  markFileTrashed,
  openDriveState,
  setMeta,
  upsertCloudFile,
} from '../../scripts/lib/drive-state.mjs';
import {
  TRASH_ISOLATION_FOLDERS,
  isProtectedPath,
  runFullDedupAudit,
} from '../../scripts/lib/drive-dedup.mjs';
import { createDownloadsBackend } from '../../scripts/lib/pikpak-downloads.mjs';
import { handlePikPakAuthRoutes, isAuthError, readCli } from '../../scripts/lib/pikpak-cli.mjs';
import { buildPlayerLaunch, resolvePlayTarget } from '../../scripts/lib/stream-proxy.mjs';
import { buildArchiveName, createNameParser, parseName } from '../../scripts/lib/name-parse.mjs';
import { runAutopilot, syncLiveCloudTree } from '../../scripts/cloud-autopilot.mjs';
import { startParentWatchdog } from '../../scripts/lib/process-watchdog.mjs';
import { checkServicesStatus, ensureWorkspaceServices, handleUiPrefsRequest, sendJsonCompressed, serveSharedAsset } from '../../scripts/lib/workspace-services.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC_DIR = path.join(ROOT, 'apps', 'drive-manager', 'public');
const DEFAULT_POTPLAYER = 'D:\\Soft\\PotPlayer\\PotPlayerMini64.exe';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

const CANONICAL_NAME_RE = /^[^/\-]+?\s+-\s+[^/\-]+?-\s+[^/\-]+?(?:\s+-\s+(?:\d{4}-\d{2}-\d{2}|TwitterClip))?(?:\s+-\s+\d{3,4}p)?\.[A-Za-z0-9]{2,5}$/i;
const PLAYABLE_VIDEO_RE = /\.(?:mp4|m4v|mkv|avi|mov|wmv|ts|webm|flv|mpg|mpeg)$/i;
const IMAGE_FILE_RE = /\.(?:jpg|jpeg|png|webp|gif|bmp)$/i;

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function fail(res, status, message, extra = {}) {
  return json(res, status, { ok: false, error: message, ...extra });
}

function localWriteAllowed(req) {
  const origin = req.headers.origin;
  if (origin) {
    try {
      const { hostname } = new URL(origin);
      if (hostname !== '127.0.0.1' && hostname !== 'localhost') return false;
    } catch {
      return false;
    }
  }
  const site = req.headers['sec-fetch-site'];
  return !site || site === 'same-origin' || site === 'none';
}

function readJsonBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > limitBytes) {
        const err = new Error('body too large');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch {
        const err = new Error('invalid json');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function isFolderItem(item) {
  return item?.type === 'folder' || item?.kind === 'drive#folder' || item?.mime_type === 'folder';
}

async function listAllPages(backend, parentId = '') {
  const files = [];
  let token = '';
  const seen = new Set();
  do {
    const page = await backend.list(parentId, token);
    if (!page || !Array.isArray(page.files)) throw new Error('INVALID_LIST_RESPONSE');
    files.push(...page.files);
    token = page.next_page_token || '';
    if (token && seen.has(token)) throw new Error('PAGINATION_LOOP');
    if (token) seen.add(token);
  } while (token);
  return files;
}

async function ensureFolderPath(backend, segments) {
  let parentId = '';
  for (const name of segments) {
    const list = await listAllPages(backend, parentId);
    const existing = list.find(i => i.name === name && isFolderItem(i));
    if (existing) {
      parentId = existing.id;
      continue;
    }
    const created = await backend.mkdir(name, parentId);
    const id = created?.id || created?.file?.id;
    if (id) {
      parentId = id;
    } else {
      const refreshed = await listAllPages(backend, parentId);
      const found = refreshed.find(i => i.name === name && isFolderItem(i));
      if (!found) throw new Error(`FOLDER_CREATE_UNCONFIRMED:${name}`);
      parentId = found.id;
    }
  }
  return parentId;
}

function detectFileCategory(file) {
  if (!file || file.kind === 'folder') return 'folder';
  const name = String(file.name || '');
  if (PLAYABLE_VIDEO_RE.test(name)) return 'video';
  if (IMAGE_FILE_RE.test(name)) return 'image';
  return 'other';
}

function isStandardizedName(file) {
  if (!file || file.kind === 'folder') return null;
  if (!PLAYABLE_VIDEO_RE.test(file.name || '')) return null;
  if (isProtectedPath(file.path)) return true;
  const p = String(file.path || '');
  if (!p.startsWith('Actress/') && !p.startsWith('My Twitter/') && !p.startsWith('片库补全/')) return false;
  return CANONICAL_NAME_RE.test(String(file.name || '')) || /^[^-]+-[^-]+-[^-]+-/.test(String(file.name || ''));
}

export async function createDriveManagerServer({
  root = ROOT,
  dbPath = DEFAULT_DRIVE_STATE_PATH,
  explorerDbPath = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite'),
  backend = null,
  potplayerExe = DEFAULT_POTPLAYER,
  readPlayUrl = null,
  spawnPlayer = null,
  port = 0,
  host = '127.0.0.1',
} = {}) {
  const driveDb = openDriveState(dbPath);
  const getExplorerDb = () => {
    if (!explorerDbPath || !fs.existsSync(explorerDbPath)) return null;
    try { return new DatabaseSync(explorerDbPath, { readOnly: true }); } catch { return null; }
  };
  const getBackend = () => backend || createDownloadsBackend();

  let writeLock = Promise.resolve();
  const withSerialWrite = fn => {
    const run = writeLock.then(() => fn());
    writeLock = run.catch(() => {});
    return run;
  };

  // P2-1: In-memory async job tracker for long-running serial organize / batch isolate
  const jobs = new Map();
  let jobSeq = 0;
  function createJob(type, total) {
    const id = `job_${Date.now().toString(36)}_${++jobSeq}`;
    const job = {
      id,
      type,
      status: 'running',
      total,
      completed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      current_item: '',
      cancelled: false,
      results: [],
      errors: [],
      failed_items: [],
      started_at: new Date().toISOString(),
      finished_at: null,
    };
    jobs.set(id, job);
    if (jobs.size > 50) {
      const oldest = jobs.keys().next().value;
      if (oldest) jobs.delete(oldest);
    }
    return job;
  }

  function applyKeeperOverride(groupRow, keeperOverrideId) {
    if (!groupRow || !keeperOverrideId) return groupRow;
    try {
      const ev = JSON.parse(groupRow.evidence_json || '{}');
      const oldKeeper = ev.keeper;
      const targets = Array.isArray(ev.targets) ? ev.targets : [];
      const picked = targets.find(t => String(t.file_id) === String(keeperOverrideId));
      if (oldKeeper && picked) {
        ev.keeper = picked;
        ev.targets = [oldKeeper, ...targets.filter(t => String(t.file_id) !== String(keeperOverrideId))];
        ev.keeper_overridden_by_user = true;
        const nextJson = JSON.stringify(ev);
        const nowIso = new Date().toISOString();
        driveDb.prepare('UPDATE dedup_groups SET keep_file_id = ?, evidence_json = ?, updated_at = ? WHERE group_id = ?')
          .run(String(picked.file_id), nextJson, nowIso, groupRow.group_id);
        return { ...groupRow, keep_file_id: String(picked.file_id), evidence_json: nextJson, evidence: ev };
      }
    } catch { /* fallback to original groupRow */ }
    return groupRow;
  }

  function buildOverview() {
    const counts = driveDb.prepare(`
      SELECT
        COUNT(*) AS total_rows,
        SUM(CASE WHEN trashed = 0 AND kind = 'file' THEN 1 ELSE 0 END) AS active_files,
        SUM(CASE WHEN trashed = 0 AND kind = 'folder' THEN 1 ELSE 0 END) AS active_folders,
        SUM(CASE WHEN trashed = 0 AND kind = 'file' THEN COALESCE(size, 0) ELSE 0 END) AS active_bytes,
        SUM(CASE WHEN trashed = 1 OR path LIKE '_trash/%' THEN 1 ELSE 0 END) AS trashed_count,
        SUM(CASE WHEN trashed = 1 OR path LIKE '_trash/%' THEN COALESCE(size, 0) ELSE 0 END) AS trashed_bytes
      FROM cloud_files
    `).get();
    const roots = driveDb.prepare(`
      SELECT
        CASE WHEN INSTR(path, '/') > 0 THEN SUBSTR(path, 1, INSTR(path, '/') - 1) ELSE '(根目录散落文件)' END AS root_dir,
        COUNT(*) AS items,
        SUM(COALESCE(size, 0)) AS bytes
      FROM cloud_files
      WHERE trashed = 0
      GROUP BY root_dir
      ORDER BY bytes DESC, items DESC
      LIMIT 30
    `).all();
    const dedupRows = driveDb.prepare(`
      SELECT level, status, COUNT(*) AS groups, SUM(COALESCE(reclaimable_bytes, 0)) AS bytes
      FROM dedup_groups
      GROUP BY level, status
    `).all();
    const metaRows = driveDb.prepare('SELECT key, value FROM meta').all();
    const meta = Object.fromEntries(metaRows.map(r => [r.key, r.value]));
    const candidateTs = [meta.last_delta_scan_at, meta.last_full_scan_at, meta.cloud_links_updated_at, meta.snapshot_at]
      .map(v => Date.parse(v || ''))
      .filter(Number.isFinite);
    const latestTs = candidateTs.length ? Math.max(...candidateTs) : NaN;
    const snapshotAgeHours = Number.isFinite(latestTs)
      ? Math.max(0, Math.round(((Date.now() - latestTs) / 3600000) * 10) / 10)
      : null;
    return {
      ok: true,
      counts,
      roots,
      dedup: dedupRows,
      meta,
      latest_sync_at: Number.isFinite(latestTs) ? new Date(latestTs).toISOString() : null,
      snapshot_age_hours: snapshotAgeHours,
    };
  }

  const BROWSE_SORT_SQL = {
    size_desc: "CASE WHEN kind = 'folder' THEN 0 ELSE 1 END ASC, COALESCE(size, 0) DESC, path ASC",
    size_asc: "CASE WHEN kind = 'folder' THEN 0 ELSE 1 END ASC, COALESCE(size, 0) ASC, path ASC",
    name_asc: "CASE WHEN kind = 'folder' THEN 0 ELSE 1 END ASC, LOWER(name) ASC, path ASC",
    name_desc: "CASE WHEN kind = 'folder' THEN 0 ELSE 1 END ASC, LOWER(name) DESC, path DESC",
    height_desc: "CASE WHEN kind = 'folder' THEN 0 ELSE 1 END ASC, COALESCE(height, 0) DESC, COALESCE(size, 0) DESC, path ASC",
    height_asc: "CASE WHEN kind = 'folder' THEN 0 ELSE 1 END ASC, COALESCE(height, 0) ASC, COALESCE(size, 0) ASC, path ASC",
  };

  const browseMetaCache = { sig: '', dupIds: null, sceneMap: null };
  function getBrowseMeta() {
    let sig = '';
    try {
      const dv = driveDb.prepare('PRAGMA data_version').get()?.data_version ?? 0;
      const tc = driveDb.prepare('SELECT total_changes() AS tc').get()?.tc ?? 0;
      sig = `${dv}:${tc}`;
    } catch {
      sig = String(Date.now());
    }
    if (browseMetaCache.sig === sig && browseMetaCache.dupIds && browseMetaCache.sceneMap) {
      return browseMetaCache;
    }
    const dupIds = new Set();
    for (const g of listDedupGroups(driveDb, { status: 'open' })) {
      try {
        const ev = JSON.parse(g.evidence_json || '{}');
        for (const t of ev.targets || []) if (t?.file_id) dupIds.add(t.file_id);
      } catch { /* ignore */ }
    }
    const sceneMap = new Map();
    const scRows = driveDb.prepare(`
      SELECT file_id, scene_id, tier, score, evidence_json
      FROM scene_cloud
      ORDER BY CASE tier WHEN 'complete' THEN 3 WHEN 'clip' THEN 2 ELSE 1 END DESC,
               COALESCE(score, 0) DESC, updated_at DESC
    `).all();
    for (const sc of scRows) {
      if (sc?.file_id && !sceneMap.has(sc.file_id)) sceneMap.set(sc.file_id, sc);
    }
    browseMetaCache.sig = sig;
    browseMetaCache.dupIds = dupIds;
    browseMetaCache.sceneMap = sceneMap;
    return browseMetaCache;
  }

  function queryBrowse(url) {
    const prefix = String(url.searchParams.get('prefix') || '').replace(/^\/+|\/+$/g, '');
    const q = String(url.searchParams.get('q') || '').trim();
    const ext = String(url.searchParams.get('ext') || '').trim().toLowerCase();
    const minSizeMb = Number(url.searchParams.get('min_size_mb') || 0);
    const onlyDup = url.searchParams.get('only_dup') === '1';
    const onlyUnstd = url.searchParams.get('only_unstd') === '1';
    const sortKey = String(url.searchParams.get('sort') || 'size_desc').trim();
    const orderBy = BROWSE_SORT_SQL[sortKey] || BROWSE_SORT_SQL.size_desc;
    const page = Math.max(1, Number(url.searchParams.get('page') || 1));
    const pageSize = Math.min(200, Math.max(10, Number(url.searchParams.get('page_size') || 100)));

    const clauses = ['trashed = 0'];
    const params = [];
    if (prefix) {
      clauses.push('(path = ? OR path LIKE ?)');
      params.push(prefix, `${prefix}/%`);
    }
    if (q) {
      clauses.push('(name LIKE ? OR path LIKE ? OR sha1 LIKE ?)');
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    if (ext) {
      clauses.push('LOWER(name) LIKE ?');
      params.push(`%.${ext.replace(/^\./, '')}`);
    }
    if (Number.isFinite(minSizeMb) && minSizeMb > 0) {
      clauses.push('size >= ?');
      params.push(Math.round(minSizeMb * 1024 * 1024));
    }

    const { dupIds, sceneMap } = getBrowseMeta();

    const VIDEO_FILE_RE = PLAYABLE_VIDEO_RE;
    function suggestCatalogSearchQuery(row) {
      if (row.kind === 'folder' || !VIDEO_FILE_RE.test(row.name || '')) return null;
      let p = null;
      try { p = row.parsed_json ? JSON.parse(row.parsed_json) : null; } catch { p = null; }
      const actor = Array.isArray(p?.actors) && p.actors[0] ? p.actors[0] : '';
      const title = p?.title ? String(p.title).trim() : '';
      const combined = [actor, title].filter(Boolean).join(' ').trim();
      if (combined) return combined;
      const base = String(row.name || '')
        .replace(/\.[A-Za-z0-9]{2,5}$/, '')
        .replace(/\b(?:2160|1080|720|480|360)p\b/gi, ' ')
        .replace(/\b(?:x264|x265|hevc|twitterclip|web-?dl)\b/gi, ' ')
        .replace(/[-_.]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      return base || null;
    }

    const lookupSceneDetails = itemsList => {
      const sceneIds = [...new Set(itemsList.map(r => sceneMap.get(r.file_id)?.scene_id).filter(Boolean))];
      const infoMap = new Map();
      if (!sceneIds.length) return infoMap;
      const exDb = getExplorerDb();
      if (!exDb) return infoMap;
      try {
        const placeholders = sceneIds.map(() => '?').join(',');
        const found = exDb.prepare(`
          SELECT id, studio_id, studio_name, title, movie_title, date_iso, actors_json
          FROM scenes WHERE id IN (${placeholders})
        `).all(...sceneIds);
        for (const s of found) {
          let actors = [];
          try { actors = JSON.parse(s.actors_json || '[]'); } catch { actors = []; }
          infoMap.set(s.id, {
            scene_title: s.title || '',
            scene_studio: s.studio_name || s.studio_id || '',
            scene_movie: s.movie_title || '',
            scene_date: s.date_iso || '',
            scene_actors: Array.isArray(actors) ? actors.filter(Boolean) : [],
          });
        }
      } catch { /* explorer optional */ } finally {
        exDb.close();
      }
      return infoMap;
    };

    const whereSql = clauses.join(' AND ');
    const enrichRow = (r, infoMap, isDup, stdFlag) => {
      const sc = sceneMap.get(r.file_id) || null;
      const sInfo = sc ? infoMap.get(sc.scene_id) : null;
      const { parsed_json: _ignoredParsed, ...rest } = r;
      const fileKind = detectFileCategory(r);
      const standardized = stdFlag !== undefined ? stdFlag : isStandardizedName(r);
      return {
        ...rest,
        file_kind: fileKind,
        playable: fileKind === 'video',
        is_duplicate: isDup ?? dupIds.has(r.file_id),
        standardized,
        protected: isProtectedPath(r.path),
        scene_id: sc?.scene_id || null,
        scene_tier: sc?.tier || null,
        scene_title: sInfo?.scene_title || null,
        scene_studio: sInfo?.scene_studio || null,
        scene_actors: sInfo?.scene_actors || [],
        scene_date: sInfo?.scene_date || null,
        catalog_search_q: sc ? null : suggestCatalogSearchQuery(r),
      };
    };

    if (!onlyDup && !onlyUnstd) {
      const total = Number(driveDb.prepare(`SELECT COUNT(*) AS n FROM cloud_files WHERE ${whereSql}`).get(...params)?.n || 0);
      const offset = (page - 1) * pageSize;
      const rows = driveDb.prepare(`
        SELECT file_id, parent_id, name, path, kind, size, sha1, duration, width, height, parsed_json, updated_at, verified_at
        FROM cloud_files
        WHERE ${whereSql}
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?
      `).all(...params, pageSize, offset);
      const infoMap = lookupSceneDetails(rows);
      return { ok: true, total, page, page_size: pageSize, items: rows.map(r => enrichRow(r, infoMap)) };
    }

    const rows = driveDb.prepare(`
      SELECT file_id, parent_id, name, path, kind, size, sha1, duration, width, height, parsed_json, updated_at, verified_at
      FROM cloud_files
      WHERE ${whereSql}
      ORDER BY ${orderBy}
    `).all(...params);

    const matchedRows = [];
    for (const r of rows) {
      const isDup = dupIds.has(r.file_id);
      const standardized = isStandardizedName(r);
      if (onlyDup && !isDup) continue;
      if (onlyUnstd && standardized !== false) continue;
      matchedRows.push({ r, isDup, standardized });
    }
    const total = matchedRows.length;
    const sliced = matchedRows.slice((page - 1) * pageSize, page * pageSize);
    const infoMap = lookupSceneDetails(sliced.map(x => x.r));
    const items = sliced.map(x => enrichRow(x.r, infoMap, x.isDup, x.standardized));
    return { ok: true, total, page, page_size: pageSize, items };
  }

  async function handlePlay(req, res) {
    if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
    let body;
    try { body = await readJsonBody(req); } catch (err) { return fail(res, err.status || 400, err.message); }
    const fileId = String(body?.file_id || '').trim();
    if (!fileId) return fail(res, 400, 'file_id required');
    const row = driveDb.prepare('SELECT file_id, name, kind FROM cloud_files WHERE file_id = ?').get(fileId);
    if (!row || row.kind === 'folder' || !PLAYABLE_VIDEO_RE.test(row.name || '')) {
      return fail(res, 400, '该条目为文件夹或非视频文件，不支持播放器打开');
    }

    if (!spawnPlayer && !fs.existsSync(potplayerExe)) {
      return fail(res, 500, 'PotPlayer not found');
    }
    let playUrl = '';
    try {
      if (readPlayUrl) {
        playUrl = await readPlayUrl(fileId);
      } else {
        const raw = await readCli(['get', fileId, '--url-type', 'play', '-F', 'json']);
        playUrl = raw?.play_url || raw?.file?.play_url || '';
      }
    } catch (err) {
      if (isAuthError(err)) {
        return json(res, 200, { ok: false, error: err.code || 'UNAUTHENTICATED', auth_required: true });
      }
      return json(res, 200, { ok: false, error: err.code || err.message || 'CLI_PLAY_FAILED' });
    }
    if (!playUrl || !/^https?:\/\//i.test(playUrl)) {
      return json(res, 200, { ok: false, error: 'PLAY_URL_MISSING' });
    }
    let playMeta = { proxied: false, threads: 1, player: 'potplayer' };
    if (spawnPlayer) {
      spawnPlayer(potplayerExe, playUrl);
    } else {
      playMeta = await resolvePlayTarget({ root, playUrl, filename: row.name || 'video.mp4' });
      const launch = buildPlayerLaunch({
        player: playMeta.player,
        targetUrl: playMeta.targetUrl,
        filename: row.name || 'video.mp4',
        potplayerExe,
      });
      if (!launch.ok) return fail(res, 500, launch.error);
      const child = spawn(launch.exe, launch.args, { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    }
    // Signed play URL stays strictly in server memory.
    return json(res, 200, { ok: true, file_id: fileId, proxied: playMeta.proxied, threads: playMeta.threads, player: playMeta.player });
  }

  async function handleSyncFolder(req, res) {
    if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
    let body;
    try { body = await readJsonBody(req); } catch (err) { return fail(res, err.status || 400, err.message); }
    const prefix = String(body?.prefix || '').replace(/^\/+|\/+$/g, '');
    const b = getBackend();
    const now = new Date().toISOString();
    const targetNames = prefix ? new Set([prefix.split('/')[0]]) : undefined;

    if (body?.async === true) {
      const job = createJob('sync_folder', 0);
      job.scanned_folders = 0;
      job.upserted_items = 0;
      job.reconciled_missing = 0;
      job.logs = [];
      withSerialWrite(async () => {
        const syncRes = await syncLiveCloudTree(b, driveDb, {
          mode: 'delta',
          ...(targetNames ? { targetNames } : {}),
          now,
          shouldCancel: () => Boolean(job.cancelled),
          onProgress: ({ scannedFolders, upsertedItems, currentPath }) => {
            job.scanned_folders = scannedFolders;
            job.upserted_items = upsertedItems;
            job.current_item = currentPath || prefix || '/';
            if (currentPath) {
              job.logs.push(`扫描目录 (${scannedFolders}): ${currentPath} · 累计 ${upsertedItems} 项`);
              if (job.logs.length > 40) job.logs.splice(0, job.logs.length - 40);
            }
          },
        });
        job.scanned_folders = syncRes.scannedFolders || job.scanned_folders;
        job.upserted_items = syncRes.upsertedItems || job.upserted_items;
        job.reconciled_missing = syncRes.reconciledMissing || 0;
        if (!syncRes.cancelled) {
          appendOpsLog(driveDb, {
            source: 'drive-manager:8792',
            action: 'sync_folder',
            fileId: prefix || '',
            after: syncRes,
            readbackOk: true,
            now: new Date().toISOString(),
          });
        }
        foldersCache = null;
        job.status = syncRes.cancelled ? 'cancelled' : 'done';
        job.finished_at = new Date().toISOString();
      }).catch(err => {
        foldersCache = null;
        const msg = String(err?.code || err?.message || err);
        job.status = 'error';
        job.auth_required = isAuthError(err);
        job.errors.push({ id: 'sync', error: msg });
        job.finished_at = new Date().toISOString();
      });
      return json(res, 202, { ok: true, async: true, job_id: job.id, job });
    }

    try {
      const syncRes = await withSerialWrite(() => syncLiveCloudTree(b, driveDb, {
        mode: prefix ? 'delta' : 'delta',
        ...(targetNames ? { targetNames } : {}),
        now,
      }));
      foldersCache = null;
      appendOpsLog(driveDb, {
        source: 'drive-manager:8792',
        action: 'sync_folder',
        fileId: prefix || '',
        after: syncRes,
        readbackOk: true,
        now,
      });
      return json(res, 200, { ok: true, ...syncRes });
    } catch (err) {
      if (isAuthError(err)) {
        return fail(res, 401, err.code || 'UNAUTHENTICATED', {
          auth_required: true,
          hint: 'PikPak CLI 未登录或会话已过期，请在浏览器完成授权后自动重试。',
        });
      }
      return fail(res, 500, String(err.message || err));
    }
  }

  function parseGroupRow(g) {
    let evidence = {};
    try { evidence = JSON.parse(g.evidence_json || '{}'); } catch { evidence = {}; }
    return { ...g, evidence };
  }

  function validateGroupIsolation({ groupRow, requestedIds = [] }) {
    const evidence = groupRow ? parseGroupRow(groupRow).evidence : null;
    const targetIds = requestedIds.length
      ? requestedIds
      : (evidence?.targets || []).map(t => t.file_id).filter(Boolean);
    if (!targetIds.length) {
      const err = new Error('no file_ids to isolate');
      err.status = 400;
      throw err;
    }
    for (const fid of targetIds) {
      if (groupRow?.keep_file_id && fid === groupRow.keep_file_id) {
        const err = new Error(`refusing to isolate keeper ${fid}`);
        err.status = 400;
        throw err;
      }
      const fRow = driveDb.prepare('SELECT path FROM cloud_files WHERE file_id = ?').get(fid);
      if (fRow && isProtectedPath(fRow.path)) {
        const err = new Error(`refusing to isolate protected path: ${fRow.path}`);
        err.status = 403;
        throw err;
      }
    }
    return targetIds;
  }

  async function isolateTargetsSerial(b, { groupRow, targetIds, level, now }) {
    const trashSegs = TRASH_ISOLATION_FOLDERS[level] || TRASH_ISOLATION_FOLDERS.L1;
    const trashPath = trashSegs.join('/');
    const folderId = await ensureFolderPath(b, trashSegs);
    const results = [];
    for (const fid of targetIds) {
      const fRow = driveDb.prepare('SELECT * FROM cloud_files WHERE file_id = ?').get(fid);
      const beforeRaw = await b.getRaw(fid).catch(() => null);
      const cur = beforeRaw?.file || beforeRaw || null;
      if (!cur) {
        results.push({ file_id: fid, status: 'missing' });
        continue;
      }
      await b.moveMany([fid], folderId);
      const afterRaw = await b.getRaw(fid).catch(() => null);
      const moved = afterRaw?.file || afterRaw || null;
      if (!moved || String(moved.parent_id || '') !== folderId) {
        throw new Error(`ISOLATE_READBACK_FAILED:${fid}`);
      }
      markFileTrashed(driveDb, fid, { now });
      const name = fRow?.name || cur.name || fid;
      driveDb.prepare('UPDATE cloud_files SET parent_id = ?, path = ?, verified_at = ? WHERE file_id = ?')
        .run(folderId, `${trashPath}/${name}`, now, fid);
      appendOpsLog(driveDb, {
        source: 'drive-manager:8792',
        action: `isolate_${level}`,
        fileId: fid,
        before: { parent_id: cur.parent_id || null, path: fRow?.path || cur.name },
        after: { parent_id: folderId, path: `${trashPath}/${name}` },
        readbackOk: true,
        now,
      });
      results.push({ file_id: fid, status: 'isolated', trash_folder: trashPath });
    }
    if (groupRow) {
      driveDb.prepare('UPDATE dedup_groups SET status = ?, updated_at = ? WHERE group_id = ?')
        .run('isolated', now, groupRow.group_id);
    }
    return results;
  }

  async function handleIsolateDedup(req, res) {
    if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
    let body;
    try { body = await readJsonBody(req); } catch (err) { return fail(res, err.status || 400, err.message); }
    const groupId = String(body?.group_id || '').trim();
    const requestedIds = Array.isArray(body?.file_ids) ? body.file_ids.map(String) : [];
    const level = String(body?.level || 'L1').toUpperCase();
    let groupRow = groupId ? driveDb.prepare('SELECT * FROM dedup_groups WHERE group_id = ?').get(groupId) : null;
    const keeperOverrideId = String(body?.keeper_file_id || '').trim();
    if (groupRow && keeperOverrideId) {
      groupRow = applyKeeperOverride(groupRow, keeperOverrideId);
    }
    let targetIds;
    try {
      targetIds = validateGroupIsolation({ groupRow, requestedIds });
    } catch (err) {
      return fail(res, err.status || 400, err.message);
    }

    const b = getBackend();
    const now = new Date().toISOString();
    const results = await withSerialWrite(() => isolateTargetsSerial(b, { groupRow, targetIds, level, now }));
    if (results.some(r => r.status === 'isolated')) setMeta(driveDb, 'cloud_links_updated_at', now);
    return json(res, 200, { ok: true, results });
  }

  async function handleIsolateBatch(req, res) {
    if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
    let body;
    try { body = await readJsonBody(req); } catch (err) { return fail(res, err.status || 400, err.message); }
    if (body?.confirm !== true) return fail(res, 400, 'explicit confirm=true required for batch isolate');

    const groupIds = Array.isArray(body?.group_ids) ? body.group_ids.map(String).filter(Boolean) : [];
    const limit = Math.min(200, Math.max(1, Number(body?.limit || 100)));
    let selectedGroups = [];
    if (groupIds.length) {
      selectedGroups = groupIds
        .map(id => driveDb.prepare('SELECT * FROM dedup_groups WHERE group_id = ?').get(id))
        .filter(g => g && g.status === 'open')
        .map(parseGroupRow);
    } else {
      const level = body?.level ? String(body.level).toUpperCase() : null;
      const safety = String(body?.safety || '').trim();
      if (safety !== 'safe_auto') {
        return fail(res, 400, 'filter-based batch isolate requires safety=safe_auto');
      }
      const subtype = String(body?.subtype || '').trim();
      const q = String(body?.q || '').trim().toLowerCase();
      selectedGroups = listDedupGroups(driveDb, { level: level || null, status: 'open' })
        .map(parseGroupRow)
        .filter(g => {
          if ((g.evidence?.safety || '') !== 'safe_auto') return false;
          if (subtype && g.evidence?.subtype !== subtype) return false;
          if (q) {
            const ev = g.evidence || {};
            const hay = [
              g.group_id, g.key_hash, ev.keeper?.name, ev.keeper?.path,
              ...(ev.targets || []).map(t => `${t.name || ''} ${t.path || ''}`),
            ].join(' ').toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        })
        .slice(0, limit);
    }
    if (!selectedGroups.length) return json(res, 200, { ok: true, isolated_groups: 0, isolated_files: 0, results: [] });

    const keeperOverrides = (body?.keeper_overrides && typeof body.keeper_overrides === 'object') ? body.keeper_overrides : {};
    const validated = [];
    for (let g of selectedGroups) {
      const ovId = keeperOverrides[g.group_id];
      if (ovId) g = applyKeeperOverride(g, String(ovId));
      try {
        const targetIds = validateGroupIsolation({ groupRow: g });
        validated.push({ groupRow: g, targetIds, level: g.level || 'L1' });
      } catch (err) {
        return fail(res, err.status || 400, err.message);
      }
    }

    const b = getBackend();
    const now = new Date().toISOString();
    if (body?.async === true) {
      const job = createJob('isolate_batch', validated.length);
      withSerialWrite(async () => {
        let isolatedFiles = 0;
        for (const item of validated) {
          if (job.cancelled) break;
          job.current_item = item.groupRow.group_id;
          try {
            const itemRes = await isolateTargetsSerial(b, { ...item, now });
            const isoCnt = itemRes.filter(r => r.status === 'isolated').length;
            isolatedFiles += isoCnt;
            job.succeeded += 1;
            job.results.push({ group_id: item.groupRow.group_id, status: 'isolated', files: itemRes });
          } catch (err) {
            const msg = String(err?.message || err);
            job.failed += 1;
            job.errors.push({ id: item.groupRow.group_id, error: msg });
            job.failed_items.push({ group_id: item.groupRow.group_id });
            job.results.push({ group_id: item.groupRow.group_id, status: 'error', error: msg });
          }
          job.completed += 1;
        }
        if (isolatedFiles > 0) setMeta(driveDb, 'cloud_links_updated_at', new Date().toISOString());
        foldersCache = null;
        job.current_item = '';
        job.isolated_groups = job.succeeded;
        job.isolated_files = isolatedFiles;
        job.status = job.cancelled ? 'cancelled' : (job.failed > 0 ? 'partial' : 'done');
        job.finished_at = new Date().toISOString();
      }).catch(err => {
        foldersCache = null;
        job.status = 'error';
        job.auth_required = isAuthError(err);
        job.errors.push({ id: 'job', error: String(err?.message || err) });
        job.finished_at = new Date().toISOString();
      });
      return json(res, 202, { ok: true, async: true, job_id: job.id, job });
    }

    const results = [];
    let isolatedGroups = 0;
    let isolatedFiles = 0;
    await withSerialWrite(async () => {
      for (const item of validated) {
        const itemRes = await isolateTargetsSerial(b, { ...item, now });
        isolatedGroups += 1;
        isolatedFiles += itemRes.filter(r => r.status === 'isolated').length;
        results.push({ group_id: item.groupRow.group_id, files: itemRes });
      }
    });
    if (isolatedFiles > 0) setMeta(driveDb, 'cloud_links_updated_at', now);
    return json(res, 200, { ok: true, isolated_groups: isolatedGroups, isolated_files: isolatedFiles, results });
  }

  function handleOrganizePreview(req, res) {
    return readJsonBody(req).then(body => {
      const fileIds = Array.isArray(body?.file_ids) ? body.file_ids.map(String) : [];
      const prefix = String(body?.prefix || 'My Pack').trim();
      const limit = Math.min(500, Math.max(20, Number(body?.limit || 200)));
      let rows = [];
      let total = 0;
      if (fileIds.length) {
        rows = fileIds.map(id => driveDb.prepare('SELECT * FROM cloud_files WHERE file_id = ?').get(id))
          .filter(r => r && r.kind !== 'folder');
        total = rows.length;
      } else {
        total = Number(driveDb.prepare(`
          SELECT COUNT(*) AS n FROM cloud_files
          WHERE trashed = 0 AND kind = 'file' AND (path = ? OR path LIKE ?)
        `).get(prefix, `${prefix}/%`)?.n || 0);
        rows = driveDb.prepare(`
          SELECT * FROM cloud_files
          WHERE trashed = 0 AND kind = 'file' AND (path = ? OR path LIKE ?)
          ORDER BY path ASC
          LIMIT ?
        `).all(prefix, `${prefix}/%`, limit);
      }
      const exDb = getExplorerDb();
      let parser = { parseName };
      try {
        if (exDb) {
          const studios = exDb.prepare('SELECT DISTINCT studio_name FROM scenes WHERE studio_name IS NOT NULL').all()
            .map(r => ({ name: r.studio_name }));
          parser = createNameParser({ studios });
        }
      } finally {
        exDb?.close();
      }
      const suggestions = rows.map(row => {
        const parts = String(row.path || '').split('/');
        const parentName = parts.length >= 2 ? parts[parts.length - 2] : '';
        const parsed = parser.parseName(row.name, { parentName });
        if (!parsed.resolution && row.height) parsed.resolution = Number(row.height);
        let proposedName = row.name;
        let parseOk = false;
        if (parsed.studio && parsed.title) {
          try {
            proposedName = buildArchiveName(parsed);
            parseOk = true;
          } catch {
            proposedName = row.name;
          }
        }
        const primaryActor = (parsed.actors && parsed.actors[0]) || 'Unknown';
        const proposedDir = `Actress/${primaryActor}`;
        return {
          file_id: row.file_id,
          current_name: row.name,
          current_path: row.path,
          proposed_name: proposedName,
          proposed_dir: proposedDir,
          parse_ok: parseOk,
          parsed,
        };
      });
      return json(res, 200, { ok: true, total, truncated: total > rows.length, suggestions });
    }).catch(err => fail(res, err.status || 400, err.message));
  }

  async function handleOrganizeExecute(req, res) {
    if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
    let body;
    try { body = await readJsonBody(req); } catch (err) { return fail(res, err.status || 400, err.message); }
    const items = Array.isArray(body?.items) ? body.items : [];
    if (!items.length) return fail(res, 400, 'items required');
    const b = getBackend();
    const now = new Date().toISOString();

    const executeOne = async (item) => {
      const fid = String(item?.file_id || '').trim();
      const targetName = String(item?.target_name || '').trim();
      const targetDir = String(item?.target_dir || '').replace(/^\/+|\/+$/g, '');
      if (!fid || !targetName || !targetDir) return { file_id: fid, status: 'skipped_invalid' };
      const row = driveDb.prepare('SELECT * FROM cloud_files WHERE file_id = ?').get(fid);
      if (!row) return { file_id: fid, status: 'missing' };
      if (isProtectedPath(row.path)) return { file_id: fid, status: 'skipped_protected' };

      const folderId = await ensureFolderPath(b, targetDir.split('/').filter(Boolean));
      if (targetName !== row.name) {
        await b.rename(fid, targetName);
      }
      await b.moveMany([fid], folderId);
      const afterRaw = await b.getRaw(fid).catch(() => null);
      const moved = afterRaw?.file || afterRaw || null;
      const readbackOk = Boolean(
        moved && String(moved.parent_id || '') === folderId && moved.name === targetName
      );
      if (!readbackOk) throw new Error(`ORGANIZE_READBACK_FAILED:${fid}`);

      const newPath = `${targetDir}/${targetName}`;
      const ts = new Date().toISOString();
      upsertCloudFile(driveDb, {
        ...row,
        parent_id: folderId,
        name: targetName,
        path: newPath,
        trashed: false,
        updated_at: ts,
        verified_at: ts,
      }, { now: ts });
      appendOpsLog(driveDb, {
        source: 'drive-manager:8792',
        action: 'organize_rename_move',
        fileId: fid,
        before: { name: row.name, path: row.path, parent_id: row.parent_id },
        after: { name: targetName, path: newPath, parent_id: folderId },
        readbackOk: true,
        now: ts,
      });
      return { file_id: fid, status: 'organized', new_path: newPath };
    };

    if (body?.async === true) {
      const continueOnError = body?.continue_on_error !== false;
      const job = createJob('organize_execute', items.length);
      withSerialWrite(async () => {
        for (const item of items) {
          if (job.cancelled) break;
          job.current_item = String(item?.target_name || item?.file_id || '');
          try {
            const r = await executeOne(item);
            if (r.status === 'organized') job.succeeded += 1;
            else job.skipped += 1;
            job.results.push(r);
          } catch (err) {
            const msg = String(err?.message || err);
            job.failed += 1;
            job.errors.push({ id: item?.file_id || '', label: item?.target_name || item?.file_id || '', error: msg });
            job.failed_items.push(item);
            job.results.push({ file_id: item?.file_id || '', status: 'error', error: msg });
            if (!continueOnError) break;
          }
          job.completed += 1;
        }
        if (job.succeeded > 0) setMeta(driveDb, 'cloud_links_updated_at', new Date().toISOString());
        foldersCache = null;
        job.current_item = '';
        job.status = job.cancelled ? 'cancelled' : (job.failed > 0 ? 'partial' : 'done');
        job.finished_at = new Date().toISOString();
      }).catch(err => {
        foldersCache = null;
        job.status = 'error';
        job.auth_required = isAuthError(err);
        job.errors.push({ id: 'job', error: String(err?.message || err) });
        job.finished_at = new Date().toISOString();
      });
      return json(res, 202, { ok: true, async: true, job_id: job.id, job });
    }

    const results = [];
    let errorMessage = null;
    await withSerialWrite(async () => {
      for (const item of items) {
        try {
          const r = await executeOne(item);
          if (r.status !== 'skipped_invalid') results.push(r);
        } catch (err) {
          errorMessage = String(err?.message || err);
          results.push({ file_id: String(item?.file_id || ''), status: 'error', error: errorMessage });
          break;
        }
      }
    });
    if (results.some(r => r.status === 'organized')) {
      setMeta(driveDb, 'cloud_links_updated_at', now);
    }
    if (errorMessage) {
      return json(res, 500, { ok: false, error: errorMessage, results });
    }
    return json(res, 200, { ok: true, results });
  }

  async function handleTrashRestore(req, res) {
    if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
    let body;
    try { body = await readJsonBody(req); } catch (err) { return fail(res, err.status || 400, err.message); }
    const fileIds = Array.isArray(body?.file_ids) ? body.file_ids.map(String) : [];
    const targetDir = String(body?.target_dir || 'Actress/_restored').replace(/^\/+|\/+$/g, '');
    if (!fileIds.length) return fail(res, 400, 'file_ids required');

    const b = getBackend();
    const now = new Date().toISOString();
    const results = [];
    await withSerialWrite(async () => {
      for (const fid of fileIds) {
        const row = driveDb.prepare('SELECT * FROM cloud_files WHERE file_id = ?').get(fid);
        if (!row) continue;
        // Try restoring to last known before_json parent_id/path from cloud_ops_log if available
        const lastLog = driveDb.prepare(`
          SELECT before_json FROM cloud_ops_log
          WHERE file_id = ? AND action LIKE 'isolate_%'
          ORDER BY created_at DESC LIMIT 1
        `).get(fid);
        let beforeObj = null;
        try { beforeObj = lastLog?.before_json ? JSON.parse(lastLog.before_json) : null; } catch { beforeObj = null; }
        const destFolderId = beforeObj?.parent_id
          || await ensureFolderPath(b, targetDir.split('/').filter(Boolean));
        const destPath = beforeObj?.path || `${targetDir}/${row.name}`;

        await b.moveMany([fid], destFolderId);
        const afterRaw = await b.getRaw(fid).catch(() => null);
        const restored = afterRaw?.file || afterRaw || null;
        if (!restored || String(restored.parent_id || '') !== destFolderId) {
          throw new Error(`RESTORE_READBACK_FAILED:${fid}`);
        }
        upsertCloudFile(driveDb, {
          ...row,
          parent_id: destFolderId,
          path: destPath,
          trashed: false,
          updated_at: now,
          verified_at: now,
        }, { now });
        appendOpsLog(driveDb, {
          source: 'drive-manager:8792',
          action: 'trash_restore',
          fileId: fid,
          before: { path: row.path, trashed: row.trashed },
          after: { path: destPath, parent_id: destFolderId, trashed: 0 },
          readbackOk: true,
          now,
        });
        results.push({ file_id: fid, status: 'restored', path: destPath });
      }
    });
    if (results.some(r => r.status === 'restored')) setMeta(driveDb, 'cloud_links_updated_at', now);
    return json(res, 200, { ok: true, results });
  }

  async function handleTrashPurge(req, res) {
    if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
    let body;
    try { body = await readJsonBody(req); } catch (err) { return fail(res, err.status || 400, err.message); }
    if (body?.confirm !== true || body?.confirmation_token !== 'PERMANENT_DELETE') {
      return fail(res, 400, 'explicit PERMANENT_DELETE confirmation required');
    }
    const fileIds = Array.isArray(body?.file_ids) ? body.file_ids.map(String) : [];
    if (!fileIds.length) return fail(res, 400, 'file_ids required');

    const b = getBackend();
    const now = new Date().toISOString();
    const results = [];
    await withSerialWrite(async () => {
      for (const fid of fileIds) {
        const row = driveDb.prepare('SELECT * FROM cloud_files WHERE file_id = ?').get(fid);
        const isInTrash = Boolean(row && (row.trashed === 1 || String(row.path || '').startsWith('_trash/')));
        if (!isInTrash) {
          throw new Error(`REFUSE_PURGE_NON_TRASH:${fid}`);
        }
        await b.remove(fid);
        let gone = false;
        try {
          const check = await b.getRaw(fid);
          gone = !check || !check.file;
        } catch (err) {
          const code = String(err.code || err.message || '');
          if (code.includes('FILE_NOT_FOUND') || code.includes('FILE_IN_RECYCLE_BIN')) gone = true;
          else throw err;
        }
        if (!gone) throw new Error(`PURGE_READBACK_STILL_EXISTS:${fid}`);
        deleteCloudFile(driveDb, fid);
        appendOpsLog(driveDb, {
          source: 'drive-manager:8792',
          action: 'trash_purge_permanent',
          fileId: fid,
          before: row,
          after: null,
          readbackOk: true,
          now,
        });
        results.push({ file_id: fid, status: 'purged' });
      }
    });
    if (results.some(r => r.status === 'purged')) setMeta(driveDb, 'cloud_links_updated_at', now);
    return json(res, 200, { ok: true, results });
  }

  let foldersCache = null;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;
    if (handleUiPrefsRequest(root, req, res, pathname, { port: server.address()?.port || null })) return;
    if (await handlePikPakAuthRoutes(req, res, pathname, { localWriteAllowed })) return;
    if (req.method === 'POST' && (pathname === '/api/sync-folder' || pathname === '/api/organize/execute' || pathname === '/api/dedup/isolate' || pathname === '/api/dedup/isolate-batch' || pathname === '/api/trash/restore' || pathname === '/api/trash/purge')) {
      foldersCache = null;
    }

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        return json(res, 200, { ok: true, service: 'drive-manager' });
      }
      if (req.method === 'GET' && pathname === '/api/overview') {
        return json(res, 200, buildOverview());
      }
      if (req.method === 'GET' && pathname === '/api/browse') {
        return json(res, 200, queryBrowse(url));
      }
      if (req.method === 'GET' && pathname === '/api/folders') {
        const nowTs = Date.now();
        if (foldersCache && (nowTs - foldersCache.ts) < 15000) {
          return json(res, 200, { ok: true, folders: foldersCache.folders, cached: true });
        }
        const rows = driveDb.prepare(`
          SELECT path, kind, COALESCE(size, 0) AS size
          FROM cloud_files
          WHERE trashed = 0 AND path IS NOT NULL AND path != ''
        `).all();
        const treeMap = new Map();
        for (const r of rows) {
          const parts = String(r.path || '').split('/').filter(Boolean);
          if (!parts.length) continue;
          const depthMax = r.kind === 'folder' ? Math.min(3, parts.length) : Math.min(3, parts.length - 1);
          for (let d = 1; d <= depthMax; d++) {
            const p = parts.slice(0, d).join('/');
            let node = treeMap.get(p);
            if (!node) {
              node = { path: p, name: parts[d - 1], depth: d, parent: d > 1 ? parts.slice(0, d - 1).join('/') : '', count: 0, bytes: 0 };
              treeMap.set(p, node);
            }
            if (r.kind === 'file') {
              node.count += 1;
              node.bytes += Number(r.size || 0);
            }
          }
        }
        const folders = [...treeMap.values()].sort((a, b) => a.depth - b.depth || b.bytes - a.bytes || a.name.localeCompare(b.name));
        const sliced = folders.slice(0, 420);
        foldersCache = { ts: Date.now(), folders: sliced };
        return json(res, 200, { ok: true, folders: sliced });
      }
      if (req.method === 'GET' && pathname === '/api/dedup') {
        const level = url.searchParams.get('level') || null;
        const status = url.searchParams.get('status') || 'open';
        const safety = String(url.searchParams.get('safety') || '').trim();
        const subtype = String(url.searchParams.get('subtype') || '').trim();
        const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
        const page = Math.max(1, Number(url.searchParams.get('page') || 1));
        const pageSize = Math.min(200, Math.max(10, Number(url.searchParams.get('page_size') || 50)));
        const allGroups = listDedupGroups(driveDb, {
          level: level || null,
          status: status === 'all' ? null : status,
        }).map(parseGroupRow);
        const subtypesMap = {};
        let safeAutoGroups = 0;
        for (const g of allGroups) {
          const sub = g.evidence?.subtype || 'other';
          subtypesMap[sub] = (subtypesMap[sub] || 0) + 1;
          if (g.status === 'open' && g.evidence?.safety === 'safe_auto') safeAutoGroups += 1;
        }
        const filtered = allGroups.filter(g => {
          const ev = g.evidence || {};
          if (safety && (ev.safety || '') !== safety) return false;
          if (subtype && (ev.subtype || '') !== subtype) return false;
          if (q) {
            const hay = [
              g.group_id,
              g.key_hash,
              ev.keeper?.name,
              ev.keeper?.path,
              ...(ev.targets || []).map(t => `${t.name || ''} ${t.path || ''}`),
            ].join(' ').toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
        const sortBy = String(url.searchParams.get('sort') || 'reclaim_desc').trim();
        if (sortBy === 'reclaim_asc') {
          filtered.sort((a, b) => (Number(a.reclaimable_bytes) || 0) - (Number(b.reclaimable_bytes) || 0));
        } else if (sortBy === 'count_desc') {
          filtered.sort((a, b) => ((b.evidence?.targets?.length || 0) - (a.evidence?.targets?.length || 0)) || ((Number(b.reclaimable_bytes) || 0) - (Number(a.reclaimable_bytes) || 0)));
        } else {
          filtered.sort((a, b) => (Number(b.reclaimable_bytes) || 0) - (Number(a.reclaimable_bytes) || 0));
        }
        const total = filtered.length;
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        const safePage = Math.min(page, totalPages);
        const totalReclaimable = filtered.reduce((sum, g) => sum + (Number(g.reclaimable_bytes) || 0), 0);
        const statusGroups = listDedupGroups(driveDb, {
          level: null,
          status: status === 'all' ? null : status,
        });
        const levelTotals = {
          all: { count: 0, bytes: 0 },
          L1: { count: 0, bytes: 0 },
          L2: { count: 0, bytes: 0 },
          L3: { count: 0, bytes: 0 },
          L4: { count: 0, bytes: 0 },
        };
        for (const sg of statusGroups) {
          const lv = String(sg.level || '').toUpperCase();
          const b = Number(sg.reclaimable_bytes) || 0;
          levelTotals.all.count += 1;
          levelTotals.all.bytes += b;
          if (levelTotals[lv]) {
            levelTotals[lv].count += 1;
            levelTotals[lv].bytes += b;
          }
        }
        return sendJsonCompressed(req, res, 200, {
          ok: true,
          total,
          page: safePage,
          page_size: pageSize,
          total_pages: totalPages,
          safe_auto_groups: safeAutoGroups,
          total_reclaimable_bytes: totalReclaimable,
          level_totals: levelTotals,
          subtypes: subtypesMap,
          groups: filtered.slice((safePage - 1) * pageSize, safePage * pageSize),
        });
      }
      if (req.method === 'GET' && pathname === '/api/actors') {
        const names = new Set();
        try {
          const rows = driveDb.prepare("SELECT DISTINCT path FROM cloud_files WHERE trashed = 0 AND path LIKE 'Actress/%'").all();
          for (const r of rows) {
            const parts = String(r.path || '').split('/');
            if (parts[1] && parts[1] !== 'Unknown') names.add(parts[1]);
          }
        } catch { /* ignore */ }
        try {
          const exDb = getExplorerDb();
          if (exDb) {
            try {
              const aRows = exDb.prepare('SELECT DISTINCT name FROM actors ORDER BY name LIMIT 600').all();
              for (const a of aRows) if (a.name) names.add(String(a.name));
            } catch { /* schema may differ */ } finally { exDb.close(); }
          }
        } catch { /* ignore */ }
        return json(res, 200, { ok: true, actors: [...names].sort((a, b) => a.localeCompare(b)) });
      }
      if (req.method === 'POST' && pathname === '/api/dedup/audit') {
        if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
        const exDb = getExplorerDb();
        try {
          const audit = runFullDedupAudit(driveDb, { root, explorerDb: exDb, persist: true });
          return json(res, 200, { ok: true, summary: audit.summary });
        } finally {
          exDb?.close();
        }
      }
      if (req.method === 'POST' && pathname === '/api/dedup/isolate') {
        return await handleIsolateDedup(req, res);
      }
      if (req.method === 'POST' && pathname === '/api/dedup/isolate-batch') {
        return await handleIsolateBatch(req, res);
      }
      if (req.method === 'POST' && pathname === '/api/dedup/swap-keeper') {
        if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
        const body = await readJsonBody(req);
        const groupId = String(body?.group_id || '').trim();
        const keeperFileId = String(body?.keeper_file_id || '').trim();
        if (!groupId || !keeperFileId) return fail(res, 400, 'group_id and keeper_file_id required');
        const existing = driveDb.prepare('SELECT * FROM dedup_groups WHERE group_id = ?').get(groupId);
        if (!existing) return fail(res, 404, 'dedup group not found');
        const updated = applyKeeperOverride(existing, keeperFileId);
        return json(res, 200, { ok: true, group: parseGroupRow(updated) });
      }
      if (req.method === 'GET' && pathname.startsWith('/api/jobs/')) {
        const jobId = pathname.slice('/api/jobs/'.length).trim();
        const job = jobs.get(jobId);
        if (!job) return fail(res, 404, 'job not found');
        return json(res, 200, { ok: true, job });
      }
      if (req.method === 'POST' && /^\/api\/jobs\/[^/]+\/cancel$/.test(pathname)) {
        if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
        const jobId = pathname.split('/')[3];
        const job = jobs.get(jobId);
        if (!job) return fail(res, 404, 'job not found');
        job.cancelled = true;
        return json(res, 200, { ok: true, job });
      }
      if (req.method === 'POST' && pathname === '/api/dedup/dismiss') {
        if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
        const body = await readJsonBody(req);
        const groupId = String(body?.group_id || '').trim();
        if (!groupId) return fail(res, 400, 'group_id required');
        const nextStatus = body?.status === 'open' ? 'open' : 'dismissed';
        driveDb.prepare('UPDATE dedup_groups SET status = ?, updated_at = ? WHERE group_id = ?')
          .run(nextStatus, new Date().toISOString(), groupId);
        return json(res, 200, { ok: true, group_id: groupId, status: nextStatus });
      }
      if (req.method === 'POST' && pathname === '/api/sync-folder') {
        return await handleSyncFolder(req, res);
      }
      if (req.method === 'POST' && pathname === '/api/play') {
        return await handlePlay(req, res);
      }
      if (req.method === 'POST' && pathname === '/api/organize/preview') {
        return await handleOrganizePreview(req, res);
      }
      if (req.method === 'POST' && pathname === '/api/organize/execute') {
        return await handleOrganizeExecute(req, res);
      }
      if (req.method === 'GET' && pathname === '/api/trash') {
        const items = driveDb.prepare(`
          SELECT file_id, parent_id, name, path, kind, size, sha1, updated_at
          FROM cloud_files
          WHERE trashed = 1 OR path LIKE '_trash/%'
          ORDER BY COALESCE(size, 0) DESC, path ASC
          LIMIT 500
        `).all();
        const totalBytes = items.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
        return json(res, 200, { ok: true, total: items.length, total_bytes: totalBytes, items });
      }
      if (req.method === 'POST' && pathname === '/api/trash/restore') {
        return await handleTrashRestore(req, res);
      }
      if (req.method === 'POST' && pathname === '/api/trash/purge') {
        return await handleTrashPurge(req, res);
      }
      if (req.method === 'GET' && pathname === '/api/ops-log') {
        const limit = Number(url.searchParams.get('limit') || 100);
        return json(res, 200, { ok: true, items: listOpsLog(driveDb, { limit }) });
      }
      if (req.method === 'GET' && pathname === '/api/services-status') {
        return json(res, 200, { ok: true, services: await checkServicesStatus([8790, 8791, 8792, 8793]) });
      }
      if (req.method === 'POST' && pathname === '/api/ensure-services') {
        if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
        const body = await readJsonBody(req).catch(() => ({}));
        const targets = Array.isArray(body?.targets) ? body.targets : [8790, 8791, 8793];
        const services = await ensureWorkspaceServices({ root, targets });
        return json(res, 200, { ok: true, services });
      }
      if (req.method === 'POST' && pathname === '/api/autopilot/run') {
        if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
        const body = await readJsonBody(req);
        const result = await runAutopilot({
          root,
          dbPath,
          explorerDbPath,
          mode: body?.mode === 'full' ? 'full' : 'delta',
          offline: body?.offline !== false,
          apply: Boolean(body?.apply),
          includePlans: false,
          backend: backend || undefined,
        });
        return json(res, 200, { ok: true, summary: result.summary, cloud_writes: result.cloud_writes });
      }

      // Static frontend assets
      if (req.method === 'GET') {
        if (serveSharedAsset(root, pathname, res)) return;
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(PUBLIC_DIR, relPath);
        if (!resolved.startsWith(PUBLIC_DIR) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
          return fail(res, 404, 'Not found');
        }
        const extName = path.extname(resolved).toLowerCase();
        res.writeHead(200, {
          'Content-Type': CONTENT_TYPES[extName] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        fs.createReadStream(resolved).pipe(res);
        return;
      }

      return fail(res, 405, 'Method not allowed');
    } catch (error) {
      if (isAuthError(error)) {
        return fail(res, 401, error.code || 'UNAUTHENTICATED', {
          auth_required: true,
          hint: 'PikPak CLI 未登录或会话已过期，请在浏览器或通过设备码完成授权后重试。',
        });
      }
      return fail(res, 500, String(error?.message || error || 'INTERNAL_ERROR'));
    }
  });

  server.on('close', () => {
    try { driveDb.close(); } catch { /* already closed */ }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server;
}

export function driveManagerAddress(server) {
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

async function main() {
  const args = process.argv.slice(2);
  const portIdx = args.indexOf('--port');
  const port = portIdx >= 0 && args[portIdx + 1] ? Number(args[portIdx + 1]) : Number(process.env.DRIVE_MANAGER_PORT || 8792);
  const server = await createDriveManagerServer({ port });
  const baseUrl = driveManagerAddress(server);
  console.log(`PikPak Drive Manager listening on ${baseUrl}`);
  if (args.includes('--open')) {
    const child = spawn('cmd', ['/c', 'start', '', baseUrl], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  }
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1200).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGBREAK', shutdown);
  startParentWatchdog({ onParentGone: shutdown });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(err => {
    if (err?.code === 'EADDRINUSE') {
      console.error(`Port ${process.env.DRIVE_MANAGER_PORT || 8792} is already in use.`);
      process.exit(2);
    }
    console.error(err);
    process.exit(1);
  });
}
