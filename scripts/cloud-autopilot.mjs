#!/usr/bin/env node
/**
 * Unified PikPak cloud drive autopilot daemon/CLI:
 * - --delta (default): scan high-churn roots + write-through to data/drive-state.sqlite
 * - --full: full cloud tree scan (files + folders)
 * - --offline / --skip-scan: audit existing drive-state.sqlite with zero cloud calls
 * - L1-L4 four-level dedup & hygiene audit persisted to dedup_groups
 * - Safe autonomous execution (--apply): only empty_folder + L1 safe_auto + approved 8790 archives
 * - Never performs permanent `rm`; isolations go strictly to _trash/去重隔离/ with serial CLI + read-back verification.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_DRIVE_STATE_PATH,
  appendOpsLog,
  markFileTrashed,
  openDriveState,
  setMeta,
  upsertCloudFile,
} from './lib/drive-state.mjs';
import { runFullDedupAudit } from './lib/drive-dedup.mjs';
import { createDownloadsBackend } from './lib/pikpak-downloads.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DELTA_ROOT_NAMES = new Set(['片库补全', 'My Pack', 'Pack From Shared', 'My Twitter']);

function isFolderItem(item) {
  return item?.type === 'folder' || item?.kind === 'drive#folder' || item?.mime_type === 'folder';
}

async function listAllPages(backend, parentId = '') {
  const out = [];
  let pageToken = '';
  const seenTokens = new Set();
  do {
    const page = await backend.list(parentId, pageToken);
    if (!page || !Array.isArray(page.files)) throw new Error('INVALID_LIST_RESPONSE');
    out.push(...page.files);
    pageToken = page.next_page_token || '';
    if (pageToken && seenTokens.has(pageToken)) throw new Error('PAGINATION_LOOP');
    if (pageToken) seenTokens.add(pageToken);
  } while (pageToken);
  return out;
}

/**
 * Walk live PikPak folders serially and write-through files + folders to drive-state.sqlite.
 */
export async function syncLiveCloudTree(backend, driveDb, {
  mode = 'delta',
  targetNames = DELTA_ROOT_NAMES,
  maxDepth = 8,
  now = new Date().toISOString(),
  onProgress = null,
  shouldCancel = null,
} = {}) {
  let scannedFolders = 0;
  let upsertedItems = 0;
  let reconciledMissing = 0;
  let cancelled = false;
  const seenIds = new Set();
  const scannedPrefixes = [];

  async function walkFolder(parentId, prefixPath, depth) {
    if (depth > maxDepth) return;
    if (typeof shouldCancel === 'function' && shouldCancel()) {
      cancelled = true;
      return;
    }
    scannedFolders += 1;
    if (typeof onProgress === 'function') {
      try { onProgress({ scannedFolders, upsertedItems, currentPath: prefixPath || '/' }); } catch {}
    }
    const children = await listAllPages(backend, parentId);
    for (const item of children) {
      if (typeof shouldCancel === 'function' && shouldCancel()) {
        cancelled = true;
        return;
      }
      const folder = isFolderItem(item);
      const itemPath = prefixPath ? `${prefixPath}/${item.name}` : String(item.name || '');
      const trashed = prefixPath.startsWith('_trash') || item.name === '_trash';
      if (item.id) seenIds.add(item.id);
      upsertCloudFile(driveDb, {
        file_id: item.id,
        parent_id: parentId || null,
        name: item.name || '',
        path: itemPath,
        kind: folder ? 'folder' : 'file',
        size: Number(item.size) || 0,
        sha1: item.hash || item.sha1 || null,
        duration: Number(item.duration) || 0,
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
        trashed,
        updated_at: item.modified_time || now,
        verified_at: now,
      }, { now });
      upsertedItems += 1;

      if (folder) {
        if (depth === 0 && mode === 'delta' && !targetNames.has(item.name)) {
          continue;
        }
        if (depth === 0) scannedPrefixes.push(item.name);
        await walkFolder(item.id, itemPath, depth + 1);
      }
    }
    if (typeof onProgress === 'function') {
      try { onProgress({ scannedFolders, upsertedItems, currentPath: prefixPath || '/' }); } catch {}
    }
  }

  await walkFolder('', '', 0);
  if (cancelled) {
    return { mode, scannedFolders, upsertedItems, reconciledMissing, cancelled: true };
  }
  if (mode === 'full') {
    const activeRows = driveDb.prepare("SELECT file_id FROM cloud_files WHERE trashed = 0 AND path NOT LIKE '_trash/%'").all();
    for (const r of activeRows) {
      if (!seenIds.has(r.file_id)) {
        markFileTrashed(driveDb, r.file_id, { now });
        reconciledMissing += 1;
      }
    }
  } else {
    for (const prefix of scannedPrefixes) {
      if (!prefix || prefix === '_trash') continue;
      const rows = driveDb.prepare('SELECT file_id FROM cloud_files WHERE trashed = 0 AND (path = ? OR path LIKE ?)').all(prefix, `${prefix}/%`);
      for (const r of rows) {
        if (!seenIds.has(r.file_id)) {
          markFileTrashed(driveDb, r.file_id, { now });
          reconciledMissing += 1;
        }
      }
    }
  }
  setMeta(driveDb, mode === 'full' ? 'last_full_scan_at' : 'last_delta_scan_at', now);
  setMeta(driveDb, 'cloud_links_updated_at', now);
  return { mode, scannedFolders, upsertedItems, reconciledMissing };
}

async function ensureNestedFolder(backend, segments) {
  let parentId = '';
  for (const name of segments) {
    const items = await listAllPages(backend, parentId);
    const existing = items.find(i => i.name === name && isFolderItem(i));
    if (existing) {
      parentId = existing.id;
    } else {
      const created = await backend.mkdir(name, parentId);
      const createdId = created?.id || created?.file?.id;
      if (createdId) {
        parentId = createdId;
      } else {
        const refreshed = await listAllPages(backend, parentId);
        const found = refreshed.find(i => i.name === name && isFolderItem(i));
        if (!found) throw new Error(`FOLDER_CREATE_UNCONFIRMED:${name}`);
        parentId = found.id;
      }
    }
  }
  return parentId;
}

async function isolateMemberSerial(backend, driveDb, member, trashFolderPath, { level, source = 'cloud-autopilot', now }) {
  const folderId = await ensureNestedFolder(backend, trashFolderPath.split('/').filter(Boolean));
  const beforeRaw = await backend.getRaw(member.file_id).catch(() => null);
  const current = beforeRaw?.file || beforeRaw || null;
  if (!current) {
    return { status: 'skipped_missing', file_id: member.file_id, path: member.path };
  }
  if (String(current.parent_id || '') === folderId) {
    markFileTrashed(driveDb, member.file_id, { now });
    return { status: 'already_isolated', file_id: member.file_id, path: member.path };
  }
  await backend.moveMany([member.file_id], folderId);
  const afterRaw = await backend.getRaw(member.file_id).catch(() => null);
  const moved = afterRaw?.file || afterRaw || null;
  const readbackOk = Boolean(moved && String(moved.parent_id || '') === folderId);
  if (!readbackOk) {
    throw new Error(`MOVE_READBACK_FAILED:${member.file_id}`);
  }
  markFileTrashed(driveDb, member.file_id, { now });
  driveDb.prepare('UPDATE cloud_files SET parent_id = ?, path = ?, verified_at = ? WHERE file_id = ?')
    .run(folderId, `${trashFolderPath}/${member.name}`, now, member.file_id);
  appendOpsLog(driveDb, {
    source,
    action: `isolate_${level}`,
    fileId: member.file_id,
    before: { parent_id: current.parent_id || null, path: member.path },
    after: { parent_id: folderId, path: `${trashFolderPath}/${member.name}` },
    readbackOk: true,
    now,
  });
  return { status: 'isolated', file_id: member.file_id, path: member.path, trash_folder: trashFolderPath };
}

export function buildAutopilotMarkdown({ mode, scanResult, audit, actions, generatedAt }) {
  const s = audit.summary;
  const lines = [
    '# PikPak 网盘自动守护体检报告 (`cloud-autopilot`)',
    '',
    `- **生成时间**: ${generatedAt}`,
    `- **扫描模式**: ${mode}`,
    `- **云盘同步**: ${scanResult ? `${scanResult.scannedFolders} 目录 / ${scanResult.upsertedItems} 对象` : '离线模式（跳过云端扫描）'}`,
    '',
    '## 四级去重与结构健康摘要',
    '',
    `| 级别 | 命中组数 | 说明 | 预计可释放空间 |`,
    `|---|---:|---|---:|`,
    `| L1 物理完全重复 (SHA-1) | ${s.L1.actionable_groups} (白名单豁免 ${s.L1.whitelisted_costar}) | 同目录安全项 ${s.L1.safe_auto_groups} | ${(s.L1.reclaimable_bytes / 1024 ** 3).toFixed(2)} GB |`,
    `| L2 同场不同分辨率/语义重复 | ${s.L2.total_groups} | 仅生成 Plan 待审确认 | ${(s.L2.reclaimable_bytes / 1024 ** 3).toFixed(2)} GB |`,
    `| L3 My Twitter 已被完整片覆盖 | ${s.L3.total_groups} | 确认归档片段对比 Actress 完整片 | ${(s.L3.reclaimable_bytes / 1024 ** 3).toFixed(2)} GB |`,
    `| L4 空目录/样本/广告文件 | ${s.L4.total_groups} | 自动安全空目录 ${s.L4.safe_auto_groups} | ${(s.L4.reclaimable_bytes / 1024 ** 2).toFixed(1)} MB |`,
    '',
    `- **总可释放估算**: **${(s.total_reclaimable_bytes / 1024 ** 3).toFixed(2)} GB**`,
    '',
    '## 执行结果',
    '',
    `- **云盘写操作**: ${actions.filter(a => a.status === 'isolated').length}`,
    `- **明细记录**: ${actions.length} 条`,
    '',
    ...actions.slice(0, 50).map(a => `- [${a.level}] ${a.status}: ${a.path || a.file_id}`),
    '',
  ];
  return lines.join('\n');
}

export async function runAutopilot({
  root = ROOT,
  dbPath = DEFAULT_DRIVE_STATE_PATH,
  explorerDbPath = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite'),
  mode = 'delta',
  offline = false,
  apply = false,
  includePlans = false,
  yes = false,
  runId = `cloud-autopilot-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')}`,
  backend = null,
} = {}) {
  const now = new Date().toISOString();
  const driveDb = openDriveState(dbPath);
  let explorerDb = null;
  if (explorerDbPath && fs.existsSync(explorerDbPath)) {
    try { explorerDb = new DatabaseSync(explorerDbPath, { readOnly: true }); } catch { explorerDb = null; }
  }
  const activeBackend = offline ? null : (backend || createDownloadsBackend());
  const actions = [];
  let scanResult = null;

  try {
    if (activeBackend) {
      scanResult = await syncLiveCloudTree(activeBackend, driveDb, { mode, now });
    }
    const audit = runFullDedupAudit(driveDb, { root, explorerDb, persist: true, now });

    if (apply && activeBackend) {
      for (const group of audit.groups) {
        const shouldExecuteSafe = group.safety === 'safe_auto';
        const shouldExecutePlan = includePlans && yes && group.safety === 'plan_only';
        if (!shouldExecuteSafe && !shouldExecutePlan) continue;

        let allIsolated = true;
        for (const target of group.targets || []) {
          try {
            const res = await isolateMemberSerial(activeBackend, driveDb, target, group.target_trash_folder, {
              level: group.level,
              now,
            });
            actions.push({ level: group.level, group_id: group.group_id, ...res });
            if (res.status !== 'isolated' && res.status !== 'already_isolated') {
              allIsolated = false;
            }
          } catch (err) {
            allIsolated = false;
            actions.push({ level: group.level, group_id: group.group_id, status: 'error', file_id: target.file_id, error: String(err.message || err) });
          }
        }
        if (allIsolated && (group.targets || []).length) {
          driveDb.prepare('UPDATE dedup_groups SET status = ?, updated_at = ? WHERE group_id = ?')
            .run('isolated', now, group.group_id);
        }
      }
    }

    const runDir = path.join(root, 'runs', runId);
    fs.mkdirSync(runDir, { recursive: true });
    const planObj = {
      schema_version: 1,
      run_id: runId,
      generated_at: now,
      mode: offline ? `${mode}:offline` : mode,
      apply: Boolean(apply),
      cloud_writes: actions.filter(a => a.status === 'isolated').length,
      scan: scanResult,
      summary: audit.summary,
      actions,
      groups_sample: audit.groups.slice(0, 200),
    };
    fs.writeFileSync(path.join(runDir, 'plan.json'), `${JSON.stringify(planObj, null, 2)}\n`);
    fs.writeFileSync(
      path.join(runDir, 'report.md'),
      buildAutopilotMarkdown({ mode: planObj.mode, scanResult, audit, actions, generatedAt: now }),
    );
    return { runDir, ...planObj };
  } finally {
    explorerDb?.close();
    driveDb.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const has = name => args.includes(`--${name}`);
  const val = (name, fb = undefined) => {
    const idx = args.indexOf(`--${name}`);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fb;
  };
  if (has('help')) {
    console.log('Usage: node scripts/cloud-autopilot.mjs [--delta|--full] [--offline] [--dry-run|--apply] [--include-plans --yes] [--db PATH]');
    return;
  }
  const mode = has('full') ? 'full' : 'delta';
  const offline = has('offline') || has('skip-scan');
  const dryRun = has('dry-run') || !has('apply');
  const apply = has('apply') && !dryRun;
  const includePlans = has('include-plans');
  const yes = has('yes');
  if (includePlans && !yes && apply) {
    throw new Error('INCLUDE_PLANS_REQUIRES_YES');
  }
  const result = await runAutopilot({
    mode,
    offline,
    apply,
    includePlans,
    yes,
    dbPath: val('db', DEFAULT_DRIVE_STATE_PATH),
    explorerDbPath: val('explorer-db', path.join(ROOT, 'data/catalog-explorer/explorer.sqlite')),
    runId: val('run-id', undefined),
  });
  console.log(JSON.stringify({
    ok: true,
    run_dir: path.relative(ROOT, result.runDir).replace(/\\/g, '/'),
    mode: result.mode,
    apply: result.apply,
    cloud_writes: result.cloud_writes,
    summary: result.summary,
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(JSON.stringify({ ok: false, error: String(err.message || err) }));
    process.exitCode = 1;
  });
}
