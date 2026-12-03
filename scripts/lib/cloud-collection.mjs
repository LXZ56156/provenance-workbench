/**
 * Resolve the target scene file inside a downloaded collection folder.
 *
 * The magnet search layer has already identified `collection.target_file` from
 * the torrent file list; this module only locates that file after PikPak has
 * materialized the multi-file task.
 */

export function isCloudFolder(item) {
  return item?.type === 'folder' || item?.kind === 'drive#folder' || item?.mime_type === 'folder';
}

export async function listCloudFolder(downloads, folderId) {
  const files = [];
  let token = '';
  const seen = new Set();
  do {
    const page = await downloads.list(folderId, token);
    if (!page || !Array.isArray(page.files)) {
      throw Object.assign(new Error('INVALID_LIST_RESPONSE'), { code: 'INVALID_LIST_RESPONSE' });
    }
    files.push(...page.files);
    token = page.next_page_token || '';
    if (token && seen.has(token)) {
      throw Object.assign(new Error('PAGINATION_INVALID'), { code: 'PAGINATION_INVALID' });
    }
    if (token) seen.add(token);
  } while (token);
  return files;
}

export async function resolveCollectionFile(downloads, fileId, collection) {
  const targetName = String(collection?.target_file || '').trim().toLowerCase();
  const targetPath = String(collection?.target_path || '').trim().toLowerCase();
  if (!targetName && !targetPath) return null;
  let root = null;
  try {
    const raw = await downloads.getRaw(fileId);
    root = raw?.file || raw;
  } catch {
    return null;
  }
  const queue = [];
  if (isCloudFolder(root)) queue.push({ id: root.id, depth: 0 });
  else if (root.parent_id) queue.push({ id: root.parent_id, depth: 0 });
  const videos = [];
  while (queue.length) {
    const current = queue.shift();
    if (current.depth > 4) continue;
    const files = await listCloudFolder(downloads, current.id);
    for (const item of files) {
      if (isCloudFolder(item)) {
        queue.push({ id: item.id, depth: current.depth + 1 });
        continue;
      }
      if (!/\.(?:mp4|m4v|mkv|avi|mov|wmv)$/i.test(item.name || '')) continue;
      videos.push(item);
      const name = String(item.name || '').toLowerCase();
      if ((targetName && name === targetName) || (targetPath && targetPath.endsWith(name))) {
        return item;
      }
    }
  }
  if (videos.length === 1) return videos[0];
  return null;
}

export async function resolveSingleVideoInFolder(downloads, folderId, minBytes = 50 * 1024 ** 2) {
  if (!folderId) return null;
  const queue = [{ id: folderId, depth: 0 }];
  const videos = [];
  while (queue.length) {
    const current = queue.shift();
    if (current.depth > 4) continue;
    const files = await listCloudFolder(downloads, current.id);
    for (const item of files) {
      if (isCloudFolder(item)) {
        queue.push({ id: item.id, depth: current.depth + 1 });
        continue;
      }
      if (!/\.(?:mp4|m4v|mkv|avi|mov|wmv)$/i.test(item.name || '')) continue;
      if ((Number(item.size) || 0) < minBytes) continue;
      videos.push(item);
    }
  }
  if (!videos.length) return null;
  const nonSample = videos.filter((v) => !/(?:^|[._\-\s])(sample|trailer|preview)(?:[._\-\s]|$)/i.test(v.name || ''));
  const pool = nonSample.length ? nonSample : videos;
  pool.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
  return pool[0];
}
