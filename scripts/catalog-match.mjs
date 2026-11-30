#!/usr/bin/env node
/**
 * Offline matching between nonterminal tasks and local public scene catalogs.
 * Uses performer n-gram and runtime indices, then scores only candidate scenes.
 * This ranks candidates only; it never confirms a scene or changes task state.
 *
 * Usage:
 *   node scripts/catalog-match.mjs --tasks mike --output research/catalogs/matches-mike.json
 *   node scripts/catalog-match.mjs --tasks evil --output research/catalogs/matches-evil.json
 *   node scripts/catalog-match.mjs --tasks all  --output research/catalogs/matches-all.json
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const CATALOG_FILES = ['trueanal', 'analonly', 'nympho', 'swallowed', 'allanal', 'pervcity', 'evilangel'];
const STOP = new Set(['the', 'a', 'an', 'and', 'with', 'for', 'of', 'in', 'on', 'her', 'his', 'my', 'me', 'to', 'is', 's', 'at', 'by', 'from', 'that', 'this', 'she', 'he', 'it']);
const IGNORE_MODELS = new Set(['mike adriano']);
const normalize = value => String(value || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
const words = value => normalize(value).replace(/[^a-z0-9]+/g, ' ').split(/\s+/).filter(word => word.length > 1 && !STOP.has(word));
const unique = values => [...new Set(values)];

function ngrams(tokens, max = 3) {
  const result = new Set();
  for (let size = 1; size <= max; size++) {
    for (let index = 0; index + size <= tokens.length; index++) {
      result.add(tokens.slice(index, index + size).join(' '));
    }
  }
  return result;
}

function parseRuntime(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  const match = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!match) return null;
  return match[3] ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : Number(match[1]) * 60 + Number(match[2]);
}

function parseCatalogDate(value) {
  if (!value) return null;
  const cleaned = String(value).replace(/(\d+)(st|nd|rd|th)/i, '$1');
  const time = Date.parse(cleaned);
  return Number.isFinite(time) ? time : null;
}

function taskPostDate(text) {
  const match = /Post(\d{4})[.\-](\d{2})[.\-](\d{2})/i.exec(text);
  return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}

function jaccard(left, right) {
  const a = new Set(left), b = new Set(right);
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const value of a) if (b.has(value)) common++;
  return common / (a.size + b.size - common);
}

function addToIndex(index, key, value) {
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(value);
}

async function main() {
  const args = process.argv.slice(2);
  const opt = name => args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : null;
  const output = opt('output') || 'research/catalogs/matches.json';
  const taskFilter = opt('tasks') || 'all';
  const topN = Number(opt('top') || 5);

  const catalogs = [];
  for (const site of CATALOG_FILES) {
    let catalog;
    try { catalog = JSON.parse(await fs.readFile(`research/catalogs/${site}.json`, 'utf8')); }
    catch { continue; }
    for (const scene of catalog.scenes) catalogs.push({ ...scene, site });
  }

  const modelIndex = new Map();
  const runtimeIndex = new Map();
  const modelFrequency = new Map();
  catalogs.forEach((scene, index) => {
    for (const model of unique(scene.models || [])) {
      const key = normalize(model);
      if (!key) continue;
      addToIndex(modelIndex, key, index);
      modelFrequency.set(key, (modelFrequency.get(key) || 0) + 1);
    }
    const seconds = scene.runtime_seconds || parseRuntime(scene.runtime);
    if (seconds) addToIndex(runtimeIndex, String(seconds), index);
  });
  const genericModels = new Set([...modelFrequency]
    .filter(([model, count]) => IGNORE_MODELS.has(model) || count / catalogs.length > 0.08)
    .map(([model]) => model));

  const taskDir = 'state/tasks';
  const tasks = [];
  for (const file of await fs.readdir(taskDir)) {
    if (!file.endsWith('.json')) continue;
    const task = JSON.parse(await fs.readFile(path.join(taskDir, file), 'utf8'));
    if (['complete', 'archived', 'cancelled', 'done'].includes(task.status)) continue;
    const full = JSON.stringify(task);
    if (taskFilter === 'mike' && !/Mike Adriano|TrueAnal|AnalOnly|Nympho|Swallowed|PervCity/i.test(full)) continue;
    if (taskFilter === 'evil' && !/Evil Angel/i.test(full)) continue;
    tasks.push(task);
  }

  const report = { schema_version: 1, generated_at_utc: new Date().toISOString(), catalogs: CATALOG_FILES,
    catalog_scenes: catalogs.length, tasks: tasks.length, top_n: topN,
    tasks_with_candidates: 0, tasks_with_strong_candidate: 0, tasks_without_candidates: 0, results: [] };

  for (const task of tasks) {
    const fullText = JSON.stringify(task);
    const nameText = task.metadata?.name || task.members?.[0]?.path || '';
    const contextText = `${task.blocker || ''} ${task.resume_condition || ''} ${(task.evidence_refs || []).join(' ')}`;
    const taskSeconds = parseRuntime(task.metadata?.duration_seconds || task.metadata?.duration || null);
    const postDate = taskPostDate(fullText);

    const nameGrams = ngrams(words(nameText));
    const contextGrams = ngrams(words(contextText));
    const candidateIndices = new Set();
    const taskModels = new Set();
    for (const gram of nameGrams) {
      if (modelIndex.has(gram) && !IGNORE_MODELS.has(gram) && !genericModels.has(gram)) {
        taskModels.add(gram); for (const index of modelIndex.get(gram)) candidateIndices.add(index);
      }
    }
    for (const gram of contextGrams) {
      if (modelIndex.has(gram) && !IGNORE_MODELS.has(gram) && !genericModels.has(gram)) {
        taskModels.add(gram); for (const index of modelIndex.get(gram)) candidateIndices.add(index);
      }
    }
    if (taskSeconds) {
      for (let delta = -30; delta <= 30; delta++) {
        const bucket = runtimeIndex.get(String(taskSeconds + delta));
        if (bucket) for (const index of bucket) candidateIndices.add(index);
      }
    }

    const taskWords = words(`${nameText} ${task.blocker || ''} ${task.resume_condition || ''}`).slice(0, 120);
    const scored = [];
    for (const index of candidateIndices) {
      const scene = catalogs[index];
      let score = 0;
      const reasons = [];
      const sceneModels = (scene.models || []).map(model => normalize(model)).filter(Boolean);
      const specificHits = sceneModels.filter(model => taskModels.has(model) && !genericModels.has(model));
      const genericHits = sceneModels.filter(model => taskModels.has(model) && genericModels.has(model));
      const nameSpecific = specificHits.filter(model => nameGrams.has(model));
      if (nameSpecific.length) { score += 55; reasons.push(`model_in_name:${nameSpecific.join('|')}`); }
      else if (genericHits.some(model => nameGrams.has(model))) { score += 10; reasons.push(`generic_model_in_name:${genericHits.filter(model => nameGrams.has(model)).join('|')}`); }
      else if (specificHits.length) { score += 22; reasons.push(`model_in_context:${specificHits.join('|')}`); }
      else if (genericHits.length) { score += 4; reasons.push(`generic_model_in_context:${genericHits.join('|')}`); }

      const sceneSeconds = scene.runtime_seconds || parseRuntime(scene.runtime);
      let runtimeDelta = null;
      if (taskSeconds && sceneSeconds) {
        runtimeDelta = Math.abs(taskSeconds - sceneSeconds);
        if (runtimeDelta <= 2) { score += 45; reasons.push(`runtime_exact:${runtimeDelta}s`); }
        else if (runtimeDelta <= 8) { score += 32; reasons.push(`runtime_close:${runtimeDelta}s`); }
        else if (runtimeDelta <= 30) { score += 14; reasons.push(`runtime_near:${runtimeDelta}s`); }
      }
      const titleScore = jaccard(words(scene.title), taskWords);
      if (titleScore >= 0.34) { score += Math.round(titleScore * 30); reasons.push(`title_jaccard:${titleScore.toFixed(2)}`); }
      const sceneDate = parseCatalogDate(scene.date);
      const dateNear = Boolean(postDate && sceneDate && Math.abs(postDate - sceneDate) <= 45 * 86400000);
      if (dateNear) { score += 6; reasons.push('date_within_45d'); }
      const evidence = [];
      if (specificHits.length) evidence.push('performer');
      if (runtimeDelta !== null && runtimeDelta <= 8) evidence.push('runtime');
      if (titleScore >= 0.5) evidence.push('title');
      if (dateNear) evidence.push('date');
      const strong = score >= 70 || (evidence.length >= 2 && score >= 45);
      if (score > 0) scored.push({ site: scene.site, url: scene.url, title: scene.title, models: scene.models,
        runtime: scene.runtime, runtime_seconds: sceneSeconds, date: scene.date, score, reasons,
        runtime_delta_seconds: runtimeDelta, title_jaccard: Number(titleScore.toFixed(3)),
        evidence_types: evidence, strong,
        movie_title: scene.movie_title || null, series: scene.series || null, clip_id: scene.clip_id || null,
        preview_images: scene.preview_images?.slice(0, 3) || [] });
    }
    scored.sort((left, right) => right.score - left.score || left.title.localeCompare(right.title));
    const top = scored.slice(0, topN);
    report.results.push({ task_id: task.task_id, next_action: task.next_action,
      duration_seconds: taskSeconds, name: task.metadata?.name || null,
      context_models: [...taskModels].slice(0, 12), candidates: top });
  }

  report.tasks_with_candidates = report.results.filter(result => result.candidates.length).length;
  report.tasks_with_strong_candidate = report.results.filter(result =>
    result.candidates.some(candidate => candidate.strong === true)).length;
  report.tasks_without_candidates = report.results.filter(result => !result.candidates.length).length;
  await fs.mkdir(path.dirname(path.resolve(output)), { recursive: true });
  await fs.writeFile(path.resolve(output), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ output: path.resolve(output), catalog_scenes: report.catalog_scenes,
    tasks: report.tasks, tasks_with_candidates: report.tasks_with_candidates,
    tasks_with_strong_candidate: report.tasks_with_strong_candidate,
    tasks_without_candidates: report.tasks_without_candidates }, null, 2));
}

main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
