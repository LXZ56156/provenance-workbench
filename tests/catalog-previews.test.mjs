import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { openCatalogDb, importCatalog } from '../scripts/lib/catalog-db.mjs';
import { buildPreviewTargets, downloadPreviews } from '../scripts/lib/catalog-previews.mjs';

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const value of buffer) { crc ^= value; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function png() {
  const chunk = (kind, body) => {
    const type = Buffer.from(kind), size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(body.length); crc.writeUInt32BE(crc32(Buffer.concat([type, body])));
    return Buffer.concat([size, type, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(3, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc(21))), chunk('IEND', Buffer.alloc(0))]);
}

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-previews-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function server(t, routes) {
  const server = http.createServer((request, response) => {
    const route = routes[request.url];
    if (!route) { response.writeHead(404); response.end('not found'); return; }
    const { status = 200, body = Buffer.alloc(0), type = 'application/octet-stream' } = route;
    response.writeHead(status, { 'content-type': type, 'content-length': body.length });
    response.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

function fixture(id, scenes) {
  return { studio: { id, name: id, priority: 1, enabled: true, catalog_path: `${id}.json`,
    preview: { enabled: true, field: 'preview_images' } }, catalog: { scenes } };
}

test('downloads valid covers, dedupes identical SHA content and resumes without re-downloading', async t => {
  const root = temporary(t);
  const base = await server(t, {
    '/a.png': { body: png(), type: 'image/png' },
    '/dup.png': { body: png(), type: 'image/png' },
  });
  const db = openCatalogDb(path.join(root, 'catalog.sqlite'));
  const one = fixture('one', [
    { url: 'https://example.com/1', title: 'One', preview_images: [`${base}/a.png`] },
    { url: 'https://example.com/2', title: 'Two', preview_images: [`${base}/dup.png`] },
  ]);
  importCatalog(db, one.studio, one.catalog, { sourcePath: 'one.json', sourceHash: 'h1' });
  const plan = buildPreviewTargets(db, { limit: 10 });
  assert.equal(plan.targets.length, 2);
  const sceneIds = db.prepare('SELECT id FROM scenes ORDER BY id').all().map(row => row.id);
  const targeted = buildPreviewTargets(db, { limit: 10, sceneIds: [sceneIds[0]] });
  assert.equal(targeted.targets.length, 1);
  assert.equal(targeted.targets[0].scene_id, sceneIds[0]);
  const first = await downloadPreviews(db, { root, targets: plan.targets, concurrency: 2 });
  assert.equal(first.downloaded, 1);
  assert.equal(first.reused_sha, 1);
  assert.equal(first.invalid, 0);
  assert.equal(first.failed, 0);
  const files = fs.readdirSync(path.join(root, 'data/previews/one'), { recursive: true }).filter(name => String(name).endsWith('.png'));
  assert.equal(files.length, 1);
  const rows = db.prepare('SELECT status, path, sha256, width, height FROM previews WHERE status=?').all('ok');
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map(row => row.sha256)).size, 1);
  assert.ok(rows.every(row => row.width === 2 && row.height === 3));
  const secondPlan = buildPreviewTargets(db, { limit: 10 });
  assert.equal(secondPlan.targets.length, 0);
  db.close();
});

test('invalid image content is recorded as corrupt and is not saved', async t => {
  const root = temporary(t);
  const base = await server(t, { '/bad.jpg': { body: Buffer.from('not an image'), type: 'image/jpeg' } });
  const db = openCatalogDb(path.join(root, 'catalog.sqlite'));
  const bad = fixture('bad', [
    { url: 'https://example.com/bad', title: 'Bad', preview_images: [`${base}/bad.jpg`] },
  ]);
  importCatalog(db, bad.studio, bad.catalog, { sourcePath: 'bad.json', sourceHash: 'h' });
  const plan = buildPreviewTargets(db, { limit: 10 });
  const result = await downloadPreviews(db, { root, targets: plan.targets });
  assert.equal(result.invalid, 1);
  assert.equal(result.downloaded, 0);
  const row = db.prepare('SELECT status, error_code FROM previews').get();
  assert.equal(row.status, 'invalid');
  assert.equal(row.error_code, 'INVALID_IMAGE');
  assert.equal(fs.existsSync(path.join(root, 'data/previews')), false);
  db.close();
});

test('403 and 410 stop the studio and do not bypass access control', async t => {
  const root = temporary(t);
  const base = await server(t, {
    '/403.jpg': { status: 403, body: Buffer.from('forbidden'), type: 'text/plain' },
    '/410.jpg': { status: 410, body: Buffer.from('gone'), type: 'text/plain' },
  });
  const db = openCatalogDb(path.join(root, 'catalog.sqlite'));
  const blocked = fixture('blocked', [
    { url: 'https://example.com/1', title: 'One', preview_images: [`${base}/403.jpg`] },
    { url: 'https://example.com/2', title: 'Two', preview_images: [`${base}/410.jpg`] },
  ]);
  importCatalog(db, blocked.studio, blocked.catalog, { sourcePath: 'blocked.json', sourceHash: 'h' });
  const plan = buildPreviewTargets(db, { limit: 10 });
  const result = await downloadPreviews(db, { root, targets: plan.targets, concurrency: 1 });
  assert.equal(result.blocked, 1);
  assert.equal(result.skipped_blocked_studio, 1);
  assert.ok(result.blocked_studios.blocked);
  const row = db.prepare('SELECT status, http_status FROM previews WHERE status=?').get('blocked_403');
  assert.equal(row.http_status, 403);
  assert.equal(fs.existsSync(path.join(root, 'data/previews')), false);
  db.close();
});

test('rate-limited responses are recorded without retry storms', async t => {
  const root = temporary(t);
  const base = await server(t, { '/429.jpg': { status: 429, body: Buffer.from('slow down'), type: 'text/plain' } });
  const db = openCatalogDb(path.join(root, 'catalog.sqlite'));
  const limited = fixture('limited', [
    { url: 'https://example.com/1', title: 'One', preview_images: [`${base}/429.jpg`] },
  ]);
  importCatalog(db, limited.studio, limited.catalog, { sourcePath: 'limited.json', sourceHash: 'h' });
  const plan = buildPreviewTargets(db, { limit: 10 });
  const result = await downloadPreviews(db, { root, targets: plan.targets });
  assert.equal(result.failed, 1);
  const row = db.prepare('SELECT status, http_status FROM previews').get();
  assert.equal(row.status, 'failed');
  assert.equal(row.http_status, 429);
  db.close();
});
