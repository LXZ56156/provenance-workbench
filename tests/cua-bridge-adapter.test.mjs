import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  BridgeFileChooser, BridgeLocator, BridgeTab, CodexBridgeCua, stageUploadFiles,
} from '../scripts/lib/cua-bridge-adapter.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function tempProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cua-bridge-test-'));
  const frame = path.join(root, 'frame.png');
  fs.writeFileSync(frame, PNG);
  return { root, frame, uploadBase: path.join(root, 'uploads') };
}

class FakeClient {
  constructor(handler) {
    this.handler = handler;
    this.calls = [];
  }
  async callTool(name, args, timeoutMs) {
    this.calls.push({ name, args, timeoutMs });
    return this.handler(name, args);
  }
}

test('stageUploadFiles copies into the upload base and is idempotent', () => {
  const { root, frame, uploadBase } = tempProject();
  const first = stageUploadFiles([frame], uploadBase, root);
  assert.equal(first.length, 1);
  assert.ok(first[0].startsWith(path.resolve(uploadBase) + path.sep));
  const expected = crypto.createHash('sha256').update(PNG).digest('hex') + '.png';
  assert.equal(path.basename(first[0]), expected);
  const second = stageUploadFiles([frame], uploadBase, root);
  assert.deepEqual(second, first);
});

test('stageUploadFiles rejects files outside the project root', () => {
  const { root, uploadBase } = tempProject();
  const outside = path.join(os.tmpdir(), `outside-${Date.now()}.png`);
  fs.writeFileSync(outside, PNG);
  assert.throws(() => stageUploadFiles([outside], uploadBase, root), /outside the project root/);
});

test('stageUploadFiles rejects non-image content', () => {
  const { root, uploadBase } = tempProject();
  const bad = path.join(root, 'bad.png');
  fs.writeFileSync(bad, 'not an image');
  assert.throws(() => stageUploadFiles([bad], uploadBase, root), /not a supported image/);
});

test('locator evaluateAll serializes the function and parses JSON', async () => {
  const client = new FakeClient(() => ({ result: { type: 'string', value: JSON.stringify(['a', 'b']) } }));
  const cua = new CodexBridgeCua({ client, root: process.cwd(), uploadBase: path.join(os.tmpdir(), 'unused-uploads') });
  const tab = new BridgeTab(cua, '123');
  const locator = new BridgeLocator(tab, { selector: '#search a' });
  const result = await locator.evaluateAll(elements => elements.length);
  assert.deepEqual(result, ['a', 'b']);
  const expression = client.calls[0].args.expression;
  assert.match(expression, /document\.querySelectorAll\("#search a"\)/);
});

test('getByRole builds an accessible-name expression', async () => {
  const client = new FakeClient(() => ({ result: { type: 'string', value: '[]' } }));
  const cua = new CodexBridgeCua({ client, root: process.cwd(), uploadBase: path.join(os.tmpdir(), 'unused-uploads') });
  const tab = new BridgeTab(cua, '123');
  await tab.playwright.getByRole('button', { name: 'upload a file', exact: true }).evaluateAll(elements => elements.length);
  const expression = client.calls[0].args.expression;
  assert.match(expression, /const roles = \{/);
  assert.match(expression, /upload a file/);
  assert.match(expression, /exact = true/);
});

test('file chooser stages files and calls codex_file_input', async () => {
  const { root, frame, uploadBase } = tempProject();
  const calls = [];
  const client = new FakeClient((name, args) => {
    calls.push({ name, args });
    if (name === 'codex_file_input') return 'Uploaded 1 file(s) to input';
    if (name === 'codex_evaluate') return { result: { value: 'input[data-cua-upload-target="x"]' } };
    return '';
  });
  const cua = new CodexBridgeCua({ client, root, uploadBase });
  const tab = new BridgeTab(cua, '123');
  const chooser = new BridgeFileChooser(tab, { timeoutMs: 2000 });
  const result = await chooser.setFiles([frame]);
  assert.equal(result.uploaded, true);
  const upload = calls.find(call => call.name === 'codex_file_input');
  assert.ok(upload, 'codex_file_input was called');
  assert.match(upload.args.selector, /data-cua-upload-target/);
  assert.ok(upload.args.files[0].startsWith(path.resolve(uploadBase) + path.sep));
});

test('file chooser falls back to DataTransfer when codex_file_input is blocked by extension CDP', async () => {
  const { root, frame, uploadBase } = tempProject();
  const calls = [];
  const client = new FakeClient((name, args) => {
    calls.push({ name, args });
    if (name === 'codex_file_input') {
      const err = new Error('rpc error in executeCdp: json-rpc error 1: {"code":-32000,"message":"Not allowed"}');
      err.code = 'BRIDGE_TOOL_ERROR';
      throw err;
    }
    if (name === 'codex_evaluate') {
      if (typeof args.expression === 'string' && args.expression.includes('pick.setAttribute')) {
        return { result: { value: 'input[data-cua-upload-target="x"]' } };
      }
      return { result: { value: 'true' } };
    }
    return '';
  });
  const cua = new CodexBridgeCua({ client, root, uploadBase });
  const tab = new BridgeTab(cua, '123');
  const chooser = new BridgeFileChooser(tab, { timeoutMs: 2000 });
  const result = await chooser.setFiles([frame]);
  assert.equal(result.uploaded, true);
  const upload = calls.find(call => call.name === 'codex_file_input');
  assert.ok(upload, 'codex_file_input was attempted first');
  const evaluate = calls.find(call => call.name === 'codex_evaluate' && call.args.expression.includes('DataTransfer'));
  assert.ok(evaluate, 'DataTransfer fallback was executed');
});

test('createBrowserTab parses the bridge string and navigates', async () => {
  const calls = [];
  const client = new FakeClient((name, args) => {
    calls.push({ name, args });
    if (name === 'codex_create_tab') return 'Created tab: 1549906022';
    if (name === 'codex_nav_and_wait') return 'Navigated';
    return '';
  });
  const cua = new CodexBridgeCua({ client, root: process.cwd(), uploadBase: path.join(os.tmpdir(), 'unused-uploads') });
  const tab = await cua.createBrowserTab('codex-edge', 'https://lens.google.com');
  assert.equal(tab.id, '1549906022');
  const nav = calls.find(call => call.name === 'codex_nav_and_wait');
  assert.equal(nav.args.tab_id, '1549906022');
  assert.equal(nav.args.url, 'https://lens.google.com');
});

test('listBrowsers returns one Edge extension', async () => {
  const client = new FakeClient(() => ({ family: 'edge', type: 'extension', name: 'Edge', version: '1.0' }));
  const cua = new CodexBridgeCua({ client, root: process.cwd(), uploadBase: path.join(os.tmpdir(), 'unused-uploads') });
  const browsers = await cua.listBrowsers();
  assert.equal(browsers.length, 1);
  assert.equal(browsers[0].family, 'edge');
  assert.equal(browsers[0].type, 'extension');
});
