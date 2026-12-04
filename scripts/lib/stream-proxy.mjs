/**
 * Local in-memory multi-threaded HTTP Range prefetch proxy for PotPlayer playback (v2).
 * - Progressive chunk streaming (边下边吐): pushes bytes to PotPlayer as soon as the first
 *   packets arrive (~100ms), eliminating multi-second Seek stalls on large chunks.
 * - Instant Seek preemption + Express Lane (+1 slot): unbuffered Seeks immediately preempt
 *   stale background prefetchers and launch all N workers in parallel at the new position.
 * - Hover-preview friendly: short secondary Range probes (<= 1 MB while primary playback is
 *   active) use Express Lane without aborting main playback prefetch.
 * - Optional unlimited cache window (buffer_mb = 0): continuously prefetches the entire file
 *   into RAM without eviction until 100% cached, freeing RAM automatically on video switch/idle.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { URL } from 'node:url';
import { readUiPrefs } from './workspace-services.mjs';

const TRACE_LOG_PATH = path.resolve(process.cwd(), 'data', 'stream-proxy-trace.jsonl');
let traceLines = 0;

function appendTrace(event) {
  try {
    const dir = path.dirname(TRACE_LOG_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (traceLines > 200) {
      fs.writeFileSync(TRACE_LOG_PATH, '');
      traceLines = 0;
    }
    fs.appendFileSync(TRACE_LOG_PATH, JSON.stringify({ t: Date.now(), ...event }) + '\n');
    traceLines++;
  } catch {
    // non-fatal diagnostic logging
  }
}

const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_REDIRECTS = 6;
const CHUNK_TIMEOUT_MS = 25_000;
const CHUNK_STALL_URGENT_MS = 4_000;
const CHUNK_STALL_BG_MS = 10_000;
const CHUNK_MAX_RETRIES = 3;
const SEEK_LOOKBEHIND_BYTES = 512 * 1024;
const SEEK_BURST_SLICE_BYTES = 2 * 1024 * 1024;
const MAX_SEEK_SPANS = 12;
const SESSION_IDLE_MS = 5 * 60_000;
const HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 24 });
const HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 24 });

function requestOnce(targetUrl, { method = 'GET', headers = {}, signal = null, timeoutMs = CHUNK_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;
    const req = mod.request(parsed, {
      method,
      agent: isHttps ? HTTPS_AGENT : HTTP_AGENT,
      headers: {
        'user-agent': DEFAULT_USER_AGENT,
        'accept-encoding': 'identity',
        ...headers,
      },
    }, res => {
      resolve({ res, req, url: targetUrl });
    });

    const onAbort = () => {
      req.destroy(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Upstream chunk timeout'));
    });
    req.on('error', err => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });
    req.end();
  });
}

async function requestFollowRedirects(startUrl, options = {}) {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const { res, req, url } = await requestOnce(current, options);
    const code = res.statusCode || 0;
    const loc = res.headers.location;
    if ((code === 301 || code === 302 || code === 303 || code === 307 || code === 308) && loc) {
      res.resume();
      current = new URL(loc, current).href;
      continue;
    }
    return { res, req, finalUrl: url };
  }
  throw new Error('Too many redirects');
}

function parseContentRangeTotal(header) {
  const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(String(header || ''));
  return m ? Number(m[1]) : null;
}

function parseRequestRange(rangeHeader, fileSize) {
  if (!rangeHeader || !Number.isFinite(fileSize) || fileSize <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
  if (!m) return null;
  let start;
  let end;
  if (m[1] === '' && m[2] === '') return null;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? fileSize - 1 : Math.min(fileSize - 1, Number(m[2]));
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || start > end) {
    return { invalid: true };
  }
  return { start, end, invalid: false };
}

function sanitizeFilename(name) {
  const base = String(name || 'video.mp4').replace(/[\\/:*?"<>|\r\n]+/g, '_').trim();
  return base || 'video.mp4';
}

function sliceProgressiveParts(parts, relOffset, maxLen) {
  const out = [];
  let pos = 0;
  let remaining = maxLen;
  for (const buf of parts) {
    const bufEnd = pos + buf.length;
    if (bufEnd <= relOffset) {
      pos = bufEnd;
      continue;
    }
    const startInBuf = Math.max(0, relOffset - pos);
    const take = Math.min(buf.length - startInBuf, remaining);
    if (take > 0) {
      out.push(startInBuf === 0 && take === buf.length ? buf : buf.subarray(startInBuf, startInBuf + take));
      remaining -= take;
      if (remaining <= 0) break;
    }
    pos = bufEnd;
  }
  if (out.length === 0) return Buffer.alloc(0);
  return out.length === 1 ? out[0] : Buffer.concat(out);
}

class ProxySession {
  constructor({
    token,
    url,
    filename,
    threads,
    chunkBytes,
    maxBufferBytes,
    urgentStallMs = CHUNK_STALL_URGENT_MS,
    bgStallMs = CHUNK_STALL_BG_MS,
  }) {
    this.token = token;
    this.originUrl = url;
    this.resolvedUrl = url;
    this.filename = sanitizeFilename(filename);
    this.threads = Math.max(1, Math.min(16, Number(threads) || 6));
    this.chunkBytes = Math.max(512 * 1024, Math.min(16 * 1024 * 1024, Number(chunkBytes) || 4 * 1024 * 1024));
    this.urgentStallMs = Math.max(100, Number(urgentStallMs) || CHUNK_STALL_URGENT_MS);
    this.bgStallMs = Math.max(200, Number(bgStallMs) || CHUNK_STALL_BG_MS);
    this.unlimited = Number(maxBufferBytes) === 0;
    this.maxBufferBytes = this.unlimited
      ? Infinity
      : Math.max(32 * 1024 * 1024, Math.min(1024 * 1024 * 1024, Number(maxBufferBytes) || 256 * 1024 * 1024));
    this.maxCachedChunks = this.unlimited
      ? Infinity
      : Math.max(this.threads + 2, Math.floor(this.maxBufferBytes / this.chunkBytes));
    this.lastActivityAt = Date.now();
    this.probed = false;
    this.probePromise = null;
    this.fileSize = null;
    this.contentType = 'application/octet-stream';
    this.supportsRange = false;
    this.chunks = new Map();
    this.queue = [];
    this.inFlight = 0;
    this.activeAnchorChunk = 0;
    this.activeReaders = new Set();
    this.primaryReader = null;
    this.seekSpans = [];
    this.unlimitedCursor = 0;
    this.destroyed = false;
  }

  touch() {
    this.lastActivityAt = Date.now();
  }

  maxChunkIdx() {
    return this.fileSize ? Math.floor((this.fileSize - 1) / this.chunkBytes) : -1;
  }

  prewarm() {
    if (this.destroyed) return;
    this.ensureProbed()
      .then(() => {
        if (this.destroyed || !this.supportsRange || !this.fileSize) return;
        // Start fetching chunk 0 + initial window immediately while PotPlayer launches
        this.scheduleWindow(0);
      })
      .catch(() => {});
  }

  async ensureProbed() {
    if (this.probed) return;
    if (this.probePromise) return this.probePromise;
    this.probePromise = (async () => {
      try {
        const { res, finalUrl } = await requestFollowRedirects(this.originUrl, {
          method: 'GET',
          headers: { range: 'bytes=0-0' },
          timeoutMs: 15_000,
        });
        res.resume();
        this.resolvedUrl = finalUrl || this.originUrl;
        if (res.headers['content-type']) {
          this.contentType = String(res.headers['content-type']);
        }
        if (res.statusCode === 206) {
          const total = parseContentRangeTotal(res.headers['content-range']);
          if (Number.isFinite(total) && total > 0) {
            this.fileSize = total;
            this.supportsRange = true;
          }
        } else if (res.statusCode === 200) {
          const len = Number(res.headers['content-length']);
          if (Number.isFinite(len) && len > 0) {
            this.fileSize = len;
            this.supportsRange = String(res.headers['accept-ranges'] || '').toLowerCase() === 'bytes';
          }
        }
      } catch {
        this.supportsRange = false;
      } finally {
        this.probed = true;
        this.probePromise = null;
      }
      if (this.supportsRange && this.fileSize > this.chunkBytes * 2) {
        const lastChunk = this.maxChunkIdx();
        this.enqueueChunk(lastChunk, { priority: true });
      }
    })();
    return this.probePromise;
  }

  chunkBounds(idx) {
    const start = idx * this.chunkBytes;
    const end = Math.min(this.fileSize - 1, start + this.chunkBytes - 1);
    return { start, end, size: end - start + 1 };
  }

  preemptForSeek(targetChunk) {
    this.activeAnchorChunk = targetChunk;
    this.unlimitedCursor = targetChunk;
    const lookahead = this.unlimited
      ? Math.max(this.threads * 3, 12)
      : Math.max(this.threads * 2, this.maxCachedChunks - 2);
    const windowEnd = targetChunk + lookahead;
    const lastChunk = this.maxChunkIdx();

    // Clean stale queued chunks AND their map entries so seeking back later never hangs
    const keptQueue = [];
    for (const idx of this.queue) {
      const keep = idx === lastChunk || (idx >= targetChunk && idx <= windowEnd);
      if (keep) {
        keptQueue.push(idx);
      } else {
        const entry = this.chunks.get(idx);
        if (entry && entry.state === 'queued' && entry.waiters.length === 0) {
          this.chunks.delete(idx);
        } else {
          keptQueue.push(idx);
        }
      }
    }
    this.queue = keptQueue;

    // Abort stale in-flight background chunks outside the new window that have no active readers
    // Release their inFlight slots immediately so all N threads can launch at targetChunk with 0ms wait
    for (const [idx, entry] of this.chunks.entries()) {
      if (entry.state === 'fetching' && entry.waiters.length === 0 && idx !== lastChunk) {
        if (idx < targetChunk || idx > windowEnd) {
          if (!entry.slotReleased) {
            entry.slotReleased = true;
            this.inFlight = Math.max(0, this.inFlight - 1);
          }
          entry.ac?.abort();
          this.chunks.delete(idx);
        }
      }
    }
  }

  evictIfNeeded(protectedStart, protectedEnd) {
    if (this.unlimited) return;
    let cachedCount = 0;
    for (const entry of this.chunks.values()) {
      if (entry.state === 'ready') cachedCount++;
    }
    if (cachedCount <= this.maxCachedChunks) return;
    const lastChunk = this.maxChunkIdx();
    const candidates = [];
    for (const [idx, entry] of this.chunks.entries()) {
      if (entry.state !== 'ready') continue;
      if (idx === lastChunk) continue;
      if (idx >= protectedStart && idx <= protectedEnd) continue;
      candidates.push({ idx, lastAccess: entry.lastAccess });
    }
    candidates.sort((a, b) => a.lastAccess - b.lastAccess);
    for (const c of candidates) {
      if (cachedCount <= this.maxCachedChunks) break;
      this.chunks.delete(c.idx);
      cachedCount--;
    }
  }

  enqueueChunk(idx, { priority = false, express = false } = {}) {
    if (this.destroyed || !this.supportsRange || this.fileSize == null) return;
    const maxIdx = this.maxChunkIdx();
    if (idx < 0 || idx > maxIdx) return;
    const existing = this.chunks.get(idx);
    if (existing) {
      if (express) existing.express = true;
      if (existing.state === 'queued' && priority) {
        const pos = this.queue.indexOf(idx);
        if (pos > 0) {
          this.queue.splice(pos, 1);
          this.queue.unshift(idx);
        }
        this.pump();
      }
      return;
    }
    this.chunks.set(idx, {
      state: 'queued',
      data: null,
      parts: [],
      receivedBytes: 0,
      error: null,
      waiters: [],
      ac: null,
      express: Boolean(express),
      lastAccess: Date.now(),
    });
    if (priority) {
      this.queue.unshift(idx);
    } else {
      this.queue.push(idx);
    }
    this.pump();
  }

  scheduleWindow(anchorChunk) {
    if (!this.supportsRange || this.fileSize == null) return;
    const maxIdx = this.maxChunkIdx();
    const lookahead = this.unlimited
      ? Math.max(this.threads * 2, 10)
      : Math.max(this.threads, Math.min(Math.max(2, this.maxCachedChunks - 2), Math.max(this.threads * 2, 8)));
    const endIdx = Math.min(maxIdx, anchorChunk + lookahead);
    for (let i = anchorChunk; i <= endIdx; i++) {
      this.enqueueChunk(i, { priority: i === anchorChunk, express: i === anchorChunk });
    }
    this.evictIfNeeded(anchorChunk, endIdx);
  }

  enqueueNextUnlimited() {
    if (!this.unlimited || this.destroyed || !this.supportsRange || this.fileSize == null) return;
    const maxIdx = this.maxChunkIdx();
    if (maxIdx < 0) return;
    const targetQueueSize = Math.max(this.threads * 2, 8);
    if (this.queue.length >= targetQueueSize) return;
    const totalChunks = maxIdx + 1;
    let scanned = 0;
    while (this.queue.length < targetQueueSize && scanned < totalChunks) {
      const idx = (this.unlimitedCursor + scanned) % totalChunks;
      scanned++;
      if (!this.chunks.has(idx)) {
        this.chunks.set(idx, {
          state: 'queued',
          data: null,
          parts: [],
          receivedBytes: 0,
          error: null,
          waiters: [],
          ac: null,
          express: false,
          lastAccess: Date.now(),
        });
        this.queue.push(idx);
      }
    }
    if (scanned >= totalChunks && this.queue.length === 0) {
      // Whole file is already cached or in flight
      return;
    }
    this.unlimitedCursor = (this.unlimitedCursor + Math.max(1, scanned - 1)) % totalChunks;
  }

  pump() {
    if (this.destroyed) return;
    if (this.unlimited) this.enqueueNextUnlimited();
    while (this.queue.length > 0) {
      const nextIdx = this.queue[0];
      const nextEntry = this.chunks.get(nextIdx);
      if (!nextEntry || nextEntry.state !== 'queued') {
        this.queue.shift();
        continue;
      }
      const limit = nextEntry.express ? this.threads + 1 : this.threads;
      if (this.inFlight >= limit) break;
      this.queue.shift();
      this.inFlight++;
      nextEntry.state = 'fetching';
      nextEntry.slotReleased = false;
      this.fetchChunk(nextIdx, nextEntry).finally(() => {
        if (!nextEntry.slotReleased) {
          nextEntry.slotReleased = true;
          this.inFlight = Math.max(0, this.inFlight - 1);
        }
        this.pump();
      });
    }
  }

  notifyChunkWaiters(entry) {
    if (!entry.waiters.length) return;
    const remaining = [];
    for (const w of entry.waiters) {
      if (entry.state === 'ready' || entry.receivedBytes > w.relOffset) {
        w.resolve();
      } else {
        remaining.push(w);
      }
    }
    entry.waiters = remaining;
  }

  async fetchChunk(idx, entry) {
    const { start, end, size: expectedSize } = this.chunkBounds(idx);
    let lastErr = null;
    for (let attempt = 0; attempt <= CHUNK_MAX_RETRIES; attempt++) {
      if (this.destroyed || this.chunks.get(idx) !== entry) return;
      const ac = new AbortController();
      entry.ac = ac;
      entry.parts = [];
      entry.receivedBytes = 0;
      let lastDataAt = Date.now();
      let stalled = false;
      let activeRes = null;
      const onBodyAbort = () => {
        if (activeRes) activeRes.destroy(new Error('Aborted'));
      };
      ac.signal.addEventListener('abort', onBodyAbort, { once: true });
      const checkIntervalMs = Math.min(1000, Math.max(50, Math.floor(Math.min(this.urgentStallMs, this.bgStallMs) / 4)));
      const stallTimer = setInterval(() => {
        if (this.destroyed || ac.signal.aborted || this.chunks.get(idx) !== entry) return;
        const isUrgent = entry.waiters.length > 0 || entry.express || idx === this.activeAnchorChunk;
        const limit = isUrgent ? this.urgentStallMs : this.bgStallMs;
        if (Date.now() - lastDataAt >= limit) {
          stalled = true;
          ac.abort();
        }
      }, checkIntervalMs);
      stallTimer.unref?.();
      try {
        const target = attempt === 0 ? this.resolvedUrl : this.originUrl;
        const { res, finalUrl } = await requestFollowRedirects(target, {
          method: 'GET',
          headers: { range: `bytes=${start}-${end}` },
          signal: ac.signal,
          timeoutMs: CHUNK_TIMEOUT_MS,
        });
        activeRes = res;
        lastDataAt = Date.now();
        if (finalUrl) this.resolvedUrl = finalUrl;
        if (res.statusCode !== 206 && res.statusCode !== 200) {
          res.resume();
          throw new Error(`Upstream HTTP ${res.statusCode}`);
        }
        for await (const buf of res) {
          if (this.destroyed || ac.signal.aborted || this.chunks.get(idx) !== entry) {
            res.destroy();
            if (stalled && !this.destroyed && this.chunks.get(idx) === entry) {
              throw new Error('Upstream chunk stalled');
            }
            return;
          }
          if (buf.length > 0) {
            lastDataAt = Date.now();
            entry.parts.push(buf);
            entry.receivedBytes += buf.length;
            entry.lastAccess = Date.now();
            this.notifyChunkWaiters(entry);
          }
        }
        if (stalled && !this.destroyed && this.chunks.get(idx) === entry) {
          throw new Error('Upstream chunk stalled');
        }
        if (entry.receivedBytes === 0) throw new Error('Empty chunk response');
        if (res.statusCode === 206 && entry.receivedBytes < expectedSize) {
          throw new Error(`Truncated chunk (${entry.receivedBytes}/${expectedSize})`);
        }
        if (this.chunks.get(idx) !== entry) return;
        entry.data = entry.parts.length === 1 ? entry.parts[0] : Buffer.concat(entry.parts, entry.receivedBytes);
        entry.parts = [];
        entry.state = 'ready';
        entry.ac = null;
        entry.lastAccess = Date.now();
        this.notifyChunkWaiters(entry);
        return;
      } catch (err) {
        if (stalled && !this.destroyed && this.chunks.get(idx) === entry) {
          lastErr = new Error('Upstream chunk stalled');
          continue;
        }
        if (ac.signal.aborted || this.destroyed || this.chunks.get(idx) !== entry) return;
        lastErr = err;
      } finally {
        clearInterval(stallTimer);
        ac.signal.removeEventListener('abort', onBodyAbort);
      }
    }
    if (this.chunks.get(idx) !== entry) return;
    entry.state = 'error';
    entry.error = lastErr || new Error('Chunk fetch failed');
    entry.ac = null;
    const waiters = entry.waiters.splice(0);
    this.chunks.delete(idx);
    for (const w of waiters) w.reject(entry.error);
  }

  async readChunkSlice(idx, relOffset, maxLen, isClosed) {
    this.touch();
    if (!this.chunks.has(idx)) {
      this.enqueueChunk(idx, { priority: true, express: true });
    }
    while (!isClosed() && !this.destroyed) {
      const entry = this.chunks.get(idx);
      if (!entry) {
        this.enqueueChunk(idx, { priority: true, express: true });
        continue;
      }
      if (entry.state === 'ready' && entry.data) {
        entry.lastAccess = Date.now();
        const end = Math.min(entry.data.length, relOffset + maxLen);
        if (relOffset >= end) return Buffer.alloc(0);
        return relOffset === 0 && end === entry.data.length
          ? entry.data
          : entry.data.subarray(relOffset, end);
      }
      if (entry.state === 'fetching' && entry.receivedBytes > relOffset) {
        entry.lastAccess = Date.now();
        const avail = Math.min(maxLen, entry.receivedBytes - relOffset);
        return sliceProgressiveParts(entry.parts, relOffset, avail);
      }
      if (entry.state === 'error') {
        throw entry.error || new Error('Chunk fetch failed');
      }
      await new Promise((resolve, reject) => {
        const waiter = { relOffset, resolve, reject };
        entry.waiters.push(waiter);
        this.pump();
      });
    }
    return Buffer.alloc(0);
  }

  findSeekSpan(offset) {
    for (let i = this.seekSpans.length - 1; i >= 0; i--) {
      const s = this.seekSpans[i];
      if (s.state !== 'error' && offset >= s.start && offset <= s.end) {
        return s;
      }
    }
    return null;
  }

  startSeekSpan(start, end) {
    if (this.destroyed || start > end) return null;
    const existing = this.findSeekSpan(start);
    if (existing && existing.end >= end) return existing;
    const span = {
      start,
      end,
      size: end - start + 1,
      state: 'fetching',
      parts: [],
      receivedBytes: 0,
      data: null,
      error: null,
      waiters: [],
      ac: null,
      lastAccess: Date.now(),
    };
    this.seekSpans.push(span);
    while (this.seekSpans.length > MAX_SEEK_SPANS) {
      const oldest = this.seekSpans.shift();
      if (oldest && oldest.waiters.length === 0) {
        oldest.ac?.abort();
      }
    }
    this.fetchSeekSpan(span);
    return span;
  }

  async fetchSeekSpan(span) {
    let lastErr = null;
    for (let attempt = 0; attempt <= 2; attempt++) {
      if (this.destroyed) return;
      const ac = new AbortController();
      span.ac = ac;
      span.parts = [];
      span.receivedBytes = 0;
      let lastDataAt = Date.now();
      let stalled = false;
      let activeRes = null;
      const onBodyAbort = () => {
        if (activeRes) activeRes.destroy(new Error('Aborted'));
      };
      ac.signal.addEventListener('abort', onBodyAbort, { once: true });
      const checkIntervalMs = Math.min(1000, Math.max(50, Math.floor(this.urgentStallMs / 4)));
      const stallTimer = setInterval(() => {
        if (this.destroyed || ac.signal.aborted) return;
        if (Date.now() - lastDataAt >= this.urgentStallMs) {
          stalled = true;
          ac.abort();
        }
      }, checkIntervalMs);
      stallTimer.unref?.();
      try {
        const target = attempt === 0 ? this.resolvedUrl : this.originUrl;
        const { res, finalUrl } = await requestFollowRedirects(target, {
          method: 'GET',
          headers: { range: `bytes=${span.start}-${span.end}` },
          signal: ac.signal,
          timeoutMs: CHUNK_TIMEOUT_MS,
        });
        activeRes = res;
        lastDataAt = Date.now();
        if (finalUrl) this.resolvedUrl = finalUrl;
        if (res.statusCode !== 206 && res.statusCode !== 200) {
          res.resume();
          throw new Error(`Upstream HTTP ${res.statusCode}`);
        }
        for await (const buf of res) {
          if (this.destroyed || ac.signal.aborted) {
            res.destroy();
            if (stalled && !this.destroyed) throw new Error('Seek span stalled');
            return;
          }
          if (buf.length > 0) {
            lastDataAt = Date.now();
            span.parts.push(buf);
            span.receivedBytes += buf.length;
            span.lastAccess = Date.now();
            this.notifyChunkWaiters(span);
          }
        }
        if (stalled && !this.destroyed) throw new Error('Seek span stalled');
        if (span.receivedBytes === 0) throw new Error('Empty seek span');
        span.data = span.parts.length === 1 ? span.parts[0] : Buffer.concat(span.parts, span.receivedBytes);
        span.parts = [];
        span.state = 'ready';
        span.ac = null;
        span.lastAccess = Date.now();
        this.notifyChunkWaiters(span);
        return;
      } catch (err) {
        if (stalled && !this.destroyed) {
          lastErr = new Error('Seek span stalled');
          continue;
        }
        if (ac.signal.aborted || this.destroyed) return;
        lastErr = err;
      } finally {
        clearInterval(stallTimer);
        ac.signal.removeEventListener('abort', onBodyAbort);
      }
    }
    span.state = 'error';
    span.error = lastErr || new Error('Seek span failed');
    span.ac = null;
    for (const w of span.waiters.splice(0)) w.reject(span.error);
  }

  async readSeekSpanSlice(span, offset, maxLen, isClosed) {
    const relOffset = offset - span.start;
    while (!isClosed() && !this.destroyed) {
      if (span.state === 'ready' && span.data) {
        span.lastAccess = Date.now();
        const end = Math.min(span.data.length, relOffset + maxLen);
        if (relOffset >= end) return Buffer.alloc(0);
        return relOffset === 0 && end === span.data.length
          ? span.data
          : span.data.subarray(relOffset, end);
      }
      if (span.state === 'fetching' && span.receivedBytes > relOffset) {
        span.lastAccess = Date.now();
        const avail = Math.min(maxLen, span.receivedBytes - relOffset);
        return sliceProgressiveParts(span.parts, relOffset, avail);
      }
      if (span.state === 'error') {
        throw span.error || new Error('Seek span failed');
      }
      await new Promise((resolve, reject) => {
        span.waiters.push({ relOffset, resolve, reject });
      });
    }
    return Buffer.alloc(0);
  }

  destroy() {
    this.destroyed = true;
    this.queue.length = 0;
    for (const span of this.seekSpans.splice(0)) {
      span.ac?.abort();
      for (const w of span.waiters.splice(0)) {
        w.reject(new Error('Session closed'));
      }
    }
    for (const entry of this.chunks.values()) {
      entry.ac?.abort();
      for (const w of entry.waiters.splice(0)) {
        w.reject(new Error('Session closed'));
      }
    }
    this.chunks.clear();
  }
}

export class StreamProxy {
  constructor() {
    this.sessions = new Map();
    this.server = null;
    this.port = null;
    this.startPromise = null;
    this.gcTimer = null;
  }

  async ensureStarted() {
    if (this.server && this.port) return this.port;
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        this.handleRequest(req, res).catch(() => {
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Stream proxy error');
          } else {
            res.destroy();
          }
        });
      });
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        this.server = srv;
        this.port = srv.address().port;
        this.gcTimer = setInterval(() => this.gcIdleSessions(), 60_000);
        this.gcTimer.unref?.();
        resolve(this.port);
      });
    });
    return this.startPromise;
  }

  gcIdleSessions() {
    const now = Date.now();
    for (const [token, session] of this.sessions.entries()) {
      if (session.activeReaders.size === 0 && now - session.lastActivityAt > SESSION_IDLE_MS) {
        session.destroy();
        this.sessions.delete(token);
      }
    }
  }

  async registerSession({
    url,
    filename = 'video.mp4',
    threads = 6,
    chunkBytes = 4 * 1024 * 1024,
    maxBufferBytes = 256 * 1024 * 1024,
    urgentStallMs,
    bgStallMs,
    prewarm = true,
  }) {
    const port = await this.ensureStarted();
    // If opening a new video with unlimited cache, release previous unlimited sessions to avoid RAM pileup
    if (Number(maxBufferBytes) === 0) {
      for (const [oldToken, oldSession] of this.sessions.entries()) {
        if (oldSession.unlimited && oldSession.activeReaders.size === 0) {
          oldSession.destroy();
          this.sessions.delete(oldToken);
        }
      }
    }
    const token = crypto.randomBytes(18).toString('hex');
    const session = new ProxySession({ token, url, filename, threads, chunkBytes, maxBufferBytes, urgentStallMs, bgStallMs });
    this.sessions.set(token, session);
    if (prewarm) session.prewarm();
    return {
      token,
      localUrl: `http://127.0.0.1:${port}/stream/${token}/${encodeURIComponent(session.filename)}`,
    };
  }

  async handleRequest(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Method not allowed');
      return;
    }
    const u = new URL(req.url || '/', `http://127.0.0.1:${this.port || 80}`);
    const m = /^\/stream\/([0-9a-f]{36})(?:\/.*)?$/i.exec(u.pathname);
    if (!m) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const session = this.sessions.get(m[1]);
    if (!session || session.destroyed) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Session expired');
      return;
    }
    session.touch();
    await session.ensureProbed();

    if (!session.supportsRange || !session.fileSize) {
      const headers = {};
      if (req.headers.range) headers.range = req.headers.range;
      const { res: upRes } = await requestFollowRedirects(session.resolvedUrl, {
        method: req.method,
        headers,
      });
      res.writeHead(upRes.statusCode || 200, upRes.headers);
      if (req.method === 'HEAD') {
        upRes.resume();
        res.end();
        return;
      }
      req.on('close', () => upRes.destroy());
      upRes.pipe(res);
      return;
    }

    const fileSize = session.fileSize;
    const hasRange = Boolean(req.headers.range);
    let start = 0;
    let end = fileSize - 1;
    if (hasRange) {
      const parsed = parseRequestRange(req.headers.range, fileSize);
      if (!parsed || parsed.invalid) {
        res.writeHead(416, { 'content-range': `bytes */${fileSize}` });
        res.end();
        return;
      }
      start = parsed.start;
      end = parsed.end;
    }

    const contentLength = end - start + 1;
    const baseHeaders = {
      'content-type': session.contentType,
      'accept-ranges': 'bytes',
      'content-length': String(contentLength),
      'etag': `"${session.token}"`,
      'cache-control': 'private, max-age=3600',
    };
    if (hasRange) {
      baseHeaders['content-range'] = `bytes ${start}-${end}/${fileSize}`;
      res.writeHead(206, baseHeaders);
    } else {
      res.writeHead(200, baseHeaders);
    }

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const reqStartAt = Date.now();
    let firstByteMs = null;
    let bytesSent = 0;
    let closed = false;
    const isClosed = () => closed;
    const reader = { startChunk: Math.floor(start / session.chunkBytes), currentChunk: Math.floor(start / session.chunkBytes) };
    const isHoverProbe = contentLength <= 1024 * 1024 && session.activeReaders.size > 0;
    session.activeReaders.add(reader);
    const onClose = () => {
      if (!res.writableEnded) closed = true;
      session.activeReaders.delete(reader);
      if (session.primaryReader === reader) session.primaryReader = null;
    };
    res.on('close', onClose);
    const startChunk = reader.startChunk;
    const startEntry = session.chunks.get(startChunk);
    const isCacheMiss = !startEntry || startEntry.state !== 'ready';
    const isCachedHeaderProbe = start === 0 && !isCacheMiss && session.activeAnchorChunk > 2;
    const isPassiveReader = isHoverProbe || isCachedHeaderProbe;

    if (!isPassiveReader) {
      session.primaryReader = reader;
    }

    const startChunkOffset = start - startChunk * session.chunkBytes;
    const hasBytesReadyInStartChunk = Boolean(
      startEntry && (startEntry.state === 'ready' || (startEntry.state === 'fetching' && startEntry.receivedBytes > startChunkOffset))
    );
    const existingSeekSpan = !hasBytesReadyInStartChunk ? session.findSeekSpan(start) : null;
    const useDirectFirstSlice = !hasBytesReadyInStartChunk && !existingSeekSpan && startChunkOffset > 64 * 1024;
    const firstSliceEnd = Math.min(end, (startChunk + 1) * session.chunkBytes - 1);

    if (useDirectFirstSlice) {
      // Split the first unaligned slice (up to 8 MB) into parallel 2 MB burst spans so PotPlayer's
      // initial 8-15 MB rebuffer fills at multi-thread speed instead of single-thread speed!
      for (let s = start; s <= firstSliceEnd; s += SEEK_BURST_SLICE_BYTES) {
        const sEnd = Math.min(firstSliceEnd, s + SEEK_BURST_SLICE_BYTES - 1);
        session.startSeekSpan(s, sEnd);
      }
      if (start > 0) {
        const lbStart = Math.max(0, start - SEEK_LOOKBEHIND_BYTES);
        session.startSeekSpan(lbStart, start - 1);
      }
    }

    if (isHoverProbe) {
      if (!useDirectFirstSlice && !existingSeekSpan) {
        session.enqueueChunk(startChunk, { priority: true, express: true });
      }
    } else if (!isCachedHeaderProbe) {
      const targetWindowChunk = (useDirectFirstSlice || existingSeekSpan) ? startChunk + 1 : startChunk;
      if (isCacheMiss && !existingSeekSpan) {
        session.preemptForSeek(targetWindowChunk);
      } else {
        session.activeAnchorChunk = targetWindowChunk;
      }
      session.scheduleWindow(targetWindowChunk);
    }

    let offset = start;
    try {
      while (offset <= end && !closed && !session.destroyed) {
        const idx = Math.floor(offset / session.chunkBytes);
        reader.currentChunk = idx;
        if (!isPassiveReader && session.primaryReader === reader) {
          session.activeAnchorChunk = idx;
          session.scheduleWindow(idx);
        }
        const chunkStart = idx * session.chunkBytes;
        const relOffset = offset - chunkStart;
        const chunkMaxEnd = Math.min(fileSize - 1, chunkStart + session.chunkBytes - 1);
        const wantEndInChunk = Math.min(end, chunkMaxEnd) - chunkStart + 1;
        const maxLen = wantEndInChunk - relOffset;
        if (maxLen <= 0) break;

        let out;
        const curChunkEntry = session.chunks.get(idx);
        const curChunkReady = curChunkEntry && curChunkEntry.state === 'ready' && curChunkEntry.data;
        const span = !curChunkReady ? session.findSeekSpan(offset) : null;
        if (span) {
          const spanMaxLen = Math.min(maxLen, span.end - offset + 1);
          out = await session.readSeekSpanSlice(span, offset, spanMaxLen, isClosed);
        } else {
          out = await session.readChunkSlice(idx, relOffset, maxLen, isClosed);
        }
        if (closed || session.destroyed) return;
        if (!out || out.length === 0) break;
        if (firstByteMs === null) firstByteMs = Date.now() - reqStartAt;
        bytesSent += out.length;
        offset += out.length;
        if (!res.write(out)) {
          await new Promise(resolve => {
            const onDrain = () => { res.off('close', onResClose); resolve(); };
            const onResClose = () => { res.off('drain', onDrain); resolve(); };
            res.once('drain', onDrain);
            res.once('close', onResClose);
          });
        }
      }
      if (!closed && !res.writableEnded) {
        res.end();
      }
    } catch {
      if (!closed) res.destroy();
    } finally {
      session.activeReaders.delete(reader);
      if (session.primaryReader === reader) session.primaryReader = null;
      appendTrace({
        ev: 'req',
        range: req.headers.range || 'none',
        startChunk,
        miss: isCacheMiss,
        direct: useDirectFirstSlice,
        hover: isHoverProbe,
        firstByteMs,
        bytesSent,
        durMs: Date.now() - reqStartAt,
        closed,
        inFlight: session.inFlight,
        readers: session.activeReaders.size,
      });
    }
  }

  close() {
    if (this.gcTimer) {
      clearInterval(this.gcTimer);
      this.gcTimer = null;
    }
    for (const s of this.sessions.values()) s.destroy();
    this.sessions.clear();
    if (this.server) {
      this.server.close();
      this.server = null;
      this.port = null;
      this.startPromise = null;
    }
  }
}

let sharedProxy = null;

export function getSharedStreamProxy() {
  if (!sharedProxy) sharedProxy = new StreamProxy();
  return sharedProxy;
}

export function findMpvExecutable() {
  const candidates = [
    process.env.MPV_EXE,
    'C:\\Program Files\\MPV Player\\mpv.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'mpv.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'mpv', 'mpv.exe'),
    'D:\\Soft\\mpv\\mpv.exe',
    'C:\\Program Files\\mpv\\mpv.exe',
    'C:\\Program Files\\mpv.net\\mpvnet.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch { /* ignore */ }
  }
  return null;
}

export function buildPlayerLaunch({ player = 'potplayer', targetUrl, filename = 'video.mp4', potplayerExe = 'D:\\Soft\\PotPlayer\\PotPlayerMini64.exe' } = {}) {
  const engine = String(player || '').toLowerCase() === 'mpv' ? 'mpv' : 'potplayer';
  if (engine === 'mpv') {
    const mpvExe = findMpvExecutable();
    if (!mpvExe) {
      return { ok: false, error: 'mpv not found (请先安装 mpv 或切回 PotPlayer)', player: 'mpv' };
    }
    const cleanTitle = sanitizeFilename(filename);
    const args = [
      '--force-window=immediate',
      '--hwdec=auto-safe',
      '--hr-seek=no',
      '--cache=yes',
      '--cache-pause-initial=no',
      '--cache-pause-wait=0.5',
      '--demuxer-max-bytes=256MiB',
      '--demuxer-max-back-bytes=128MiB',
      '--demuxer-readahead-secs=30',
      '--keep-open=yes',
      `--force-media-title=${cleanTitle}`,
      targetUrl,
    ];
    return { ok: true, player: 'mpv', exe: mpvExe, args };
  }
  if (!fs.existsSync(potplayerExe)) {
    return { ok: false, error: 'PotPlayer not found', player: 'potplayer' };
  }
  return { ok: true, player: 'potplayer', exe: potplayerExe, args: [targetUrl] };
}

export async function resolvePlayTarget({ root, playUrl, filename = 'video.mp4' } = {}) {
  const prefs = readUiPrefs(root);
  const pb = prefs?.playback || {};
  const enabled = pb.enabled !== false;
  const player = pb.player === 'mpv' ? 'mpv' : 'potplayer';
  const threads = Math.max(1, Math.min(16, Number(pb.threads) || 6));
  const chunkMb = Math.max(1, Math.min(16, Number(pb.chunk_mb) || 4));
  const rawBuf = Number(pb.buffer_mb);
  const bufferMb = rawBuf === 0 ? 0 : Math.max(32, Math.min(1024, Number.isFinite(rawBuf) ? rawBuf : 256));

  if (!enabled || threads <= 1) {
    return {
      targetUrl: playUrl,
      proxied: false,
      player,
      threads: 1,
      chunk_mb: chunkMb,
      buffer_mb: bufferMb,
    };
  }
  const proxy = getSharedStreamProxy();
  const { localUrl } = await proxy.registerSession({
    url: playUrl,
    filename,
    threads,
    chunkBytes: chunkMb * 1024 * 1024,
    maxBufferBytes: bufferMb === 0 ? 0 : bufferMb * 1024 * 1024,
  });
  return {
    targetUrl: localUrl,
    proxied: true,
    player,
    threads,
    chunk_mb: chunkMb,
    buffer_mb: bufferMb,
  };
}
