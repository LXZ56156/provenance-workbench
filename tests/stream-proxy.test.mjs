import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StreamProxy, resolvePlayTarget } from '../scripts/lib/stream-proxy.mjs';
import { readUiPrefs, writeUiPrefs } from '../scripts/lib/workspace-services.mjs';

function startMockUpstream(payloadBuf) {
  let concurrentNow = 0;
  let maxConcurrent = 0;
  let rangeRequests = 0;

  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/media.mp4' });
      res.end();
      return;
    }
    if (req.url !== '/media.mp4') {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const range = req.headers.range;
    if (!range) {
      res.writeHead(200, {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'content-length': String(payloadBuf.length),
      });
      res.end(req.method === 'HEAD' ? undefined : payloadBuf);
      return;
    }
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = Number(m[1]);
    const end = m[2] === '' ? payloadBuf.length - 1 : Math.min(payloadBuf.length - 1, Number(m[2]));
    const slice = payloadBuf.subarray(start, end + 1);
    rangeRequests++;
    concurrentNow++;
    if (concurrentNow > maxConcurrent) maxConcurrent = concurrentNow;
    // Small simulated latency so concurrent workers overlap measurably
    setTimeout(() => {
      concurrentNow--;
      res.writeHead(206, {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'content-range': `bytes ${start}-${end}/${payloadBuf.length}`,
        'content-length': String(slice.length),
      });
      res.end(slice);
    }, 25);
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/redirect`,
        getStats: () => ({ maxConcurrent, rangeRequests }),
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

function fetchBytes(url, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(parts),
      }));
    }).on('error', reject);
  });
}

test('StreamProxy streams byte-identical full and ranged content with concurrent prefetch', async () => {
  const payload = crypto.randomBytes(6 * 1024 * 1024 + 12345);
  const upstream = await startMockUpstream(payload);
  const proxy = new StreamProxy();
  try {
    const { localUrl } = await proxy.registerSession({
      url: upstream.url,
      filename: 'demo scene.mp4',
      threads: 4,
      chunkBytes: 512 * 1024,
      maxBufferBytes: 32 * 1024 * 1024,
    });

    // 1. Cross-chunk Range read from start
    const r1 = await fetchBytes(localUrl, { range: 'bytes=0-1500000' });
    assert.equal(r1.status, 206);
    assert.equal(r1.headers['accept-ranges'], 'bytes');
    assert.equal(r1.body.length, 1500001);
    assert.ok(r1.body.equals(payload.subarray(0, 1500001)), 'First 1.5MB range must be byte-identical');

    // 2. Tail metadata Range read (simulating PotPlayer MP4 moov probe)
    const tailStart = payload.length - 65536;
    const rTail = await fetchBytes(localUrl, { range: `bytes=${tailStart}-` });
    assert.equal(rTail.status, 206);
    assert.ok(rTail.body.equals(payload.subarray(tailStart)), 'Tail metadata range must be byte-identical');

    // 3. Mid-file Seek read, then seek back to chunk 2 (regression test for preemptForSeek queued cleanup)
    const midStart = 3 * 1024 * 1024 + 777;
    const midEnd = midStart + 700000;
    const rMid = await fetchBytes(localUrl, { range: `bytes=${midStart}-${midEnd}` });
    assert.equal(rMid.status, 206);
    assert.ok(rMid.body.equals(payload.subarray(midStart, midEnd + 1)), 'Mid-file seek must be byte-identical');

    const backStart = 1024 * 1024 + 123;
    const backEnd = backStart + 200000;
    const rBack = await fetchBytes(localUrl, { range: `bytes=${backStart}-${backEnd}` });
    assert.equal(rBack.status, 206);
    assert.ok(rBack.body.equals(payload.subarray(backStart, backEnd + 1)), 'Seek-back must be byte-identical');

    // 4. Invalid range returns 416
    const rBad = await fetchBytes(localUrl, { range: `bytes=${payload.length + 100}-` });
    assert.equal(rBad.status, 416);

    const stats = upstream.getStats();
    assert.ok(stats.maxConcurrent >= 2, `Expected concurrent upstream fetches, got maxConcurrent=${stats.maxConcurrent}`);
  } finally {
    proxy.close();
    await upstream.close();
  }
});

test('StreamProxy unlimited cache window (buffer_mb=0) prefetches entire file continuously', async () => {
  const payload = crypto.randomBytes(3 * 1024 * 1024 + 4096);
  const upstream = await startMockUpstream(payload);
  const proxy = new StreamProxy();
  try {
    const { localUrl, token } = await proxy.registerSession({
      url: upstream.url,
      filename: 'unlimited.mp4',
      threads: 4,
      chunkBytes: 512 * 1024,
      maxBufferBytes: 0,
    });
    const r0 = await fetchBytes(localUrl, { range: 'bytes=0-65535' });
    assert.equal(r0.status, 206);
    assert.ok(r0.body.equals(payload.subarray(0, 65536)));

    // Wait briefly for background full-file prefetch to finish all 7 chunks
    const session = proxy.sessions.get(token);
    const totalChunks = Math.ceil(payload.length / (512 * 1024));
    for (let i = 0; i < 40; i++) {
      let ready = 0;
      for (const c of session.chunks.values()) if (c.state === 'ready') ready++;
      if (ready === totalChunks) break;
      await new Promise(r => setTimeout(r, 50));
    }
    let readyCount = 0;
    for (const c of session.chunks.values()) if (c.state === 'ready') readyCount++;
    assert.equal(readyCount, totalChunks, `Expected all ${totalChunks} chunks cached in unlimited mode, got ${readyCount}`);
  } finally {
    proxy.close();
    await upstream.close();
  }
});

test('ui-prefs playback persistence including unlimited buffer_mb=0 and resolvePlayTarget bypass', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pikpak-prefs-'));
  try {
    const def = readUiPrefs(tmpRoot);
    assert.equal(def.playback.enabled, true);
    assert.equal(def.playback.threads, 6);

    const saved = writeUiPrefs(tmpRoot, { playback: { enabled: true, threads: 20, chunk_mb: 8, buffer_mb: 0 } });
    assert.equal(saved.playback.threads, 16, 'threads must clamp to 16');
    assert.equal(saved.playback.chunk_mb, 8);
    assert.equal(saved.playback.buffer_mb, 0, 'buffer_mb=0 must be preserved for unlimited cache');

    const disabled = writeUiPrefs(tmpRoot, { playback: { enabled: false, threads: 8 } });
    assert.equal(disabled.playback.enabled, false);
    const direct = await resolvePlayTarget({ root: tmpRoot, playUrl: 'https://example.com/v.mp4', filename: 'v.mp4' });
    assert.equal(direct.proxied, false);
    assert.equal(direct.targetUrl, 'https://example.com/v.mp4');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('StreamProxy prewarms probe and initial chunks immediately on registerSession', async () => {
  const payload = crypto.randomBytes(2 * 1024 * 1024 + 5000);
  const upstream = await startMockUpstream(payload);
  const proxy = new StreamProxy();
  try {
    const { token } = await proxy.registerSession({
      url: upstream.url,
      filename: 'prewarm.mp4',
      threads: 4,
      chunkBytes: 512 * 1024,
      maxBufferBytes: 32 * 1024 * 1024,
    });
    const session = proxy.sessions.get(token);
    for (let i = 0; i < 30; i++) {
      const c0 = session.chunks.get(0);
      if (session.probed && c0 && c0.state === 'ready') break;
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(session.probed, true, 'Session should be probed before any client connects');
    assert.equal(session.chunks.get(0)?.state, 'ready', 'Chunk 0 should be prewarmed in RAM');
    const lastIdx = session.maxChunkIdx();
    assert.ok(session.chunks.has(lastIdx), 'Tail chunk should be scheduled during prewarm');
  } finally {
    proxy.close();
    await upstream.close();
  }
});

test('StreamProxy aborts stalled urgent chunk and recovers byte-identically on retry', async () => {
  const payload = crypto.randomBytes(600 * 1024);
  let chunk0Hits = 0;
  const hungSockets = new Set();
  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    if (range === 'bytes=0-0') {
      res.writeHead(206, {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'content-range': `bytes 0-0/${payload.length}`,
        'content-length': '1',
      });
      res.end(payload.subarray(0, 1));
      return;
    }
    const m = /^bytes=(\d+)-(\d*)$/.exec(range || '');
    const start = Number(m[1]);
    const end = m[2] === '' ? payload.length - 1 : Math.min(payload.length - 1, Number(m[2]));
    const slice = payload.subarray(start, end + 1);
    res.writeHead(206, {
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${payload.length}`,
      'content-length': String(slice.length),
    });
    if (start === 0) {
      chunk0Hits++;
      if (chunk0Hits === 1) {
        // Send first 16 KB then stall indefinitely
        hungSockets.add(res.socket);
        res.write(slice.subarray(0, 16384));
        return;
      }
    }
    res.end(slice);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const proxy = new StreamProxy();
  try {
    const { localUrl } = await proxy.registerSession({
      url: `http://127.0.0.1:${port}/video.mp4`,
      filename: 'stall.mp4',
      threads: 2,
      chunkBytes: 512 * 1024,
      maxBufferBytes: 32 * 1024 * 1024,
      urgentStallMs: 180,
      bgStallMs: 400,
      prewarm: false,
    });
    const t0 = Date.now();
    const resp = await fetchBytes(localUrl, { range: 'bytes=0-524287' });
    const elapsed = Date.now() - t0;
    assert.equal(resp.status, 206);
    assert.equal(resp.body.length, 524288);
    assert.ok(resp.body.equals(payload.subarray(0, 524288)), 'Recovered chunk must be byte-identical');
    assert.ok(chunk0Hits >= 2, `Expected stall retry on chunk 0, got hits=${chunk0Hits}`);
    assert.ok(elapsed < 3000, `Expected fast stall recovery, took ${elapsed}ms`);
  } finally {
    proxy.close();
    for (const sock of hungSockets) sock.destroy();
    await new Promise(r => server.close(r));
  }
});

test('StreamProxy caches forward seek span and 1MB lookbehind for PotPlayer 3-step seek dance', async () => {
  const payload = crypto.randomBytes(6 * 1024 * 1024 + 8192);
  const upstream = await startMockUpstream(payload);
  const proxy = new StreamProxy();
  try {
    const { localUrl } = await proxy.registerSession({
      url: upstream.url,
      filename: 'dance.mp4',
      threads: 4,
      chunkBytes: 1024 * 1024,
      maxBufferBytes: 32 * 1024 * 1024,
      prewarm: false,
    });
    const seekX = 4 * 1024 * 1024 + 700 * 1024;
    // Step 1: PotPlayer probes 8KB at X
    const s1 = await fetchBytes(localUrl, { range: `bytes=${seekX}-${seekX + 8191}` });
    assert.equal(s1.status, 206);
    assert.ok(s1.body.equals(payload.subarray(seekX, seekX + 8192)), 'Step 1 must match');

    // Step 2: PotPlayer jumps 512KB backward to X - 512KB (served from parallel lookbehind span)
    const backStart = seekX - 512 * 1024;
    const s2 = await fetchBytes(localUrl, { range: `bytes=${backStart}-${backStart + 512 * 1024 - 1}` });
    assert.equal(s2.status, 206);
    assert.ok(s2.body.equals(payload.subarray(backStart, backStart + 512 * 1024)), 'Step 2 lookbehind must match');

    // Step 3: PotPlayer jumps to X + 4096 and streams across chunk boundary into next chunk
    const playStart = seekX + 4096;
    const playEnd = playStart + 600 * 1024;
    const s3 = await fetchBytes(localUrl, { range: `bytes=${playStart}-${playEnd}` });
    assert.equal(s3.status, 206);
    assert.ok(s3.body.equals(payload.subarray(playStart, playEnd + 1)), 'Step 3 forward playback must match');
  } finally {
    proxy.close();
    await upstream.close();
  }
});
