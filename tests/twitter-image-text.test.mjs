import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildExternalLeads, buildPerformerIndex, buildSceneIndex, cleanLeadTitle, cleanResultTitle,
  extractPerformers, hostBrand, matchScenes, parseResultDate, parseResultMatch,
  parseResolution, parseSceneNumber, toResearchCandidate,
} from '../scripts/lib/twitter-image-text.mjs';

function fixture() {
  const performers = [
    { id: 'p1', name: 'Keisha Grey', scene_count: 2 },
    { id: 'p2', name: 'Violet Starr', scene_count: 2 },
    { id: 'p3', name: 'AJ Applegate', scene_count: 2 },
    { id: 'p4', name: 'Mike Adriano', scene_count: 40 },
    { id: 'p5', name: 'Madison Morgan', scene_count: 3 },
    { id: 'p6', name: 'Krissy Lynn', scene_count: 4 },
  ];
  const index = buildPerformerIndex(performers, { totalScenes: 1000 });
  const scenes = [
    { id: 'swallowed:1', studio_id: 'swallowed', url: 'https://tour.swallowed.com/scenes/aj-keisha-violet',
      title: 'Aj, Keisha And Violet Get After It', models: ['AJ Applegate', 'Keisha Grey', 'Violet Starr'],
      all_actors: [], performer_ids: ['p1', 'p2', 'p3'], preview_images: ['https://preview/1.jpg'] },
    { id: 'evilangel:1', studio_id: 'evilangel', url: 'https://www.evilangel.com/en/video/evilangel/Evil-Anal-20-Scene-03/61840',
      title: 'Evil Anal #20, Scene #03', models: ['Krissy Lynn'], all_actors: [], performer_ids: ['p6'], preview_images: [] },
    { id: 'nympho:1', studio_id: 'nympho', url: 'https://tour.nympho.com/scenes/madison-is-back-for-more',
      title: 'Madison Is Back For More', models: ['Madison Morgan'], all_actors: [], performer_ids: ['p5'], preview_images: [] },
  ];
  const sceneIndex = buildSceneIndex(scenes);
  return { index, sceneIndex };
}

test('third-party title cleanup removes source suffix, date and resolution', () => {
  const title = 'Horny hot babe Krissy Lynn having a large dick - pornwhite.com Sep 20, 2015 · 852x480 Pornwhite';
  assert.equal(cleanResultTitle(title, 'https://fr.pornwhite.com/videos/34198/x/'), 'Horny hot babe Krissy Lynn having a large dick');
  assert.equal(hostBrand('https://fr.pornwhite.com/videos/34198/x/'), 'pornwhite');
  assert.equal(parseResultDate(title), '2015-09-20');
  assert.equal(parseResolution(title), '852x480');
  assert.deepEqual(parseSceneNumber('Evil Anal #20, Scene #03'), { kind: 'scene', number: 3, token: '03' });
});

test('performers are extracted from phrases and underscore filenames', () => {
  const { index } = fixture();
  const phrase = extractPerformers('Krissy Lynn And Mike Adriano - Anal And Atm', index);
  assert.deepEqual(phrase.map(item => item.name).sort(), ['Krissy Lynn', 'Mike Adriano']);
  assert.equal(phrase.find(item => item.name === 'Mike Adriano').generic, true);
  const compact = extractPerformers('swallowed_keishagrey_violetstarr_ajapplegate_1315', index);
  assert.deepEqual(compact.map(item => item.name).sort(), ['AJ Applegate', 'Keisha Grey', 'Violet Starr']);
});

test('multi-performer filename strongly matches the exact catalog scene', () => {
  const { index, sceneIndex } = fixture();
  const parsed = parseResultMatch({
    engine: 'yandex', url: 'https://www.eporner.com/photo/x',
    title: 'ORGIA COM AS NOVINHAS - swallowed_keishagrey_violetstarr_ajapplegate_1315 Porno Foto - EPORNER',
    result_text: 'ORGIA COM AS NOVINHAS - swallowed_keishagrey_violetstarr_ajapplegate_1315 Porno Foto - EPORNER',
  }, index);
  assert.deepEqual(parsed.studio_hints, ['swallowed']);
  const matches = matchScenes([parsed], sceneIndex, index, { limit: 5, minScore: 30 });
  assert.equal(matches[0].scene.id, 'swallowed:1');
  assert.equal(matches[0].tier, 'A');
  assert.ok(matches[0].reasons.some(reason => reason.startsWith('performer_specific:')));
  const candidate = toResearchCandidate(matches[0]);
  assert.equal(candidate.official_url, 'https://tour.swallowed.com/scenes/aj-keisha-violet');
  assert.equal(candidate.tier, 'A');
  assert.equal(candidate.evidence[0].source_url, 'https://www.eporner.com/photo/x');
});

test('single performer without title evidence is a weak lead, not a strong match', () => {
  const { index, sceneIndex } = fixture();
  const parsed = parseResultMatch({
    engine: 'google_lens', url: 'https://tporn.xxx/video/1',
    title: 'Krissy Lynn And Mike Adriano - Anal And Atm - Tporn.xxx',
  }, index);
  const matches = matchScenes([parsed], sceneIndex, index, { limit: 5, minScore: 30 });
  assert.equal(matches[0].scene.id, 'evilangel:1');
  assert.equal(matches[0].tier, 'C');
  assert.equal(matches[0].metrics.specific_performer_hits[0], 'Krissy Lynn');
});

test('title-only evidence is allowed but remains a weak catalog lead', () => {
  const { index, sceneIndex } = fixture();
  const parsed = parseResultMatch({
    engine: 'yandex', url: 'https://example.com/watch',
    title: 'Madison Is Back For More',
  }, index);
  const matches = matchScenes([parsed], sceneIndex, index, { limit: 5, minScore: 30 });
  assert.equal(matches[0].scene.id, 'nympho:1');
  assert.equal(matches[0].tier, 'C');
  assert.equal(matches[0].metrics.specific_performer_hits.length, 0);
});

test('external leads keep one deduplicated title with all source frames', () => {
  const { index } = fixture();
  const parsed = parseResultMatch({ engine: 'yandex', url: 'https://a.example/x',
    title: 'Another Anal Training Sesh For Madison Morgan\'s Bubble Butt - xxdbx', frame_sha256: 'a' }, index);
  const duplicate = parseResultMatch({ engine: 'google_lens', url: 'https://b.example/y',
    title: 'Another Anal Training Sesh For Madison Morgan\'s Bubble Butt - xxdbx', frame_sha256: 'b' }, index);
  const leads = buildExternalLeads([parsed, duplicate]);
  assert.equal(leads.length, 1);
  assert.equal(leads[0].sources.length, 2);
  assert.deepEqual(leads[0].performers, ['Madison Morgan']);
});

test('task handle restricts candidates to the context performer', () => {
  const { index, sceneIndex } = fixture();
  const context = [{ id: 'p5', name: 'Madison Morgan', phrase: 'madison morgan', generic: false }];
  const unrelated = parseResultMatch({ engine: 'yandex', url: 'https://example.com/x',
    title: 'Lucky stepbrother getting dick ridden by his stepsisters bestfriend Lacy Lennon' }, index);
  const madison = parseResultMatch({ engine: 'yandex', url: 'https://example.com/y',
    title: 'Madison Is Back For More' }, index);
  const matches = matchScenes([unrelated, madison], sceneIndex, index,
    { limit: 5, minScore: 30, contextPerformers: context });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].scene.id, 'nympho:1');
  assert.equal(matches[0].tier, 'B');
  assert.deepEqual(matches[0].context_hits, ['Madison Morgan']);
});


test('lead cleaning removes file-size and source-domain noise', () => {
  const cleaned = cleanLeadTitle('VIP Many Vids Erin Everheart Swallowed.Com Filling Erin 531.51 MB');
  assert.doesNotMatch(cleaned, /531\.51|MB|Swallowed\.Com/i);
  assert.match(cleaned, /Erin Everheart/);
});
