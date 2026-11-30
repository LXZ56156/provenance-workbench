import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  buildFrameMetadata, buildSceneUrlIndex, classifyEngineBlocks, isStudioUrl, lookupSceneUrl, mapOfficialMatches,
  normalizeUrl, recordsFromResult, sceneSlugFromUrl, selectPilotTasks, studioHostsFromConfig,
} from '../scripts/lib/twitter-image-search.mjs';

function png(width = 2, height = 3) {
  const crc32 = buffer => {
    let crc = 0xffffffff;
    for (const value of buffer) { crc ^= value; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (kind, body) => {
    const type = Buffer.from(kind), size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(body.length); crc.writeUInt32BE(crc32(Buffer.concat([type, body])));
    return Buffer.concat([size, type, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.alloc(width * height * 3))), chunk('IEND', Buffer.alloc(0))]);
}

test('frame metadata is content-addressed and rejects invalid images', () => {
  const metadata = buildFrameMetadata(png(4, 5), 'runs/x/frames/TW-0001-1s.png');
  assert.equal(metadata.width, 4);
  assert.equal(metadata.height, 5);
  assert.equal(metadata.bytes, png(4, 5).length);
  assert.match(metadata.sha256, /^[a-f0-9]{64}$/);
  assert.throws(() => buildFrameMetadata(Buffer.from('not an image'), 'x.png'), /INVALID_FRAME_IMAGE/);
});

test('only official studio hosts map to catalog scenes; third-party matches are ignored', () => {
  const urlMap = new Map([
    ['evilangel.com/en/video/evilangel/scene-01/123', 'evilangel:scene1'],
    ['pervcity.com/trailers/scene-two.html', 'pervcity:scene2'],
  ]);
  const records = [{
    engine: 'google_lens',
    matches: [
      { url: 'https://www.evilangel.com/en/video/evilangel/scene-01/123', title: 'Scene 1' },
      { url: 'https://pornzog.com/scene-01', title: 'third party' },
      { url: 'https://evilangel.com/en/video/evilangel/new-scene/999', title: 'Official but not in catalog' },
      { url: 'https://pervcity.com/trailers/scene-two.html', title: 'Scene 2' },
    ],
  }];
  const mapped = mapOfficialMatches(records, urlMap);
  assert.equal(mapped.official.length, 3);
  assert.equal(mapped.mapped.length, 2);
  assert.equal(mapped.unmapped.length, 1);
  assert.deepEqual(mapped.mapped.map(row => row.scene_id).sort(), ['evilangel:scene1', 'pervcity:scene2']);
});

test('official tube/video URLs normalize to the catalog scene slug', () => {
  assert.equal(sceneSlugFromUrl('https://tour.analonly.com/tube/erin-cant-get-enough-anal'),
    'erin-cant-get-enough-anal');
  assert.equal(sceneSlugFromUrl('https://www.evilangel.com/en/video/evilangel/KATERINA-KARSON-Anal-Gaping--A2M-Fun/288438'),
    'katerina-karson-anal-gaping-a2m-fun');
  assert.equal(sceneSlugFromUrl('https://access.analonly.com/track/MC4wLjYuMTAuMC4wLjAuMC4w/view/58/erin-cant-get-enough-anal'),
    'erin-cant-get-enough-anal');
  const index = buildSceneUrlIndex([
    { id: 'analonly:1', url: 'https://tour.analonly.com/scenes/erin-cant-get-enough-anal' },
    { id: 'trueanal:dupe-1', url: 'https://tour.trueanal.com/scenes/shared-slug' },
    { id: 'trueanal:dupe-2', url: 'https://tour.trueanal.com/scenes/shared-slug' },
  ]);
  assert.equal(lookupSceneUrl(index, 'https://tour.analonly.com/tube/erin-cant-get-enough-anal'), 'analonly:1');
  assert.equal(lookupSceneUrl(index, 'https://trueanal.com/tube/shared-slug'), null);
  const records = [{ engine: 'google_lens', matches: [
    { url: 'https://tour.analonly.com/tube/erin-cant-get-enough-anal', title: 'Erin Can’t Get Enough Anal' },
  ] }];
  const mapped = mapOfficialMatches(records, index);
  assert.equal(mapped.mapped.length, 1);
  assert.equal(mapped.mapped[0].scene_id, 'analonly:1');
});

test('URL normalization and host checks are strict', () => {
  assert.equal(normalizeUrl('https://www.EvilAngel.com/en/video/x/1/'), 'evilangel.com/en/video/x/1');
  assert.equal(isStudioUrl('https://tour.trueanal.com/scenes/x'), true);
  assert.equal(isStudioUrl('https://x.com/status/1'), false);
  assert.equal(isStudioUrl('https://evilangel.com.evil.example/x'), false);
});

test('upload failures are recorded per engine and never stop the run; policy/captcha do stop', () => {
  const upload = classifyEngineBlocks({ plan: { engines: [
    { engine: 'google_lens', status: 'blocked_upload' }, { engine: 'yandex', status: 'ready' },
  ] } });
  assert.equal(upload.stop, null);
  assert.deepEqual(upload.blocked, [{ engine: 'google_lens', status: 'blocked_upload' }]);

  const policy = classifyEngineBlocks({ plan: { engines: [
    { engine: 'google_lens', status: 'blocked_policy' }, { engine: 'yandex', status: 'ready' },
  ] } });
  assert.equal(policy.stop, 'blocked_policy');

  const captcha = classifyEngineBlocks({ plan: { engines: [
    { engine: 'google_lens', status: 'blocked_captcha' }, { engine: 'yandex', status: 'ready' },
  ] } });
  assert.equal(captcha.stop, 'blocked_captcha');
});

test('pilot selection skips terminal, no-frame and policy-blocked tasks', () => {
  const results = { tasks: [
    { task_id: 'TW-1', stage: 'blocked_no_candidates', frames: ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'] },
    { task_id: 'TW-2', stage: 'abstain', frames: ['f1'] },
    { task_id: 'TW-3', stage: 'blocked_no_candidates', frames: [] },
    { task_id: 'TW-4', stage: 'blocked_no_candidates', frames: ['f1'] },
    { task_id: 'TW-5', stage: 'needs_review', frames: ['f1'] },
  ] };
  const taskById = new Map([
    ['TW-1', { task_id: 'TW-1', status: 'hold', next_action: null, blocker: null }],
    ['TW-2', { task_id: 'TW-2', status: 'hold', next_action: 'await_new_source_key', blocker: null }],
    ['TW-3', { task_id: 'TW-3', status: 'hold', next_action: null, blocker: null }],
    ['TW-4', { task_id: 'TW-4', status: 'hold', next_action: 'blocked_policy', blocker: 'Google Lens refusal' }],
    ['TW-5', { task_id: 'TW-5', status: 'hold', next_action: null, blocker: null }],
  ]);
  const plan = selectPilotTasks({ results, taskById, limit: 3, excludeTaskIds: new Set(['TW-2']) });
  assert.deepEqual(plan.selected.map(row => row.task_id), ['TW-1']);
  assert.equal(plan.selected[0].frames.length, 3);
  assert.deepEqual(plan.skipped.map(row => [row.task_id, row.reason]), [['TW-2', 'already_searched'], ['TW-3', 'no_frames'], ['TW-4', 'blocked_action']]);
  const six = selectPilotTasks({ results, taskById, limit: 3, frameLimit: 6 });
  assert.equal(six.selected[0].frames.length, 6);

  // 验证带有 isolated_studio_watermark 或 feedback_excluded 且候选被清空的任务能自动穿透入选
  const isolateResults = { tasks: [
    { task_id: 'TW-6', stage: 'needs_review', blocker: 'isolated_studio_watermark', frames: ['f1', 'f2'] },
    { task_id: 'TW-7', stage: 'needs_review', feedback_excluded: 2, candidates: [], frames: ['f1', 'f2'] },
  ] };
  const isolateTasks = new Map([
    ['TW-6', { task_id: 'TW-6', status: 'hold', next_action: null, blocker: null }],
    ['TW-7', { task_id: 'TW-7', status: 'hold', next_action: null, blocker: null }],
  ]);
  const isolatePlan = selectPilotTasks({ results: isolateResults, taskById: isolateTasks, limit: 5 });
  assert.deepEqual(isolatePlan.selected.map(r => r.task_id), ['TW-6', 'TW-7']);
});

test('cached/partial jobs keep committed matches for engines with no new record', () => {
  const records = recordsFromResult({ job: { engines: {
    google_lens: { status: 'ready', query_ready: true, full_frame_verified: true, matches: [{ url: 'https://evilangel.com/scene/1' }] },
    yandex: { status: 'awaiting_query', query_ready: false, full_frame_verified: false, matches: [] },
  } }, record: { results: [{ engine: 'yandex', matches: [] }] } });
  assert.equal(records.length, 2);
  assert.equal(records.find(row => row.engine === 'google_lens').matches.length, 1);
  assert.deepEqual(recordsFromResult({ record: { results: [{ engine: 'yandex', matches: [] }] } }), [{ engine: 'yandex', matches: [] }]);
});


test('studio host allowlist can grow from config without code changes', () => {
  const hosts = studioHostsFromConfig([{ source_url: 'https://tour.example-studio.com/scenes' }]);
  assert.equal(isStudioUrl('https://tour.example-studio.com/scenes/x', hosts), true);
  assert.equal(isStudioUrl('https://example-studio.com/tube/example-scene', hosts), true);
  const records = [{ engine: 'google_lens', matches: [
    { url: 'https://tour.example-studio.com/tube/example-scene', title: 'X' },
  ] }];
  const mapped = mapOfficialMatches(records, new Map([['slug:example-studio.com|example-scene', 'example:1']]), { studioHosts: hosts });
  assert.equal(mapped.mapped.length, 1);
  assert.equal(mapped.mapped[0].scene_id, 'example:1');
});
