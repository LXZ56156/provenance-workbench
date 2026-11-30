import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createMikeWorkbenchServer, mikeWorkbenchAddress } from '../scripts/lib/mike-workbench.mjs';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mike-workbench-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(root) {
  fs.mkdirSync(path.join(root, 'frames'), { recursive: true });
  fs.mkdirSync(path.join(root, 'gallery'), { recursive: true });
  fs.mkdirSync(path.join(root, 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(root, 'frames/f.png'), 'frame');
  fs.writeFileSync(path.join(root, 'gallery/g.jpg'), 'gallery');
  fs.writeFileSync(path.join(root, 'evidence/cell.jpg'), 'cell');
  const results = { schema_version: 1, tasks: [{
    task_id: 'TW-9100', frame_count: 1, mike_hint: true, actor_hints: ['Mike Adriano'],
    strong_local: true, frames: ['frames/f.png'],
    candidates: [{ scene_id: 'evilangel:test', title: 'Test Scene', url: 'https://example.com/scene',
      cast_kind: 'actor_field', strong_eligible: true, reason: 'strong_sprite_local_and_confirmed_cast',
      previews: ['gallery/g.jpg'], sprite: { sift_inliers: 30, sift_good: 60, sift_frames_hit_15: 3,
        evidence_paths: ['evidence/cell.jpg'] }, signals: { best: { inliers: 30, good: 60 } } }],
    best: null,
  }, {
    task_id: 'TW-9101', frame_count: 1, mike_hint: true, actor_hints: ['Mike Adriano'],
    strong_local: false, compilation: true, frames: ['frames/f.png'],
    candidates: [{ scene_id: 'evilangel:test', title: 'Test Scene', cast_kind: 'actor_field',
      previews: ['gallery/g.jpg'], signals: { best: { inliers: 25, good: 50 } } }],
    best: null,
    segments: [{ start_seconds: 10, end_seconds: 20, performers: ['Test Performer'],
      studios: ['evilangel'], frames: ['frames/f.png'], match: {
        scene_id: 'evilangel:test', title: 'Test Scene', previews: ['gallery/g.jpg'],
        auto_scene_id: 'evilangel:test', auto_scene_match: true, auto_score: 0.5,
        auto_margin: 0.3, visual_audit: 'correct', visual_confirmed_by_claude: true,
      } }, { start_seconds: 20, end_seconds: 30, performers: ['Test Performer'],
      studios: ['evilangel'], frames: ['frames/f.png'], match: {
        scene_id: 'evilangel:test', title: 'Test Scene', previews: ['gallery/g.jpg'],
        auto_scene_id: 'evilangel:test', auto_scene_match: false, auto_score: 0.3,
        auto_margin: 0.01, visual_audit: 'correct', visual_confirmed_by_claude: true,
      } }],
  }]};
  results.tasks[0].best = results.tasks[0].candidates[0];
  results.tasks[1].best = results.tasks[1].candidates[0];
  const file = path.join(root, 'results.json');
  fs.writeFileSync(file, JSON.stringify(results));
  return file;
}

test('Mike workbench labels locally and never writes an archive approval', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = mikeWorkbenchAddress(server);
  const page = await (await fetch(`${base}/`)).text();
  assert.match(page, /Mike 强匹配/);
  const results = await (await fetch(`${base}/api/results`)).json();
  assert.equal(results.tasks.length, 2);
  const labelled = await fetch(`${base}/api/label`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', label: 'correct', scene_id: 'evilangel:test', notes: 'local check' }) });
  assert.equal(labelled.status, 200);
  const file = path.join(root, 'data/mike/labels/TW-9100.json');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(value.label, 'correct');
  assert.equal(value.cloud_writes, 0);
  assert.equal(value.archive_approval_written, false);
  assert.equal(fs.existsSync(path.join(root, 'research/items/TW-9100/archive-approval.json')), false);
});

test('a wrong label removes the rejected candidate from results immediately', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`${mikeWorkbenchAddress(server)}/api/label`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', label: 'wrong', scene_id: 'evilangel:test' }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.scene_id, 'evilangel:test');
  assert.equal(body.results_updated, true);
  const after = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  const task = after.tasks.find(item => item.task_id === 'TW-9100');
  assert.equal(task.candidates.length, 0);
  assert.equal(task.best, null);
  assert.equal(task.stage, 'blocked_no_candidates');
  assert.equal(task.feedback_excluded, 1);
  // 被否决的候选必须完整保留，撤销后能原样回来（含预览图与算法分数）。
  assert.equal(task.rejected_candidates.length, 1);
  assert.equal(task.rejected_candidates[0].scene_id, 'evilangel:test');
  assert.deepEqual(task.rejected_candidates[0].previews, ['gallery/g.jpg']);
  assert.equal(task.rejected_candidates[0].sprite.sift_inliers, 30);
  // 场景：重跑覆盖 results（rejected_candidates 被重写掉）后，仍能从独立持久化记录里找回。
  const overwritten = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  delete overwritten.tasks.find(item => item.task_id === 'TW-9100').rejected_candidates;
  fs.writeFileSync(resultsFile, JSON.stringify(overwritten));
  const listed = await (await fetch(`${mikeWorkbenchAddress(server)}/api/results`)).json();
  const listedTask = listed.tasks.find(item => item.task_id === 'TW-9100');
  assert.equal(listedTask.rejected_candidates.length, 1);
  assert.deepEqual(listedTask.rejected_candidates[0].previews, ['gallery/g.jpg']);
  const restored = await fetch(`${mikeWorkbenchAddress(server)}/api/restore-candidate`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', scene_id: 'evilangel:test' }),
  }).then(item => item.json());
  assert.equal(restored.ok, true);
  const restoredTask = JSON.parse(fs.readFileSync(resultsFile, 'utf8'))
    .tasks.find(item => item.task_id === 'TW-9100');
  assert.equal(restoredTask.candidates.length, 1);
  assert.equal(restoredTask.candidates[0].scene_id, 'evilangel:test');
  assert.deepEqual(restoredTask.candidates[0].previews, ['gallery/g.jpg']);
  assert.equal(restoredTask.rejected_candidates.length, 0);
  assert.equal(restoredTask.stage, 'needs_review');
  const persisted = JSON.parse(fs.readFileSync(path.join(root, 'data/twitter-match/rejected-candidates/TW-9100.json'), 'utf8'));
  assert.equal(persisted.candidates.length, 0);
});

test('ignore is local, reversible, and excluded from the default queue', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = mikeWorkbenchAddress(server);
  const ignored = await fetch(`${base}/api/ignore`, { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', ignored: true }) }).then(response => response.json());
  assert.equal(ignored.ok, true);
  assert.equal(ignored.ignored, true);
  const file = path.join(root, 'data/twitter-match/ignore/TW-9100.json');
  assert.equal(fs.existsSync(file), true);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).cloud_writes, 0);
  const listed = await (await fetch(`${base}/api/results`)).json();
  assert.equal(listed.tasks.find(task => task.task_id === 'TW-9100').ignored, true);
  const restored = await fetch(`${base}/api/ignore`, { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', ignored: false }) }).then(response => response.json());
  assert.equal(restored.ignored, false);
  assert.equal(fs.existsSync(file), false);
});

test('Mike workbench detail renders without a client-side exception', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await (await fetch(`${mikeWorkbenchAddress(server)}/`)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {} });
    return elements.get(id);
  };
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async () => ({ json: async () => results }),
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    encodeURIComponent, setTimeout, console,
  };
  let rejection = null;
  const onRejection = error => { rejection = error; };
  process.once('unhandledRejection', onRejection);
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  await new Promise(resolve => setTimeout(resolve, 150));
  process.removeListener('unhandledRejection', onRejection);
  assert.equal(rejection, null);
  assert.match(element('detail').innerHTML, /TW-9100/);
  assert.match(element('summary').textContent, /2 个任务/);
});

test('Mike workbench safely normalizes object-dict compilation segments without client exception', async t => {
  const root = temporary(t);
  const resultsFile = path.join(root, 'results.json');
  const dictResults = {
    schema_version: 1,
    tasks: [{
      task_id: 'TW-0007',
      stage: 'needs_review',
      user_locked: true,
      compilation: true,
      frames: [],
      frame_count: 0,
      candidates: [],
      best: null,
      segments: {
        '4': { scene_id: 'analonly:seg1', title: 'Seg One', studio: 'analonly' },
        '12': { scene_id: 'allanal:seg2', title: 'Seg Two', studio: 'allanal' },
      },
    }],
  };
  fs.writeFileSync(resultsFile, JSON.stringify(dictResults));
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const addr = mikeWorkbenchAddress(server);
  const apiPayload = await (await fetch(`${addr}/api/results`)).json();
  assert.equal(Array.isArray(apiPayload.tasks[0].segments), true);
  assert.equal(apiPayload.tasks[0].segments.length, 2);
  const page = await (await fetch(`${addr}/`)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {} });
    return elements.get(id);
  };
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async () => ({ json: async () => ({ tasks: [{ ...dictResults.tasks[0] }] }) }),
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    encodeURIComponent, setTimeout, console,
  };
  let rejection = null;
  const onRejection = error => { rejection = error; };
  process.once('unhandledRejection', onRejection);
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  await new Promise(resolve => setTimeout(resolve, 150));
  process.removeListener('unhandledRejection', onRejection);
  assert.equal(rejection, null);
  assert.match(element('list').innerHTML, /TW-0007/);
  assert.match(element('detail').innerHTML, /Seg One/);
});

test('stale segment verdicts do not count as reviewed after the candidate changes', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await (await fetch(`${mikeWorkbenchAddress(server)}/`)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {} });
    return elements.get(id);
  };
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async () => ({ json: async () => results }),
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    encodeURIComponent, setTimeout, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  const task = {
    compilation: true,
    segments: [
      { start_seconds: 10, match: { title: 'New Title' } },
      { start_seconds: 20, match: { title: 'Same Title' } },
    ],
    segmentLabels: {
      '10': { label: 'wrong', audit_title: 'Old Title' },
      '20': { label: 'correct', audit_title: 'Same Title' },
    },
    userSegments: { '10': 'wrong', '20': 'correct' },
  };
  assert.equal(sandbox.segmentLabelCurrent(task, task.segments[0]), false);
  assert.equal(sandbox.segmentLabelCurrent(task, task.segments[1]), true);
  assert.equal(sandbox.segmentDone(task), 1);
  assert.equal(sandbox.taskReviewed(task), false);
  const feedback = { excluded_titles: ['atm 3 way with gia and sera'],
    excluded_urls: ['https://pervcity.com/trailers/x'], excluded_scene_ids: ['scene-1'] };
  assert.equal(sandbox.leadExcluded({ url: 'https://tour.allanal.com/scenes/atm-3-way-with-gia-and-sera' }, feedback), true);
  assert.equal(sandbox.leadExcluded({ url: 'https://pervcity.com/trailers/x' }, feedback), true);
  assert.equal(sandbox.leadExcluded({ scene_id: 'scene-1' }, feedback), true);
  assert.equal(sandbox.leadExcluded({ url: 'https://tour.allanal.com/scenes/other', title: 'Other' }, feedback), false);
  assert.match(script, /task\.segmentLabels=saved\?\.segments\|\|\{\}/);
});

test('marking under 只看未标 then J goes to the next visible task, not the first', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await (await fetch(`${mikeWorkbenchAddress(server)}/`)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {} });
    return elements.get(id);
  };
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async () => ({ json: async () => ({ tasks: [] }) }),
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    encodeURIComponent, setTimeout, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  const visited = [];
  sandbox.__visited = visited;
  vm.runInContext(`
    data = { tasks: [{ task_id: 'A' }, { task_id: 'B' }, { task_id: 'C' }, { task_id: 'D' }] };
    current = data.tasks[1];
    current.userLabel = 'correct';
    filteredTasks = data.tasks.filter(task => !taskReviewed(task));
    show = async id => { __visited.push(id); };
    nextTask(1);
  `, sandbox);
  assert.deepEqual(visited, ['C']);
});

test('switching tasks scrolls the big compare pair into view', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await (await fetch(`${mikeWorkbenchAddress(server)}/`)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  const scrolled = [];
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {},
      getBoundingClientRect: () => ({ top: 2000, bottom: 2400, height: 400, left: 0, right: 0, width: 800 }),
      scrollIntoView: () => scrolled.push(id) });
    return elements.get(id);
  };
  const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async () => ({ json: async () => results }),
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {}, innerHeight: 900 },
    encodeURIComponent, setTimeout, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  await new Promise(resolve => setTimeout(resolve, 150));
  scrolled.length = 0;
  await vm.runInContext("show('TW-9101')", sandbox);
  assert.ok(scrolled.includes('topCompare'));
});

test('big compare viewer navigates frames and candidates without closing', async t => {
  const root = temporary(t);
  const results = { schema_version: 1, tasks: [{
    task_id: 'TW-9200', frame_count: 2, mike_hint: true, actor_hints: ['Mike Adriano'],
    frames: ['frames/f1.png', 'frames/f2.png'],
    candidates: [
      { scene_id: 'studio:one', title: 'Scene One', url: 'https://example.com/one',
        previews: ['gallery/g1.jpg', 'gallery/g2.jpg'] },
      { scene_id: 'studio:two', title: 'Scene Two', url: 'https://example.com/two',
        previews: ['gallery/g1.jpg'] },
    ],
    best: null,
  }]};
  results.tasks[0].best = results.tasks[0].candidates[0];
  const resultsFile = path.join(root, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify(results));
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await (await fetch(`${mikeWorkbenchAddress(server)}/`)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {} });
    return elements.get(id);
  };
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async () => ({ json: async () => results }),
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    encodeURIComponent, setTimeout, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  await new Promise(resolve => setTimeout(resolve, 150));
  await vm.runInContext("show('TW-9200')", sandbox);
  vm.runInContext('openCompareViewer()', sandbox);
  const body = element('lbBody');
  assert.equal(element('lightbox').hidden, false);
  assert.match(body.innerHTML, /lb-strip/);
  assert.match(body.innerHTML, /data-lb-frame="0"/);
  assert.match(body.innerHTML, /data-lb-preview="1"/);
  assert.match(element('lbCaption').textContent, /候选 1\/2/);
  assert.match(element('lbCaption').textContent, /Scene One/);
  const press = key => sandbox.handleKey({ key, preventDefault() {}, target: { tagName: 'DIV' },
    ctrlKey: false, metaKey: false, altKey: false });
  press('ArrowRight');
  assert.equal(vm.runInContext('frameIndex', sandbox), 1);
  assert.match(body.innerHTML, /目标帧 2\/2/);
  press(']');
  assert.equal(vm.runInContext('selectedScene', sandbox), 'studio:two');
  assert.match(element('lbCaption').textContent, /候选 2\/2/);
  assert.match(element('lbCaption').textContent, /Scene Two/);
  sandbox.closeLightbox();
  assert.equal(element('lightbox').hidden, true);
  assert.equal(vm.runInContext('selectedScene', sandbox), 'studio:two');
});

test('compilation tasks land on the big compare pair and segment focus refreshes views', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await (await fetch(`${mikeWorkbenchAddress(server)}/`)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  const scrolled = [];
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {},
      getBoundingClientRect: () => ({ top: 2000, bottom: 2400, height: 400, left: 0, right: 0, width: 800 }),
      scrollIntoView: () => scrolled.push(id) });
    return elements.get(id);
  };
  const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async () => ({ json: async () => results }),
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {}, innerHeight: 900 },
    encodeURIComponent, setTimeout, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  await new Promise(resolve => setTimeout(resolve, 150));
  scrolled.length = 0;
  await vm.runInContext("show('TW-9101')", sandbox);
  assert.equal(scrolled.at(-1), 'topCompare');
  scrolled.length = 0;
  sandbox.focusSegment('20');
  assert.equal(vm.runInContext('focusedSegment', sandbox), '20');
  assert.match(element('topCompare').innerHTML, /20s 分段/);
  assert.match(element('segTableHost').innerHTML, /data-segment="20"/);
  assert.ok(scrolled.includes('topCompare'));
  assert.doesNotMatch(script, /postSegmentLabel\(/);
});

test('segment table compare images open the viewer for that segment', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await (await fetch(`${mikeWorkbenchAddress(server)}/`)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {} });
    return elements.get(id);
  };
  const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async () => ({ json: async () => results }),
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    encodeURIComponent, setTimeout, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  await new Promise(resolve => setTimeout(resolve, 150));
  await vm.runInContext("show('TW-9101')", sandbox);
  const row = { dataset: { segment: '20' } };
  const image = { dataset: { src: 'frames/f.png', caption: '候选', compareSrc: 'frames/f.png' } };
  image.closest = selector => selector === 'img.zoomable'
    ? image : (selector === 'tr[data-segment]' ? row : null);
  sandbox.handleDetailClick({ target: { closest: selector => selector === 'img.zoomable'
    ? image : (selector === 'tr[data-segment]' ? row : null) } });
  assert.equal(element('lightbox').hidden, false);
  assert.match(element('lbCaption').textContent, /分段 2\/2/);
  assert.match(element('lbCaption').textContent, /20s/);
  assert.equal(vm.runInContext('focusedSegment', sandbox), '20');
});

test('notes-only save preserves the existing label and reloads the notes', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = mikeWorkbenchAddress(server);
  await fetch(`${base}/api/label`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', label: 'correct', scene_id: 'evilangel:test', notes: 'first' }) });
  const saved = await (await fetch(`${base}/api/label`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', label: 'notes', notes: 'second' }) })).json();
  assert.equal(saved.label, 'correct');
  assert.equal(saved.pending_label, false);
  const loaded = await (await fetch(`${base}/api/label?task_id=TW-9100`)).json();
  assert.equal(loaded.label, 'correct');
  assert.equal(loaded.notes, 'second');
  const all = await (await fetch(`${base}/api/labels`)).json();
  assert.equal(all.labels['TW-9100'].label, 'correct');
  assert.equal(all.labels['TW-9100'].notes, 'second');
  const draft = await (await fetch(`${base}/api/label`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9101', label: 'notes', notes: 'draft only' }) })).json();
  assert.equal(draft.label, 'unsure');
  assert.equal(draft.pending_label, true);
});

test('notes-only save keeps the candidate attached to the existing verdict', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  results.tasks[0].candidates.push({ scene_id: 'evilangel:other', title: 'Other Scene',
    previews: ['gallery/g.jpg'], signals: { best: { inliers: 1, good: 1 } } });
  fs.writeFileSync(resultsFile, JSON.stringify(results));
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = mikeWorkbenchAddress(server);
  await fetch(`${base}/api/label`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', label: 'correct', scene_id: 'evilangel:test', notes: 'first' }) });
  await fetch(`${base}/api/label`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', label: 'notes', scene_id: 'evilangel:other', notes: 'second' }) });
  const loaded = await (await fetch(`${base}/api/label?task_id=TW-9100`)).json();
  assert.equal(loaded.label, 'correct');
  assert.equal(loaded.scene_id, 'evilangel:test');
  assert.equal(loaded.candidate_title, 'Test Scene');
  assert.equal(loaded.notes, 'second');
});

test('Mike workbench saves and reloads per-segment verdicts', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = mikeWorkbenchAddress(server);
  const saved = await (await fetch(`${base}/api/segment-label`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9101', start_seconds: 10, label: 'wrong', notes: 'legs wrong' }) })).json();
  assert.equal(saved.ok, true);
  assert.equal(saved.label, 'wrong');
  const loaded = await (await fetch(`${base}/api/segment-labels?task_id=TW-9101`)).json();
  assert.equal(loaded.segments['10'].label, 'wrong');
  assert.equal(loaded.segments['10'].notes, 'legs wrong');
  assert.equal(loaded.segments['10'].scene_id, 'evilangel:test');
  assert.equal(loaded.segments['10'].segment_start_seconds, 10);
  const feedback = JSON.parse(fs.readFileSync(path.join(root, 'state/search-feedback/TW-9101.json'), 'utf8'));
  assert.equal(feedback.events.at(-1).segment_start_seconds, 10);
  assert.equal(feedback.events.at(-1).scene_id, 'evilangel:test');
  const all = await (await fetch(`${base}/api/labels`)).json();
  assert.equal(all.labels['TW-9101'].segments['10'].label, 'wrong');
  const notesOnly = await (await fetch(`${base}/api/segment-label`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9101', start_seconds: 10, label: 'notes', notes: 'updated note' }) })).json();
  assert.equal(notesOnly.label, 'wrong');
  assert.equal(notesOnly.pending_label, false);
  const pending = await (await fetch(`${base}/api/segment-label`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9101', start_seconds: 20, label: 'notes', notes: 'draft only' }) })).json();
  assert.equal(pending.label, 'unsure');
  assert.equal(pending.pending_label, true);
  const reloaded = await (await fetch(`${base}/api/segment-labels?task_id=TW-9101`)).json();
  assert.equal(reloaded.segments['10'].notes, 'updated note');
  assert.equal(reloaded.segments['20'].label, 'unsure');
  assert.equal(reloaded.segments['20'].pending_label, true);
  const missing = await fetch(`${base}/api/segment-label`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9101', start_seconds: 99, label: 'correct' }) });
  assert.equal(missing.status, 404);
  const invalid = await fetch(`${base}/api/segment-label`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9101', start_seconds: 10, label: 'archive' }) });
  assert.equal(invalid.status, 400);
});

test('Mike workbench page explains the review steps and has a save button', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await (await fetch(`${mikeWorkbenchAddress(server)}/`)).text();
  assert.match(page, /对比顺序/);
  assert.match(page, /保存备注/);
  assert.match(page, /分段复核/);
  assert.match(page, /自动匹配|auto_scene_match/);
  assert.match(page, /id="search"/);
  assert.match(page, /onlyUnreviewed/);
  assert.match(page, /lbbody|lbBody/i);
  assert.match(page, /快捷键/);
  assert.match(page, /data-compare-src/);
  assert.match(page, /下一段|focusedSegment/);
  assert.match(page, /<kbd>1<\/kbd>.*<kbd>2<\/kbd>.*<kbd>3<\/kbd>/);
  assert.doesNotMatch(page, /<button id="partial"/);
});

test('Mike workbench rejects traversal and invalid labels', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  fs.writeFileSync(path.join(root, 'secret.txt'), 'secret');
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = mikeWorkbenchAddress(server);
  assert.equal((await fetch(`${base}/api/image?path=${encodeURIComponent('../../secret.txt')}`)).status, 403);
  const invalid = await fetch(`${base}/api/label`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', label: 'archive' }) });
  assert.equal(invalid.status, 400);
});


test('restore-candidate endpoint resets wrong label and restores rejected candidate', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = mikeWorkbenchAddress(server);

  // 1. Label candidate as wrong
  const wrongRes = await fetch(`${base}/api/label`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', label: 'wrong', scene_id: 'evilangel:test' })
  });
  assert.equal(wrongRes.status, 200);

  // Verify label is wrong
  const labelBefore = await (await fetch(`${base}/api/label?task_id=TW-9100`)).json();
  assert.equal(labelBefore.label, 'wrong');

  // 2. Call restore-candidate
  const restoreRes = await (await fetch(`${base}/api/restore-candidate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', scene_id: 'evilangel:test' })
  })).json();
  assert.equal(restoreRes.ok, true);
  assert.equal(restoreRes.restored_scene_id, 'evilangel:test');

  // Verify label is reset to unreviewed and candidate restored
  const labelAfter = await (await fetch(`${base}/api/label?task_id=TW-9100`)).json();
  assert.equal(labelAfter.label, 'unreviewed');
});

test('Mike workbench renders V4 decoupled CV telemetry and 1v1 Pairwise VLM guardrail badges', async t => {
  const root = temporary(t);
  fs.mkdirSync(path.join(root, 'frames'), { recursive: true });
  fs.mkdirSync(path.join(root, 'gallery'), { recursive: true });
  fs.writeFileSync(path.join(root, 'frames/f.png'), 'frame');
  fs.writeFileSync(path.join(root, 'gallery/g.jpg'), 'gallery');
  const resultsFile = path.join(root, 'results.json');
  const payload = {
    schema_version: 1,
    tasks: [{
      task_id: 'TW-9400',
      stage: 'needs_review',
      frames: ['frames/f.png'],
      frame_count: 1,
      vlm: {
        source: 'vlm_judge',
        model: 'qwen3.6-35b-a3b-heretic',
        pairwise: true,
        verdict: 'UNCERTAIN',
        confidence: 0.91,
        guardrail_triggered: 'cv_studio_set_trap_veto',
        matched_scene_id: 'trueanal:v4',
        confirmed_anchors: ['前景纹身一致'],
        reason: '触发同布景护栏',
      },
      candidates: [{
        scene_id: 'trueanal:v4',
        title: 'V4 Decoupled Test',
        studio: 'trueanal',
        score: 8.88,
        qwen_rerank_score: 0.7663,
        face_similarity: 0.5806,
        fg_inliers: 6,
        bg_inliers: 263,
        ransac_inliers: 269,
        garment_outfit_sim: 0.7068,
        studio_set_trap_risk: true,
        previews: ['gallery/g.jpg'],
        vlm: {
          verdict: 'EXACT_MATCH',
          confidence: 0.91,
          guardrail_triggered: 'cv_studio_set_trap_veto',
          background_set_trap: '沙发一致',
        },
      }],
    }],
  };
  payload.tasks[0].best = payload.tasks[0].candidates[0];
  fs.writeFileSync(resultsFile, JSON.stringify(payload));
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const addr = mikeWorkbenchAddress(server);
  const page = await (await fetch(`${addr}/`)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {} });
    return elements.get(id);
  };
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async () => ({ json: async () => payload }),
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    encodeURIComponent, setTimeout, console,
  };
  let rejection = null;
  const onRejection = err => { rejection = err; };
  process.once('unhandledRejection', onRejection);
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  await new Promise(resolve => setTimeout(resolve, 150));
  process.removeListener('unhandledRejection', onRejection);
  assert.equal(rejection, null);
  const detailHtml = element('detail').innerHTML;
  assert.match(detailHtml, /1v1高精/);
  assert.match(detailHtml, /前景6 \/ 背景263/);
  assert.match(detailHtml, /0\.766/);
  assert.match(detailHtml, /0\.581/);
  assert.match(detailHtml, /0\.71/);
  assert.match(detailHtml, /同布景风险/);
  assert.match(detailHtml, /cv_studio_set_trap_veto/);
});

test('rejected candidates stay visible and restorable in the candidate list', async t => {
  const root = temporary(t);
  fs.mkdirSync(path.join(root, 'frames'), { recursive: true });
  fs.mkdirSync(path.join(root, 'gallery'), { recursive: true });
  const payload = { schema_version: 1, tasks: [{
    task_id: 'TW-9300', frame_count: 1, mike_hint: true, actor_hints: ['Mike Adriano'],
    frames: ['frames/f.png'],
    candidates: [{ scene_id: 'studio:kept', title: 'Kept Scene', previews: ['gallery/g.jpg'], url: 'https://example.com/kept' }],
    rejected_candidates: [{ scene_id: 'studio:rejected', title: 'Rejected Scene',
      previews: ['gallery/g.jpg'], url: 'https://example.com/rejected', score: 0.5 }],
    best: null,
  }]};
  payload.tasks[0].best = payload.tasks[0].candidates[0];
  const resultsFile = path.join(root, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify(payload));
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await (await fetch(`${mikeWorkbenchAddress(server)}/`)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {} });
    return elements.get(id);
  };
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async () => ({ json: async () => payload }),
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    encodeURIComponent, setTimeout, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  await new Promise(resolve => setTimeout(resolve, 150));
  await vm.runInContext("show('TW-9300')", sandbox);
  const detailHtml = element('detail').innerHTML;
  assert.match(detailHtml, /已否决候选/);
  assert.match(detailHtml, /data-scene="studio:rejected"/);
  assert.match(detailHtml, /restore-btn/);
  assert.match(detailHtml, /恢复/);
  assert.match(detailHtml, /Rejected Scene/);
});

test('run panel shows stage timeline, current stage, target task and elapsed time', async t => {
  const root = temporary(t);
  const resultsFile = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await (await fetch(`${mikeWorkbenchAddress(server)}/`)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {} });
    return elements.get(id);
  };
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async () => ({ json: async () => ({ tasks: [] }) }),
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    encodeURIComponent, setTimeout, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  vm.runInContext(`
    const ago = seconds => new Date(Date.now() - seconds * 1000).toISOString();
    runState = {
      status: 'running', run_id: 'test-run', started_at_utc: ago(125), target_tasks: ['TW-9300'],
      stages: {
        frames: { status: 'complete', started_at_utc: ago(120), finished_at_utc: ago(110), selected: 1, prepared: 1 },
        match: { status: 'complete', started_at_utc: ago(110), finished_at_utc: ago(60) },
        image_search: { status: 'running', started_at_utc: ago(60), tasks_selected: 2,
          tasks_complete: 0, frame_jobs_done: 3, frame_jobs_total: 8, active_frames: 1,
          adaptive_limit: 2, current_task: 'TW-9300' },
      },
    };
    renderRun();
  `, sandbox);
  const stagesHtml = element('runStages').innerHTML;
  assert.match(stagesHtml, /stage-card running/);
  assert.match(stagesHtml, /图搜/);
  assert.match(stagesHtml, /运行中/);
  assert.match(stagesHtml, /帧 3\/8/);
  const stateHtml = element('runState').innerHTML;
  assert.match(stateHtml, /runTotalBar/);
  assert.match(stateHtml, /当前：图搜/);
  assert.match(stateHtml, /目标 TW-9300/);
  assert.match(stateHtml, /用时/);
  assert.match(element('runStateQuick').textContent, /图搜/);
  assert.match(element('runStateQuick').textContent, /3\/8 帧/);
});

test('Mike workbench renders provenance filter/badges and 8791 deep link via drive-state', async t => {
  const { openDriveState, upsertCloudFile, upsertSceneCloud } = await import('../scripts/lib/drive-state.mjs');
  const root = temporary(t);
  fs.mkdirSync(path.join(root, 'frames'), { recursive: true });
  fs.mkdirSync(path.join(root, 'gallery'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'frames/f.png'), 'frame');
  fs.writeFileSync(path.join(root, 'gallery/g.jpg'), 'gallery');

  const dsDb = openDriveState(path.join(root, 'data/drive-state.sqlite'));
  upsertCloudFile(dsDb, {
    file_id: 'complete-1', parent_id: 'act-1', name: 'Actress Complete.mp4',
    path: '/My Pack/Actress/Jane Doe/Actress Complete.mp4', kind: 'file', size: 1000,
  });
  upsertSceneCloud(dsDb, {
    scene_id: 'trueanal:has-cloud',
    file_id: 'complete-1',
    tier: '1080p',
    score: 1.0,
    source: 'test',
  });
  dsDb.close();

  const payload = {
    schema_version: 1,
    tasks: [
      {
        task_id: 'TW-PROV-1', stage: 'needs_review', frames: ['frames/f.png'], frame_count: 1,
        provenance: { primary_class: 'suspected_local_studio', studio: 'TrueAnal', confidence: 0.72, reasons: ['水印命中 TrueAnal'] },
        candidates: [{ scene_id: 'trueanal:missing-cloud', title: 'Missing Scene', studio: 'TrueAnal', previews: ['gallery/g.jpg'] }],
      },
      {
        task_id: 'TW-PROV-2', stage: 'auto_accept', frames: ['frames/f.png'], frame_count: 1,
        provenance: { primary_class: 'in_catalog_matched', studio: 'TrueAnal', confidence: 0.95, reasons: ['高置信命中'] },
        candidates: [{ scene_id: 'trueanal:has-cloud', title: 'Has Cloud Scene', studio: 'TrueAnal', previews: ['gallery/g.jpg'] }],
      },
      {
        task_id: 'TW-PROV-3', stage: 'abstain', frames: ['frames/f.png'], frame_count: 1,
        provenance: { primary_class: 'external_commercial_studio', studio: 'Blacked', confidence: 0.85, reasons: ['BLACKED OCR'] },
        candidates: [],
      },
    ],
  };
  payload.tasks[0].best = payload.tasks[0].candidates[0];
  payload.tasks[1].best = payload.tasks[1].candidates[0];
  const resultsFile = path.join(root, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify(payload));
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const addr = mikeWorkbenchAddress(server);
  const resPayload = await (await fetch(`${addr}/api/results`)).json();
  assert.equal(resPayload.tasks[0].cloud_coverage.complete_in_cloud, false);
  assert.equal(resPayload.tasks[1].cloud_coverage.complete_in_cloud, true);

  const page = await (await fetch(`${addr}/`)).text();
  assert.match(page, /__prov_suspected_local/);
  assert.match(page, /__prov_external_commercial/);
  assert.match(page, /__prov_amateur_misc/);
  assert.match(page, /127\.0\.0\.1:8791/);
  assert.match(page, /127\.0\.0\.1:8792/);

  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {} });
    return elements.get(id);
  };
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async () => ({ json: async () => resPayload }),
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    encodeURIComponent, setTimeout, console,
  };
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  await new Promise(resolve => setTimeout(resolve, 120));
  const detailHtml = element('detail').innerHTML;
  assert.match(detailHtml, /疑似漏录/);
  assert.match(detailHtml, /片库详情/);
  assert.match(detailHtml, /\?scene=trueanal%3Amissing-cloud/);
  assert.match(element('provChips').innerHTML, /本库 1/);
  element('stageFilter').value = '__prov_external_commercial';
  vm.runInContext('renderList()', sandbox);
  assert.match(element('list').innerHTML, /TW-PROV-3/);
  assert.doesNotMatch(element('list').innerHTML, /TW-PROV-1/);
});
