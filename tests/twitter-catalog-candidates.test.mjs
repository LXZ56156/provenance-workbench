import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalogCandidatePayload, catalogCandidateId, toResearchCandidate } from '../scripts/lib/twitter-catalog-candidates.mjs';

const candidate = {
  site: 'evilangel', url: 'https://example.com/scene/1', title: 'Scene #01',
  movie_title: 'Movie', series: 'Movie', models: ['A', 'B'], runtime: '1:02:03',
  runtime_seconds: 3723, date: '2017-05-09', score: 70,
  reasons: ['model_in_name:a'], preview_images: ['https://img/1.jpg', 'https://img/2.jpg'],
};

test('catalog leads map to the research candidate shape without claiming confirmation', () => {
  const mapped = toResearchCandidate(candidate);
  assert.equal(mapped.tier, 'catalog');
  assert.equal(mapped.official_url, candidate.url);
  assert.equal(mapped.source_site, 'evilangel');
  assert.equal(mapped.movie_title, 'Movie');
  assert.deepEqual(mapped.performers, ['A', 'B']);
  assert.equal(mapped.runtime_seconds, 3723);
  assert.equal(mapped.candidate_id, catalogCandidateId(candidate.url));
  assert.equal(mapped.preview_url, 'https://img/1.jpg');
  assert.deepEqual(mapped.conflicts, []);
});

test('invalid URLs are dropped and payload is explicitly zero-write', () => {
  const payload = buildCatalogCandidatePayload({
    taskId: 'TW-9100', matchesRef: 'research/catalogs/matches.json',
    candidates: [candidate, { url: 'javascript:alert(1)' }, null],
  });
  assert.equal(payload.candidates.length, 1);
  assert.equal(payload.cloud_writes, 0);
  assert.match(payload.caveat, /not a confirmed scene/i);
  assert.equal(payload.source, 'catalog-match');
});
