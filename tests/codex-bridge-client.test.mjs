import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CodexBridgeClient } from '../scripts/lib/codex-bridge-client.mjs';

const FAKE_BRIDGE = `
process.stderr.write('fake bridge started\\n');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: message.id,
      result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fake-bridge' } },
    }) + '\\n');
    return;
  }
  if (message.method === 'tools/call' && message.params?.name === 'codex_get_info') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: message.id,
      result: { content: [{ type: 'text', text: JSON.stringify({ family: 'edge', type: 'extension' }) }] },
    }) + '\\n');
  }
});
`;

function fakeBridge(root) {
  const file = path.join(root, 'fake-bridge.cjs');
  fs.writeFileSync(file, FAKE_BRIDGE);
  return file;
}

async function connectedClient(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-test-'));
  const client = new CodexBridgeClient({
    bin: fakeBridge(root),
    uploadBase: path.join(root, 'uploads'),
    startupTimeoutMs: 5000,
    requestTimeoutMs: 5000,
  });
  await client.init();
  t.after(() => client.close());
  return client;
}

test('stdin EOF rejects pending calls instead of crashing the process', async t => {
  const client = await connectedClient(t);
  const pending = client.callTool('codex_slow_tool', {});
  const eof = new Error('write EOF');
  eof.code = 'EOF';
  eof.errno = -4095;
  // 复现 2026-11-13 TW-0208 图搜崩溃：桥进程消失后 pipe 写入失败。
  client.child.stdin.destroy(eof);
  await assert.rejects(pending, error => error.code === 'BRIDGE_CLOSED');
  await assert.rejects(client.callTool('codex_other_tool', {}),
    error => error.code === 'BRIDGE_CLOSED' || error.code === 'BRIDGE_EXITED');
});

test('bridge stderr and exit status are written to logFile', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-test-'));
  const logFile = path.join(root, 'bridge.log');
  const client = new CodexBridgeClient({
    bin: fakeBridge(root),
    uploadBase: path.join(root, 'uploads'),
    startupTimeoutMs: 5000,
    requestTimeoutMs: 5000,
    logFile,
  });
  await client.init();
  if (client.child.exitCode === null) {
    const exited = new Promise(resolve => client.child.once('exit', resolve));
    client.child.kill();
    await exited;
  }
  t.after(() => client.close());
  const text = fs.readFileSync(logFile, 'utf8');
  assert.match(text, /spawn fake-bridge\.cjs profile=full/);
  assert.match(text, /stderr fake bridge started/);
  assert.match(text, /exit code=/);
  assert.ok(client.exitInfo && (Number.isInteger(client.exitInfo.code) || client.exitInfo.signal));
});

test('calls after bridge exit fail fast with a retryable code', async t => {
  const client = await connectedClient(t);
  if (client.child.exitCode === null) {
    const exited = new Promise(resolve => client.child.once('exit', resolve));
    client.child.kill();
    await exited;
  }
  await assert.rejects(client.callTool('codex_list_tabs', {}),
    error => error.code === 'BRIDGE_CLOSED' || error.code === 'BRIDGE_EXITED');
});
