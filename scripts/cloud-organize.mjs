#!/usr/bin/env node
/**
 * Rule-based PikPak organization planner.
 *
 *   plan   read a completed scan, write plan JSON + readable report (no cloud writes)
 *   apply  execute the plan serially with per-step read-back and a JSONL log
 *   verify compare current cloud state with the plan
 *
 * Current scope: mytwitter. My Pack / root scopes are added in later phases.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createNameParser, buildArchiveName, parseDate, parseResolution, stopTokens, compactName, tokenize } from './lib/name-parse.mjs';
import { createDownloadsBackend } from './lib/pikpak-downloads.mjs';
import { femaleActors } from './lib/magnet-search.mjs';
import { parseCsv } from './build-cloud-links.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SCAN = path.join(ROOT, 'runs/cloud-organize-baseline-20261117');
const OUT_DIR = path.join(ROOT, 'data/cloud-organize');
const CATALOG = path.join(ROOT, 'data/catalog.sqlite');
const VIDEO_EXT = /\.(?:mp4|m4v|mkv|avi|mov|wmv)$/i;

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function fail(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Reconstruct files, folders and paths from a completed pikpak-scan directory. */
export function readScan(scanDir) {
  const checkpointPath = path.join(scanDir, 'checkpoint.json');
  if (!fs.existsSync(checkpointPath)) throw fail('SCAN_CHECKPOINT_MISSING', checkpointPath);
  const checkpoint = readJson(checkpointPath);
  const rootId = checkpoint.options?.rootId;
  if (!rootId) throw fail('SCAN_ROOT_MISSING');
  const files = new Map();
  const folders = new Map();
  for (const directory of Object.values(checkpoint.directories || {})) {
    if (!directory.complete) throw fail('SCAN_INCOMPLETE', directory.name || directory.parent_id);
    for (const ref of directory.page_refs || []) {
      const page = readJson(path.join(scanDir, ref));
      for (const item of page.files || []) {
        const record = {
          id: item.id,
          parent_id: item.parent_id,
          name: item.name,
          kind: item.kind,
          size: Number(item.size) || 0,
          duration: Number(item.params?.duration) || 0,
          width: Number(item.params?.width) || 0,
          height: Number(item.params?.height) || 0,
          hash: item.hash || null,
        };
        if (item.kind === 'drive#folder') folders.set(record.id, record);
        else files.set(record.id, record);
      }
    }
  }
  // The scanned root itself is not returned as a parent entry.
  for (const [id, directory] of Object.entries(checkpoint.directories || {})) {
    if (id === rootId) continue;
    if (!folders.has(id)) {
      folders.set(id, {
        id, parent_id: rootId, name: directory.name, kind: 'drive#folder',
        size: 0, duration: 0, width: 0, height: 0, hash: null,
      });
    }
  }
  function folderName(id) {
    if (id === rootId) return '';
    return folders.get(id)?.name || '';
  }
  function chain(id) {
    const names = [];
    let current = id;
    const seen = new Set();
    while (current && current !== rootId && !seen.has(current)) {
      seen.add(current);
      const folder = folders.get(current);
      if (!folder) break;
      names.unshift(folder.name);
      current = folder.parent_id;
    }
    return names;
  }
  const fileList = [...files.values()].map(file => ({
    ...file,
    path: [...chain(file.parent_id), file.name].join('/'),
  }));
  const folderList = [...folders.values()].map(folder => ({
    ...folder,
    path: chain(folder.id).join('/'),
  }));
  return {
    root_id: rootId,
    scan_dir: scanDir,
    read_at_utc: checkpoint.updated_at_utc || checkpoint.started_at_utc || null,
    files: fileList,
    folders: folderList,
  };
}

export function loadCatalogParser(catalogPath = CATALOG) {
  const performers = [];
  const studios = [];
  if (fs.existsSync(catalogPath)) {
    const db = new DatabaseSync(catalogPath, { readOnly: true });
    try {
      const byId = new Map();
      for (const row of db.prepare('SELECT id, name FROM performers').all()) {
        const entry = { name: row.name, aliases: [] };
        byId.set(row.id, entry);
        performers.push(entry);
      }
      for (const row of db.prepare('SELECT performer_id, alias FROM performer_aliases').all()) {
        byId.get(row.performer_id)?.aliases.push(row.alias);
      }
      for (const row of db.prepare('SELECT id, name FROM studios').all()) {
        studios.push({ name: row.name, aliases: [row.id] });
      }
    } finally {
      db.close();
    }
  }
  return createNameParser({ performers, studios });
}

/**
 * Structural rename for already-canonical found names: keep studio/title/actors
 * exactly as written, remove @handle and Post date, unwrap Release date.
 * Returns null when the name does not contain the expected TwitterClip marker.
 */
export function structuralFoundName(name) {
  const extension = path.extname(name) || '.mp4';
  const stem = name.slice(0, name.length - extension.length);
  const fields = stem.split('-');
  const clipIndex = fields.findIndex(field => /^TwitterClip$/i.test(field.trim()));
  if (clipIndex < 2) return null;
  if (!fields[0]?.trim() || !fields.slice(1, clipIndex - 1).join('-').trim()) return null;
  const kept = [];
  for (const raw of fields) {
    const field = raw.trim();
    if (/^@/.test(field)) continue;
    if (/^Post(?:ed)?\d{4}[.\-]\d{1,2}[.\-]\d{1,2}$/i.test(field)) continue;
    if (/^Release[sd]?\d{4}[.\-]\d{1,2}[.\-]\d{1,2}$/i.test(field)) {
      kept.push(field.replace(/^Release[sd]?/i, ''));
      continue;
    }
    kept.push(raw);
  }
  return `${kept.join('-')}${extension}`;
}

/**
 * Structural fallback for found names whose studio or actors are outside the
 * catalog: keep the existing field order, drop @handle/Post.
 */
function fallbackFoundName(name) {
  const extension = path.extname(name) || '.mp4';
  const fields = name.slice(0, name.length - extension.length).split('-');
  const clipIndex = fields.findIndex(field => /^TwitterClip$/i.test(field.trim()));
  if (clipIndex < 2) return null;
  const studio = fields[0]?.trim();
  const title = fields.slice(1, clipIndex - 1).join('-').trim();
  const actorField = fields[clipIndex - 1]?.trim();
  if (!studio || !title || !actorField) return null;
  const actors = actorField.split('&').map(value => value.trim()).filter(Boolean);
  const hasRelease = /(?:^|-)Release\d{4}[.\-]\d{1,2}[.\-]\d{1,2}/i.test(name);
  return {
    studio,
    title,
    actors,
    date: hasRelease ? parseDate(name) : null,
    resolution: parseResolution(name),
    isClip: true,
    extension,
  };
}

function uniqueTarget(baseName, taken, extension) {
  let candidate = baseName;
  let index = 2;
  const stem = baseName.slice(0, baseName.length - extension.length);
  while (taken.has(candidate.toLowerCase())) {
    candidate = `${stem}_${index}${extension}`;
    index += 1;
  }
  return candidate;
}

/** Build the My Twitter plan from a completed scan. Read-only. */
export function planMyTwitter({ scanDir = path.join(DEFAULT_SCAN, 'mytwitter'), parser = loadCatalogParser(), now = new Date() } = {}) {
  const scan = readScan(scanDir);
  const rootId = scan.root_id;
  const found = scan.folders.find(folder => folder.name === 'found' && folder.parent_id === rootId);
  const toFind = scan.folders.find(folder => folder.name === 'to-find' && folder.parent_id === rootId);
  if (!found) throw fail('FOUND_FOLDER_MISSING');
  const actions = [];
  const holds = [];
  const skips = [];
  const conflicts = [];
  const videos = scan.files.filter(file => VIDEO_EXT.test(file.name));
  const foldersById = new Map(scan.folders.map(folder => [folder.id, folder]));

  if (!toFind) {
    actions.push({ kind: 'mkdir', name: 'to-find', parent_id: rootId, ref: 'to-find' });
  }
  const toFindRef = toFind ? toFind.id : 'to-find';

  // Names already present under each parent, used for conflict detection.
  const takenByParent = new Map();
  const addTaken = (parentId, name, file) => {
    if (!takenByParent.has(parentId)) takenByParent.set(parentId, new Map());
    takenByParent.get(parentId).set(name.toLowerCase(), file);
  };
  for (const file of scan.files) addTaken(file.parent_id, file.name, file);

  for (const file of videos) {
    const folder = foldersById.get(file.parent_id);
    if (file.parent_id !== found.id && folder?.path !== 'found') continue;
    if (file.parent_id !== found.id) {
      holds.push({ file_id: file.id, name: file.name, reason: 'FOUND_SUBFOLDER_UNSUPPORTED' });
      continue;
    }
    let target = structuralFoundName(file.name);
    if (!target) {
      let parsed;
      try { parsed = parser.parseName(file.name); } catch { parsed = null; }
      if (!parsed || !parsed.studio || !parsed.title) parsed = fallbackFoundName(file.name);
      if (!parsed || !parsed.studio || !parsed.title) {
        holds.push({ file_id: file.id, name: file.name, reason: 'NAMING_MISSING_EVIDENCE' });
        continue;
      }
      try {
        target = buildArchiveName({ ...parsed, isClip: true });
      } catch (error) {
        holds.push({ file_id: file.id, name: file.name, reason: error.code || 'NAMING_FAILED' });
        continue;
      }
    }
    if (target.includes('@')) {
      holds.push({ file_id: file.id, name: file.name, reason: 'HANDLE_REMAINS', target });
      continue;
    }
    if (target === file.name) {
      skips.push({ file_id: file.id, name: file.name, reason: 'ALREADY_CANONICAL' });
      continue;
    }
    const extension = path.extname(target);
    let finalTarget = target;
    const existing = takenByParent.get(file.parent_id)?.get(target.toLowerCase());
    if (existing && existing.id !== file.id) {
      const sameContent = existing.size === file.size && existing.duration === file.duration;
      if (sameContent) {
        skips.push({
          file_id: file.id, name: file.name, reason: 'DUPLICATE_CONTENT',
          duplicate_of: existing.id, target,
        });
        continue;
      }
      finalTarget = uniqueTarget(target, new Set([...takenByParent.get(file.parent_id).keys()]), extension);
      conflicts.push({
        file_id: file.id, name: file.name, target, resolved: finalTarget,
        existing: { id: existing.id, name: existing.name },
      });
    }
    addTaken(file.parent_id, finalTarget, file);
    actions.push({
      kind: 'rename',
      file_id: file.id,
      parent_id: file.parent_id,
      from_name: file.name,
      to_name: finalTarget,
      size: file.size,
      duration: file.duration,
      target_path: `found/${finalTarget}`,
    });
  }

  // Root-level original tweet names move under to-find. x.com_* folders move whole.
  for (const folder of scan.folders) {
    if (folder.parent_id !== rootId) continue;
    if (!/^x\.com_/.test(folder.name)) continue;
    actions.push({
      kind: 'move', file_id: folder.id, is_folder: true,
      from_parent_id: rootId, to_parent_id: toFindRef,
      name: folder.name, target_path: `to-find/${folder.name}`,
    });
  }
  for (const file of videos) {
    if (file.parent_id !== rootId) continue;
    const existing = takenByParent.get(toFindRef)?.get(file.name.toLowerCase());
    if (existing && existing.id !== file.id) {
      holds.push({ file_id: file.id, name: file.name, reason: 'TO_FIND_NAME_CONFLICT' });
      continue;
    }
    actions.push({
      kind: 'move', file_id: file.id, is_folder: false,
      from_parent_id: rootId, to_parent_id: toFindRef,
      name: file.name, size: file.size, duration: file.duration,
      target_path: `to-find/${file.name}`,
    });
  }

  const renameCount = actions.filter(action => action.kind === 'rename').length;
  const moveFiles = actions.filter(action => action.kind === 'move' && !action.is_folder).length;
  const moveFolders = actions.filter(action => action.kind === 'move' && action.is_folder).length;
  const timestamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
  const plan = {
    version: 1,
    plan_id: `cloud-organize-mytwitter-${timestamp}`,
    scope: 'mytwitter',
    created_at_utc: now.toISOString(),
    scan_dir: path.relative(ROOT, scanDir).replace(/\\/g, '/'),
    scan_read_at_utc: scan.read_at_utc,
    root_id: rootId,
    folders: { found: found.id, to_find: toFind?.id || null },
    actions,
    holds,
    skips,
    conflicts,
    summary: {
      videos_seen: videos.length,
      rename: renameCount,
      move_files: moveFiles,
      move_folders: moveFolders,
      holds: holds.length,
      skips: skips.length,
      conflicts: conflicts.length,
    },
  };
  return plan;
}

export function planReport(plan) {
  const lines = [];
  lines.push(`# 云盘整理计划 — My Twitter`);
  lines.push('');
  lines.push(`- plan_id：\`${plan.plan_id}\``);
  lines.push(`- 生成时间：${plan.created_at_utc}`);
  lines.push(`- 扫描：\`${plan.scan_dir}\`（读取于 ${plan.scan_read_at_utc}）`);
  lines.push(`- 云盘写入：**未执行**（plan 阶段只读）`);
  lines.push('');
  lines.push('## 汇总');
  lines.push('');
  lines.push('| 项 | 数量 |');
  lines.push('|---|---:|');
  lines.push(`| 扫描视频 | ${plan.summary.videos_seen} |`);
  lines.push(`| found 去 @ 重命名 | ${plan.summary.rename} |`);
  lines.push(`| to-find 归集文件 | ${plan.summary.move_files} |`);
  lines.push(`| to-find 归集目录 | ${plan.summary.move_folders} |`);
  lines.push(`| hold | ${plan.summary.holds} |`);
  lines.push(`| 跳过 | ${plan.summary.skips} |`);
  lines.push(`| 目标名冲突 | ${plan.summary.conflicts} |`);
  lines.push('');
  if (plan.summary.rename) {
    lines.push('## found 重命名（前 30 条）');
    lines.push('');
    lines.push('| 原文件名 | 目标文件名 |');
    lines.push('|---|---|');
    for (const action of plan.actions.filter(item => item.kind === 'rename').slice(0, 30)) {
      lines.push(`| ${action.from_name.replace(/\|/g, '\\|')} | ${action.to_name.replace(/\|/g, '\\|')} |`);
    }
    lines.push('');
  }
  if (plan.summary.move_files || plan.summary.move_folders) {
    lines.push('## to-find 归集（前 20 条）');
    lines.push('');
    lines.push('| 对象 | 目标 |');
    lines.push('|---|---|');
    for (const action of plan.actions.filter(item => item.kind !== 'rename').slice(0, 20)) {
      const target = action.target_path || `${action.name}/`;
      lines.push(`| ${String(action.name || '').replace(/\|/g, '\\|')} | ${target.replace(/\|/g, '\\|')} |`);
    }
    lines.push('');
  }
  if (plan.holds.length) {
    lines.push('## 待人工确认（hold）');
    lines.push('');
    lines.push('| 文件名 | 原因 |');
    lines.push('|---|---|');
    for (const hold of plan.holds.slice(0, 30)) {
      lines.push(`| ${hold.name.replace(/\|/g, '\\|')} | ${hold.reason} |`);
    }
    lines.push('');
  }
  if (plan.conflicts.length) {
    lines.push('## 目标名冲突（不覆盖）');
    lines.push('');
    lines.push('| 原文件名 | 冲突目标 | 解决 |');
    lines.push('|---|---|---|');
    for (const conflict of plan.conflicts) {
      lines.push(`| ${conflict.name.replace(/\|/g, '\\|')} | ${conflict.target.replace(/\|/g, '\\|')} | ${conflict.resolved.replace(/\|/g, '\\|')} |`);
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

function logLine(stream, payload) {
  stream.write(`${JSON.stringify(payload)}\n`);
}

function actionKey(action) {
  return `${action.kind}:${action.file_id || action.name || ''}:${action.to_name || ''}:${action.to_parent_id || ''}`;
}

/** Read a previous apply log and return action keys that completed successfully. */
export function appliedActionKeys(logPath) {
  const keys = new Set();
  if (!logPath || !fs.existsSync(logPath)) return keys;
  for (const line of fs.readFileSync(logPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.status === 'ok' && entry.action) keys.add(actionKey(entry.action));
    } catch { /* ignore malformed log line */ }
  }
  return keys;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function listingHas(backend, parentId, fileId) {
  let token = '';
  const seen = new Set();
  do {
    const result = await backend.list(parentId, token);
    if ((result?.files || []).some(item => item.id === fileId)) return true;
    token = result?.next_page_token || '';
    if (token && seen.has(token)) break;
    if (token) seen.add(token);
  } while (token);
  return false;
}

async function parentConfirmed(backend, fileId, parentId) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const raw = await backend.getRaw(fileId);
      const file = raw?.file || raw;
      if (file?.parent_id === parentId) return true;
    } catch { /* retry */ }
    if (await listingHas(backend, parentId, fileId)) return true;
    if (attempt < 2) await sleep(400);
  }
  return false;
}

async function getRawRetry(backend, fileId) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await backend.getRaw(fileId);
    } catch (error) {
      lastError = error;
      if (!['FILE_NOT_FOUND', 'CLI_FAILED', 'TIMEOUT', 'NETWORK_ERROR', 'REQUEST_FAILED'].includes(error.code)) throw error;
      if (attempt < 2) await sleep(500);
    }
  }
  throw lastError;
}

/** Execute actions serially; any failure stops the run. */
export async function applyActions(plan, {
  backend = createDownloadsBackend(),
  logPath = path.join(OUT_DIR, `log-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')}.jsonl`),
  skipKeys = new Set(),
} = {}) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const log = fs.createWriteStream(logPath, { flags: 'a' });
  const results = [];
  const folderRefs = new Map();
  if (plan.folders?.to_find) folderRefs.set('to-find', plan.folders.to_find);
  let actressRootId = null;
  let actressFolders = null;
  const resolveArchiveParent = async action => {
    const ref = action.to_parent_id;
    if (folderRefs.has(ref)) return folderRefs.get(ref);
    if (actressFolders === null) {
      actressRootId = plan.actress_root_id || null;
      try {
        if (actressRootId) await listAll(backend, actressRootId);
        else actressRootId = await findChildFolder(backend, '', 'Actress');
      } catch (error) {
        if (error.code !== 'FILE_NOT_FOUND') throw error;
        actressRootId = await findChildFolder(backend, '', 'Actress');
      }
      if (!actressRootId) throw fail('ACTRESS_ROOT_MISSING');
      actressFolders = new Map((await listAll(backend, actressRootId))
        .filter(item => item.kind === 'drive#folder' || item.type === 'folder' || item.mime_type === 'folder')
        .map(item => [item.name, item.id]));
    }
    const actor = String(action.target_path || '').split('/')[1];
    if (actor && actressFolders.has(actor)) return actressFolders.get(actor);
    if (!actor) throw fail('ARCHIVE_ACTOR_MISSING');
    const created = await backend.mkdir(actor, actressRootId);
    const id = created?.id || created?.file?.id;
    if (!id) throw fail('ACTRESS_FOLDER_UNCONFIRMED');
    actressFolders.set(actor, id);
    return id;
  };
  const processArchiveGroup = async (group, firstAction) => {
    const pending = group.filter(action => !skipKeys.has(actionKey(action)));
    const groupResults = group
      .filter(action => skipKeys.has(actionKey(action)))
      .map(action => ({ action, status: 'skipped', reason: 'ALREADY_APPLIED' }));
    if (!pending.length) return groupResults;
    const targetParent = await resolveArchiveParent(firstAction);
    let items = await listAll(backend, targetParent);
    const byName = new Map(items.map(item => [item.name, item]));
    const byId = new Map(items.map(item => [item.id, item]));
    const moveIds = [];
    const toRename = [];
    const complete = new Map();
    for (const action of pending) {
      const existing = byName.get(action.target_name);
      if (existing) {
        if (existing.id !== action.file_id) throw fail('ARCHIVE_TARGET_EXISTS');
        if (action.size && existing.size && String(existing.size) !== String(action.size)) {
          throw fail('ARCHIVE_SIZE_MISMATCH');
        }
        complete.set(action.file_id, { id: existing.id, name: existing.name, idempotent: true });
        continue;
      }
      if (byId.has(action.file_id)) {
        toRename.push(action);
      } else {
        moveIds.push(action.file_id);
      }
    }
    if (moveIds.length) {
      const needed = pending.filter(action => !complete.has(action.file_id));
      const targetHasNeeded = async () => {
        try {
          const current = await listAll(backend, targetParent);
          const ids = new Set(current.map(item => item.id));
          const names = new Set(current.map(item => item.name));
          return needed.every(action => ids.has(action.file_id) || names.has(action.target_name));
        } catch {
          return false;
        }
      };
      try {
        if (moveIds.length === 1) await backend.move(moveIds[0], targetParent);
        else await backend.moveMany(moveIds, targetParent);
      } catch (error) {
        if (!(await targetHasNeeded())) {
          if (moveIds.length === 1) throw error;
          for (const id of moveIds) {
            try { await backend.move(id, targetParent); } catch { /* verified below */ }
          }
        }
      }
      let confirmed = await targetHasNeeded();
      for (let attempt = 0; attempt < 4 && !confirmed; attempt += 1) {
        await sleep(400);
        confirmed = await targetHasNeeded();
      }
      if (!confirmed) throw fail('ARCHIVE_MOVE_UNCONFIRMED');
      items = await listAll(backend, targetParent);
    }
    const namesNow = new Set(items.map(item => item.name));
    for (const action of [...toRename, ...pending.filter(action => moveIds.includes(action.file_id))]) {
      if (complete.has(action.file_id) || namesNow.has(action.target_name)) continue;
      try {
        await backend.rename(action.file_id, action.target_name);
      } catch {
        /* verified against the target folder below */
      }
    }
    items = await listAll(backend, targetParent);
    const finalByName = new Map(items.map(item => [item.name, item]));
    const logs = [];
    for (const action of pending) {
      const done = complete.get(action.file_id);
      if (done) {
        logs.push({ action, status: 'ok', after: done.name, idempotent: true });
        continue;
      }
      const item = finalByName.get(action.target_name);
      if (!item || item.id !== action.file_id) throw fail('ARCHIVE_RENAME_UNCONFIRMED');
      if (action.size && item.size && String(item.size) !== String(action.size)) throw fail('ARCHIVE_SIZE_MISMATCH');
      logs.push({ action, status: 'ok', after: item.name, id: item.id });
    }
    return [...groupResults, ...logs];
  };
  let failed = null;
  const processedActors = new Set();
  try {
    for (const action of plan.actions || []) {
      if (action.kind === 'archive') {
        const actor = String(action.target_path || '').split('/')[1];
        if (processedActors.has(actor)) {
          results.push({ action, status: 'skipped', reason: 'GROUP_HANDLED' });
          continue;
        }
        processedActors.add(actor);
        const group = (plan.actions || []).filter(item => item.kind === 'archive'
          && String(item.target_path || '').split('/')[1] === actor);
        try {
          const groupResults = await processArchiveGroup(group, action);
          for (const item of groupResults) {
            results.push(item);
            logLine(log, { at: new Date().toISOString(), ...item });
          }
        } catch (error) {
          failed = { action, status: 'failed', error: error.code || error.message };
          logLine(log, { at: new Date().toISOString(), ...failed });
          results.push(failed);
          break;
        }
        continue;
      }
      if (skipKeys.has(actionKey(action)) && action.kind !== 'mkdir') {
        results.push({ action, status: 'skipped', reason: 'ALREADY_APPLIED' });
        continue;
      }
      try {
        if (action.kind === 'mkdir' && folderRefs.has(action.ref || action.name)) {
          logLine(log, { at: new Date().toISOString(), action, status: 'ok', id: folderRefs.get(action.ref || action.name), idempotent: true });
          results.push({ action, status: 'ok', id: folderRefs.get(action.ref || action.name), idempotent: true });
          continue;
        }
        if (action.kind === 'mkdir') {
          const parentId = action.parent_ref
            ? folderRefs.get(action.parent_ref)
            : (action.parent_id ?? '');
          if (parentId === undefined) throw fail('MKDIR_PARENT_UNRESOLVED');
          const existing = (await listAll(backend, parentId)).find(item => item.name === action.name
            && (item.kind === 'drive#folder' || item.type === 'folder' || item.mime_type === 'folder'));
          if (existing) {
            folderRefs.set(action.ref || action.name, existing.id);
            logLine(log, { at: new Date().toISOString(), action, status: 'ok', id: existing.id, idempotent: true });
            results.push({ action, status: 'ok', id: existing.id, idempotent: true });
            continue;
          }
          const created = await backend.mkdir(action.name, parentId);
          const id = created?.id || created?.file?.id;
          if (!id) throw fail('MKDIR_UNCONFIRMED');
          folderRefs.set(action.ref || action.name, id);
          logLine(log, { at: new Date().toISOString(), action, status: 'ok', id });
          results.push({ action, status: 'ok', id });
          continue;
        }
        const beforeRaw = await getRawRetry(backend, action.file_id);
        const before = beforeRaw?.file || beforeRaw;
        if (action.kind === 'remove') {
          const children = await listAll(backend, action.file_id);
          if (children.length) throw fail('REMOVE_NOT_EMPTY');
          const parentId = before?.parent_id;
          await backend.remove(action.file_id);
          if (parentId) {
            const remaining = await listAll(backend, parentId);
            if (remaining.some(item => item.id === action.file_id)) throw fail('REMOVE_UNCONFIRMED');
          }
          logLine(log, { at: new Date().toISOString(), action, status: 'ok', removed: action.file_id });
          results.push({ action, status: 'ok', removed: action.file_id });
          continue;
        }
        if (action.kind === 'archive') {
          const targetParent = await resolveArchiveParent(action);
          if (!targetParent) throw fail('ARCHIVE_TARGET_UNRESOLVED');
          if (before?.parent_id === targetParent && before?.name === action.target_name) {
            logLine(log, { at: new Date().toISOString(), action, status: 'ok', after: before.name, idempotent: true });
            results.push({ action, status: 'ok', after: before.name, idempotent: true });
            continue;
          }
          if (before?.parent_id !== targetParent) {
            await backend.move(action.file_id, targetParent);
            if (!(await parentConfirmed(backend, action.file_id, targetParent))) throw fail('ARCHIVE_MOVE_UNCONFIRMED');
          }
          const movedRaw = await getRawRetry(backend, action.file_id);
          const moved = movedRaw?.file || movedRaw;
          if (moved?.name !== action.target_name) {
            await backend.rename(action.file_id, action.target_name);
            const afterRaw = await getRawRetry(backend, action.file_id);
            const after = afterRaw?.file || afterRaw;
            if (after?.name !== action.target_name) throw fail('ARCHIVE_RENAME_UNCONFIRMED');
          }
          const finalRaw = await getRawRetry(backend, action.file_id);
          const final = finalRaw?.file || finalRaw;
          if (action.size && final?.size && String(final.size) !== String(action.size)) throw fail('ARCHIVE_SIZE_MISMATCH');
          logLine(log, { at: new Date().toISOString(), action, before: before?.name, status: 'ok', after: final?.name, parent: targetParent });
          results.push({ action, status: 'ok', after: final?.name, parent: targetParent });
          continue;
        }
        if (action.kind === 'rename' && before?.name === action.to_name) {
          logLine(log, { at: new Date().toISOString(), action, status: 'ok', after: before.name, idempotent: true });
          results.push({ action, status: 'ok', after: before.name, idempotent: true });
          continue;
        }
        if (action.kind === 'move') {
          const targetParent = folderRefs.get(action.to_parent_id) || action.to_parent_id;
          if (!targetParent) throw fail('MOVE_TARGET_UNRESOLVED');
          if (before?.parent_id === targetParent) {
            logLine(log, { at: new Date().toISOString(), action, status: 'ok', after: targetParent, idempotent: true });
            results.push({ action, status: 'ok', after: targetParent, idempotent: true });
            continue;
          }
        }
        if (action.kind === 'rename') {
          await backend.rename(action.file_id, action.to_name);
          const afterRaw = await backend.getRaw(action.file_id);
          const after = afterRaw?.file || afterRaw;
          if (after?.name !== action.to_name) throw fail('RENAME_UNCONFIRMED');
          logLine(log, { at: new Date().toISOString(), action, before: before?.name, status: 'ok', after: after.name });
          results.push({ action, status: 'ok', after: after.name });
          continue;
        }
        if (action.kind === 'move') {
          const targetParent = folderRefs.get(action.to_parent_id) || action.to_parent_id;
          if (!targetParent) throw fail('MOVE_TARGET_UNRESOLVED');
          await backend.move(action.file_id, targetParent);
          if (!(await parentConfirmed(backend, action.file_id, targetParent))) throw fail('MOVE_UNCONFIRMED');
          logLine(log, { at: new Date().toISOString(), action, before: before?.parent_id, status: 'ok', after: targetParent });
          results.push({ action, status: 'ok', after: targetParent });
          continue;
        }
        throw fail('UNKNOWN_ACTION');
      } catch (error) {
        failed = { action, status: 'failed', error: error.code || error.message };
        logLine(log, { at: new Date().toISOString(), ...failed });
        results.push(failed);
        break;
      }
    }
  } finally {
    await new Promise(resolve => log.end(resolve));
  }
  return { ok: !failed, failed, results, log: path.relative(ROOT, logPath).replace(/\\/g, '/'), folder_refs: Object.fromEntries(folderRefs) };
}

async function listAll(backend, parentId) {
  const items = [];
  const seen = new Set();
  let token = '';
  do {
    const result = await backend.list(parentId, token);
    items.push(...(result?.files || []));
    token = result?.next_page_token || '';
    if (token && seen.has(token)) break;
    if (token) seen.add(token);
  } while (token);
  return items;
}

async function findChildFolder(backend, parentId, name) {
  const items = await listAll(backend, parentId);
  const item = items.find(entry => entry.name === name
    && (entry.kind === 'drive#folder' || entry.type === 'folder' || entry.mime_type === 'folder'));
  return item?.id || null;
}

async function verifyMyPack(plan, backend) {
  const failures = [];
  let archiveChecked = 0;
  let holdChecked = 0;
  let skipChecked = 0;
  let imageChecked = 0;
  const driveRoot = plan.drive_root_id || '';
  const actressRoot = plan.actress_root_id || await findChildFolder(backend, driveRoot, 'Actress');
  const actressItems = actressRoot ? await listAll(backend, actressRoot) : [];
  const actressFolders = new Map(actressItems.filter(item => item.kind === 'drive#folder').map(item => [item.name, item.id]));
  for (const action of plan.actions.filter(item => item.kind === 'archive')) {
    archiveChecked += 1;
    const [, actor, targetName] = String(action.target_path || '').split('/');
    const folderId = actressFolders.get(actor);
    if (!folderId) {
      failures.push({ file_id: action.file_id, kind: 'archive', error: 'ACTOR_FOLDER_MISSING', actor });
      continue;
    }
    const items = await listAll(backend, folderId);
    const found = items.find(item => item.name === targetName);
    if (!found) {
      failures.push({ file_id: action.file_id, kind: 'archive', error: 'TARGET_MISSING', target: action.target_path });
    } else if (action.size && found.size && String(found.size) !== String(action.size)) {
      failures.push({ file_id: action.file_id, kind: 'archive', error: 'SIZE_MISMATCH', expected: action.size, actual: found.size });
    }
  }
  const trashId = await findChildFolder(backend, driveRoot, '_trash');
  const holdFolderId = trashId ? await findChildFolder(backend, trashId, '待确认') : null;
  const holdItems = holdFolderId ? await listAll(backend, holdFolderId) : [];
  for (const hold of plan.holds) {
    holdChecked += 1;
    if (!holdItems.some(item => item.id === hold.file_id || item.name === hold.name)) {
      failures.push({ file_id: hold.file_id, kind: 'hold', error: 'NOT_IN_TRASH' });
    }
  }
  const packTrashId = trashId ? await findChildFolder(backend, trashId, 'My Pack') : null;
  const packTrashItems = packTrashId ? await listAll(backend, packTrashId) : [];
  for (const skip of plan.skips) {
    skipChecked += 1;
    if (!packTrashItems.some(item => item.id === skip.file_id || item.name === skip.name)) {
      failures.push({ file_id: skip.file_id, kind: 'skip', error: 'NOT_IN_TRASH' });
    }
  }
  const imageFolderId = packTrashId ? await findChildFolder(backend, packTrashId, 'image-only') : null;
  const imageItems = imageFolderId ? await listAll(backend, imageFolderId) : [];
  const expectedImages = plan.actions
    .filter(item => item.kind === 'move' && item.to_parent_id === '_trash/My Pack/image-only')
    .map(item => item.name);
  for (const name of expectedImages) {
    imageChecked += 1;
    if (!imageItems.some(item => item.name === name)) failures.push({ kind: 'image_folder', error: 'NOT_IN_TRASH', name });
  }
  for (const action of plan.actions.filter(item => item.kind === 'remove')) {
    try {
      await backend.getRaw(action.file_id);
      failures.push({ file_id: action.file_id, kind: 'remove', error: 'STILL_EXISTS' });
    } catch { /* expected gone */ }
  }
  const remaining = plan.mypack_root_id ? await listAll(backend, plan.mypack_root_id) : [];
  if (remaining.length) failures.push({ kind: 'mypack', error: 'NOT_EMPTY', remaining: remaining.length });
  return {
    ok: failures.length === 0,
    archive_checked: archiveChecked,
    hold_checked: holdChecked,
    skip_checked: skipChecked,
    image_folders_checked: imageChecked,
    mypack_remaining: remaining.length,
    failures,
  };
}

/** Compare the plan with current cloud state using folder listings. */
export async function verifyActions(plan, { backend = createDownloadsBackend() } = {}) {
  if (plan.scope === 'mypack') return verifyMyPack(plan, backend);
  const failures = [];
  let checked = 0;
  let foundFiles = 0;
  let foundHandles = 0;
  let toFindMoved = 0;
  let toFindId = plan.folders?.to_find || null;
  if (!toFindId) {
    toFindId = (await listAll(backend, plan.root_id)).find(item => item.name === 'to-find')?.id || null;
  }
  const foundListing = await listAll(backend, plan.folders.found);
  const toFindListing = toFindId ? await listAll(backend, toFindId) : [];
  const foundById = new Map(foundListing.map(item => [item.id, item]));
  const toFindById = new Map(toFindListing.map(item => [item.id, item]));
  for (const action of plan.actions || []) {
    if (action.kind === 'mkdir') continue;
    checked += 1;
    if (action.kind === 'rename') {
      foundFiles += 1;
      const file = foundById.get(action.file_id);
      if (!file) {
        failures.push({ file_id: action.file_id, kind: 'rename', error: 'NOT_IN_FOUND' });
        continue;
      }
      if (String(file.name || '').includes('@')) foundHandles += 1;
      if (file.name !== action.to_name) {
        failures.push({ file_id: action.file_id, kind: 'rename', expected: action.to_name, actual: file.name });
      }
    } else if (action.kind === 'move') {
      toFindMoved += 1;
      const file = toFindById.get(action.file_id);
      if (!file) {
        failures.push({ file_id: action.file_id, kind: 'move', error: 'NOT_IN_TO_FIND' });
      }
    }
  }
  return {
    ok: failures.length === 0,
    checked,
    found_files: foundFiles,
    found_handles_remaining: foundHandles,
    to_find_moved: toFindMoved,
    failures,
  };
}

function readActressIndex(csvPath) {
  const parsed = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const header = parsed.shift() || [];
  const records = parsed.filter(row => row.length).map(row => {
    const record = {};
    for (let i = 0; i < header.length; i += 1) record[header[i]] = row[i] ?? '';
    return record;
  });
  const root = records.find(row => row.entry_type === 'folder' && row.name === 'Actress' && !row.parent_id);
  if (!root) throw fail('ACTRESS_ROOT_MISSING');
  const folders = records.filter(row => row.entry_type === 'folder' && row.path.startsWith('Actress/'));
  const direct = new Map();
  for (const folder of folders) {
    if (folder.path.split('/').length === 2) direct.set(folder.name.toLowerCase(), folder);
  }
  const existing = new Map();
  for (const row of records) {
    if (row.entry_type !== 'file' || !row.path.startsWith('Actress/')) continue;
    if (!existing.has(row.parent_id)) existing.set(row.parent_id, new Map());
    existing.get(row.parent_id).set(row.name.toLowerCase(), {
      id: row.id, name: row.name,
      size: Number(row.size_bytes) || 0,
      duration: Number(row.duration_seconds) || 0,
    });
  }
  return { root, folders, direct, existing };
}

function runtimeSeconds(value) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value || '').trim());
  if (!match) return 0;
  return match[3]
    ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
    : Number(match[1]) * 60 + Number(match[2]);
}

function loadExplorerScenes(explorerPath) {
  const db = new DatabaseSync(explorerPath, { readOnly: true });
  try {
    const rows = db.prepare(`
      SELECT id, studio_id, studio_name, title, movie_title, series, date_iso,
             runtime, runtime_seconds, actors_json
      FROM scenes WHERE is_valid_scene = 1
    `).all();
    const models = new Map();
    try {
      for (const row of db.prepare("SELECT scene_id, name FROM scene_actors WHERE role = 'model'").all()) {
        if (!models.has(row.scene_id)) models.set(row.scene_id, []);
        models.get(row.scene_id).push(row.name);
      }
    } catch { /* optional */ }
    return rows.map(row => {
      let actors = [];
      try { actors = JSON.parse(row.actors_json || '[]'); } catch { actors = []; }
      if (!Array.isArray(actors)) actors = [];
      const sceneModels = femaleActors(models.get(row.id)?.length ? models.get(row.id) : actors);
      const titleTokens = [...new Set(stopTokens(row.title))];
      const extraTokens = [...new Set(stopTokens(`${row.movie_title || ''} ${row.series || ''}`))];
      const allTokens = [...new Set([...titleTokens, ...extraTokens])];
      const movieTokens = [...new Set(stopTokens(row.movie_title || row.series || ''))];
      return {
        id: row.id,
        studio_id: row.studio_id,
        studio_name: row.studio_name,
        title: row.title || '',
        movie_title: row.movie_title || '',
        series: row.series || '',
        date_iso: row.date_iso || null,
        duration: Number(row.runtime_seconds) > 0 ? Number(row.runtime_seconds) : runtimeSeconds(row.runtime),
        actors,
        models: sceneModels,
        titleTokens,
        allTokens,
        movieTokens,
        movieCompact: compactName(row.movie_title || row.series || ''),
        movieVolume: movieVolume(row.movie_title || ''),
        sceneNumber: sceneNumber(row.title || ''),
        titleTokenSet: new Set(titleTokens),
      };
    });
  } finally {
    db.close();
  }
}

function buildSceneIndex(scenes) {
  const postings = new Map();
  const actorPostings = new Map();
  scenes.forEach((scene, index) => {
    for (const token of scene.allTokens) {
      if (!postings.has(token)) postings.set(token, []);
      postings.get(token).push(index);
    }
    for (const actor of [...new Set([...(scene.models || []), ...(scene.actors || [])])]) {
      const key = compactName(actor);
      if (key.length < 5) continue;
      if (!actorPostings.has(key)) actorPostings.set(key, []);
      actorPostings.get(key).push(index);
    }
  });
  return { scenes, postings, actorPostings };
}

function bestCatalogScene(index, { tokens, compact, parsed, duration, volume = null, fileScene = null, parentBase = '' }) {
  const counts = new Map();
  for (const token of tokens) {
    for (const sceneIndex of index.postings.get(token) || []) {
      counts.set(sceneIndex, (counts.get(sceneIndex) || 0) + 1);
    }
  }
  for (const actor of parsed.actors || []) {
    const key = compactName(actor);
    if (key.length < 5) continue;
    for (const sceneIndex of index.actorPostings.get(key) || []) {
      counts.set(sceneIndex, (counts.get(sceneIndex) || 0) + 2);
    }
  }
  let best = null;
  for (const [sceneIndex, shared] of counts) {
    if (shared < 2) continue;
    const scene = index.scenes[sceneIndex];
    const denominator = scene.titleTokens.length >= 2 ? scene.titleTokens : scene.allTokens;
    if (denominator.length < 2) continue;
    const volumeConflict = volume !== null && (
      (scene.movieVolume !== null && scene.movieVolume !== volume)
      || (scene.movieVolume === null && volume > 1)
    );
    if (volumeConflict) continue;
    const matched = denominator.filter(token => tokens.has(token));
    const titleCoverage = matched.length / denominator.length;
    const movieTokens = scene.movieTokens || [];
    const movieMatched = movieTokens.filter(token => tokens.has(token));
    const movieCoverage = movieTokens.length >= 2 ? movieMatched.length / movieTokens.length : 0;
    const movieMatch = movieCoverage >= 0.75;
    const coverage = Math.max(titleCoverage, movieMatch ? movieCoverage : 0);
    const sceneBase = seriesBase(scene.movie_title || scene.series || '');
    const baseCompatible = !parentBase || !sceneBase
      || parentBase.includes(sceneBase) || sceneBase.includes(parentBase)
      || (titleCoverage >= 0.9 && !isGenericFileTitle(parsed.title));
    if (!baseCompatible) continue;
    if (fileScene !== null && scene.sceneNumber !== null && fileScene !== scene.sceneNumber) continue;
    const sceneCompact = compactName(scene.studio_name || scene.studio_id || '');
    const studioHit = Boolean(parsed.studio && compactName(parsed.studio) === sceneCompact)
      || (sceneCompact.length >= 5 && compact.includes(sceneCompact));
    const targetActors = [...new Set([...(scene.models || []), ...(scene.actors || [])])];
    const actorHits = targetActors.filter(name => {
      const value = compactName(name);
      return value.length >= 5 && (compact.includes(value)
        || (parsed.actors || []).some(actor => compactName(actor) === value));
    });
    if ((parsed.actors || []).length && !actorHits.length) continue;
    const parsedDate = parsed.date || null;
    const delta = parsedDate && scene.date_iso
      ? Math.round(Math.abs(Date.parse(`${parsedDate}T00:00:00Z`) - Date.parse(`${scene.date_iso}T00:00:00Z`)) / 86400000)
      : null;
    const actorDateMatch = actorHits.length > 0 && delta !== null && delta <= 1
      && (studioHit || movieMatch || titleCoverage >= 0.5);
    const actorTitleMatch = actorHits.length >= 2 && studioHit && titleCoverage >= 0.3;
    if (coverage < 0.75 && !actorDateMatch && !actorTitleMatch) continue;
    if (delta !== null && delta > 30 && coverage < 0.95) continue;
    const durationDelta = duration > 0 && scene.duration > 0 ? Math.abs(duration - scene.duration) : null;
    const strong = (actorHits.length ? 1 : 0) + (studioHit ? 1 : 0)
      + (delta !== null && delta <= 1 ? 1 : 0)
      + (durationDelta !== null && durationDelta <= 120 && coverage >= 0.95 ? 1 : 0)
      + (fileScene !== null && scene.sceneNumber === fileScene ? 1 : 0)
      + (actorDateMatch ? 1 : 0)
      + (actorTitleMatch ? 1 : 0);
    if (!strong) continue;
    const score = coverage * 100 + strong * 10 + actorHits.length * 3
      + (delta === 0 ? 4 : delta !== null && delta <= 1 ? 2 : 0)
      + (durationDelta !== null && durationDelta <= 120 ? 5 : 0)
      + (fileScene !== null && scene.sceneNumber === fileScene ? 4 : 0)
      + (actorDateMatch ? 5 : 0)
      + (actorTitleMatch ? 5 : 0);
    if (best && score <= best.score) continue;
    best = {
      scene, score,
      evidence: {
        coverage: Number(coverage.toFixed(3)),
        title_coverage: Number(titleCoverage.toFixed(3)),
        movie_coverage: Number(movieCoverage.toFixed(3)),
        matched_tokens: matched,
        actor_hits: actorHits,
        studio_hit: studioHit,
        date_delta_days: delta,
        duration_delta_seconds: durationDelta,
        scene_number: scene.sceneNumber,
        file_scene_number: fileScene,
      },
    };
  }
  return best;
}

export function cleanParentTitle(value) {
  return String(value || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(?:XXX|WEB[- ]?DL|SPLIT|SCENES|NEW|HEVC|x265|MP4|HD|HQ|KTR|NBQ)\b/gi, ' ')
    .replace(/(?<![A-Za-z0-9])(?:480|540|544|558|576|720|1080|1440|2160)\s*[pр]?(?![A-Za-z0-9])/gi, ' ')
    .replace(/(?<![A-Za-z0-9])4K(?![A-Za-z0-9])/gi, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ')
    .replace(/\b\d{2}[.\-]\d{2}[.\-]\d{2}\b/g, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[-\s]+|[-\s]+$/g, '')
    .trim();
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripActorPrefix(value, actors = []) {
  let text = String(value || '').trim();
  for (const actor of actors) {
    const words = String(actor || '').trim().split(/\s+/).filter(Boolean);
    if (words.length < 2) continue;
    const pattern = new RegExp(`^${words.map(escapeRegExp).join('\\s*')}\\b[\\s,&-]*`, 'i');
    text = text.replace(pattern, '');
  }
  return text.trim();
}

function cleanFallbackTitle(value, actors = [], studio = null) {
  let text = cleanParentTitle(value);
  const studioKey = compactName(studio || '');
  const first = text.split(' ')[0] || '';
  if (studioKey && compactName(first) === studioKey) {
    text = text.slice(first.length).replace(/^[\s,&-]+/, '');
  }
  text = stripActorPrefix(text, actors);
  text = text.replace(/^(?:and|&)\s+/i, '');
  text = stripActorPrefix(text, actors);
  return cleanParentTitle(text);
}

export function titleVolume(value) {
  const text = cleanParentTitle(value);
  const match = /(?:^|[\s#])(?:part\s*)?(\d{1,2})\s*$/i.exec(text);
  if (!match) return null;
  const number = Number(match[1]);
  return number >= 1 && number <= 30 ? number : null;
}

function movieVolume(value) {
  const match = /(?:#|\bpart\s*)(\d{1,2})\s*$/i.exec(String(value || '').trim());
  return match ? Number(match[1]) : null;
}

function sceneNumber(value) {
  const match = /(?:scene|part)\s*#?(\d{1,3})\s*$/i.exec(String(value || '').trim());
  return match ? Number(match[1]) : null;
}

export function seriesBase(value) {
  return compactName(String(value || '')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ')
    .replace(/[#]?\s*\d+\s*$/i, '')
    .replace(/\bS\d+\b/gi, '')
    .trim());
}

export function fileSceneNumber(name) {
  let match = /(?:scene|part)[ _.\-]*#?(\d{1,3})/i.exec(String(name || ''));
  if (match) return Number(match[1]);
  match = /^(\d{1,2})\s+/.exec(String(name || ''));
  if (match) return Number(match[1]);
  match = /_(\d{2})_/.exec(String(name || ''));
  if (match) return Number(match[1]);
  return null;
}

function isGenericFileTitle(value) {
  const text = String(value || '').trim();
  return !text
    || /^(?:scene|part)\s*#?\d+\b/i.test(text)
    || /^\d{1,2}\s+/.test(text);
}

function isOnlyActorTitle(value, actors = []) {
  const titleTokens = stopTokens(value);
  if (!titleTokens.length) return true;
  const actorTokens = new Set(actors.flatMap(actor => stopTokens(actor)));
  return titleTokens.every(token => actorTokens.has(token) || /^\d+$/.test(token));
}

function buildSeriesStudios(scenes) {
  const map = new Map();
  for (const scene of scenes) {
    for (const value of [scene.movie_title, scene.series]) {
      const base = seriesBase(value);
      if (base.length < 5) continue;
      if (!map.has(base)) map.set(base, { studios: new Map(), title: value });
      const item = map.get(base);
      const studio = scene.studio_name || scene.studio_id;
      if (studio) item.studios.set(studio, (item.studios.get(studio) || 0) + 1);
    }
  }
  return map;
}

function seriesStudio(series) {
  if (!series) return null;
  const ranked = [...series.studios.entries()].sort((left, right) => right[1] - left[1]);
  return ranked[0]?.[0] || null;
}

export function dedupeActors(actors = []) {
  const seen = new Set();
  const unique = [];
  for (const actor of actors) {
    const key = compactName(actor);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(actor);
  }
  return unique.filter(actor => {
    const key = compactName(actor);
    return !unique.some(other => other !== actor
      && compactName(other).length > key.length
      && compactName(other).startsWith(key));
  });
}

export function sanitizeActors(actors = [], studio = null) {
  const studioKey = compactName(studio || '');
  const studioTokens = new Set(stopTokens(studio || ''));
  return dedupeActors(actors).filter(actor => {
    const key = compactName(actor);
    if (!key || key === studioKey) return false;
    const tokens = stopTokens(actor);
    return !(tokens.length === 1 && studioTokens.has(tokens[0]));
  });
}

function packMkdirRefs(actions) {
  return actions.filter(action => action.kind === 'mkdir').map(action => action.ref);
}

/** Plan My Pack → Actress archive, image/other quarantine and empty cleanup. */
export function planMyPack({
  scanDir = path.join(DEFAULT_SCAN, 'mypack'),
  actressCsv = path.join(ROOT, 'reports/drive-index.csv'),
  explorerPath = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite'),
  parser = loadCatalogParser(),
  now = new Date(),
} = {}) {
  const scan = readScan(scanDir);
  const actress = readActressIndex(actressCsv);
  const scenes = buildSceneIndex(loadExplorerScenes(explorerPath));
  const seriesStudios = buildSeriesStudios(scenes.scenes);
  const videos = scan.files.filter(file => VIDEO_EXT.test(file.name) && !/(^|\/)待删除\//.test(file.path));
  const trashVideos = scan.files.filter(file => VIDEO_EXT.test(file.name) && /(^|\/)待删除\//.test(file.path));
  const actions = [];
  const holds = [];
  const skips = [];
  const conflicts = [];
  const coStarLinks = [];
  const emptyDirs = [];
  const foldersById = new Map(scan.folders.map(folder => [folder.id, folder]));
  const rootId = scan.root_id;

  for (const ref of ['_trash', '_trash/My Pack', '_trash/My Pack/image-only', '_trash/其他', '_trash/待确认', '_trash/待删除']) {
    const [parent, name] = ref === '_trash' ? ['', '_trash'] : [ref.slice(0, ref.lastIndexOf('/')), ref.slice(ref.lastIndexOf('/') + 1)];
    actions.push({ kind: 'mkdir', name, parent_ref: parent || null, ref });
  }

  const actressFolderRef = new Map();
  const plannedTargets = new Map();
  const movedSourceIds = new Set();
  const movedFolderIds = new Set();

  for (const file of videos) {
    const parts = file.path.split('/');
    const parentName = parts.length >= 2 ? parts[parts.length - 2] : '';
    const parsed = (() => { try { return parser.parseName(file.name, { parentName }); } catch { return null; } })();
    if (parsed && !parsed.studio && parentName) {
      const hit = parser.studioMatcher?.find(tokenize(parentName))?.[0];
      if (hit) parsed.studio = hit.name;
    }
    if (parsed) parsed.actors = sanitizeActors(parsed.actors || [], parsed.studio);
    const tokens = new Set(stopTokens(`${parentName} ${file.name}`));
    const compact = compactName(`${parentName} ${file.name}`);
    const parentTitle = cleanParentTitle(parentName);
    const base = seriesBase(parentTitle);
    const volume = titleVolume(parentTitle);
    const match = bestCatalogScene(scenes, {
      tokens, compact, parsed: parsed || { actors: [], date: null }, duration: file.duration,
      volume, fileScene: fileSceneNumber(file.name), parentBase: base,
    });
    const series = base.length >= 5 ? seriesStudios.get(base) || null : null;
    const seriesStudioName = seriesStudio(series);
    const actors = match?.scene.models?.length
      ? dedupeActors(match.scene.models)
      : dedupeActors(femaleActors(parsed?.actors || []));
    const studio = match?.scene.studio_name || parsed?.studio || seriesStudioName || null;
    let title = match?.scene.title || null;
    if (title && /^BONUS\b/i.test(title)) title = match.scene.movie_title || title;
    if (!title) {
      const parsedActors = parsed?.actors || [];
      const cleanedParentTitle = cleanFallbackTitle(parentTitle, parsedActors, studio);
      const parsedTitle = cleanFallbackTitle(parsed?.title || '', parsedActors, studio);
      const parentUsable = cleanedParentTitle.split(' ').length >= 2
        && /[A-Za-z]{3}/.test(cleanedParentTitle)
        && !isOnlyActorTitle(cleanedParentTitle, parsedActors)
        && Boolean(series || studio);
      const parsedUsable = parsedTitle.split(' ').length >= 2
        && !isOnlyActorTitle(parsedTitle, parsedActors)
        && !isGenericFileTitle(parsedTitle)
        && /[A-Za-z]{3}/.test(parsedTitle);
      const parsedMoreSpecific = parsedUsable
        && compactName(parsedTitle).length > compactName(cleanedParentTitle).length + 3
        && !compactName(cleanedParentTitle).includes(compactName(parsedTitle));
      if (parentUsable && !parsedMoreSpecific) {
        title = cleanedParentTitle;
        const sceneNumber = fileSceneNumber(file.name);
        if (sceneNumber && !new RegExp(`scene\\s*#?${sceneNumber}\\b`, 'i').test(title)) {
          title = `${title}, Scene ${sceneNumber}`;
        }
      } else if (parsedUsable) {
        title = parsedTitle;
      }
    }
    if (isGenericFileTitle(title)) title = null;
    const date = match?.scene.date_iso || parsed?.date || null;
    const resolution = parsed?.resolution || (file.height >= 2000 ? 2160 : file.height >= 1000 ? 1080 : file.height >= 700 ? 720 : file.height || null);
    const evidence = {
      source: 'mypack',
      match: match ? { scene_id: match.scene.id, score: Number(match.score.toFixed(2)), ...match.evidence } : null,
      parsed: parsed ? { studio: parsed.studio, title: parsed.title, actors: parsed.actors, date: parsed.date, resolution: parsed.resolution, confidence: parsed.confidence } : null,
    };
    let archive = true;
    let reason = null;
    if (!studio || !title) { archive = false; reason = 'NAMING_MISSING_EVIDENCE'; }
    else if (!actors.length) { archive = false; reason = 'ACTOR_MISSING'; }
    else if (file.duration > 0 && file.duration < 900 && !match) { archive = false; reason = 'SHORT_UNMATCHED'; }
    let targetName = null;
    if (archive) {
      try {
        targetName = buildArchiveName({
          studio, title, actors, date, resolution,
          extension: path.extname(file.name) || '.mp4', isClip: false,
        });
      } catch (error) {
        archive = false;
        reason = error.code || 'NAMING_FAILED';
      }
    }
    if (!archive) {
      holds.push({ file_id: file.id, name: file.name, path: file.path, reason, evidence });
      actions.push({
        kind: 'move', file_id: file.id, is_folder: false,
        from_parent_id: file.parent_id, to_parent_id: '_trash/待确认',
        name: file.name, size: file.size, duration: file.duration,
        target_path: `_trash/待确认/${file.name}`, hold_reason: reason,
      });
      movedSourceIds.add(file.id);
      continue;
    }
    const actor = actors[0];
    const key = actor.toLowerCase();
    let folder = actress.direct.get(key);
    let folderRef;
    if (folder) {
      folderRef = folder.id;
    } else {
      folderRef = `actress:${actor}`;
      if (!actressFolderRef.has(key)) {
        actions.push({ kind: 'mkdir', name: actor, parent_id: actress.root.id, ref: folderRef });
        actressFolderRef.set(key, folderRef);
      }
    }
    const existing = folder ? actress.existing.get(folder.id)?.get(targetName.toLowerCase()) : null;
    const plannedKey = `${folderRef}:${targetName.toLowerCase()}`;
    const planned = plannedTargets.get(plannedKey);
    if (existing && existing.id !== file.id) {
      if (existing.size === file.size && existing.duration === file.duration) {
        skips.push({ file_id: file.id, name: file.name, reason: 'DUPLICATE_CONTENT', existing, targetName });
        actions.push({
          kind: 'move', file_id: file.id, is_folder: false,
          from_parent_id: file.parent_id, to_parent_id: '_trash/My Pack',
          name: file.name, size: file.size, duration: file.duration,
          target_path: `_trash/My Pack/${file.name}`, duplicate_of: existing.id,
        });
        movedSourceIds.add(file.id);
        continue;
      }
      conflicts.push({ file_id: file.id, name: file.name, targetName, existing });
      holds.push({ file_id: file.id, name: file.name, path: file.path, reason: 'TARGET_CONFLICT', evidence });
      actions.push({
        kind: 'move', file_id: file.id, is_folder: false,
        from_parent_id: file.parent_id, to_parent_id: '_trash/待确认',
        name: file.name, size: file.size, duration: file.duration,
        target_path: `_trash/待确认/${file.name}`, hold_reason: 'TARGET_CONFLICT',
      });
      movedSourceIds.add(file.id);
      continue;
    }
    if (planned) {
      conflicts.push({ file_id: file.id, name: file.name, targetName, existing: planned });
      holds.push({ file_id: file.id, name: file.name, path: file.path, reason: 'PLAN_TARGET_CONFLICT', evidence });
      actions.push({
        kind: 'move', file_id: file.id, is_folder: false,
        from_parent_id: file.parent_id, to_parent_id: '_trash/待确认',
        name: file.name, size: file.size, duration: file.duration,
        target_path: `_trash/待确认/${file.name}`, hold_reason: 'PLAN_TARGET_CONFLICT',
      });
      movedSourceIds.add(file.id);
      continue;
    }
    plannedTargets.set(plannedKey, { file_id: file.id, name: targetName });
    if (actors.length > 1) {
      coStarLinks.push({ scene_id: match?.scene.id || null, source_file_id: file.id, actors });
    }
    actions.push({
      kind: 'archive',
      file_id: file.id,
      is_folder: false,
      source_name: file.name,
      source_path: file.path,
      from_parent_id: file.parent_id,
      to_parent_id: folderRef,
      target_name: targetName,
      target_path: `Actress/${actor}/${targetName}`,
      size: file.size,
      duration: file.duration,
      resolution,
      evidence,
      co_star_actors: actors.length > 1 ? actors : [],
    });
    movedSourceIds.add(file.id);
  }

  // Image-only folders quarantine; other non-video folders hold.
  const foldersDeepest = [...scan.folders].sort((left, right) => right.path.split('/').length - left.path.split('/').length);
  for (const folder of foldersDeepest) {
    if (!folder.path || folder.id === rootId) continue;
    if (folder.path === '待删除' || folder.path.startsWith('待删除/')) {
      if (folder.path === '待删除') {
        const descendants = scan.files.filter(file => file.path.startsWith(`${folder.path}/`));
        actions.push({
          kind: 'move', file_id: folder.id, is_folder: true,
          from_parent_id: folder.parent_id, to_parent_id: '_trash/待删除',
          name: folder.name, target_path: `_trash/待删除/${folder.name}`,
        });
        for (const file of descendants) movedSourceIds.add(file.id);
        movedFolderIds.add(folder.id);
      }
      continue;
    }
    const descendants = scan.files.filter(file => file.path.startsWith(`${folder.path}/`));
    if (!descendants.length) continue;
    const imageOnly = descendants.every(file => /\.(?:jpg|jpeg|png|webp|gif)$/i.test(file.name));
    if (imageOnly) {
      actions.push({
        kind: 'move', file_id: folder.id, is_folder: true,
        from_parent_id: folder.parent_id, to_parent_id: '_trash/My Pack/image-only',
        name: folder.name, target_path: `_trash/My Pack/image-only/${folder.name}`,
      });
      for (const file of descendants) movedSourceIds.add(file.id);
      movedFolderIds.add(folder.id);
    } else if (descendants.some(file => !VIDEO_EXT.test(file.name))) {
      const nonVideo = descendants.filter(file => !VIDEO_EXT.test(file.name));
      if (nonVideo.length && !descendants.some(file => VIDEO_EXT.test(file.name))) {
        actions.push({
          kind: 'move', file_id: folder.id, is_folder: true,
          from_parent_id: folder.parent_id, to_parent_id: '_trash/其他',
          name: folder.name, target_path: `_trash/其他/${folder.name}`,
        });
        movedFolderIds.add(folder.id);
      }
    }
  }

  // Remaining folders become empty after moves/archives; plan safe deletion.
  for (const folder of foldersDeepest) {
    if (!folder.path || folder.id === rootId || movedFolderIds.has(folder.id)) continue;
    if (folder.path === '待删除' || folder.path.startsWith('待删除/')) continue;
    const descendants = scan.files.filter(file => file.path.startsWith(`${folder.path}/`));
    if (!descendants.length) continue;
    if (descendants.every(file => movedSourceIds.has(file.id))) {
      emptyDirs.push({ file_id: folder.id, name: folder.name, path: folder.path });
      actions.push({
        kind: 'remove', file_id: folder.id, is_folder: true,
        delete_safe: true, name: folder.name, path: folder.path,
        reason: 'EMPTY_AFTER_ARCHIVE',
      });
    }
  }

  const timestamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
  const archiveCount = actions.filter(action => action.kind === 'archive').length;
  const videosTotal = videos.length + trashVideos.length;
  const plan = {
    version: 1,
    plan_id: `cloud-organize-mypack-${timestamp}`,
    scope: 'mypack',
    created_at_utc: now.toISOString(),
    scan_dir: path.relative(ROOT, scanDir).replace(/\\/g, '/'),
    scan_read_at_utc: scan.read_at_utc,
    actress_index: path.relative(ROOT, actressCsv).replace(/\\/g, '/'),
    actress_root_id: actress.root.id,
    mypack_root_id: rootId,
    actions,
    holds,
    skips,
    conflicts,
    co_star_links: coStarLinks,
    mkdir_refs: packMkdirRefs(actions),
    summary: {
      videos_total: videosTotal,
      videos_seen: videos.length,
      trash_videos: trashVideos.length,
      archive: archiveCount,
      archive_rate: Number((archiveCount / Math.max(1, videosTotal)).toFixed(3)),
      holds: holds.length,
      skips: skips.length,
      conflicts: conflicts.length,
      image_only_folders: actions.filter(action => action.kind === 'move' && action.to_parent_id === '_trash/My Pack/image-only').length,
      other_folders: actions.filter(action => action.kind === 'move' && action.to_parent_id === '_trash/其他').length,
      empty_dirs_remove: emptyDirs.length,
      co_star_links: coStarLinks.length,
    },
  };
  return plan;
}

export function packPlanReport(plan) {
  const lines = [];
  lines.push('# 云盘整理计划 — My Pack → Actress');
  lines.push('');
  lines.push(`- plan_id：\`${plan.plan_id}\``);
  lines.push(`- 生成时间：${plan.created_at_utc}`);
  lines.push(`- 扫描：\`${plan.scan_dir}\`（读取于 ${plan.scan_read_at_utc}）`);
  lines.push(`- Actress 索引：\`${plan.actress_index}\``);
  lines.push(`- 云盘写入：**未执行**`);
  lines.push('');
  lines.push('## 汇总');
  lines.push('');
  lines.push('| 项 | 数量 |');
  lines.push('|---|---:|');
  lines.push(`| 扫描视频（含待删除） | ${plan.summary.videos_total ?? plan.summary.videos_seen} |`);
  lines.push(`| 其中待删除样本 | ${plan.summary.trash_videos ?? 0} |`);
  lines.push(`| 归档到 Actress | ${plan.summary.archive} |`);
  lines.push(`| 归档率 | ${((plan.summary.archive_rate ?? 0) * 100).toFixed(1)}% |`);
  lines.push(`| hold | ${plan.summary.holds} |`);
  lines.push(`| 跳过 | ${plan.summary.skips} |`);
  lines.push(`| 目标名冲突 | ${plan.summary.conflicts} |`);
  lines.push(`| 仅图片目录隔离 | ${plan.summary.image_only_folders} |`);
  lines.push(`| 其他非视频目录隔离 | ${plan.summary.other_folders} |`);
  lines.push(`| 空目录删除 | ${plan.summary.empty_dirs_remove} |`);
  lines.push(`| 多人片关联 | ${plan.summary.co_star_links} |`);
  lines.push('');
  if (plan.summary.archive) {
    lines.push('## 归档（前 30 条）');
    lines.push('');
    lines.push('| 源 | 目标 |');
    lines.push('|---|---|');
    for (const action of plan.actions.filter(item => item.kind === 'archive').slice(0, 30)) {
      lines.push(`| ${action.source_path.replace(/\|/g, '\\|')} | ${action.target_path.replace(/\|/g, '\\|')} |`);
    }
    lines.push('');
  }
  if (plan.holds.length) {
    lines.push('## 待人工确认（hold，源文件移入 `_trash/待确认`）');
    lines.push('');
    lines.push('| 文件 | 原因 |');
    lines.push('|---|---|');
    for (const hold of plan.holds.slice(0, 30)) {
      lines.push(`| ${hold.name.replace(/\|/g, '\\|')} | ${hold.reason} |`);
    }
    lines.push('');
  }
  if (plan.skips.length) {
    lines.push('## 已存在同内容（跳过复制）');
    lines.push('');
    lines.push('| 文件 | 已存在 |');
    lines.push('|---|---|');
    for (const skip of plan.skips.slice(0, 20)) {
      lines.push(`| ${skip.name.replace(/\|/g, '\\|')} | ${skip.existing.name.replace(/\|/g, '\\|')} |`);
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

function writePlanFiles(plan, report) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const jsonPath = path.join(OUT_DIR, `${plan.plan_id}.json`);
  const reportPath = path.join(OUT_DIR, `${plan.plan_id}.md`);
  fs.writeFileSync(jsonPath, `${JSON.stringify(plan, null, 2)}\n`);
  fs.writeFileSync(reportPath, report);
  return { jsonPath, reportPath };
}

async function main() {
  const command = process.argv[2];
  if (command === 'plan') {
    const scope = arg('scope', 'mytwitter');
    let plan;
    let report;
    if (scope === 'mytwitter') {
      const scanDir = path.resolve(ROOT, arg('scan', path.join(DEFAULT_SCAN, 'mytwitter')));
      plan = planMyTwitter({ scanDir });
      report = planReport(plan);
    } else if (scope === 'mypack') {
      const scanDir = path.resolve(ROOT, arg('scan', path.join(DEFAULT_SCAN, 'mypack')));
      const actressCsv = path.resolve(ROOT, arg('actress-csv', 'reports/drive-index.csv'));
      plan = planMyPack({ scanDir, actressCsv });
      report = packPlanReport(plan);
    } else {
      throw fail('SCOPE_NOT_IMPLEMENTED', scope);
    }
    const { jsonPath, reportPath } = writePlanFiles(plan, report);
    console.log(JSON.stringify({
      plan: path.relative(ROOT, jsonPath).replace(/\\/g, '/'),
      report: path.relative(ROOT, reportPath).replace(/\\/g, '/'),
      summary: plan.summary,
      cloud_writes: 0,
    }, null, 2));
    return;
  }
  if (command === 'apply') {
    const planPath = path.resolve(ROOT, arg('plan') || '');
    if (!arg('plan')) throw fail('PLAN_REQUIRED');
    if (!process.argv.includes('--yes')) throw fail('CONFIRMATION_REQUIRED', 'pass --yes after reviewing the plan');
    const plan = readJson(planPath);
    if (plan.scope !== 'mytwitter' && plan.scope !== 'mypack') throw fail('SCOPE_NOT_IMPLEMENTED', plan.scope);
    const resumeLog = arg('resume');
    const skipKeys = resumeLog ? appliedActionKeys(path.resolve(ROOT, resumeLog)) : new Set();
    const result = await applyActions(plan, { skipKeys });
    if (plan.scope === 'mytwitter' && !plan.folders.to_find && result.folder_refs?.['to-find']) {
      plan.folders.to_find = result.folder_refs['to-find'];
      fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);
    }
    if (plan.scope === 'mypack' && plan.co_star_links?.length) {
      const coStarPath = path.join(OUT_DIR, `co-star-links-${plan.plan_id}.json`);
      fs.writeFileSync(coStarPath, `${JSON.stringify({
        plan_id: plan.plan_id,
        generated_at_utc: new Date().toISOString(),
        links: plan.co_star_links,
      }, null, 2)}\n`);
      result.co_star_links_file = path.relative(ROOT, coStarPath).replace(/\\/g, '/');
    }
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'verify') {
    const planPath = path.resolve(ROOT, arg('plan') || '');
    if (!arg('plan')) throw fail('PLAN_REQUIRED');
    const plan = readJson(planPath);
    if (plan.scope !== 'mytwitter' && plan.scope !== 'mypack') throw fail('SCOPE_NOT_IMPLEMENTED', plan.scope);
    const result = await verifyActions(plan);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  console.error('Usage: node scripts/cloud-organize.mjs plan --scope mytwitter|mypack [--scan runs/...]');
  console.error('       node scripts/cloud-organize.mjs apply --plan data/cloud-organize/<plan>.json --yes');
  console.error('       node scripts/cloud-organize.mjs verify --plan data/cloud-organize/<plan>.json');
  process.exitCode = 2;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(error => {
    console.error(JSON.stringify({ error: error.code || 'FAILED', message: error.message }, null, 2));
    process.exit(1);
  });
}
