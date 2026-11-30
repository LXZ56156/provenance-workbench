#!/usr/bin/env node
/**
 * Unified one-click workspace launcher for all three local apps:
 * - 8790 My Twitter 视觉匹配工作台
 * - 8791 Mike 片库检索
 * - 8792 PikPak 网盘管家
 */
import './lib/cache-paths.mjs';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const noOpen = process.argv.includes('--no-open');
const noBatch = process.argv.includes('--no-batch');
const detachMode = process.argv.includes('--detach');

const SERVICES = [
  {
    name: '8790 My Twitter 视觉匹配工作台',
    port: Number(process.env.WORKBENCH_PORT || 8790),
    healthPath: '/api/health',
    url: `http://127.0.0.1:${Number(process.env.WORKBENCH_PORT || 8790)}/`,
    script: path.join(ROOT, 'scripts', 'twitter-match-launch.mjs'),
    args: ['--port', String(Number(process.env.WORKBENCH_PORT || 8790)), '--no-open', ...(noBatch ? ['--no-batch'] : [])],
  },
  {
    name: '8791 Mike 片库检索',
    port: Number(process.env.EXPLORER_PORT || 8791),
    healthPath: '/api/health',
    url: `http://127.0.0.1:${Number(process.env.EXPLORER_PORT || 8791)}/`,
    script: path.join(ROOT, 'apps', 'catalog-explorer', 'server.mjs'),
    args: ['--port', String(Number(process.env.EXPLORER_PORT || 8791)), '--auto-sync'],
  },
  {
    name: '8792 PikPak 网盘管家',
    port: Number(process.env.DRIVE_MANAGER_PORT || 8792),
    healthPath: '/api/health',
    url: `http://127.0.0.1:${Number(process.env.DRIVE_MANAGER_PORT || 8792)}/`,
    script: path.join(ROOT, 'apps', 'drive-manager', 'server.mjs'),
    args: ['--port', String(Number(process.env.DRIVE_MANAGER_PORT || 8792))],
  },
];

function checkHealth(port, healthPath) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: healthPath, timeout: 2000, agent: false }, res => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 400);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function openBrowser(target) {
  const platform = process.platform;
  if (platform === 'win32') {
    const edgeCandidates = [
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft/Edge/Application/msedge.exe'),
    ];
    const edge = edgeCandidates.find(c => fs.existsSync(c));
    if (edge) {
      spawn(edge, [target], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      return;
    }
  }
  const command = platform === 'win32' ? 'cmd.exe' : platform === 'darwin' ? 'open' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '', target] : [target];
  spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function findListeningPids(port) {
  if (process.platform !== 'win32') return [];
  try {
    const out = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 4000 }).stdout || '';
    const pids = new Set();
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes('LISTENING')) continue;
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 5 && cols[1].endsWith(`:${port}`)) {
        const pid = Number(cols[cols.length - 1]);
        if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
      }
    }
    return [...pids];
  } catch {
    return [];
  }
}

function killProcessTree(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 4000 });
    } catch { /* already gone */ }
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
}

async function stopStaleServiceOnPort(svc) {
  const pids = findListeningPids(svc.port);
  if (!pids.length) return;
  console.log(`[PORT] ${svc.name} 端口 ${svc.port} 已有旧实例 (${pids.join(',')})，正在接管重启...`);
  for (const pid of pids) killProcessTree(pid);
  for (let i = 0; i < 20; i += 1) {
    await new Promise(r => setTimeout(r, 150));
    if (!findListeningPids(svc.port).length) break;
  }
}

const logsDir = path.join(ROOT, 'runs', 'workspace-logs');
fs.mkdirSync(logsDir, { recursive: true });

const children = [];
let shuttingDown = false;
function shutdownAll(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (!detachMode && children.length) {
    console.log('\n正在停止全部三端服务...');
    for (const { child } of children) {
      if (child?.pid && child.exitCode === null) killProcessTree(child.pid);
    }
  }
  if (exitCode !== null) process.exit(exitCode);
}

if (!detachMode) {
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
    process.on(sig, () => shutdownAll(0));
  }
  process.on('exit', () => shutdownAll(null));
}

for (const svc of SERVICES) {
  if (detachMode) {
    const alreadyUp = await checkHealth(svc.port, svc.healthPath);
    if (alreadyUp) {
      console.log(`[OK] ${svc.name} 已在运行 (${svc.url})`);
      continue;
    }
  } else {
    await stopStaleServiceOnPort(svc);
  }
  const logOut = fs.openSync(path.join(logsDir, `${svc.port}.log`), 'a');
  const child = spawn(process.execPath, [svc.script, ...svc.args], {
    cwd: ROOT,
    detached: detachMode,
    stdio: ['ignore', logOut, logOut],
    windowsHide: true,
    env: { ...process.env },
  });
  if (detachMode) child.unref();
  children.push({ svc, child });
  fs.closeSync(logOut);

  let ready = false;
  for (let i = 0; i < 40; i += 1) {
    if (child.exitCode !== null) break;
    await new Promise(r => setTimeout(r, 300));
    if (await checkHealth(svc.port, svc.healthPath)) {
      ready = true;
      break;
    }
  }
  console.log(ready ? `[UP] ${svc.name} 已就绪 (${svc.url})` : `[WARN] ${svc.name} 启动较慢，请稍候访问 (${svc.url})`);
}

if (!noOpen) {
  for (const svc of SERVICES) {
    openBrowser(svc.url);
  }
}

if (detachMode) {
  if (!noOpen) console.log('\n全部三端服务（8790 工作台 / 8791 片库检索 / 8792 网盘管家）已在后台启动并打开浏览器标签。');
} else {
  console.log('\n====================================================================');
  console.log(' 全部三端服务（8790 / 8791 / 8792）已由当前命令行窗口托管运行：');
  console.log(' - 关闭网页标签页不会停止服务');
  console.log(' - 关闭此黑色命令行窗口（或按 Ctrl+C）将立即停止全部三端服务');
  console.log('====================================================================');
  await new Promise(resolve => {
    const alive = () => children.some(({ child }) => child.exitCode === null);
    if (!alive()) return resolve();
    for (const { svc, child } of children) {
      child.on('exit', code => {
        if (!shuttingDown) console.log(`[EXIT] ${svc.name} 已退出 (code=${code})`);
        if (!alive()) resolve();
      });
    }
  });
}
