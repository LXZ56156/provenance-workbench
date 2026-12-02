import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createMikeWorkbenchServer, mikeWorkbenchAddress } from '../scripts/lib/mike-workbench.mjs';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

const ROOT = process.cwd();
const resultsFile = path.join(ROOT, 'runs/twitter-match-current/results.json');
const origLabelsDir = path.join(ROOT, 'data/twitter-match/labels');
const tempLabelsDir = path.join(ROOT, 'runs/.edge-e2e-labels-verify');
const edgeBin = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

test('real Edge browser e2e: segment navigation, compilation target alignment, and TW-0010 fix', async (t) => {
  if (!fs.existsSync(edgeBin)) {
    t.skip('Microsoft Edge not found on this system');
    return;
  }

  fs.rmSync(tempLabelsDir, { recursive: true, force: true });
  fs.cpSync(origLabelsDir, tempLabelsDir, { recursive: true });

  const server = await createMikeWorkbenchServer({
    root: ROOT,
    resultsFile,
    labelsDir: path.relative(ROOT, tempLabelsDir),
    pageTitle: 'Edge 真实验证工作台',
    port: 0,
    host: '127.0.0.1',
    enableRunControls: true
  });
  const base = mikeWorkbenchAddress(server);
  const cdpPort = await getFreePort();

  const userDataDir = path.join(ROOT, 'runs/.edge-e2e-verify-profile');
  fs.mkdirSync(userDataDir, { recursive: true });

  const edgeProcess = spawn(edgeBin, [
    '--headless=new',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    '--window-size=1600,1200',
    base
  ], { stdio: 'ignore' });

  let ws = null;
  try {
    let target = null;
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 400));
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json`);
        const list = await res.json();
        target = list.find(item => item.type === 'page' && item.url.startsWith(base));
        if (target?.webSocketDebuggerUrl) break;
      } catch {}
    }

    assert.ok(target?.webSocketDebuggerUrl, '未能连接到 Edge CDP 调试接口');

    const { WebSocket } = globalThis;
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });

    let msgId = 1;
    const pending = new Map();
    ws.onmessage = event => {
      const data = JSON.parse(event.data);
      if (data.id && pending.has(data.id)) {
        pending.get(data.id)(data);
        pending.delete(data.id);
      }
    };

    function cdp(method, params = {}) {
      const id = msgId++;
      return new Promise(resolve => {
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });
    }

    await cdp('Runtime.enable');
    await cdp('Page.enable');

    async function evaluate(expression) {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (res.result?.exceptionDetails) {
        throw new Error(`Edge JS Exception: ${res.result.exceptionDetails.text} (${JSON.stringify(res.result.exceptionDetails.exception)})`);
      }
      return res.result?.result?.value;
    }

    for (let i = 0; i < 40; i++) {
      const ready = await evaluate('Boolean(window.getWorkbench()?.data?.tasks?.length)');
      if (ready) break;
      await new Promise(r => setTimeout(r, 250));
    }

    // ==========================================
    // 验证 1：TW-0007 合集任务与分段帧精准对齐
    // ==========================================
    console.log('1. 验证 TW-0007 合集任务');
    await evaluate('show("TW-0007")');
    await new Promise(r => setTimeout(r, 600));

    const tw7Initial = await evaluate(`({
      focusedSegment: window.getWorkbench().focusedSegment,
      title: document.querySelector('#topCompare h3')?.textContent,
      targetFramesCount: document.querySelectorAll('#targetGridHost img[data-role="target-set"]').length,
      pillsCount: document.querySelectorAll('.seg-pill').length,
      hasNavButtons: Boolean(document.querySelector('.seg-nav-btn[data-seg-nav="1"]')),
      topImages: Array.from(document.querySelectorAll('#topCompare img[alt="target frame"], #topCompare img[alt="selected candidate"]')).map(img => img.src)
    })`);

    console.log('   TW-0007 初始分段:', tw7Initial.focusedSegment);
    console.log('   顶部大图标题:', tw7Initial.title);
    console.log('   分段胶囊数:', tw7Initial.pillsCount);
    console.log('   当前分段专属抽帧数:', tw7Initial.targetFramesCount);
    console.log('   比对大图数:', tw7Initial.topImages.length);

    const resultsJsonForTw7 = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
    const tw7Row = (resultsJsonForTw7.tasks || []).find(item => item.task_id === 'TW-0007');
    const tw7Seg4 = (tw7Row?.segments || []).find(seg => Math.round(Number(seg?.start_seconds ?? seg?.time_seconds ?? -1)) === 4);
    const expectedTw7Seg4Frames = Array.isArray(tw7Seg4?.frames) ? tw7Seg4.frames.length : 0;

    assert.equal(tw7Initial.focusedSegment, '4', 'TW-0007 初始应选中第一分段 4s');
    assert.ok(tw7Initial.title.includes('4s 分段'), '大图标题应明确提示【4s 分段】');
    assert.ok(tw7Initial.title.includes('Lola and Isabel'), '大图标题应包含 4s 段候选 Lola and Isabel');
    assert.ok(expectedTw7Seg4Frames >= 2, `TW-0007 4s 段应至少有 2 张专属抽帧，实际: ${expectedTw7Seg4Frames}`);
    assert.equal(tw7Initial.targetFramesCount, expectedTw7Seg4Frames, `4s 段专属抽帧应与 results.json 一致（${expectedTw7Seg4Frames} 张）`);
    assert.equal(tw7Initial.topImages.length, 2, '首屏应展示左目标帧与右候选图 2 张大图');

    // 真实点击 12s 胶囊
    console.log('   真实点击 12s 分段胶囊...');
    await evaluate(`document.querySelector('.seg-pill[data-seg-key="12"]')?.click()`);
    await new Promise(r => setTimeout(r, 600));

    const tw7Seg12 = await evaluate(`({
      focusedSegment: window.getWorkbench().focusedSegment,
      title: document.querySelector('#topCompare h3')?.textContent,
      targetFramesCount: document.querySelectorAll('#targetGridHost img[data-role="target-set"]').length,
      pill12Active: document.querySelector('.seg-pill[data-seg-key="12"]')?.classList.contains('active'),
      leftFrameSrc: document.querySelector('#topCompare img[alt="target frame"]')?.src,
      rightCandSrc: document.querySelector('#topCompare img[alt="selected candidate"]')?.src
    })`);

    console.log('   切换后选中分段:', tw7Seg12.focusedSegment);
    console.log('   切换后大图标题:', tw7Seg12.title);
    console.log('   12s 胶囊高亮:', tw7Seg12.pill12Active);
    console.log('   12s 分段专属抽帧数:', tw7Seg12.targetFramesCount);

    const tw7Seg12Row = (tw7Row?.segments || []).find(seg => Math.round(Number(seg?.start_seconds ?? seg?.time_seconds ?? -1)) === 12);
    const tw7Seg12Names = (tw7Seg12Row?.frames || []).map(f => path.basename(String(f)));
    assert.equal(tw7Seg12.focusedSegment, '12', '点击胶囊后应切换到 12s 段');
    assert.ok(tw7Seg12.pill12Active, '12s 胶囊应处于 active 高亮');
    assert.ok(tw7Seg12.title.includes('12s 分段'), '大图标题应同步更新为【12s 分段】');
    assert.ok(tw7Seg12.title.includes('Rissa and Anissa'), '大图标题应包含 12s 段候选 Rissa and Anissa');
    assert.ok(tw7Seg12Names.some(name => decodeURIComponent(tw7Seg12.leftFrameSrc || '').includes(name)), `左侧目标帧应精准对齐为 12s 抽帧 (${tw7Seg12Names.join(', ')})，实际: ${tw7Seg12.leftFrameSrc}`);
    assert.ok(Boolean(tw7Seg12.rightCandSrc), '右侧候选大图应正常显示，不可为空');

    // 点击下方缩略图切帧，验证右侧候选绝不丢失
    console.log('   点击目标帧缩略图，验证右侧候选不丢失...');
    await evaluate(`document.querySelector('#detail img[data-role="target-set"]')?.click()`);
    await new Promise(r => setTimeout(r, 400));
    const candStillThere = await evaluate(`Boolean(document.querySelector('#topCompare img[alt="selected candidate"]'))`);
    assert.ok(candStillThere, '切帧后右侧候选图绝不能变为空白/黑框！');

    // 点击 ▶ 下一段按钮
    console.log('   点击分段导航 ▶ 按钮...');
    await evaluate(`document.querySelector('.seg-nav-btn[data-seg-nav="1"]')?.click()`);
    await new Promise(r => setTimeout(r, 600));

    const segAfterNext = await evaluate(`window.getWorkbench().focusedSegment`);
    console.log('   点击 ▶ 后激活段:', segAfterNext);
    assert.equal(segAfterNext, '20', '点击 ▶ 按钮应顺畅切换至 20s 段');

    // ==========================================
    // 验证 2：TW-0010 图像渲染与 undefined 消除
    // ==========================================
    console.log('\n2. 验证 TW-0010 图像渲染与无 undefined');
    await evaluate('show("TW-0010")');
    await new Promise(r => setTimeout(r, 600));

    const tw10State = await evaluate(`({
      hasUndefinedInList: document.getElementById('list')?.textContent?.includes('undefined'),
      hasUndefinedInDetail: document.getElementById('detail')?.textContent?.includes('undefined'),
      topImagesCount: document.querySelectorAll('#topCompare img').length,
      targetGridCount: document.querySelectorAll('#targetGridHost img[data-role="target-set"]').length,
      decisionText: document.querySelector('.decision-card')?.textContent
    })`);

    console.log('   左侧列表是否包含 undefined:', tw10State.hasUndefinedInList);
    console.log('   右侧详情是否包含 undefined:', tw10State.hasUndefinedInDetail);
    console.log('   目标帧大图数:', tw10State.topImagesCount);
    console.log('   下方全部目标帧网格数:', tw10State.targetGridCount);

    const resultsJson = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
    const tw10Row = (resultsJson.tasks || []).find(item => item.task_id === 'TW-0010');
    const expectedTw10Frames = Array.isArray(tw10Row?.frames) ? tw10Row.frames.length : 0;
    assert.ok(expectedTw10Frames >= 3, `TW-0010 至少应有 3 张优选目标帧，实际: ${expectedTw10Frames}`);
    assert.equal(tw10State.hasUndefinedInList, false, '任务列表中绝不可出现 "你已标: undefined"！');
    assert.equal(tw10State.hasUndefinedInDetail, false, '任务详情中绝不可出现 "你已标: undefined"！');
    assert.ok(tw10State.topImagesCount >= 1, 'TW-0010 必须稳定渲染目标帧大图！');
    assert.equal(tw10State.targetGridCount, expectedTw10Frames, `TW-0010 下方应完整展示全部 ${expectedTw10Frames} 张目标帧！`);

    console.log('\n>>> 全部三项核心验证在真实 Microsoft Edge 浏览器中 100% 通过！✓');

  } finally {
    if (ws) ws.close();
    try { edgeProcess.kill(); } catch {}
    await new Promise(r => server.close(r));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tempLabelsDir, { recursive: true, force: true }); } catch {}
  }
});
