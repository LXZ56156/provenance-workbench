#!/usr/bin/env node
/**
 * Read-only inventory for the F3 cloud cleanup.
 *
 * Produces runs/cloud-cleanup-<stamp>/plan.json + plan.md. It never deletes,
 * moves or renames anything; apply is intentionally a separate approved step.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createDownloadsBackend } from './lib/pikpak-downloads.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLOUD_DB = path.join(ROOT, 'data/catalog-explorer/cloud-links.sqlite');
const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
const RUN_DIR = path.resolve(ROOT, process.argv.includes('--run-dir')
  ? process.argv[process.argv.indexOf('--run-dir') + 1]
  : `runs/cloud-cleanup-${STAMP}`);
const VIDEO = /\.(?:mp4|m4v|mkv|avi|mov|wmv)$/i;
const backend = createDownloadsBackend();

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function flag(name) {
  return process.argv.includes(`--${name}`);
}

function rel(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}
function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}
function isFolder(item) {
  return item?.type === 'folder' || item?.kind === 'drive#folder' || item?.mime_type === 'folder';
}
async function listAllFor(store, parent = '') {
  const files = [];
  let token = '';
  const seen = new Set();
  do {
    const page = await store.list(parent, token);
    if (!page || !Array.isArray(page.files)) throw new Error('INVALID_LIST_RESPONSE');
    files.push(...page.files);
    token = page.next_page_token || '';
    if (token && seen.has(token)) throw new Error('PAGINATION_INVALID');
    if (token) seen.add(token);
  } while (token);
  return files;
}
async function listAll(parent = '') {
  return listAllFor(backend, parent);
}
async function findChild(parent, name) {
  return (await listAll(parent)).find(item => item.name === name) || null;
}
async function walkFor(store, folder, depth = 0) {
  if (depth > 8) throw new Error('TREE_TOO_DEEP');
  const items = await listAllFor(store, folder);
  const out = [];
  for (const item of items) {
    out.push({ ...item, folder: isFolder(item) });
    if (isFolder(item)) out.push(...await walkFor(store, item.id, depth + 1));
  }
  return out;
}
async function walk(folder, depth = 0) {
  return walkFor(backend, folder, depth);
}
function summarize(items) {
  const files = items.filter(item => !item.folder);
  return {
    items: items.length,
    files: files.length,
    folders: items.filter(item => item.folder).length,
    videos: files.filter(item => VIDEO.test(item.name || '')).length,
    bytes: files.reduce((sum, item) => sum + (Number(item.size) || 0), 0),
  };
}

function myPackPlan() {
  return (async () => {
    const root = await listAll('');
    const trash = root.find(item => item.name === '_trash' && isFolder(item));
    if (!trash) throw new Error('TRASH_MISSING');
    const myPack = await findChild(trash.id, 'My Pack');
    if (!myPack) throw new Error('MY_PACK_MISSING');
    const children = await listAll(myPack.id);
    const db = new DatabaseSync(CLOUD_DB, { readOnly: true });
    const duplicateFiles = [];
    const reviewFiles = [];
    const imageOnlyFolders = [];
    try {
      const lookup = db.prepare(`
        SELECT file_id, name, path, size, height FROM cloud_files
        WHERE name = ? AND size = ? AND path NOT LIKE 'My Pack/%' AND path NOT LIKE '_trash/%'
        ORDER BY path LIMIT 5
      `);
      for (const item of children) {
        if (isFolder(item)) {
          const items = await walk(item.id);
          const scan = summarize(items);
          if (scan.videos === 0) {
            imageOnlyFolders.push({ id: item.id, name: item.name, ...scan });
          } else {
            reviewFiles.push({ id: item.id, name: item.name, type: 'folder', ...scan, reason: 'contains_video' });
          }
          continue;
        }
        const matches = lookup.all(item.name, Number(item.size) || 0);
        const entry = {
          id: item.id, name: item.name, size: Number(item.size) || 0,
          height: Number(item.height) || 0,
        };
        if (matches.length) duplicateFiles.push({ ...entry, matches });
        else reviewFiles.push({ ...entry, reason: 'no_exact_duplicate' });
      }
    } finally {
      db.close();
    }
    return {
      root_id: myPack.id,
      children: children.length,
      duplicate_files: duplicateFiles,
      review_files: reviewFiles,
      image_only_folders: imageOnlyFolders,
      summary: {
        delete_files: duplicateFiles.length,
        delete_folders: imageOnlyFolders.length,
        delete_bytes: duplicateFiles.reduce((sum, item) => sum + item.size, 0)
          + imageOnlyFolders.reduce((sum, item) => sum + item.bytes, 0),
        review: reviewFiles.length,
      },
    };
  })();
}

async function pendingPlan() {
  const root = await listAll('');
  const trash = root.find(item => item.name === '_trash' && isFolder(item));
  if (!trash) throw new Error('TRASH_MISSING');
  const pending = await findChild(trash.id, '待删除');
  if (!pending) return { root_id: null, targets: [], summary: { delete_folders: 0, delete_bytes: 0 } };
  const children = await listAll(pending.id);
  const targets = [];
  for (const item of children) {
    if (!isFolder(item)) {
      targets.push({ id: item.id, name: item.name, type: 'file', bytes: Number(item.size) || 0 });
      continue;
    }
    const items = await walk(item.id);
    targets.push({ id: item.id, name: item.name, type: 'folder', ...summarize(items) });
  }
  return {
    root_id: pending.id,
    targets,
    summary: {
      delete_folders: targets.filter(item => item.type === 'folder').length,
      delete_files: targets.filter(item => item.type === 'file').length,
      delete_bytes: targets.reduce((sum, item) => sum + (item.bytes || 0), 0),
    },
  };
}

async function indexPlan() {
  const root = await listAll('');
  const actress = root.find(item => item.name === 'Actress' && isFolder(item));
  if (!actress) throw new Error('ACTRESS_MISSING');
  const index = await findChild(actress.id, '_index');
  if (!index) throw new Error('ACTRESS_INDEX_MISSING');
  const files = (await listAll(index.id)).filter(item => !isFolder(item)
    && /^co-star-links(?:-\d+[a-z]?)?\.json$/i.test(item.name));
  const canonical = files.find(item => item.name === 'co-star-links.json') || null;
  const versioned = files.filter(item => item.name !== 'co-star-links.json')
    .sort((left, right) => left.name.localeCompare(right.name));
  const latest = versioned[versioned.length - 1] || canonical;
  const stale = files.filter(item => item.id !== latest?.id && item.id !== canonical?.id);
  return {
    root_id: index.id,
    files: files.map(item => ({ id: item.id, name: item.name, size: Number(item.size) || 0 })),
    canonical: canonical ? { id: canonical.id, name: canonical.name } : null,
    latest: latest ? { id: latest.id, name: latest.name } : null,
    stale,
    actions: {
      move_to_trash: canonical && latest && canonical.id !== latest.id
        ? [canonical, ...stale].map(item => ({ id: item.id, name: item.name }))
        : stale.map(item => ({ id: item.id, name: item.name })),
      rename_latest: canonical && latest && canonical.id !== latest.id
        ? { id: latest.id, from: latest.name, to: 'co-star-links.json' }
        : null,
    },
  };
}

function inspectCrossStudioDuplicates() {
  const exPath = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite');
  const clPath = path.join(ROOT, 'data/catalog-explorer/cloud-links.sqlite');
  if (!fs.existsSync(exPath) || !fs.existsSync(clPath)) return [];
  let ex, cl;
  try {
    ex = new DatabaseSync(exPath, { readOnly: true });
    cl = new DatabaseSync(clPath, { readOnly: true });
    const hasEq = ex.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scene_equivalents'").get();
    if (!hasEq) return [];
    const matched = cl.prepare(`
      SELECT sc.scene_id, sc.file_id, f.name, f.path, f.size, f.height
      FROM scene_cloud sc JOIN cloud_files f ON f.file_id = sc.file_id
    `).all();
    const eqMap = new Map(ex.prepare('SELECT scene_id, group_id FROM scene_equivalents').all().map(r => [r.scene_id, r.group_id]));
    const byGroup = new Map();
    for (const m of matched) {
      const gid = eqMap.get(m.scene_id);
      if (!gid) continue;
      if (!byGroup.has(gid)) byGroup.set(gid, new Map());
      if (!byGroup.get(gid).has(m.file_id)) byGroup.get(gid).set(m.file_id, m);
    }
    const dups = [];
    for (const [group_id, fileMap] of byGroup) {
      if (fileMap.size > 1) {
        const files = [...fileMap.values()].sort((a, b) => (b.height || 0) - (a.height || 0) || (b.size || 0) - (a.size || 0));
        dups.push({ group_id, keep: files[0], duplicates: files.slice(1) });
      }
    }
    return dups;
  } catch {
    return [];
  } finally {
    ex?.close();
    cl?.close();
  }
}

function planMarkdown(plan) {
  const crossDups = plan.cross_studio_duplicates || inspectCrossStudioDuplicates();
  const lines = [
    '# 云盘清理计划（只读盘点）',
    '',
    `- 生成时间：${plan.generated_at}`,
    '- 本文件只记录候选，不执行删除/移动。',
    '',
    '## _trash/My Pack',
    '',
    `- 精确重复文件：${plan.mypack.duplicate_files.length}`,
    `- 仅图片目录：${plan.mypack.image_only_folders.length}`,
    `- 需人工复核：${plan.mypack.review_files.length}`,
    `- 可清理体积：${(plan.mypack.summary.delete_bytes / 1024 ** 2).toFixed(1)} MB`,
    '',
    '### 重复文件',
    '',
    ...plan.mypack.duplicate_files.map(item => `- ${item.name} → ${item.matches.map(match => match.path).join(' / ')}`),
    '',
    '### 仅图片目录',
    '',
    ...plan.mypack.image_only_folders.map(item => `- ${item.name}（${item.files} 个文件，${(item.bytes / 1024 ** 2).toFixed(1)} MB）`),
    '',
    '### 保留复核',
    '',
    ...plan.mypack.review_files.map(item => `- ${item.name}（${item.reason}）`),
    '',
    '## _trash/待删除',
    '',
    ...plan.pending.targets.map(item => `- ${item.name}（${item.type}，${(item.bytes / 1024 ** 2).toFixed(1)} MB）`),
    '',
    '## Actress/_index',
    '',
    `- 当前 canonical：${plan.index.canonical?.name || '无'}`,
    `- 最新版本：${plan.index.latest?.name || '无'}`,
    `- 计划移入 _trash/Actress-index：${plan.index.actions.move_to_trash.map(item => item.name).join(', ') || '无'}`,
    `- 计划重命名：${plan.index.actions.rename_latest ? `${plan.index.actions.rename_latest.from} → co-star-links.json` : '无'}`,
    '',
    '## 跨片商等价重复（只读盘点）',
    '',
    ...(crossDups.length
      ? crossDups.map(d => `- ${d.group_id}：保留 ${d.keep.name} (${d.keep.height || '?'}p) ｜ 重复 ${d.duplicates.map(x => `${x.name} (${x.height || '?'}p)`).join(' / ')}`)
      : ['- 无跨片商重复实体文件']),
    '',
    '## 下一步',
    '',
    '审阅后按 `docs/plans/catalog-explorer-cloud-followups.md` 的 F3 执行；删除项需要再次确认。',
    '',
  ];
  return lines.join('\n');
}

async function ensureChild(store, parentId, name) {
  const files = await listAllFor(store, parentId);
  const existing = files.find(item => item.name === name);
  if (existing) {
    if (isFolder(existing) || !existing.type) return existing.id;
    throw new Error(`TARGET_NAME_TAKEN:${name}`);
  }
  const created = await store.mkdir(name, parentId);
  const id = created?.id || created?.file?.id;
  if (id) return id;
  const refreshed = await listAllFor(store, parentId);
  const found = refreshed.find(item => item.name === name);
  if (!found) throw new Error(`FOLDER_CREATE_UNCONFIRMED:${name}`);
  return found.id;
}

async function rawFile(backend, id) {
  const raw = await backend.getRaw(id);
  return raw?.file || raw || null;
}

async function verifyDeleteTarget(backend, target) {
  try {
    if (target.type === 'folder') {
      const scan = summarize(await walkFor(backend, target.id));
      if (scan.items !== target.items || scan.files !== target.files || scan.bytes !== target.bytes) {
        throw new Error(`ACTION_CHANGED:${target.name}`);
      }
      return { gone: false };
    }
    const file = await rawFile(backend, target.id);
    if (!file || file.name !== target.name || Number(file.size) !== Number(target.size ?? target.bytes)) {
      throw new Error(`ACTION_CHANGED:${target.name}`);
    }
    return { gone: false };
  } catch (error) {
    const code = String(error.code || error.message);
    if (code.includes('FILE_NOT_FOUND') || code.includes('FILE_IN_RECYCLE_BIN')) return { gone: true };
    throw error;
  }
}

async function confirmGone(backend, id) {
  try {
    const file = await rawFile(backend, id);
    return !file;
  } catch (error) {
    const code = String(error.code || error.message);
    if (code.includes('FILE_NOT_FOUND') || code.includes('FILE_IN_RECYCLE_BIN')) return true;
    throw error;
  }
}

async function moveIndexFile(backend, entry, trashFolderId) {
  let current = null;
  try {
    current = await rawFile(backend, entry.id);
  } catch (error) {
    if (!String(error.code || error.message).includes('FILE_NOT_FOUND')) throw error;
    const found = (await listAllFor(backend, trashFolderId)).find(item => item.name === entry.name);
    if (found) return { status: 'already_moved', name: entry.name };
    throw new Error(`INDEX_FILE_MISSING:${entry.name}`);
  }
  if (String(current.parent_id || '') === trashFolderId) return { status: 'already_moved', name: entry.name };
  await backend.moveMany([entry.id], trashFolderId);
  const moved = await rawFile(backend, entry.id).catch(() => null);
  if (!moved || String(moved.parent_id || '') !== trashFolderId) {
    const found = (await listAllFor(backend, trashFolderId)).find(item => item.name === entry.name);
    if (!found) throw new Error(`MOVE_UNCONFIRMED:${entry.name}`);
  }
  return { status: 'moved', name: entry.name };
}

/**
 * Apply a previously generated cleanup plan. Deletions are verified against
 * the plan snapshot immediately before each write and are never batched.
 */
export async function applyCleanupPlan({ plan, scope = 'all', backend: store = backend, dryRun = false }) {
  const selected = scope === 'all' ? ['mypack', 'pending', 'index'] : [scope];
  for (const name of selected) {
    if (!['mypack', 'pending', 'index'].includes(name)) throw new Error(`UNKNOWN_SCOPE:${name}`);
  }
  const result = {
    dry_run: dryRun,
    scope,
    deleted: [],
    skipped: [],
    moved: [],
    renamed: null,
    started_at: new Date().toISOString(),
  };

  if (selected.includes('mypack')) {
    const targets = [
      ...(plan.mypack.duplicate_files || []).map(item => ({ ...item, type: 'file' })),
      ...(plan.mypack.image_only_folders || []).map(item => ({ ...item, type: 'folder' })),
    ];
    const checks = new Map();
    for (const target of targets) checks.set(target.id, await verifyDeleteTarget(store, target));
    for (const target of targets) {
      if (checks.get(target.id)?.gone) {
        result.skipped.push({ id: target.id, name: target.name, reason: 'already_gone' });
        continue;
      }
      if (dryRun) {
        result.skipped.push({ id: target.id, name: target.name, reason: 'dry_run' });
        continue;
      }
      await store.remove(target.id);
      if (!await confirmGone(store, target.id)) throw new Error(`DELETE_UNCONFIRMED:${target.name}`);
      result.deleted.push({ id: target.id, name: target.name, type: target.type, bytes: target.bytes || target.size || 0 });
    }
  }

  if (selected.includes('pending')) {
    const targets = plan.pending?.targets || [];
    const checks = new Map();
    for (const target of targets) checks.set(target.id, await verifyDeleteTarget(store, target));
    for (const target of targets) {
      if (checks.get(target.id)?.gone) {
        result.skipped.push({ id: target.id, name: target.name, reason: 'already_gone' });
        continue;
      }
      if (dryRun) {
        result.skipped.push({ id: target.id, name: target.name, reason: 'dry_run' });
        continue;
      }
      await store.remove(target.id);
      if (!await confirmGone(store, target.id)) throw new Error(`DELETE_UNCONFIRMED:${target.name}`);
      result.deleted.push({ id: target.id, name: target.name, type: target.type, bytes: target.bytes || 0 });
    }
  }

  if (selected.includes('index')) {
    const root = await listAllFor(store, '');
    const trash = root.find(item => item.name === '_trash' && isFolder(item));
    if (!trash) throw new Error('TRASH_MISSING');
    const trashFolderId = dryRun ? null : await ensureChild(store, trash.id, 'Actress-index');
    for (const entry of plan.index?.actions?.move_to_trash || []) {
      if (dryRun) {
        result.skipped.push({ name: entry.name, reason: 'dry_run' });
        continue;
      }
      result.moved.push(await moveIndexFile(store, entry, trashFolderId));
    }
    const rename = plan.index?.actions?.rename_latest;
    if (rename) {
      if (dryRun) {
        result.skipped.push({ name: rename.from, reason: 'dry_run_rename' });
      } else {
        const remaining = await listAllFor(store, plan.index.root_id);
        if (remaining.some(item => item.name === 'co-star-links.json' && item.id !== rename.id)) {
          throw new Error('CANONICAL_EXISTS');
        }
        await store.rename(rename.id, rename.to);
        const renamed = await rawFile(store, rename.id);
        if (renamed?.name !== rename.to) throw new Error('RENAME_UNCONFIRMED');
        result.renamed = { from: rename.from, to: rename.to };
      }
    }
  }
  result.updated_at = new Date().toISOString();
  return result;
}

async function runApply() {
  const planPath = path.resolve(ROOT, String(arg('plan', '')));
  if (!arg('plan') || !fs.existsSync(planPath)) throw new Error('--plan <path> required');
  const dryRun = flag('dry-run');
  if (!dryRun && !flag('yes')) throw new Error('apply requires --yes (or --dry-run)');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const result = await applyCleanupPlan({
    plan, scope: String(arg('scope', 'all')), backend, dryRun,
  });
  const out = path.join(path.dirname(planPath), 'apply-summary.json');
  writeJson(out, result);
  console.log(JSON.stringify({
    scope: result.scope,
    dry_run: result.dry_run,
    deleted: result.deleted.length,
    moved: result.moved.length,
    renamed: result.renamed ? 1 : 0,
    skipped: result.skipped.length,
    summary: rel(out),
  }, null, 2));
}

async function main() {
  if (process.argv[2] === 'apply') return runApply();
  const plan = {
    generated_at: new Date().toISOString(),
    run_dir: rel(RUN_DIR),
    cloud_writes: 0,
    mypack: await myPackPlan(),
    pending: await pendingPlan(),
    index: await indexPlan(),
  };
  fs.mkdirSync(RUN_DIR, { recursive: true });
  writeJson(path.join(RUN_DIR, 'plan.json'), plan);
  fs.writeFileSync(path.join(RUN_DIR, 'plan.md'), planMarkdown(plan));
  console.log(JSON.stringify({
    run_dir: plan.run_dir,
    mypack_delete_files: plan.mypack.summary.delete_files,
    mypack_delete_folders: plan.mypack.summary.delete_folders,
    mypack_review: plan.mypack.summary.review,
    pending_targets: plan.pending.targets.length,
    index_move: plan.index.actions.move_to_trash.length,
    index_rename: plan.index.actions.rename_latest ? 1 : 0,
    plan: `${plan.run_dir}/plan.json`,
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(JSON.stringify({ error: error.code || 'CLEANUP_PLAN_FAILED', message: error.message }));
    process.exitCode = 1;
  });
}
