import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { sanitizeFile } from './pikpak-inventory.mjs';

export const INDEX_COLUMNS = ['entry_type', 'id', 'parent_id', 'name', 'path', 'size_bytes', 'mime_type', 'hash', 'created_time', 'modified_time', 'duration_seconds', 'width', 'height', 'trashed'];
const fail = code => Object.assign(new Error(code), { code });
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const has = (x, key) => Object.prototype.hasOwnProperty.call(x, key);
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const pageRef = (id, token) => `pages/${sha(JSON.stringify([id, token]))}.json`;
async function read(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch { throw fail('INVALID_INVENTORY'); } // Never return raw JSON, URL or error text.
}

async function loadSnapshot(scanDir) {
  const checkpoint = await read(path.join(scanDir, 'checkpoint.json'));
  if (checkpoint.version !== 1 || !object(checkpoint.options) || typeof checkpoint.options.rootId !== 'string' || typeof checkpoint.options.recursive !== 'boolean' || !object(checkpoint.directories)) throw fail('INVALID_INVENTORY');
  const observed = new Map(), sources = new Map(), completeParents = new Set();
  let pageCount = 0;
  if (!has(checkpoint.directories, checkpoint.options.rootId)) throw fail('INVALID_INVENTORY');
  for (const [id, dir] of Object.entries(checkpoint.directories)) {
    if (!object(dir) || dir.parent_id !== id || typeof dir.complete !== 'boolean' || typeof dir.excluded !== 'boolean' || typeof dir.cursor !== 'string' || !Array.isArray(dir.page_refs) || !Array.isArray(dir.seen_tokens) || dir.page_refs.length !== dir.seen_tokens.length || (dir.excluded && dir.page_refs.length)) throw fail('INVALID_INVENTORY');
    let expectedToken = '';
    for (let i = 0; i < dir.page_refs.length; i++) {
      const token = dir.seen_tokens[i], ref = dir.page_refs[i];
      if (typeof token !== 'string' || token !== expectedToken || ref !== pageRef(id, token)) throw fail('INVALID_INVENTORY');
      const page = await read(path.join(scanDir, ref));
      if (page.version !== 1 || page.parent_id !== id || page.request_token !== token || !Array.isArray(page.files) || typeof page.next_page_token !== 'string' || typeof page.read_at_utc !== 'string') throw fail('INVALID_INVENTORY');
      expectedToken = page.next_page_token;
      if (expectedToken && dir.seen_tokens.slice(0, i + 1).includes(expectedToken)) throw fail('INVALID_INVENTORY');
      for (const raw of page.files) {
        let file;
        try { file = sanitizeFile(raw, id); } catch { throw fail('INVALID_INVENTORY'); }
        if (file.id === checkpoint.options.rootId || observed.has(file.id)) throw fail('DUPLICATE_INVENTORY_ID');
        observed.set(file.id, file);
        sources.set(file.id, { page_ref: ref, read_at_utc: page.read_at_utc });
      }
      pageCount++;
    }
    if (dir.cursor !== expectedToken || dir.complete !== (dir.page_refs.length > 0 && expectedToken === '') || dir.complete && dir.failure_code) throw fail('INVALID_INVENTORY');
    if (dir.complete && !dir.excluded) completeParents.add(id);
  }
  if (pageCount !== checkpoint.page_count || observed.size !== checkpoint.object_count) throw fail('INVALID_INVENTORY');
  for (const id of Object.keys(checkpoint.directories)) {
    if (id !== checkpoint.options.rootId && observed.get(id)?.kind !== 'drive#folder') throw fail('INVALID_INVENTORY');
  }
  if (checkpoint.options.recursive) {
    for (const file of observed.values()) if (file.kind === 'drive#folder' && !has(checkpoint.directories, file.id)) throw fail('INVALID_INVENTORY');
  }
  return { checkpoint, observed, sources, completeParents, pageCount };
}

function mapRow(file, cloudPath, previous) {
  const row = { ...(previous || Object.fromEntries(INDEX_COLUMNS.map(key => [key, '']))) };
  Object.assign(row, { entry_type: file.kind === 'drive#folder' ? 'folder' : 'file', id: file.id, parent_id: file.parent_id, name: file.name, path: cloudPath, trashed: 'false' });
  const mapping = { size: 'size_bytes', hash: 'hash', mime_type: 'mime_type', created_time: 'created_time', modified_time: 'modified_time' };
  for (const [raw, key] of Object.entries(mapping)) {
    // Raw hash/mime can be empty despite a previously classified file; do not erase a known value.
    if (has(file, raw) && (file[raw] !== '' || !row[key])) row[key] = String(file[raw]);
  }
  if (file.kind === 'drive#file') {
    for (const [raw, key] of [['duration', 'duration_seconds'], ['width', 'width'], ['height', 'height']]) {
      if (has(file.params || {}, raw)) row[key] = String(file.params[raw]);
    }
  } else if (previous?.entry_type === 'file') {
    for (const key of ['duration_seconds', 'width', 'height', 'mime_type', 'hash']) row[key] = '';
  }
  return row;
}

const differentBytes = (before, after) => /^\d+$/.test(before || '') && /^\d+$/.test(after || '') && BigInt(before) !== BigInt(after);
function describeChange(previous, row, source) {
  const changedFields = INDEX_COLUMNS.filter(key => String(previous[key] ?? '') !== String(row[key] ?? ''));
  const identityFields = [];
  if (previous.entry_type && previous.entry_type !== row.entry_type) identityFields.push('entry_type');
  if (previous.hash && row.hash && previous.hash.toLowerCase() !== row.hash.toLowerCase()) identityFields.push('hash');
  if (differentBytes(previous.size_bytes, row.size_bytes)) identityFields.push('size_bytes');
  return { id: row.id, moved: previous.parent_id !== row.parent_id, renamed: previous.name !== row.name,
    path_changed: previous.path !== row.path, metadata_changed: changedFields.some(key => !['id', 'name', 'parent_id', 'path'].includes(key)),
    changed_fields: changedFields, content_identity_changed: identityFields.length > 0, content_identity_fields: identityFields,
    before: Object.fromEntries(changedFields.map(key => [key, previous[key] ?? ''])),
    after: Object.fromEntries(changedFields.map(key => [key, row[key] ?? ''])), ...source };
}

/**
 * Pure proposal: read immutable scan pages/checkpoint, return nextRows; never write shared state.
 * A partial scan can refresh observed IDs but only complete nonexcluded parents remove old direct children.
 * For a nonempty rootId, rootPath must be a currently verified path relative to the cloud root.
 */
export async function reconcileInventory({ scanDir, existingRows, rootPath } = {}) {
  if (typeof scanDir !== 'string' || !scanDir || !Array.isArray(existingRows)) throw fail('INVALID_OPTIONS');
  const { checkpoint, observed, sources, completeParents, pageCount } = await loadSnapshot(path.resolve(scanDir));
  const rootId = checkpoint.options.rootId;
  if (rootId === '') {
    if (rootPath !== undefined && rootPath !== '') throw fail('INVALID_ROOT_PATH');
    rootPath = '';
  } else if (typeof rootPath !== 'string' || !rootPath || rootPath.split('/').some(segment => !segment || segment === '.' || segment === '..')) throw fail('ROOT_PATH_REQUIRED');
  const previousById = new Map();
  for (const row of existingRows) {
    if (!object(row) || typeof row.id !== 'string' || !row.id) throw fail('INVALID_INDEX_ROW');
    if (previousById.has(row.id)) throw fail('DUPLICATE_INDEX_ID');
    previousById.set(row.id, row);
  }
  const paths = new Map([[rootId, rootPath]]), resolving = new Set();
  function cloudPath(id) {
    if (paths.has(id)) return paths.get(id);
    const file = observed.get(id);
    if (!file || resolving.has(id) || file.parent_id !== rootId && observed.get(file.parent_id)?.kind !== 'drive#folder') throw fail('UNKNOWN_PATH_COVERAGE');
    resolving.add(id);
    const parent = cloudPath(file.parent_id);
    const value = parent ? `${parent}/${file.name}` : file.name;
    resolving.delete(id); paths.set(id, value);
    return value;
  }
  const currentRows = new Map(), added = [], updated = [];
  for (const [id, file] of observed) {
    const previous = previousById.get(id);
    const row = mapRow(file, cloudPath(id), previous);
    currentRows.set(id, row);
    if (!previous) added.push({ id, parent_id: row.parent_id, name: row.name, path: row.path, ...sources.get(id) });
    else {
      const change = describeChange(previous, row, sources.get(id));
      if (change.changed_fields.length) updated.push(change);
    }
  }
  const nextRows = [], noLongerListed = [];
  let uncoveredRetained = 0;
  for (const row of existingRows) {
    if (currentRows.has(row.id)) { nextRows.push(currentRows.get(row.id)); continue; }
    // ls intentionally omits trash: a cached trashed row is outside this listing's coverage.
    if (completeParents.has(row.parent_id) && String(row.trashed).toLowerCase() !== 'true') {
      const dir = checkpoint.directories[row.parent_id];
      noLongerListed.push({ id: row.id, parent_id: row.parent_id, name: row.name, path: row.path,
        reason: 'no_longer_listed', deletion_inferred: false,
        directory_ended_at_utc: dir.ended_at_utc, page_refs: [...dir.page_refs] });
    } else { nextRows.push({ ...row }); uncoveredRetained++; }
  }
  for (const [id, row] of currentRows) if (!previousById.has(id)) nextRows.push(row);
  const dirs = Object.values(checkpoint.directories);
  return {
    summary: { checkpoint_ref: path.join(path.resolve(scanDir), 'checkpoint.json'), started_at_utc: checkpoint.started_at_utc,
      updated_at_utc: checkpoint.updated_at_utc, root_id: rootId, root_path: rootPath,
      complete: dirs.every(dir => dir.complete || dir.excluded), scope: checkpoint.options.recursive ? 'recursive_nonexcluded' : 'single_directory',
      counts: { pages: pageCount, observed_objects: observed.size, complete_directories: completeParents.size,
        excluded_directories: dirs.filter(d => d.excluded).length, incomplete_directories: dirs.filter(d => !d.complete && !d.excluded).length,
        index_before: existingRows.length, index_after: nextRows.length, added: added.length, updated: updated.length,
        moved: updated.filter(c => c.moved).length, renamed: updated.filter(c => c.renamed).length,
        content_identity_changed: updated.filter(c => c.content_identity_changed).length,
        no_longer_listed: noLongerListed.length, uncovered_rows_retained: uncoveredRetained } },
    changes: { added, updated }, no_longer_listed: noLongerListed, nextRows
  };
}

export function serializeIndexRows(rows, columns = INDEX_COLUMNS) {
  if (!Array.isArray(rows) || !Array.isArray(columns) || !columns.length || !columns.every(key => typeof key === 'string')) throw fail('INVALID_OPTIONS');
  const quote = value => { const text = String(value ?? ''); return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text; };
  return `${[columns.map(quote).join(','), ...rows.map(row => columns.map(key => quote(row[key])).join(','))].join('\r\n')}\r\n`;
}
