#!/usr/bin/env node
/**
 * Crawl the public Bangbros video catalog over plain HTTP (public pages only).
 * Produces the same catalog JSON shape as catalog-crawl.mjs.
 *
 * Usage:
 *   node scripts/catalog-crawl-bangbros-http.mjs --output research/catalogs/bangbros.json
 *     [--start-page 1] [--end-page 480] [--concurrency 2] [--max-pages 480]
 */
import fs from 'node:fs/promises';
import path from 'node:path';

function option(args, name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const args = process.argv.slice(2);
const output = option(args, 'output', 'research/catalogs/bangbros.json');
const startPage = Math.max(1, Number(option(args, 'start-page', '1')) || 1);
const maxPages = Math.max(1, Math.min(600, Number(option(args, 'max-pages', '480')) || 480));
const endPage = Math.min(maxPages, Number(option(args, 'end-page', String(maxPages))) || maxPages);
const concurrency = Math.max(1, Math.min(6, Number(option(args, 'concurrency', '2')) || 2));
const requireModel = option(args, 'require-model', null);
const SITE = 'https://bangbros.com';

const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
const decode = value => clean(value)
  .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
  .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>');

function pageUrl(page) {
  return page === 1 ? `${SITE}/videos` : `${SITE}/videos/page/${page}/`;
}

function parseCards(html, page) {
  const blocks = html.split(/<div class="[^"]*e1vusg2z1[^"]*"/).slice(1);
  const scenes = [];
  for (const block of blocks) {
    const anchor = block.match(/<a href="(\/video\/[^"]+)"[^>]*title="([^"]*)"/);
    if (!anchor) continue;
    const href = anchor[1];
    const title = decode(anchor[2]) || null;
    const models = [];
    const modelRe = /<a href="\/model\/[^"]+"[^>]*>([^<]+)<\/a>/g;
    let match;
    while ((match = modelRe.exec(block))) {
      const name = clean(match[1]).replace(/[,\s]+$/, '');
      if (name && !models.includes(name)) models.push(name);
    }
    const dateMatch = block.match(/<div class="font-alt-one[^"]*"[^>]*>([^<]+)<\/div>/)
      || block.match(/\b([A-Z][a-z]{2} \d{1,2}, \d{4})\b/);
    const date = dateMatch ? clean(dateMatch[1]) : null;
    const images = [];
    const imgRe = /<img[^>]+src="(https:\/\/media-public[^"]+)"/g;
    while ((match = imgRe.exec(block))) {
      if (!images.includes(match[1])) images.push(match[1]);
    }
    const slug = href.split('/video/')[1]?.replace(/[?#].*$/, '').replace(/\/$/, '') || null;
    scenes.push({ url: `${SITE}${href}`, slug, title, models, date, runtime: null,
      description: null, preview_images: images, catalog_page: page });
  }
  return scenes;
}

async function fetchPage(page) {
  const url = pageUrl(page);
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      const response = await fetch(url, {
        headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
        redirect: 'follow', signal: controller.signal,
      });
      clearTimeout(timer);
      const html = await response.text();
      return { page, url, status: response.status, bytes: html.length, html };
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 800));
    }
  }
  return { page, url, error: String(lastError?.message || lastError), bytes: 0, html: '' };
}

const started = Date.now();
const scenes = new Map();
const pages = [];
const queue = [];
for (let page = startPage; page <= endPage; page++) queue.push(page);
let cursor = 0;
async function worker() {
  while (cursor < queue.length) {
    const page = queue[cursor++];
    const fetched = await fetchPage(page);
    if (fetched.error) {
      pages.push({ page, error: fetched.error, scenes: 0, added: 0 });
      continue;
    }
    const entries = fetched.status === 200 ? parseCards(fetched.html, page) : [];
    let added = 0;
    for (const entry of entries) {
      if (!scenes.has(entry.url)) { scenes.set(entry.url, entry); added++; }
    }
    pages.push({ page, status: fetched.status, bytes: fetched.bytes, scenes: entries.length, added });
    if (page % 20 === 0) console.log(JSON.stringify({ page, total: scenes.size }));
  }
}
await Promise.all(Array.from({ length: concurrency }, () => worker()));
pages.sort((left, right) => left.page - right.page);

let selected = [...scenes.values()];
if (requireModel) {
  const needle = requireModel.trim().toLowerCase();
  selected = selected.filter(scene => (scene.models || [])
    .some(name => String(name).trim().toLowerCase() === needle));
}
const result = {
  site: 'bangbros',
  source_url: `${SITE}/videos`,
  page_param: null,
  page_url_template: `${SITE}/videos/page/{page}/`,
  pages_fetched: pages.length,
  pages,
  pagination_supported: pages.some(page => page.page > 1 && page.added > 0),
  repeated_page: false,
  scene_count: selected.length,
  scenes: selected,
  filter: requireModel ? { require_model: requireModel, matched: selected.length, scanned: scenes.size } : null,
  crawled_at_utc: new Date().toISOString(),
  fetched_via: 'node-http-public',
  elapsed_ms: Date.now() - started,
  quality: {
    pages_with_scenes: pages.filter(page => page.scenes > 0).length,
    empty_pages: pages.filter(page => page.status === 200 && page.scenes === 0).length,
    error_pages: pages.filter(page => page.error).length,
    duplicate_or_missing_pages: pages.filter(page => page.status === 200 && page.added === 0 && page.scenes > 0).length,
  },
};
await fs.mkdir(path.dirname(output), { recursive: true });
await fs.writeFile(output, `${JSON.stringify(result, null, 1)}\n`);
console.log(JSON.stringify({ output, scenes: result.scene_count, pages: result.pages_fetched,
  quality: result.quality, elapsed_ms: result.elapsed_ms }, null, 2));
