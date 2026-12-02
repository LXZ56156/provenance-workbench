#!/usr/bin/env node
/**
 * Unified one-click workspace launcher (Supervisor) for Provenance Studio:
 * - 8790 My Twitter 视觉匹配工作台
 * - 8791 Mike 片库检索
 * - 8792 PikPak 网盘管家
 * - 8793 本地任务与资源监视器
 * - 8789 Provenance Studio 统一保活工作台 (唯一自动打开的浏览器入口)
 */
import './lib/cache-paths.mjs';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rotateLogIfNeeded } from './lib/fs-atomic.mjs';
import {
  inspectListeningPort,
  isOwnedProcess,
  isProcessAlive,
  killProcessTreeAsync,
  killProcessTreeSync,
  readSupervisorManifest,
  supervisorManifestPath,
  writeSupervisorManifest,
} from './lib/process-watchdog.mjs';
import { pingLocalPort } from './lib/workspace-services.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const noOpen = process.argv.includes('--no-open');
const noBatch = process.argv.includes('--no-batch');
const detachMode = process.argv.includes('--detach');
const SHELL_PORT = Number(process.env.STUDIO_SHELL_PORT || 8789);
const SHELL_URL = `http://127.0.0.1:${SHELL_PORT}/`;
const SUPERVISOR_TOKEN = crypto.randomBytes(6).toString('hex');

console.log('====================================================================');
console.log(' Provenance Studio 一键统一工作台启动器 (V13 Supervisor)');
console.log(`   - 127.0.0.1:${SHELL_PORT}  统一保活壳层（唯一浏览器入口）`);
console.log(`   - 127.0.0.1:${Number(process.env.WORKBENCH_PORT || 8790)}  My Twitter 视觉匹配工作台`);
console.log(`   - 127.0.0.1:${Number(process.env.EXPLORER_PORT || 8791)}  Mike 片库检索`);
console.log(`   - 127.0.0.1:${Number(process.env.DRIVE_MANAGER_PORT || 8792)}  PikPak 网盘管家`);
console.log(`   - 127.0.0.1:${Number(process.env.TASK_MONITOR_PORT || 8793)}  任务与资源监视器`);
console.log('====================================================================');

const SERVICES = [
  {
    name: '8790 My Twitter 视觉匹配工作台',
    port: Number(process.env.WORKBENCH_PORT || 8790),
    healthPath: '/api/health',
    url: `http://127.0.0.1:${Number(process.env.WORKBENCH_PORT || 8790)}/`,
    script: path.join(ROOT, 'scripts', 'twitter-match-launch.mjs'),
    args: ['--port', String(Number(process.env.WORKBENCH_PORT || 8790)), '--no-open', ...(noBatch ? ['--no-batch'] : [])],
    matchPatterns: ['twitter-match-launch.mjs'],
  },
  {
    name: '8791 Mike 片库检索',
    port: Number(process.env.EXPLORER_PORT || 8791),
    healthPath: '/api/health',
    url: `http://127.0.0.1:${Number(process.env.EXPLORER_PORT || 8791)}/`,
    script: path.join(ROOT, 'apps', 'catalog-explorer', 'server.mjs'),
    args: ['--port', String(Number(process.env.EXPLORER_PORT || 8791)), '--auto-sync'],
    matchPatterns: ['catalog-explorer'],
  },
  {
    name: '8792 PikPak 网盘管家',
    port: Number(process.env.DRIVE_MANAGER_PORT || 8792),
    healthPath: '/api/health',
    url: `http://127.0.0.1:${Number(process.env.DRIVE_MANAGER_PORT || 8792)}/`,
    script: path.join(ROOT, 'apps', 'drive-manager', 'server.mjs'),
    args: ['--port', String(Number(process.env.DRIVE_MANAGER_PORT || 8792))],
    matchPatterns: ['drive-manager'],
  },
  {
    name: '8793 任务与资源监视器',
    port: Number(process.env.TASK_MONITOR_PORT || 8793),
    healthPath: '/api/health',
    url: `http://127.0.0.1:${Number(process.env.TASK_MONITOR_PORT || 8793)}/`,
    script: path.join(ROOT, 'scripts', 'task-monitor-server.mjs'),
    args: ['--port', String(Number(process.env.TASK_MONITOR_PORT || 8793)), '--no-open'],
    matchPatterns: ['task-monitor-server.mjs', 'task-monitor'],
  },
  {
    name: `${SHELL_PORT} Provenance Studio 统一工作台`,
    port: SHELL_PORT,
    healthPath: '/api/health',
    url: SHELL_URL,
    script: path.join(ROOT, 'apps', 'studio-shell', 'server.mjs'),
    args: ['--port', String(SHELL_PORT)],
    matchPatterns: ['studio-shell'],
  },
];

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

async function stopOwnedStaleServiceOnPort(svc) {
  const owners = inspectListeningPort(svc.port);
  if (!owners.length) return { ok: true };
  const owned = owners.filter(o => !o.cmd || isOwnedProcess(o, svc.matchPatterns));
  const foreign = owners.filter(o => o.cmd && !isOwnedProcess(o, svc.matchPatterns));
  if (foreign.length) {
    console.error(`[CONFLICT] 端口 ${svc.port} 被非本项目进程占用 (PID=${foreign.map(f => f.pid).join(',')}): ${foreign[0].cmd}`);
    return { ok: false, foreign };
  }
  if (!owned.length) return { ok: true };
  console.log(`[PORT] ${svc.name} 端口 ${svc.port} 已有旧实例 (${owned.map(o => o.pid).join(',')})，正在安全接管重启...`);
  await Promise.all(owned.map(o => killProcessTreeAsync(o.pid)));
  for (let i = 0; i < 20; i += 1) {
    await new Promise(r => setTimeout(r, 150));
    if (!inspectListeningPort(svc.port).length) break;
  }
  return { ok: true };
}

// Reap stale previous supervisor if still alive in foreground takeover mode
if (!detachMode) {
  const prev = readSupervisorManifest(ROOT);
  if (prev?.supervisor_pid && prev.supervisor_pid !== process.pid && isProcessAlive(prev.supervisor_pid)) {
    console.log(`[SUPERVISOR] 检测到已有运行中的主控实例 (PID=${prev.supervisor_pid})，正在优雅接管...`);
    await killProcessTreeAsync(prev.supervisor_pid);
    await new Promise(r => setTimeout(r, 300));
  }
}

const logsDir = path.join(ROOT, 'runs', 'workspace-logs');
fs.mkdirSync(logsDir, { recursive: true });

const children = [];
let shuttingDown = false;

function persistManifest() {
  writeSupervisorManifest(ROOT, {
    schema_version: 1,
    supervisor_pid: process.pid,
    token: SUPERVISOR_TOKEN,
    detach: detachMode,
    started_at: new Date().toISOString(),
    services: children.map(({ svc, child }) => ({
      port: svc.port,
      name: svc.name,
      pid: child?.pid || null,
    })),
  });
}

async function shutdownAllAsync(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (!detachMode && children.length) {
    console.log('\n正在并发优雅停止全部托管服务 (8789 / 8790 / 8791 / 8792 / 8793)...');
    const alivePids = children
      .map(({ child }) => (child?.pid && child.exitCode === null ? child.pid : null))
      .filter(Boolean);
    await Promise.all(alivePids.map(pid => killProcessTreeAsync(pid)));
  }
  if (!detachMode) {
    try { fs.rmSync(supervisorManifestPath(ROOT), { force: true }); } catch { /* ignore */ }
  }
  if (exitCode !== null) process.exit(exitCode);
}

function shutdownAllSync() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (!detachMode && children.length) {
    for (const { child } of children) {
      if (child?.pid && child.exitCode === null) killProcessTreeSync(child.pid);
    }
    try { fs.rmSync(supervisorManifestPath(ROOT), { force: true }); } catch { /* ignore */ }
  }
}

if (!detachMode) {
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
    process.on(sig, () => { void shutdownAllAsync(0); });
  }
  process.on('exit', () => shutdownAllSync());
}

for (const svc of SERVICES) {
  if (detachMode) {
    const alreadyUp = await pingLocalPort(svc.port, svc.healthPath);
    if (alreadyUp) {
      console.log(`[OK] ${svc.name} 已在运行 (${svc.url})`);
      continue;
    }
  } else {
    const takeover = await stopOwnedStaleServiceOnPort(svc);
    if (!takeover.ok) {
      console.error(`[ABORT] 无法接管端口 ${svc.port}，请先关闭占用该端口的外部程序后重试。`);
      await shutdownAllAsync(2);
    }
  }
  const logPath = path.join(logsDir, `${svc.port}.log`);
  rotateLogIfNeeded(logPath);
  const logOut = fs.openSync(logPath, 'a');
  const childEnv = {
    ...process.env,
    STUDIO_SUPERVISOR_TOKEN: SUPERVISOR_TOKEN,
    ...(detachMode ? {} : { STUDIO_SUPERVISOR_PID: String(process.pid) }),
  };
  const child = spawn(process.execPath, [svc.script, ...svc.args], {
    cwd: ROOT,
    detached: detachMode,
    stdio: ['ignore', logOut, logOut],
    windowsHide: true,
    env: childEnv,
  });
  if (detachMode) child.unref();
  children.push({ svc, child });
  fs.closeSync(logOut);
  persistManifest();

  let ready = false;
  for (let i = 0; i < 40; i += 1) {
    if (child.exitCode !== null) break;
    await new Promise(r => setTimeout(r, 300));
    if (await pingLocalPort(svc.port, svc.healthPath)) {
      ready = true;
      break;
    }
  }
  console.log(ready ? `[UP] ${svc.name} 已就绪 (${svc.url})` : `[WARN] ${svc.name} 启动较慢，请稍候访问 (${svc.url})`);
}

if (!noOpen) {
  openBrowser(SHELL_URL);
}

if (detachMode) {
  if (!noOpen) console.log(`\n全套服务（8789 壳层 + 8790 / 8791 / 8792 / 8793）已在后台启动，已打开统一入口：${SHELL_URL}`);
} else {
  console.log('\n====================================================================');
  console.log(` 统一工作台已就绪：${SHELL_URL}`);
  console.log(' 全部服务（8789 / 8790 / 8791 / 8792 / 8793）已由当前命令行窗口托管：');
  console.log(' - 关闭网页标签页不会停止服务');
  console.log(' - 关闭此命令行窗口（或按 Ctrl+C）将优雅停止全部托管服务（含看门狗防孤儿）');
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
