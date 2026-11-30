/** Read the optional frame-quality index produced by score-frame-quality.mjs. */
import fs from 'node:fs';
import path from 'node:path';

export function rankFrameRecords(records, limit = 3) {
  return [...(records || [])]
    .sort((left, right) => (Number(right.score) || 0) - (Number(left.score) || 0)
      || String(left.path || '').localeCompare(String(right.path || '')))
    .slice(0, Math.max(1, Number(limit) || 3));
}

export function readQualityFrames(root, taskId) {
  const file = path.join(root, 'state', 'auto', 'frame-quality.json');
  if (!fs.existsSync(file)) return [];
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rows = value.tasks?.[taskId];
    if (!Array.isArray(rows)) return [];
    return rows.map(row => typeof row === 'string' ? row : row.path)
      .filter(Boolean).map(ref => path.resolve(root, ref))
      .filter(ref => fs.existsSync(ref));
  } catch { return []; }
}
