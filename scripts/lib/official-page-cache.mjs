/**
 * Merge per-run official-page cache shards into the shared cache.
 *
 * Parallel lookup groups must never replace the whole cache file: each group
 * writes only the entries it produced, then this lock-protected merge applies
 * those entries to the latest shared document.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { WorkflowStore } from './workflow-store.mjs';

export function parseCache(value) {
  if (!value || value.schema_version !== 1 || !value.entries || typeof value.entries !== 'object'
    || Array.isArray(value.entries)) return { schema_version: 1, entries: {} };
  return value;
}

export function mergeCacheDocuments(baseValue, shardValue) {
  const base = parseCache(baseValue);
  const shard = parseCache(shardValue);
  let merged = 0;
  let skipped = 0;
  for (const [key, entry] of Object.entries(shard.entries)) {
    if (!entry || typeof entry !== 'object') { skipped += 1; continue; }
    const previous = base.entries[key];
    const previousAt = Date.parse(previous?.updated_at_utc || '') || 0;
    const entryAt = Date.parse(entry.updated_at_utc || '') || 0;
    if (previous && previousAt > entryAt) { skipped += 1; continue; }
    base.entries[key] = entry;
    merged += 1;
  }
  return { document: base, merged, skipped };
}

export async function mergeCacheShard({ root, cacheRef, shardRef, store = null }) {
  if (typeof cacheRef !== 'string' || typeof shardRef !== 'string') throw new Error('Cache and shard references are required');
  const runtimeStore = store || await new WorkflowStore(root).init();
  const cachePath = await runtimeStore.safe(cacheRef);
  const shardPath = await runtimeStore.safe(shardRef);
  return runtimeStore.locked(async () => {
    const shardBytes = await runtimeStore.bytes(shardPath);
    if (!shardBytes) return { merged: 0, skipped: 0, missing_shard: true };
    const baseBytes = await runtimeStore.bytes(cachePath);
    let base = { schema_version: 1, entries: {} };
    try { base = parseCache(baseBytes ? JSON.parse(baseBytes) : null); } catch { base = { schema_version: 1, entries: {} }; }
    let shard;
    try { shard = parseCache(JSON.parse(shardBytes)); } catch { throw new Error('Invalid cache shard'); }
    const result = mergeCacheDocuments(base, shard);
    if (result.merged) await runtimeStore.atomic(cachePath, `${JSON.stringify(result.document, null, 2)}\n`);
    await fs.rm(shardPath, { force: true });
    return { merged: result.merged, skipped: result.skipped, base_entries: Object.keys(result.document.entries).length };
  });
}

export async function listCacheShards({ root, shardDirectory = 'state/official-page-cache.shards', store = null }) {
  const runtimeStore = store || await new WorkflowStore(root).init();
  const directory = await runtimeStore.safe(shardDirectory);
  let names;
  try { names = await fs.readdir(directory); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return names.filter(name => name.endsWith('.json')).sort().map(name => path.join(shardDirectory, name).replaceAll('\\', '/'));
}
