import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { openCatalogDb, importCatalog } from '../scripts/lib/catalog-db.mjs';
import { resolveCandidatePreview } from '../scripts/lib/auto-visual.mjs';

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const value of buffer) { crc ^= value; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function png(color = 0) {
  const chunk = (kind, body) => {
    const type = Buffer.from(kind), size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(body.length); crc.writeUInt32BE(crc32(Buffer.concat([type, body])));
    return Buffer.concat([size, type, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(3, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.alloc(21, color))), chunk('IEND', Buffer.alloc(0))]);
}

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-visual-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function server(t, routes) {
  const server = http.createServer((request, response) => {
    const route = routes[request.url];
    if (!route) { response.writeHead(404); response.end('not found'); return; }
    response.writeHead(route.status || 200, { 'content-type': 'image/png', 'content-length': route.body.length });
    response.end(route.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('resolves up to three public preview images for one candidate', async t => {
  const root = temporary(t);
  const base = await server(t, {
    '/one.png': { body: png(1) }, '/two.png': { body: png(2) }, '/three.png': { body: png(3) },
  });
  const db = openCatalogDb(path.join(root, 'catalog.sqlite'));
  const studio = { id: 'site', name: 'Site', priority: 1, enabled: true, catalog_path: 'site.json',
    preview: { enabled: true, field: 'preview_images' } };
  const catalog = { scenes: [{ url: 'https://example.com/scene', title: 'Scene', models: ['Performer'],
    preview_images: [`${base}/one.png`, `${base}/two.png`, `${base}/three.png`] }] };
  importCatalog(db, studio, catalog, { sourcePath: 'site.json', sourceHash: 'hash' });
  const resolved = await resolveCandidatePreview({ root, candidateUrl: 'https://example.com/scene', db, limit: 3 });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.images.length, 3);
  assert.equal(new Set(resolved.images.map(file => fs.readFileSync(file).toString('base64'))).size, 3);
  const limited = await resolveCandidatePreview({ root, candidateUrl: 'https://example.com/scene', db, limit: 2 });
  assert.equal(limited.ok, true);
  assert.equal(limited.images.length, 2);
  db.close();
});

test('returns a reasoned failure when a candidate has no static preview URL', async t => {
  const root = temporary(t);
  const db = openCatalogDb(path.join(root, 'catalog.sqlite'));
  const studio = { id: 'site', name: 'Site', priority: 1, enabled: true, catalog_path: 'site.json',
    preview: { enabled: true, field: 'preview_images' } };
  const catalog = { scenes: [{ url: 'https://example.com/scene', title: 'Scene', preview_images: [] }] };
  importCatalog(db, studio, catalog, { sourcePath: 'site.json', sourceHash: 'hash' });
  const resolved = await resolveCandidatePreview({ root, candidateUrl: 'https://example.com/scene', db });
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, 'candidate_preview_url_missing');
  db.close();
});
