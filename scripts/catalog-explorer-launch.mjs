#!/usr/bin/env node
/**
 * Launch the Mike catalog explorer (127.0.0.1:8791) from the desktop shortcut:
 *   1. stop a stale explorer server still holding explorer.sqlite
 *   2. refresh the explorer index
 *   3. serve the UI and open the browser
 *
 * User-facing text lives here rather than in the .cmd launcher because cmd.exe
 * misparses UTF-8 batch lines containing non-ASCII text under chcp 65001.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.EXPLORER_PORT || 8791);
const EXPLORER_DB = path.join(ROOT, 'data', 'catalog-explorer', 'explorer.sqlite');

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

console.log('========================================================');
console.log(` Mike 片库检索（官方目录 127.0.0.1:${PORT}）`);
console.log(' 停止旧服务 -> 秒开本地服务与浏览器 -> 后台异步拉新并热更新');
console.log('========================================================');

// 1. Stop a stale explorer server that still holds explorer.sqlite.
const stopScript = path.join(ROOT, 'scripts', 'stop-stale-explorer-server.ps1');
const stop = spawnSync(
  'powershell',
  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', stopScript, '-Port', String(PORT)],
  { cwd: ROOT, stdio: 'inherit' },
);
if (stop.error) fail(`无法执行 PowerShell 停止脚本：${stop.error.message}`);
if (stop.status === 2) fail(`端口 ${PORT} 被其他程序占用（不是本项目的服务）。请关闭该程序后再试。`);
if (stop.status === 1) fail('旧的服务实例停止失败，请查看上方提示。');
if (stop.status !== 0) fail(`停止旧服务失败（退出码 ${stop.status}）。`);

// 2. If explorer.sqlite does not exist yet, build it once before starting.
if (!fs.existsSync(EXPLORER_DB)) {
  console.log('\n[首次初始化] explorer.sqlite 尚不存在，正在构建检索索引...');
  const refresh = spawnSync(
    process.execPath,
    [path.join('scripts', 'refresh-catalog-explorer.mjs')],
    { cwd: ROOT, stdio: 'inherit' },
  );
  if (refresh.error) fail(`无法启动索引刷新：${refresh.error.message}`);
  if (refresh.status !== 0) fail('索引刷新失败，请检查上方错误。', refresh.status || 1);
}

// 3. Serve the UI immediately (non-blocking) and kick off background incremental sync (--auto-sync).
console.log(`\n秒开本地服务 http://127.0.0.1:${PORT} 并打开浏览器（后台自动同步最新影片）...`);
const server = spawn(
  process.execPath,
  [path.join('apps', 'catalog-explorer', 'server.mjs'), '--port', String(PORT), '--open', '--auto-sync'],
  { cwd: ROOT, stdio: 'inherit' },
);
server.on('error', (error) => fail(`服务启动失败：${error.message}`));
server.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
