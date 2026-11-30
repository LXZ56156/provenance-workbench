import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createMikeWorkbenchServer, mikeWorkbenchAddress } from '../scripts/lib/mike-workbench.mjs';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'twitter-match-workbench-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(root) {
  fs.mkdirSync(path.join(root, 'frames'), { recursive: true });
  fs.mkdirSync(path.join(root, 'gallery'), { recursive: true });
  fs.writeFileSync(path.join(root, 'frames/f.png'), 'frame');
  fs.writeFileSync(path.join(root, 'gallery/g.jpg'), 'gallery');
  const candidate = {
    scene_id: 'trueanal:test', title: 'Test Scene', url: 'https://example.com/scene',
    cast_kind: 'existing_decision', previews: ['gallery/g.jpg'], preview_shots: 1,
    pool_complete: false, score: 3.2, outfit_best: 0.7,
    auto_scene_match: true, review_match: false,
  };
  const results = {
    schema_version: 1, run_id: 'test', cloud_writes: 0,
    tasks: [{
      task_id: 'TW-9100', task_name: 'Test clip.mp4', frames: ['frames/f.png'],
      frame_count: 1, candidates: [candidate], best: candidate,
      auto: { auto_scene_match: true, scene_id: candidate.scene_id, title: candidate.title },
      stage: 'auto_accept', stage_text: '自动通过', progress: 100,
      decision: 'auto_accept', reason: 'test', cloud_writes: 0,
    }, {
      task_id: 'TW-9101', task_name: 'Blocked clip.mp4', frames: [], frame_count: 0,
      candidates: [], best: null, auto: { auto_scene_match: false },
      stage: 'blocked_no_frames', stage_text: '缺目标帧', progress: 100,
      decision: 'blocked_no_frames', reason: 'no_quality_frames', cloud_writes: 0,
    }],
  };
  const resultsFile = path.join(root, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify(results));
  const stateFile = path.join(root, 'batch-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    schema_version: 1, run_id: 'test', status: 'complete', progress: 100,
    counts: { total: 2, queued: 0, running: 0, done: 2, auto_accept: 1,
      needs_review: 0, abstain: 0, blocked_no_frames: 1,
      blocked_no_candidates: 0, error: 0 },
    tasks: [
      { task_id: 'TW-9100', stage: 'auto_accept', stage_text: '自动通过', progress: 100 },
      { task_id: 'TW-9101', stage: 'blocked_no_frames', stage_text: '缺目标帧', progress: 100 },
    ],
    cloud_writes: 0,
  }));
  return { resultsFile, stateFile };
}

test('My Twitter workbench exposes batch state and writes local reviews only', async t => {
  const root = temporary(t);
  const { resultsFile, stateFile } = fixture(root);
  fs.mkdirSync(path.join(root, 'research/items/TW-9100'), { recursive: true });
  fs.writeFileSync(path.join(root, 'research/items/TW-9100/image-text-candidates.json'), JSON.stringify({
    external_leads: [{ title: 'Example external lead', performers: ['Madison Morgan'], source_site: 'xxdbx',
      score: 50, sources: [{ url: 'https://xxdbx.com/x', thumbnail_path: null }] }],
    context_performers: ['Madison Morgan'], no_catalog_lead_reason: 'external_only',
  }));
  fs.writeFileSync(path.join(root, 'research/items/TW-9100/official-page-leads.json'), JSON.stringify({
    status: 'official_found', provider: 'bing', leads: [{ title: 'Example external lead',
      status: 'official_found', best: { url: 'https://onlyfans.com/realmikeadriano',
        title: 'Madison Morgan', platform_name: 'OnlyFans', score: 60 }, official_results: [] }],
  }));
  const server = await createMikeWorkbenchServer({
    root, resultsFile, labelsDir: 'data/twitter-match/labels',
    batchStateFile: stateFile, pageTitle: 'My Twitter 视觉匹配',
  });
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const base = mikeWorkbenchAddress(server);

  const page = await (await fetch(`${base}/`)).text();
  assert.match(page, /My Twitter 视觉匹配/);
  assert.doesNotMatch(page, /id="runAll"/, 'run controls stay disabled by default for the Mike workbench');
  assert.ok(!page.includes("if(key==='c')"), 'C must not label a task correct');
  assert.ok(!page.includes('<kbd>C</kbd>'), 'the removed C shortcut must not be advertised');
  assert.ok(page.includes('if(event.ctrlKey||event.metaKey||event.altKey)return;'),
    'modified browser shortcuts must not trigger labels');
  const state = await (await fetch(`${base}/api/batch-state`)).json();
  assert.equal(state.enabled, true);
  assert.equal(state.status, 'complete');
  assert.equal(state.counts.total, 2);
  assert.equal(state.counts.auto_accept, 1);

  const results = await (await fetch(`${base}/api/results`)).json();
  assert.equal(results.tasks[0].stage_text, '自动通过');
  assert.equal(results.tasks[0].external_leads[0].title, 'Example external lead');
  assert.equal(results.tasks[0].official_page_lookup.status, 'official_found');

  const saved = await (await fetch(`${base}/api/label`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100', label: 'correct',
      scene_id: 'trueanal:test', notes: 'confirm locally' }),
  })).json();
  assert.equal(saved.ok, true);
  assert.equal(saved.cloud_writes, 0);
  const labelFile = path.join(root, 'data/twitter-match/labels/TW-9100.json');
  const value = JSON.parse(fs.readFileSync(labelFile, 'utf8'));
  assert.equal(value.label, 'correct');
  assert.equal(value.scene_id, 'trueanal:test');
  assert.equal(value.judged_scene_id, 'trueanal:test');
  assert.equal(value.auto_scene_id, 'trueanal:test');
  assert.equal(value.auto_decision, 'auto_accept');
  assert.equal(value.label_scope, 'auto');
  assert.equal(value.cloud_writes, 0);
  assert.equal(value.archive_approval_written, false);
  assert.equal(fs.existsSync(path.join(root, 'research/items/TW-9100/archive-approval.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'data/mike/labels/TW-9100.json')), false);
  const feedback = await (await fetch(`${base}/api/feedback?task_id=TW-9100`)).json();
  assert.equal(feedback.counts.correct, 1);
  const refreshed = await (await fetch(`${base}/api/results`)).json();
  assert.equal(refreshed.tasks[0].search_feedback.counts.correct, 1);
});

test('batch state is disabled when no state file is configured', async t => {
  const root = temporary(t);
  const { resultsFile } = fixture(root);
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const state = await (await fetch(`${mikeWorkbenchAddress(server)}/api/batch-state`)).json();
  assert.deepEqual(state, { enabled: false });
});

test('workbench renders batch counts and stage badges without a client exception', async t => {
  const root = temporary(t);
  const { resultsFile, stateFile } = fixture(root);
  const server = await createMikeWorkbenchServer({
    root, resultsFile, labelsDir: 'data/twitter-match/labels',
    batchStateFile: stateFile, pageTitle: 'My Twitter 视觉匹配',
  });
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const page = await (await fetch(`${mikeWorkbenchAddress(server)}/`)).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(script);
  const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  results.tasks[0].external_leads = [{ title: 'Example external lead', performers: ['Madison Morgan'],
    source_site: 'xxdbx', score: 50, sources: [{ url: 'https://xxdbx.com/x' }] }];
  results.tasks[0].search_feedback = { counts: { wrong: 1, correct: 0 },
    excluded_urls: ['https://example.com/wrong'], excluded_terms: ['wrong'], wrong_providers: ['example.com'] };
  results.tasks[0].official_page_lookup = { status: 'official_found', provider: 'bing',
    best: { url: 'https://onlyfans.com/realmikeadriano', title: 'Madison Morgan', platform_name: 'OnlyFans', score: 60 },
    leads: [{
      title: 'Example external lead', status: 'official_found',
      best: { url: 'https://onlyfans.com/realmikeadriano', title: 'Madison Morgan', platform_name: 'OnlyFans', score: 60,
        visual_status: 'needs_review', visual: { status: 'needs_review', signals: { sift_inliers: 13, sift_good: 64, edge: 0.73 } } },
      official_results: [{ url: 'https://onlyfans.com/realmikeadriano', title: 'Madison Morgan', platform_name: 'OnlyFans', host: 'onlyfans.com' }],
    }] };
  const state = { enabled: true, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) };
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '',
      onclick: null, hidden: true, dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, setPointerCapture() {} });
    return elements.get(id);
  };
  const routes = {
    '/api/results': results,
    '/api/labels': { labels: {} },
    '/api/batch-state': state,
    '/api/run-state': { enabled: true, run_id: 'fixture-run', status: 'complete',
      stages: { image_search: { status: 'running', tasks_selected: 3, tasks_complete: 1,
        active_frames: 2, adaptive_limit: 5, frame_jobs_done: 2, frame_jobs_total: 3 } } },
    '/api/label': { task_id: 'TW-9100', label: null, notes: '', pending_label: false },
    '/api/segment-labels': { segments: {} },
  };
  const sandbox = {
    document: { getElementById: element, querySelector: () => null, querySelectorAll: () => [],
      addEventListener() {}, body: { classList: { add() {}, remove() {} } } },
    fetch: async input => {
      const url = new URL(String(input), 'http://127.0.0.1');
      return { json: async () => routes[url.pathname] ?? {} };
    },
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    encodeURIComponent, setTimeout, clearTimeout, console, URL,
  };
  let rejection = null;
  const onRejection = error => { rejection = error; };
  process.once('unhandledRejection', onRejection);
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  await new Promise(resolve => setTimeout(resolve, 200));
  process.removeListener('unhandledRejection', onRejection);
  assert.equal(rejection, null);
  assert.match(element('batchCounts').innerHTML, /自动建议/);
  assert.match(element('list').innerHTML, /自动建议/);
  assert.match(element('list').innerHTML, /缺目标帧/);
  assert.match(element('detail').innerHTML, /外部线索/);
  assert.match(element('detail').innerHTML, /onlyfans\.com/);
  assert.match(element('detail').innerHTML, /最佳官方页/);
  assert.match(element('detail').innerHTML, /视觉/);
  assert.match(element('detail').innerHTML, /已否决/);
  assert.match(element('runStages').innerHTML, /图搜/);
  assert.match(element('runStages').innerHTML, /活跃/);
  assert.match(element('runStages').innerHTML, /分段/);
});

test('workbench exposes run state, rejects invalid runs, and writes pause only locally', async t => {
  const root = temporary(t);
  const { resultsFile } = fixture(root);
  const runDir = path.join(root, 'runs/twitter-match-current');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'run-state.json'), JSON.stringify({
    schema_version: 1, run_id: 'twitter-workbench-test', status: 'running',
    stages: { scan: { status: 'complete' } }, cloud_writes: 0,
  }));
  const server = await createMikeWorkbenchServer({
    root, resultsFile, labelsDir: 'data/twitter-match/labels',
    runnerFile: 'scripts/missing-runner.mjs', enableRunControls: true,
  });
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const base = mikeWorkbenchAddress(server);
  const pageText = await (await fetch(`${base}/`)).text();
  assert.match(pageText, /一键运行/);
  assert.match(pageText, /id="imageConcurrency"/);
  assert.match(pageText, /id="leadsConcurrency"/);
  assert.match(pageText, /id="imageLimit"/);

  const state = await (await fetch(`${base}/api/run-state`)).json();
  assert.equal(state.enabled, true);
  assert.equal(state.run_id, 'twitter-workbench-test');
  assert.equal(state.stages.scan.status, 'complete');

  const invalid = await fetch(`${base}/api/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stages: 'scan,bogus' }),
  });
  assert.equal(invalid.status, 400);

  const missing = await fetch(`${base}/api/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stages: 'scan' }),
  });
  assert.equal(missing.status, 500);
  assert.equal((await missing.json()).error, 'RUNNER_MISSING');

  const pause = await (await fetch(`${base}/api/pause`, { method: 'POST' })).json();
  assert.equal(pause.ok, true);
  assert.equal(pause.when, 'stage_boundary');
  assert.equal(fs.existsSync(path.join(root, 'runs/twitter-workbench-test/pause.flag')), true);
  assert.equal(fs.existsSync(path.join(root, 'state/tasks')), false);
});

test('run API spawns only the configured runner with whitelisted stage arguments', async t => {
  const root = temporary(t);
  const { resultsFile } = fixture(root);
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts/fake-runner.mjs'),
    "import fs from 'node:fs'; fs.writeFileSync('run-args.json', JSON.stringify(process.argv.slice(2)));\n");
  const server = await createMikeWorkbenchServer({
    root, resultsFile, labelsDir: 'data/twitter-match/labels',
    runnerFile: 'scripts/fake-runner.mjs', enableRunControls: true,
  });
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const base = mikeWorkbenchAddress(server);
  const response = await fetch(`${base}/api/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stages: 'scan,ingest,image_search,leads', limit: 3, image_limit: 5, image_concurrency: 4, leads_concurrency: 3, concurrency: 2, adaptive: false }),
  });
  const started = await response.json();
  assert.equal(response.status, 200);
  assert.equal(started.ok, true);
  const argsFile = path.join(root, 'run-args.json');
  let args = null;
  for (let attempt = 0; attempt < 100 && !args; attempt += 1) {
    try {
      if (fs.existsSync(argsFile)) {
        const txt = fs.readFileSync(argsFile, 'utf8');
        if (txt.trim()) args = JSON.parse(txt);
      }
    } catch {}
    if (!args) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(Array.isArray(args));
  assert.deepEqual(args.slice(0, 2), ['--run-id', started.run_id]);
  assert.equal(args[args.indexOf('--stages') + 1], 'scan,ingest,image_search,leads');
  assert.equal(args[args.indexOf('--image-limit') + 1], '5');
  assert.equal(args[args.indexOf('--limit') + 1], '3');
  assert.equal(args[args.indexOf('--image-concurrency') + 1], '4');
  assert.equal(args.includes('--no-adaptive'), true);
  assert.equal(args[args.indexOf('--leads-concurrency') + 1], '3');
  assert.equal(args[args.indexOf('--concurrency') + 1], '2');
});

test('rerun task endpoint starts one-task visual rerun with a scan reference and backup', async t => {
  const root = temporary(t);
  const { resultsFile } = fixture(root);
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts/fake-rerun.mjs'),
    "import fs from 'node:fs'; fs.writeFileSync('rerun-args.json', JSON.stringify(process.argv.slice(2)));\n");
  fs.mkdirSync(path.join(root, 'runs/scan-fixture/scan'), { recursive: true });
  fs.writeFileSync(path.join(root, 'runs/scan-fixture/scan/checkpoint.json'), JSON.stringify({ version: 1, directories: {} }));
  fs.mkdirSync(path.join(root, 'research/items/TW-9100'), { recursive: true });
  fs.writeFileSync(path.join(root, 'research/items/TW-9100/official-page-leads.json'),
    JSON.stringify({ status: 'official_found', leads: [] }));
  const server = await createMikeWorkbenchServer({
    root, resultsFile, labelsDir: 'data/twitter-match/labels',
    runnerFile: 'scripts/fake-rerun.mjs', enableRunControls: true,
  });
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const base = mikeWorkbenchAddress(server);
  const response = await fetch(`${base}/api/rerun-task`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task_id: 'TW-9100' }) });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.ok, true);
  assert.match(result.run_id, /^twitter-rerun-TW-9100-/);
  assert.equal(fs.existsSync(path.join(root, result.backup_ref, 'official-page-leads.json')), true);
  const argsFile = path.join(root, 'rerun-args.json');
  for (let attempt = 0; attempt < 100 && !fs.existsSync(argsFile); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(args[args.indexOf('--tasks') + 1], 'TW-9100');
  assert.equal(args.includes('--force-task'), true);
  assert.equal(args.includes('--fresh'), true);
  assert.equal(args[args.indexOf('--image-frames') + 1], '8');
  assert.equal(args.includes('--no-publish-current'), true);
  assert.equal(args[args.indexOf('--scan-ref') + 1], 'runs/scan-fixture/scan');
  assert.equal(args[args.indexOf('--stages') + 1], 'frames,match,image_search,leads,segments');
});

test('approval draft endpoint writes only local pending drafts', async t => {
  const root = temporary(t);
  const { resultsFile } = fixture(root);
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts/fake-approval.mjs'),
    "console.log(JSON.stringify({pending:1,written:1,cloud_writes:0,archive_approval_written:false}));\n");
  const server = await createMikeWorkbenchServer({
    root, resultsFile, labelsDir: 'data/twitter-match/labels', enableRunControls: true,
    approvalScript: 'scripts/fake-approval.mjs',
  });
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const page = await (await fetch(`${mikeWorkbenchAddress(server)}/`)).text();
  assert.match(page, /id="approvalDraft"/);
  const response = await fetch(`${mikeWorkbenchAddress(server)}/api/approval-draft`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100' }),
  });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.ok, true);
  assert.equal(result.summary.pending, 1);
  assert.equal(result.cloud_writes, 0);
  assert.equal(result.archive_approval_written, false);
});

test('V6 workbench features: source_cloud_file sha1 link, same-origin play-source without leaking URL, and fast/tasks run passthrough', async t => {
  const { openDriveState, upsertCloudFile } = await import('../scripts/lib/drive-state.mjs');
  const root = temporary(t);
  const { resultsFile } = fixture(root);
  const raw = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
  raw.tasks[0].sha1 = 'ABCDEF1234567890ABCDEF1234567890ABCDEF12';
  fs.writeFileSync(resultsFile, JSON.stringify(raw));

  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const dsDb = openDriveState(path.join(root, 'data/drive-state.sqlite'));
  upsertCloudFile(dsDb, {
    file_id: 'SRC-FILE-91', parent_id: 'tw-dir', name: 'SourceClip.mp4',
    path: 'My Twitter/SourceClip.mp4', sha1: 'abcdef1234567890abcdef1234567890abcdef12', size: 12345, height: 1080,
  });
  dsDb.close();

  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scripts/fake-runner-v6.mjs'),
    "import fs from 'node:fs'; fs.writeFileSync('run-v6-args.json', JSON.stringify(process.argv.slice(2)));\n");

  const played = [];
  const server = await createMikeWorkbenchServer({
    root, resultsFile, labelsDir: 'data/twitter-match/labels',
    runnerFile: 'scripts/fake-runner-v6.mjs', enableRunControls: true,
    cliRead: async () => ({ play_url: 'https://secret.example.invalid/signed?token=xyz' }),
    launchPlayer: async url => { played.push(url); },
  });
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const base = mikeWorkbenchAddress(server);

  const resJson = await (await fetch(`${base}/api/results`)).json();
  assert.equal(resJson.tasks[0].source_cloud_file?.file_id, 'SRC-FILE-91');
  assert.equal(resJson.tasks[0].source_cloud_file?.path, 'My Twitter/SourceClip.mp4');

  const page = await (await fetch(`${base}/`)).text();
  assert.match(page, /id="provChips"/);
  assert.match(page, /id="runMode"/);
  assert.match(page, /id="runFilteredOnly"/);
  assert.match(page, /PotPlayer 核验原片/);
  assert.match(page, /togglePinCompare/);

  const forbiddenPlay = await fetch(`${base}/api/play-source`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9100' }),
  });
  assert.equal(forbiddenPlay.status, 403);

  const okPlayRes = await fetch(`${base}/api/play-source`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ task_id: 'TW-9100' }),
  });
  const okPlayText = await okPlayRes.text();
  assert.equal(okPlayRes.status, 200);
  assert.ok(!okPlayText.includes('secret.example.invalid'), 'signed play URL must never leave server memory');
  assert.equal(JSON.parse(okPlayText).launched, true);
  assert.equal(played[0], 'https://secret.example.invalid/signed?token=xyz');

  const runRes = await fetch(`${base}/api/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ stages: 'match', fast: true, tasks: 'TW-9100' }),
  });
  assert.equal(runRes.status, 200);
  const argsFile = path.join(root, 'run-v6-args.json');
  for (let attempt = 0; attempt < 100 && !fs.existsSync(argsFile); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
  assert.equal(args.includes('--fast'), true);
  assert.equal(args[args.indexOf('--tasks') + 1], 'TW-9100');

  const svcStatus = await (await fetch(`${base}/api/services-status`)).json();
  assert.equal(svcStatus.ok, true);
  assert.equal(typeof svcStatus.services[8791], 'boolean');
  assert.equal(typeof svcStatus.services[8792], 'boolean');
  assert.match(page, /btn-cand-8791[\s\S]{0,180}片库/);
  assert.match(page, /launchAllServicesBtn/);
});
