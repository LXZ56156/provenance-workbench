import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);

function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin fallback */ }
  }
}

export function renameWithRetry(src, dest, { retries = 10, baseDelayMs = 35 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      fs.renameSync(src, dest);
      return true;
    } catch (err) {
      lastErr = err;
      if (!RETRYABLE_CODES.has(err?.code) || attempt === retries) break;
      sleepSync(baseDelayMs * (attempt + 1));
    }
  }
  throw lastErr;
}

export function unlinkWithRetry(target, { retries = 8, baseDelayMs = 35 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      fs.rmSync(target, { force: true });
      return true;
    } catch (err) {
      lastErr = err;
      if (!RETRYABLE_CODES.has(err?.code) || attempt === retries) break;
      sleepSync(baseDelayMs * (attempt + 1));
    }
  }
  throw lastErr;
}

export function writeFileAtomic(file, content, encoding = 'utf8') {
  const dir = path.dirname(path.resolve(file));
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, encoding);
    renameWithRetry(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function writeJsonAtomic(file, value, spaces = 2) {
  writeFileAtomic(file, `${JSON.stringify(value, null, spaces)}\n`, 'utf8');
}

export function rotateLogIfNeeded(logPath, { maxBytes = 5 * 1024 * 1024 } = {}) {
  try {
    if (!fs.existsSync(logPath)) return false;
    const st = fs.statSync(logPath);
    if (st.size < maxBytes) return false;
    const backup = logPath.replace(/\.log$/i, '.1.log');
    const targetBackup = backup === logPath ? `${logPath}.1` : backup;
    try { fs.rmSync(targetBackup, { force: true }); } catch { /* ignore */ }
    try {
      renameWithRetry(logPath, targetBackup, { retries: 4, baseDelayMs: 25 });
      return true;
    } catch {
      // If another handle holds the file open on Windows, truncate in place safely.
      try {
        fs.truncateSync(logPath, 0);
        return true;
      } catch {
        return false;
      }
    }
  } catch {
    return false;
  }
}
