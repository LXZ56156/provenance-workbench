import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8891;
let server;

async function waitForServer(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout')), 15000);
    let buffer = '';
    const onData = chunk => {
      buffer += String(chunk);
      const match = buffer.match(/"url":\s*"(http:\/\/127\.0\.0\.1:\d+)"/);
      if (match) {
        clearTimeout(timer);
        child.stdout.off('data', onData);
        resolve(match[1]);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', chunk => { buffer += String(chunk); });
    child.on('exit', code => {
      clearTimeout(timer);
      reject(new Error(`server exited early with ${code}: ${buffer}`));
    });
  });
}

test.before(async () => {
  server = spawn(process.execPath, ['apps/catalog-explorer/server.mjs', '--port', String(PORT)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  await waitForServer(server);
});
test.after(() => {
  if (server && !server.killed) server.kill();
});

async function get(pathname) {
  const response = await fetch(`http://127.0.0.1:${PORT}${pathname}`);
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, headers: response.headers, body };
}

test('health endpoint reports the explorer index', async () => {
  const { status, body } = await get('/api/health');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.ok(body.explorer.endsWith('explorer.sqlite'));
});

test('search returns cards with actors, cover image and description snippets', async () => {
  const { status, body } = await get('/api/search?q=creampie&scope=mike&page_size=5');
  assert.equal(status, 200);
  assert.ok(body.total > 0);
  assert.equal(body.items.length, 5);
  const first = body.items[0];
  assert.ok(first.id);
  assert.ok(first.cover_path || first.poster_url);
  assert.ok(Array.isArray(first.actors));
  assert.ok(first.has_description);
  assert.ok(first.snippet && first.snippet.includes('<mark>'));
});

test('filters are applied server-side', async () => {
  const { body } = await get('/api/search?scope=mike&min_previews=4&page_size=10');
  assert.equal(body.total > 0, true);
  for (const item of body.items) {
    assert.ok(item.gallery_count + item.remote_previews.length >= 4,
      `${item.id} has ${item.gallery_count} gallery + ${item.remote_previews.length} remote`);
  }
  const studios = await get('/api/search?scope=mike&studio=pervcity&page_size=5');
  for (const item of studios.body.items) assert.equal(item.studio, 'pervcity');
  const badPaging = await get('/api/search?scope=mike&page=abc&page_size=abc');
  assert.equal(badPaging.status, 200);
  assert.equal(badPaging.body.page, 1);
  assert.equal(badPaging.body.page_size, 48);
});

test('actor and studio views honor completeness filters and sort', async () => {
  const actor = await get('/api/actor?name=Mike%20Adriano&scope=mike&min_previews=4&page_size=48');
  assert.equal(actor.status, 200);
  assert.ok(actor.body.total > 0);
  for (const item of actor.body.items) {
    assert.ok(item.gallery_count + item.remote_previews.length >= 4);
  }
  const studio = await get('/api/studio?id=pervcity&scope=mike&has_desc=1&page_size=48');
  assert.equal(studio.status, 200);
  assert.equal(studio.body.studio_name, 'PervCity');
  assert.ok(studio.body.total > 0);
  for (const item of studio.body.items) assert.equal(item.has_description, true);
  const sorted = await get('/api/studio?id=pervcity&scope=mike&sort=previews&page_size=48');
  const previewTotals = sorted.body.items.map(item => item.gallery_count + item.remote_previews.length);
  for (let index = 1; index < previewTotals.length; index++) {
    assert.ok(previewTotals[index - 1] >= previewTotals[index]);
  }
});

test('explicit Mike cast count and actor page work', async () => {
  const search = await get('/api/search?scope=mike&evidence=explicit&page_size=1');
  assert.ok(search.body.total >= 1194, `expected explicit Mike scenes >= 1194, got ${search.body.total}`);
  const textEvidence = await get('/api/search?scope=mike&evidence=text&page_size=1');
  assert.ok(textEvidence.body.total >= 150, `expected text-evidence Mike scenes >= 150, got ${textEvidence.body.total}`);
  const actor = await get('/api/actor?name=Mike%20Adriano&scope=mike&page_size=1');
  assert.equal(actor.status, 200);
  assert.equal(actor.body.name, 'Mike Adriano');
  assert.equal(actor.body.total, search.body.total);
});

test('scene detail returns multiple previews and official metadata', async () => {
  const search = await get('/api/search?scope=mike&min_previews=4&page_size=1');
  const id = search.body.items[0].id;
  const detail = await get(`/api/scene?id=${encodeURIComponent(id)}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.id, id);
  const galleryPreviews = detail.body.previews.filter(item => item.kind === 'gallery');
  assert.ok(galleryPreviews.length + (detail.body.remote_previews || []).length >= 4);
  assert.ok(detail.body.description);
  assert.ok(detail.body.url.startsWith('http'));
  assert.ok(Array.isArray(detail.body.actors));
  const upgraded = await get('/api/scene?id=trueanal%3A033179bc818273be');
  assert.equal(upgraded.status, 200);
  const upgradedGallery = upgraded.body.previews.filter(item => item.kind === 'gallery');
  assert.ok(upgradedGallery.length >= 4);
  assert.ok(upgradedGallery.every(item => (item.width || 0) >= 1000), 'mjedge frames should resolve to 1920x1080');
  const recentTrueAnal = await get('/api/scene?id=trueanal%3A9630de559a7bbcb5');
  assert.equal(recentTrueAnal.status, 200);
  const recentGallery = recentTrueAnal.body.previews.filter(item => item.kind === 'gallery');
  assert.ok(recentGallery.length >= 4);
});

test('quality dashboard totals match the Mike baseline', async () => {
  const { status, body } = await get('/api/quality');
  assert.equal(status, 200);
  assert.ok(Number(body.meta.mike_scenes) >= 5247);
  assert.equal(body.studios.length, 10);
  const total = body.studios.reduce((sum, row) => sum + Number(row.mike_scenes), 0);
  assert.ok(total >= 5247);
  const bangbros = body.studios.find(row => row.studio_id === 'bangbros');
  assert.ok(bangbros);
  assert.equal(Number(bangbros.no_preview), 0);
});

test('preview media is served only from data/previews', async () => {
  const search = await get('/api/search?scope=mike&page_size=24');
  const item = search.body.items.find(it => it.cover_path);
  assert.ok(item, 'should find an item with cover_path');
  const media = await fetch(`http://127.0.0.1:${PORT}/media/preview?path=${encodeURIComponent(item.cover_path)}`);
  assert.equal(media.status, 200);
  assert.ok(String(media.headers.get('content-type')).startsWith('image/'));
  const blocked = await get('/media/preview?path=..%2F..%2Fpackage.json');
  assert.equal(blocked.status, 400);
});
