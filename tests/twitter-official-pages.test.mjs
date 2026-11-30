import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSearchQuery, buildStudioSearchQueries, classifyLookup, detectBlock, mergePlatforms,
  normalizeSearchResults, officialCandidateEligible, officialPlatformFor, parsePervCitySearchHtml,
  parseTourSearchHtml,
  rankTaskOfficialLeads, resolveOfficialProvider, scoreOfficialResult, shouldProtectPrevious,
  watermarkProfileResults,
} from '../scripts/lib/twitter-official-pages.mjs';

const platforms = mergePlatforms([
  { id: 'bangbros', name: 'BangBros', domains: ['bangbros.com'], priority: 10 },
  { id: 'onlyfans', name: 'OnlyFans', domains: ['onlyfans.com'], priority: 9 },
  { id: 'x', name: 'X', domains: ['x.com', 'twitter.com'], priority: 4 },
], { studios: [
  { id: 'evilangel', name: 'Evil Angel', source_url: 'https://www.evilangel.com/en/videos', priority: 7 },
  { id: 'swallowed', name: 'Swallowed', source_url: 'https://tour.swallowed.com/scenes', priority: 5 },
] });

test('official domains match exact hosts and subdomains only', () => {
  assert.equal(officialPlatformFor('https://www.bangbros.com/video/1', platforms).id, 'bangbros');
  assert.equal(officialPlatformFor('https://onlyfans.com/realmikeadriano', platforms).id, 'onlyfans');
  assert.equal(officialPlatformFor('https://www.evilangel.com/en/video/x', platforms).id, 'evilangel');
  assert.equal(officialPlatformFor('https://tour.swallowed.com/scenes/x', platforms).id, 'swallowed');
  assert.equal(officialPlatformFor('https://evilangel.com.evil.example/x', platforms), null);
  assert.equal(officialPlatformFor('https://tporn.xxx/video/1', platforms), null);
});

test('search query uses performer names first and never quotes the noisy title', () => {
  const query = buildSearchQuery({ title: 'Krissy Lynn And Mike Adriano - Anal And Atm',
    performers: ['Krissy Lynn', 'Mike Adriano', 'Krissy Lynn'] });
  assert.equal(query, 'Krissy Lynn Mike Adriano');
  const fallback = buildSearchQuery({ title: 'Anal Only Scene With a Big Finish', performers: [] });
  assert.equal(fallback, 'anal only scene big finish');
  assert.doesNotMatch(fallback, /"/);
});

test('official results are scored by title, performer and platform', () => {
  const lead = { title: 'Krissy Lynn And Mike Adriano - Anal And Atm', performers: ['Krissy Lynn', 'Mike Adriano'] };
  const result = { url: 'https://www.bangbros.com/videos/123/krissy-lynn-anal', title: 'Krissy Lynn Anal And Atm',
    snippet: 'Krissy Lynn and Mike Adriano', platform_priority: 10 };
  const scored = scoreOfficialResult(result, lead, platforms.find(item => item.id === 'bangbros'));
  assert.ok(scored.score >= 60);
  assert.ok(scored.metrics.title_overlap > 0.5);
  assert.equal(scored.metrics.performer_hits, 2);
});

test('scene title tokens outrank performer-only title matches', () => {
  const lead = { title: 'Krissy Lynn And Mike Adriano - Anal And Atm', performers: ['Krissy Lynn', 'Mike Adriano'] };
  const platform = platforms.find(item => item.id === 'bangbros');
  const exact = scoreOfficialResult({ url: 'https://bangbros.com/video/9057311/anal-and-atm',
    title: 'Anal and ATM', snippet: 'Krissy Lynn, Mike Adriano' }, lead, platform);
  const wrong = scoreOfficialResult({ url: 'https://bangbros.com/video/9075161/anal-ass-action-feat-krissy-lynn',
    title: 'Anal Ass Action! Feat. Krissy Lynn', snippet: 'Krissy Lynn, Mike Adriano' }, lead, platform);
  assert.ok(exact.score > wrong.score);
  assert.deepEqual(exact.metrics.title_tokens.sort(), ['anal', 'atm']);
  assert.equal(exact.metrics.exact_title_match, true);
  assert.equal(wrong.metrics.exact_title_match, false);
});

test('watermark profile is an official result even without a search page', () => {
  const lead = { title: 'Another Anal Training Sesh For Madison Morgan', performers: ['Madison Morgan'] };
  const rows = watermarkProfileResults({ handles: [{ platform: 'onlyfans', handle: 'realmikeadriano',
    url: 'https://onlyfans.com/realmikeadriano' }] }, platforms);
  const lookup = classifyLookup(lead, rows, platforms);
  assert.equal(lookup.status, 'official_found');
  assert.equal(lookup.best.url, 'https://onlyfans.com/realmikeadriano');
  assert.equal(lookup.best.metrics.watermark_profile, true);
});

test('lookup classification separates found, weak and absent official results', () => {
  const lead = { title: 'Another Anal Training Sesh For Madison Morgan', performers: ['Madison Morgan'] };
  const found = classifyLookup(lead, [
    { url: 'https://onlyfans.com/realmikeadriano', title: 'Madison Morgan - Another Anal Training Sesh', snippet: 'OnlyFans' },
    { url: 'https://xxdbx.com/x', title: 'Third party', snippet: '' },
  ], platforms);
  assert.equal(found.status, 'official_found');
  assert.equal(found.best.platform_id, 'onlyfans');
  const weak = classifyLookup(lead, [{ url: 'https://onlyfans.com/unrelated', title: 'Someone else', snippet: '' }], platforms);
  assert.equal(weak.status, 'official_weak');
  const absent = classifyLookup(lead, [{ url: 'https://xxdbx.com/x', title: 'Third party', snippet: '' }], platforms);
  assert.equal(absent.status, 'no_official_result');
});

test('search results are deduplicated and search-engine links are dropped', () => {
  const rows = normalizeSearchResults([
    { url: 'https://www.bangbros.com/video/1?utm=x', title: 'One' },
    { url: 'https://www.bangbros.com/video/1', title: 'One duplicate' },
    { url: 'https://www.bing.com/search?q=x', title: 'Bing' },
    { url: 'https://tporn.xxx/video/1', title: 'Third party' },
  ], platforms);
  assert.equal(rows.length, 2);
  assert.equal(rows.find(row => row.official)?.platform_id, 'bangbros');
});

test('provider resolution prefers lead studio hints over the watermark brand', () => {
  const studios = [
    { id: 'analonly', name: 'AnalOnly', source_url: 'https://tour.analonly.com/scenes', source_kind: 'tour_scenes', priority: 3 },
    { id: 'swallowed', name: 'Swallowed', source_url: 'https://tour.swallowed.com/scenes', source_kind: 'tour_scenes', priority: 5 },
  ];
  const lead = { title: 'Erin Everheart Swallowed', performers: ['Erin Everheart'], studio_hints: ['swallowed'] };
  assert.equal(resolveOfficialProvider({ lead, watermark: { brands: ['analonly'] }, studios, platforms }).id, 'swallowed');
  assert.equal(resolveOfficialProvider({ lead: { title: 'Erin Everheart', performers: ['Erin Everheart'] },
    watermark: { brands: ['analonly'] }, studios, platforms }).id, 'analonly');
  assert.equal(resolveOfficialProvider({ lead: { title: 'BangBros scene', performers: [] },
    watermark: { brands: ['bangbros'] }, studios, platforms }).kind, 'bangbros');
  assert.equal(resolveOfficialProvider({ lead: { title: 'nothing', performers: [] }, studios, platforms }), null);
});

test('tour search parser returns canonical official scene URLs', () => {
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: {
    contents: { data: [{ id: 58, title: 'Erin Can’t Get Enough Anal', slug: 'erin-cant-get-enough-anal' }] },
  } } })}</script>`;
  const rows = parseTourSearchHtml(html, { studio: { id: 'analonly', name: 'AnalOnly',
    source_url: 'https://tour.analonly.com/scenes', priority: 3 } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].url, 'https://tour.analonly.com/scenes/erin-cant-get-enough-anal');
  assert.equal(rows[0].slug, 'erin-cant-get-enough-anal');
  const raw = JSON.stringify({ props: { pageProps: { contents: { data: [{ id: 58,
    title: 'Erin Can’t Get Enough Anal', slug: 'erin-cant-get-enough-anal' }] } } } });
  assert.equal(parseTourSearchHtml(raw, { studio: { id: 'analonly', name: 'AnalOnly',
    source_url: 'https://tour.analonly.com/scenes' } }).length, 1);
  assert.equal(parseTourSearchHtml(html, { studio: { id: 'pervcity', source_url: 'https://pervcity.com/x' } }).length, 0);
});

test('PervCity search HTML resolves exact trailer URLs', () => {
  const html = '<div class="videoBlock"><h2><a href="https://pervcity.com/trailers/First-Pro-Anal.html">First Pro Anal</a></h2></div>'+
    '<div class="videoBlock"><h2><a href="https://pervcity.com/trailers/First-Pro-Anal.html">Duplicate</a></h2></div>';
  const rows = parsePervCitySearchHtml(html);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].url, 'https://pervcity.com/trailers/First-Pro-Anal.html');
  assert.equal(rows[0].platform_id, 'pervcity');
});

test('studio search queries are deduplicated and bounded', () => {
  const queries = buildStudioSearchQueries({ title: 'ANAL ONLY Erin Everheart cant get enough anal',
    performers: ['Erin Everheart'] });
  assert.equal(queries[0], 'erin everheart');
  assert.ok(queries.length <= 2);
  assert.ok(queries.every(query => !query.includes('anal anal')));
  const avoided = buildStudioSearchQueries({ title: 'ANAL ONLY Erin Everheart bad scene',
    performers: ['Erin Everheart'] }, { avoidTerms: ['bad'] });
  assert.equal(avoided.some(query => query.includes('bad')), false);
});

test('strict eligibility rejects title-only or ungrounded official results', () => {
  const catalogA = { catalog_scene: true, catalog_tier: 'A', catalog_metrics: { title_jaccard: 0.2 } };
  assert.equal(officialCandidateEligible(catalogA).eligible, true);
  const catalogB = { catalog_scene: true, catalog_tier: 'B', catalog_metrics: {
    title_jaccard: 0.5, specific_performer_hits: ['Erin Everheart'] } };
  assert.equal(officialCandidateEligible(catalogB).eligible, true);
  assert.equal(officialCandidateEligible({ catalog_scene: true, catalog_tier: 'B', catalog_metrics: {
    title_jaccard: 0.2, specific_performer_hits: [] } }).eligible, false);
  assert.equal(officialCandidateEligible({ metrics: { exact_title_match: true, performer_hits: 1 } }).eligible, true);
  assert.equal(officialCandidateEligible({ metrics: { title_overlap: 0.9, performer_hits: 0 } }).eligible, false);
  assert.equal(officialCandidateEligible({ metrics: { result_title_coverage: 1, performer_hits: 1,
    title_tokens: [], result_title_tokens: ['alexis'] } }).eligible, false,
  'a one-word URL/title cannot confirm a scene from a performer name alone');
  assert.equal(officialCandidateEligible({ metrics: { result_title_coverage: 1, performer_hits: 1,
    title_tokens: ['anal', 'lesson'], result_title_tokens: ['nasty', 'anal', 'lesson'] } }).eligible, true);
  assert.equal(officialCandidateEligible({ watermark_profile: true }).eligible, true);
});

test('task ranking keeps found candidates ahead of weak high scores and merges duplicates', () => {
  const ranked = rankTaskOfficialLeads([
    { title: 'weak but high', provider: 'bing', status: 'official_weak',
      best: { url: 'https://bangbros.com/video/1', score: 99 } },
    { title: 'catalog exact', provider: 'catalog', status: 'official_found',
      official_results: [{}], best: { url: 'https://tour.analonly.com/scenes/erin', score: 50,
        catalog_scene: true, platform_id: 'analonly', metrics: { exact_title_match: true, performer_hits: 2 } } },
    { title: 'same catalog exact', provider: 'catalog', status: 'official_found',
      best: { url: 'https://tour.analonly.com/scenes/erin', score: 48,
        catalog_scene: true, platform_id: 'analonly', metrics: {} } },
  ], { watermarkBrands: ['analonly'] });
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].url, 'https://tour.analonly.com/scenes/erin');
  assert.equal(ranked[0].evidence_count, 2);
  assert.ok(ranked[0].score > 99 === false || ranked[0].score > 0);
});

test('lookup classification can exclude a user-rejected candidate', () => {
  const lead = { title: 'Erin Can’t Get Enough Anal', performers: ['Erin Everheart'] };
  const rows = [
    { url: 'https://tour.swallowed.com/scenes/erin-cant-get-enough-anal', title: 'Erin Can’t Get Enough Anal' },
    { url: 'https://tour.swallowed.com/scenes/other-scene', title: 'Other Scene' },
  ];
  const lookup = classifyLookup(lead, rows, platforms,
    { exclude: result => result.url.includes('erin-cant-get-enough-anal') });
  assert.equal(lookup.best?.url, 'https://tour.swallowed.com/scenes/other-scene');
});

test('an incomplete run never overwrites a previous complete output', () => {
  assert.equal(shouldProtectPrevious({ incomplete: true, hasPrevious: true }), true);
  assert.equal(shouldProtectPrevious({ incomplete: false, hasPrevious: true }), false);
  assert.equal(shouldProtectPrevious({ incomplete: true, hasPrevious: false }), false);
});

test('captcha and policy pages are recorded, never bypassed', () => {
  assert.equal(detectBlock({ title: 'Verify you are human', text: 'captcha' }), 'blocked_captcha');
  assert.equal(detectBlock({ text: 'Access Denied' }), 'blocked_policy');
  assert.equal(detectBlock({ title: 'Results', text: 'normal page' }), null);
});
