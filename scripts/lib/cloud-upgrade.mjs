/**
 * Selection and ranking helpers for the catalog batch-upgrade workflow.
 *
 * The workflow only proposes files that already live in the managed archive
 * roots. It never chooses a candidate with equal or lower resolution.
 */

export const DEFAULT_ROOT_PREFIXES = ['Actress/', '片库补全/'];
export const DEFAULT_MAX_HEIGHT = 720;

function parseActors(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed.filter(name => typeof name === 'string' && name.trim()) : [];
  } catch {
    return [];
  }
}

function inRoots(filePath, prefixes) {
  return prefixes.some(prefix => String(filePath || '').startsWith(prefix));
}

/**
 * Read complete low-resolution matches from cloud-links and attach scene data.
 * Returns targets plus an auditable list of skips.
 */
export function selectUpgradeTargets({ cloudDb, explorerDb, maxHeight = DEFAULT_MAX_HEIGHT, rootPrefixes = DEFAULT_ROOT_PREFIXES }) {
  const rows = cloudDb.prepare(`
    SELECT sc.scene_id, sc.file_id, sc.tier, sc.score,
           f.name, f.path, f.size, f.duration, f.width, f.height
    FROM scene_cloud sc
    JOIN cloud_files f ON f.file_id = sc.file_id
    WHERE sc.tier = 'complete' AND f.height > 0 AND f.height <= ?
    ORDER BY f.height ASC, sc.score DESC
  `).all(maxHeight);

  const byFile = new Map();
  for (const row of rows) {
    if (!byFile.has(row.file_id)) byFile.set(row.file_id, []);
    byFile.get(row.file_id).push(row);
  }

  const targets = [];
  const skipped = [];
  for (const [fileId, group] of byFile) {
    const current = group[0];
    if (!inRoots(current.path, rootPrefixes)) {
      skipped.push({ file_id: fileId, reason: 'outside_managed_roots', path: current.path, scene_ids: group.map(item => item.scene_id) });
      continue;
    }
    if (group.length > 1) {
      skipped.push({ file_id: fileId, reason: 'shared_current_file', path: current.path, scene_ids: group.map(item => item.scene_id) });
      continue;
    }
    const scene = explorerDb.prepare(`
      SELECT id, title, movie_title, series, studio_name, studio_id, date_iso,
             runtime, runtime_seconds, actors_json
      FROM scenes WHERE id = ?
    `).get(current.scene_id);
    if (!scene) {
      skipped.push({ file_id: fileId, reason: 'scene_missing', path: current.path, scene_ids: [current.scene_id] });
      continue;
    }
    targets.push({
      scene_id: current.scene_id,
      scene_title: scene.title,
      movie_title: scene.movie_title || null,
      series: scene.series || null,
      studio_name: scene.studio_name,
      date_iso: scene.date_iso || null,
      duration_seconds: Number(scene.runtime_seconds) || 0,
      actors: parseActors(scene.actors_json),
      current_file: {
        file_id: fileId,
        name: current.name,
        path: current.path,
        height: Number(current.height) || 0,
        width: Number(current.width) || 0,
        size: Number(current.size) || 0,
        duration: Number(current.duration) || 0,
      },
      tier_score: Number(current.score) || 0,
    });
  }
  targets.sort((left, right) => left.current_file.height - right.current_file.height
    || right.tier_score - left.tier_score || left.scene_id.localeCompare(right.scene_id));
  return { targets, skipped };
}

export function classifyCandidate(candidate, currentHeight) {
  const resolution = Number(candidate?.resolution) || 0;
  const height = Number(currentHeight) || 0;
  return {
    higher_resolution: Boolean(height && resolution > height),
    same_resolution: Boolean(height && resolution && resolution === height),
    lower_resolution: Boolean(height && resolution && resolution < height),
  };
}

function candidateRank(candidate) {
  return [
    Number(candidate?.resolution) || 0,
    Number(candidate?.size_bytes) || 0,
    Number(candidate?.coverage) || 0,
    Array.isArray(candidate?.actor_hits) ? candidate.actor_hits.length : 0,
  ];
}

/** Only strictly higher-resolution candidates are eligible. */
export function chooseUpgradeCandidate(candidates, currentHeight) {
  const height = Number(currentHeight) || 0;
  const eligible = (candidates || []).filter(candidate => {
    const resolution = Number(candidate?.resolution) || 0;
    return resolution > height && candidate?.info_hash && /^[a-f0-9]{40}$/i.test(candidate.info_hash);
  });
  eligible.sort((left, right) => {
    const a = candidateRank(left);
    const b = candidateRank(right);
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return b[index] - a[index];
    }
    return String(left.info_hash).localeCompare(String(right.info_hash));
  });
  return eligible[0] || null;
}

/** Strip magnet and volatile fields before writing a plan to disk. */
export function candidateSummary(candidate) {
  if (!candidate) return null;
  return {
    info_hash: String(candidate.info_hash || '').toLowerCase(),
    title: String(candidate.title || ''),
    resolution: Number(candidate.resolution) || 0,
    size_bytes: Number(candidate.size_bytes) || 0,
    source: String(candidate.source || ''),
    coverage: Number(candidate.coverage) || 0,
    actor_hits: Array.isArray(candidate.actor_hits) ? candidate.actor_hits : [],
    date_delta_days: Number.isFinite(Number(candidate.date_delta_days)) ? Number(candidate.date_delta_days) : null,
    seeders: Number.isFinite(Number(candidate.seeders)) ? Number(candidate.seeders) : null,
  };
}

export function buildPlanMarkdown(plan) {
  const lines = [
    '# 片库批量升级计划',
    '',
    `- 生成时间：${plan.generated_at}`,
    `- 云盘快照：${plan.cloud_snapshot_at || 'unknown'}`,
    `- 当前高度上限：${plan.max_height}p`,
    `- 候选场次：${plan.items.length}`,
    `- 可升级：${plan.items.filter(item => item.recommendation === 'upgrade').length}`,
    `- 无更高清：${plan.items.filter(item => item.recommendation === 'no_higher').length}`,
    `- 搜索失败：${plan.items.filter(item => item.recommendation === 'search_failed').length}`,
    `- 跳过：${plan.skipped.length}`,
    '',
    '| 场次 | 演员 | 当前 | 候选 | 大小 | 状态 |',
    '|---|---|---|---|---|---|',
  ];
  for (const item of plan.items) {
    const best = item.best_candidate;
    const actors = (item.actors || []).slice(0, 3).join(' / ') || '—';
    const current = `${item.current_file.height}p`;
    const candidate = best ? `${best.resolution}p` : '—';
    const size = best?.size_bytes ? `${(best.size_bytes / 1024 ** 3).toFixed(2)} GB` : '—';
    const status = item.recommendation === 'upgrade'
      ? `↑ ${item.current_file.height}→${best.resolution}`
      : item.recommendation;
    lines.push(`| ${item.scene_title.replace(/\|/g, '/')} | ${actors.replace(/\|/g, '/')} | ${current} | ${candidate} | ${size} | ${status} |`);
  }
  if (plan.skipped.length) {
    lines.push('', '## 跳过', '');
    for (const item of plan.skipped) lines.push(`- \`${item.reason}\` ${item.path} (${item.scene_ids.join(', ')})`);
  }
  lines.push('', '## 执行', '', '```', `node scripts/cloud-upgrade.mjs apply --plan ${plan.run_dir}/plan.json --yes --limit 1`, '```', '');
  return lines.join('\n');
}
