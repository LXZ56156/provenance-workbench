#!/usr/bin/env node
/**
 * Launch the PikPak Drive Manager (127.0.0.1:8792) from the desktop shortcut.
 */
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.DRIVE_MANAGER_PORT || 8792);

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

console.log('========================================================');
console.log(` PikPak 网盘管家（127.0.0.1:${PORT}）`);
console.log(' 全盘浏览 · L1-L4 四级去重审计 · PotPlayer 播查 · _trash 结算');
console.log('========================================================');

const stopScript = path.join(ROOT, 'scripts', 'stop-stale-explorer-server.ps1');
const stop = spawnSync(
  'powershell',
  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', stopScript, '-Port', String(PORT), '-MatchPattern', 'drive-manager[\\\\/]+server\\.mjs'],
  { cwd: ROOT, stdio: 'inherit' },
);
if (stop.error) fail(`无法执行 PowerShell 停止脚本：${stop.error.message}`);
if (stop.status === 2) fail(`端口 ${PORT} 被其他程序占用，请关闭后再试。`);

console.log(`\n启动本地服务 http://127.0.0.1:${PORT} 并打开浏览器...`);
const server = spawn(
  process.execPath,
  [path.join('apps', 'drive-manager', 'server.mjs'), '--port', String(PORT), '--open'],
  { cwd: ROOT, stdio: 'inherit' },
);
server.on('error', error => fail(`服务启动失败：${error.message}`));
server.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
