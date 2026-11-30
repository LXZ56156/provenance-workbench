/**
 * Minimal MCP stdio client for @delicious233/codex-browser-bridge.
 * The bridge controls the existing Edge session through the ChatGPT extension
 * pipe. It does not launch or copy a browser profile.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BRIDGE_PACKAGE = path.join('@delicious233', 'codex-browser-bridge');
const WIN_EXE = 'codex-browser-bridge.exe';
const JS_ENTRY = 'codex-browser-bridge.js';

function candidateBinPaths() {
  const paths = [];
  if (process.env.CODEX_BRIDGE_BIN) paths.push(process.env.CODEX_BRIDGE_BIN);
  const local = process.env.LOCALAPPDATA || '';
  const roaming = process.env.APPDATA || '';
  const bases = [
    path.join(local, 'PikPakTools', 'codex-browser-bridge', 'node_modules'),
    path.join(roaming, 'npm', 'node_modules'),
    path.join(process.cwd(), 'node_modules'),
  ].filter(Boolean);
  for (const base of bases) {
    const pkg = path.join(base, BRIDGE_PACKAGE, 'bin');
    paths.push(path.join(pkg, process.platform === 'win32' ? WIN_EXE : JS_ENTRY));
    paths.push(path.join(pkg, JS_ENTRY));
  }
  return [...new Set(paths)];
}

export function resolveBridgeBin(explicit) {
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!fs.existsSync(resolved)) throw new Error(`CODEX_BRIDGE_BIN does not exist: ${resolved}`);
    return resolved;
  }
  for (const candidate of candidateBinPaths()) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    'codex-browser-bridge was not found. Install @delicious233/codex-browser-bridge@2.0.0 '
    + 'under %LOCALAPPDATA%\\PikPakTools\\codex-browser-bridge or set CODEX_BRIDGE_BIN.',
  );
}

function spawnCommand(bin) {
  if (process.platform === 'win32' && bin.toLowerCase().endsWith('.exe')) return { command: bin, args: [] };
  return { command: process.execPath, args: [bin] };
}

function parseToolText(text) {
  if (typeof text !== 'string') return text;
  const trimmed = text.trim();
  if (!trimmed) return '';
  try { return JSON.parse(trimmed); } catch { return text; }
}

export class CodexBridgeClient {
  constructor({
    bin,
    uploadBase,
    profile = 'full',
    requestTimeoutMs = 45000,
    startupTimeoutMs = 30000,
    logFile = null,
  } = {}) {
    if (!uploadBase) throw new Error('uploadBase is required for codex_file_input');
    this.bin = resolveBridgeBin(bin);
    this.uploadBase = path.resolve(uploadBase);
    this.profile = profile;
    this.requestTimeoutMs = requestTimeoutMs;
    this.startupTimeoutMs = startupTimeoutMs;
    this.logFile = logFile ? path.resolve(logFile) : null;
    this.logFd = null;
    this.stderrTail = '';
    this.exitInfo = null;
    this.child = null;
    this.buffer = '';
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.info = null;
  }

  async init() {
    if (this.child) return this;
    fs.mkdirSync(this.uploadBase, { recursive: true });
    if (this.logFile) {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      this.logFd = fs.openSync(this.logFile, 'a');
      this.#log(`spawn ${path.basename(this.bin)} profile=${this.profile}`);
    }
    const { command, args } = spawnCommand(this.bin);
    this.child = spawn(command, [...args, '--mode', 'mcp', '--profile', this.profile], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        CODEX_BRIDGE_UPLOAD_BASE: this.uploadBase,
        // 图搜全程后台：禁止 bridge 在合成输入前自动激活隐藏 tab，避免抢走 Edge 焦点。
        CODEX_BRIDGE_NO_AUTO_FOREGROUND: '1',
      },
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => this.#onStdout(chunk));
    this.child.stdout.on('error', () => {});
    this.child.stderr.on('data', chunk => {
      const text = String(chunk).replace(/\x1b\[[0-9;]*m/g, '');
      this.stderrTail = (this.stderrTail + text).slice(-8192);
      this.#log(`stderr ${text.trimEnd()}`);
    });
    this.child.stderr.on('error', () => {});
    // 桥进程退出或 pipe 断开时，stdin 上的写入会异步 emit 'error'（Windows: write EOF）。
    // 没有监听器时会变成未捕获异常并让整个图搜进程崩溃，这里统一收敛为可重试的 BRIDGE_CLOSED。
    this.child.stdin.on('error', error => {
      const wrapped = new Error(`codex-browser-bridge stdin error: ${error?.message || error}`);
      wrapped.code = 'BRIDGE_CLOSED';
      wrapped.cause = error;
      this.#failAll(wrapped);
    });
    this.child.on('exit', (code, signal) => {
      this.exitInfo = { code, signal };
      this.#log(`exit code=${code} signal=${signal}`);
      const tail = this.stderrTail.trim().slice(-400);
      const error = new Error(`codex-browser-bridge exited (code=${code} signal=${signal}${tail ? `; stderr: ${tail}` : ''})`);
      error.code = 'BRIDGE_EXITED';
      this.#failAll(error);
    });
    this.child.on('error', error => this.#failAll(error));
    await this.#call('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'pikpak-cua-bridge-adapter', version: '1.0' },
    }, this.startupTimeoutMs);
    this.#send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await new Promise(resolve => setTimeout(resolve, 300));
    this.info = await this.callTool('codex_get_info');
    if (!this.info || this.info.family !== 'edge' || this.info.type !== 'extension') {
      throw new Error(`codex-browser-bridge is not connected to an Edge extension: ${JSON.stringify(this.info).slice(0, 300)}`);
    }
    return this;
  }

  async callTool(name, args = {}, timeoutMs = this.requestTimeoutMs) {
    if (this.closed) {
      const error = new Error('codex-browser-bridge is closed');
      error.code = 'BRIDGE_CLOSED';
      throw error;
    }
    const response = await this.#call('tools/call', { name, arguments: args }, timeoutMs);
    if (response?.error) {
      const error = new Error(`bridge ${name}: ${response.error.message || JSON.stringify(response.error)}`);
      error.code = 'BRIDGE_TOOL_ERROR';
      throw error;
    }
    if (response?.result?.isError) {
      const text = response.result.content?.[0]?.text || 'bridge tool error';
      const error = new Error(`bridge ${name}: ${text}`);
      error.code = 'BRIDGE_TOOL_ERROR';
      throw error;
    }
    return parseToolText(response?.result?.content?.[0]?.text ?? '');
  }

  async close() {
    if (!this.child) { this.#closeLog(); return; }
    const child = this.child;
    this.child = null;
    this.closed = true;
    try { child.stdin.end(); } catch {}
    try { child.kill(); } catch {}
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    this.#log('closed');
    this.#closeLog();
  }

  #log(line) {
    if (this.logFd === null) return;
    try { fs.writeSync(this.logFd, `[${new Date().toISOString()}] ${line}\n`); } catch { /* logging must not break a run */ }
  }

  #closeLog() {
    if (this.logFd === null) return;
    try { fs.closeSync(this.logFd); } catch { /* ignore */ }
    this.logFd = null;
  }

  #failAll(error) {
    if (this.closed) return;
    this.closed = true;
    this.#log(`fail ${error?.code || ''} ${String(error?.message || error).slice(0, 500)}`);
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }

  #send(message) {
    const stdin = this.child?.stdin;
    if (!this.child || this.closed || !stdin || stdin.destroyed || stdin.writableEnded) {
      const error = new Error('codex-browser-bridge is not running');
      error.code = 'BRIDGE_CLOSED';
      throw error;
    }
    try {
      stdin.write(`${JSON.stringify(message)}\n`);
    } catch (cause) {
      const error = new Error(`codex-browser-bridge write failed: ${cause?.message || cause}`);
      error.code = 'BRIDGE_CLOSED';
      error.cause = cause;
      this.#failAll(error);
      throw error;
    }
  }

  #call(method, params, timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error(`bridge ${method} timed out after ${timeoutMs}ms`);
        error.code = 'BRIDGE_TIMEOUT';
        reject(error);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.#send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  #onStdout(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, timer } = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(timer);
        resolve(message);
      }
    }
  }
}
