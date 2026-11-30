#!/usr/bin/env node
/**
 * Crawl a public scene catalog through the existing agent-browser Edge session.
 * The page-side script fetches catalog pages and parses cards; this wrapper only
 * passes configuration, validates the result, and writes the local catalog.
 *
 * Usage:
 *   node scripts/catalog-crawl.mjs --site trueanal \
 *     --url https://tour.trueanal.com/scenes --output research/catalogs/trueanal.json
 *
 * Requires an already-connected agent-browser session on the target origin with
 * any age gate accepted. Uses Edge via AGENT_BROWSER_EXECUTABLE_PATH.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN
  || path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'agent-browser', 'bin', 'agent-browser-win32-x64.exe');

function option(args, name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}

function parseEvalOutput(stdout) {
  const text = stdout.trim();
  let value;
  try { value = JSON.parse(text); } catch { throw new Error(`agent-browser eval returned non-JSON (${text.slice(0, 200)})`); }
  if (typeof value === 'string') value = JSON.parse(value);
  return value;
}

async function main() {
  const args = process.argv.slice(2);
  const site = option(args, 'site');
  const url = option(args, 'url');
  const output = option(args, 'output');
  const maxPages = Number(option(args, 'max-pages', '120'));
  const pageParam = option(args, 'page-param', 'page');
  const pageTemplate = option(args, 'page-template');
  const profile = option(args, 'profile', 'paysite');
  const startPage = Number(option(args, 'start-page', '1'));
  const endPage = Number(option(args, 'end-page', '0')) || null;
  if (!site || !url || !output) throw new Error('Usage: node scripts/catalog-crawl.mjs --site NAME --url URL --output FILE [--max-pages 120] [--page-param page] [--page-template URL_WITH_{page}] [--profile paysite|pervcity] [--start-page N] [--end-page N]');
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(site)) throw new Error('Invalid site name');

  const presets = {
    paysite: { linkIncludes: '/scenes/', cardSelector: '.content-item-large, .content-border' },
    pervcity: { linkIncludes: '/trailers/', cardSelector: '.videoBlock', titleSelector: 'h2 a',
      modelsSelector: '.tour_update_models a', dateSelector: '.date', runtimeSelector: '.runtime',
      descriptionSelector: '.videoContent p' },
    bangbros: { profile: 'bangbros', linkIncludes: '/video/',
      cardSelector: 'a[href*="/video/"]' },
  };
  if (!presets[profile]) throw new Error(`Unknown profile: ${profile}`);

  const browserScript = await fs.readFile(path.resolve('scripts/catalog-crawl-browser.js'), 'utf8');
  const config = { site, startUrl: url, maxPages: Number.isSafeInteger(maxPages) ? maxPages : 120,
    pageParam, pageUrlTemplate: pageTemplate,
    startPage: Number.isSafeInteger(startPage) && startPage > 0 ? startPage : 1,
    endPage: Number.isSafeInteger(endPage) && endPage > 0 ? endPage : null,
    ...presets[profile] };
  const script = `window.__CATALOG_CONFIG__ = ${JSON.stringify(config)};\n${browserScript}`;

  const started = Date.now();
  const env = { ...process.env, AGENT_BROWSER_EXECUTABLE_PATH: process.env.AGENT_BROWSER_EXECUTABLE_PATH || EDGE };
  execFileSync(AGENT_BROWSER, ['open', url], { encoding: 'utf8', timeout: 90000, env, shell: false });
  const stdout = execFileSync(AGENT_BROWSER, ['eval', '--stdin'], {
    input: script,
    encoding: 'utf8',
    timeout: 300000,
    maxBuffer: 64 * 1024 * 1024,
    env,
    shell: false,
  });
  const catalog = parseEvalOutput(stdout);
  if (!Array.isArray(catalog.scenes) || !catalog.scenes.length) throw new Error('Catalog crawl returned no scenes');
  if (catalog.scene_count !== catalog.scenes.length) throw new Error('scene_count mismatch');
  const withTitle = catalog.scenes.filter(scene => scene.title).length;
  const withRuntime = catalog.scenes.filter(scene => scene.runtime).length;
  const withModels = catalog.scenes.filter(scene => scene.models?.length).length;
  catalog.fetched_via = 'agent-browser edge eval';
  catalog.elapsed_ms = Date.now() - started;
  catalog.quality = { with_title: withTitle, with_runtime: withRuntime, with_models: withModels };

  await fs.mkdir(path.dirname(path.resolve(output)), { recursive: true });
  await fs.writeFile(path.resolve(output), `${JSON.stringify(catalog, null, 2)}\n`);
  console.log(JSON.stringify({
    output: path.resolve(output), site, scene_count: catalog.scene_count,
    pages_fetched: catalog.pages_fetched, pagination_supported: catalog.pagination_supported,
    repeated_page: catalog.repeated_page, quality: catalog.quality, elapsed_ms: catalog.elapsed_ms,
  }, null, 2));
}

main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
