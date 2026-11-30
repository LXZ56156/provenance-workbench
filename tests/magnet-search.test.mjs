import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseReleaseConfig, computeBaseUrls, parseCilidogSearch, rankCandidates,
  rankOptimalSource, buildPrimaryQueries, validMagnet, buildMagnet, searchMagnet, searchScene,
  normalizeMagnetWords, magnetTokens, parseSceneIdentity, buildSearchQueryPlan,
  parseCilidogFiles, mapCollectionTarget, fileSceneNumber,
} from '../scripts/lib/magnet-search.mjs';

const HASH_A = 'a'.repeat(40);
const HASH_B = 'b'.repeat(40);
const HASH_C = 'c'.repeat(40);
const HASH_D = 'd'.repeat(40);
const HASH_E = 'e'.repeat(40);
const HASH_F = 'f'.repeat(40);

const releaseHtml = `<script>
const CONFIG = {
  domains: ['9900206.xyz', '9900205.xyz'],
  intervalMinutes: 30,
  codeLength: 8,
  salt: 'test-salt',
};
</script>`;

const searchHtml = `<section class="results"><p class="sub">共 2 条</p>
<article class="resource resource-card" data-zsky-parser-block>
  <h2><a href="/hash/${HASH_A}.html"><span class="zsky-result-category">【影视】</span>Julesjordan - <mark>Connie</mark> Perignon BBC Blowbang - 26.07.12 - 1080p WEBRip x265</a></h2>
  <div class="meta resource-meta"><span>添加时间：2026-06-13</span><span>大小：1.05 GB</span><span>最近下载：2026-09-06</span></div>
</article>
<article class="resource resource-card" data-zsky-parser-block>
  <h2><a href="/hash/${HASH_B}.html">Julesjordan - Connie Perignon BBC Blowbang - 26.07.12 - 2160p</a></h2>
  <div class="meta resource-meta"><span>添加时间：2026-06-14</span><span>大小：3.20 GB</span></div>
</article>
</section>`;

test('release config and rotated bases are deterministic', () => {
  const config = parseReleaseConfig(releaseHtml);
  assert.deepEqual(config.domains, ['9900206.xyz', '9900205.xyz']);
  assert.equal(config.intervalMinutes, 30);
  assert.equal(config.codeLength, 8);
  const now = Date.UTC(2026, 10, 17, 0, 0, 0);
  const first = computeBaseUrls(config, now);
  const second = computeBaseUrls(config, now);
  assert.deepEqual(first, second);
  assert.equal(first.length, 2);
  for (const base of first) assert.match(base, /^https:\/\/[a-z0-9]{8}\.990020[56]\.xyz\/$/);
  assert.notDeepEqual(computeBaseUrls(config, now + 31 * 60_000), first);
});

test('cilidog search parsing keeps hash, title, size and date', () => {
  const results = parseCilidogSearch(searchHtml, 'https://abc.9900206.xyz/');
  assert.equal(results.length, 2);
  const first = results[0];
  assert.equal(first.info_hash, HASH_A);
  assert.equal(first.title, 'Julesjordan - Connie Perignon BBC Blowbang - 26.07.12 - 1080p WEBRip x265');
  assert.equal(first.size_bytes, Math.round(1.05 * 1024 ** 3));
  assert.equal(first.added_at, Date.parse('2026-06-13T00:00:00Z'));
  assert.equal(first.source, 'cilidog');
  assert.ok(first.source_url.endsWith(`/hash/${HASH_A}.html`));
  assert.ok(validMagnet(first.magnet));
});

test('ranking applies gates, resolution and size ordering', () => {
  const scene = {
    title: 'Alpha Beta Gamma', studio_name: 'TestStudio', actors: ['Jane Doe'],
    date_iso: '2024-01-02', duration: 1800,
  };
  const base = { added_at: null, seeders: null, source: 'cilidog', source_url: 'x' };
  const results = [
    { ...base, info_hash: HASH_B, title: 'TestStudio-Alpha Beta Gamma-Jane Doe-2024.01.02-1080p', size_bytes: 2 * 1024 ** 3, magnet: buildMagnet(HASH_B) },
    { ...base, info_hash: HASH_A, title: 'TestStudio-Alpha Beta Gamma-Jane Doe-2024.01.02-2160p', size_bytes: 4 * 1024 ** 3, magnet: buildMagnet(HASH_A) },
    { ...base, info_hash: HASH_C, title: 'TestStudio-Alpha Beta Gamma-Jane Doe-2024.01.02-720p', size_bytes: 1 * 1024 ** 3, magnet: buildMagnet(HASH_C) },
    { ...base, info_hash: HASH_D, title: 'TestStudio-Alpha Beta Gamma-Jane Doe-2024.01.02-2160p SAMPLE', size_bytes: 8 * 1024 ** 3, magnet: buildMagnet(HASH_D) },
    { ...base, info_hash: HASH_E, title: 'TestStudio-Alpha Beta Different-Jane Doe-2160p', size_bytes: 9 * 1024 ** 3, magnet: buildMagnet(HASH_E) },
    { ...base, info_hash: HASH_F, title: 'TestStudio-Alpha Beta Gamma-Jane Doe-2024.01.02-2160p', size_bytes: 100 * 1024 ** 2, magnet: buildMagnet(HASH_F) },
  ];
  const ranked = rankCandidates(scene, results, { limit: 5 });
  assert.equal(ranked.length, 3);
  assert.equal(ranked[0].info_hash, HASH_A);
  assert.equal(ranked[0].best, true);
  assert.equal(ranked[0].resolution, 2160);
  assert.equal(ranked[1].info_hash, HASH_B);
  assert.equal(ranked[2].info_hash, HASH_C);
  assert.ok(ranked.every(item => item.coverage >= 0.85));
  assert.ok(ranked.every(item => item.evidence.actor_hits.includes('Jane Doe')));
});

test('ranking rejects results without strong evidence', () => {
  const scene = { title: 'Unique Words Here', studio_name: 'OtherStudio', actors: ['Jane Doe'], duration: 1800 };
  const results = [{
    info_hash: HASH_A, title: 'Unique Words Here 2160p', size_bytes: 4 * 1024 ** 3,
    magnet: buildMagnet(HASH_A), source: 'cilodog', seeders: null, added_at: null, source_url: 'x',
  }];
  assert.deepEqual(rankCandidates(scene, results), []);
});

test('short titles expand to studio and actor queries', () => {
  const scene = { title: 'Scene 01', studio_name: 'TestStudio', actors: ['Mike Adriano', 'Jane Doe'] };
  const queries = buildPrimaryQueries(scene);
  assert.equal(queries[0], 'Scene 01');
  assert.ok(queries.includes('Scene 01 TestStudio'));
  assert.ok(queries.includes('Jane Doe TestStudio'));
  assert.ok(!queries.some(query => query.includes('Mike Adriano')));
});

test('only btih magnets are accepted', () => {
  assert.equal(validMagnet(buildMagnet(HASH_A)), true);
  assert.equal(validMagnet('https://example.com/file.torrent'), false);
  assert.equal(validMagnet('magnet:?xt=urn:btih:xyz'), false);
  assert.throws(() => buildMagnet('not-a-hash'), /INVALID_INFO_HASH/);
});

test('provider fallback returns bitsearch results when cilidog is blocked', async () => {
  const query = 'Fallback Probe 2026';
  const fetcher = async url => {
    if (String(url).includes('xn--tfr036ez7d')) throw Object.assign(new Error('blocked'), { code: 'BLOCKED' });
    if (String(url).includes('bitsearch.eu')) {
      return {
        text: JSON.stringify({
          results: [{
            infohash: HASH_A.toUpperCase(), title: 'Fallback Probe 2026 1080p',
            size: 2 * 1024 ** 3, seeders: 12, createdAt: '2026-01-01T00:00:00Z',
          }],
        }),
        url, status: 200,
      };
    }
    throw new Error(`unexpected ${url}`);
  };
  const results = await searchMagnet(query, { providers: ['cilidog', 'bitsearch'], fetchText: fetcher });
  assert.equal(results.length, 1);
  assert.equal(results[0].source, 'bitsearch');
  assert.equal(results[0].seeders, 12);
  assert.equal(results[0].info_hash, HASH_A);
});

test('searchScene merges the fallback queries and ranks the candidates', async () => {
  const scene = {
    title: 'Alpha Beta Gamma', studio_name: 'TestStudio', actors: ['Jane Doe'],
    date_iso: '2024-01-02', duration: 1800,
  };
  const calls = [];
  const fetcher = async url => {
    calls.push(String(url));
    if (String(url).includes('xn--tfr036ez7d')) {
      return { text: releaseHtml, url, status: 200 };
    }
    let query = '';
    try { query = new URL(url).searchParams.get('q') || ''; } catch { query = ''; }
    const hash = query.includes('Jane Doe') ? HASH_B : HASH_A;
    const title = query.includes('Jane Doe')
      ? 'TestStudio-Alpha Beta Gamma-Jane Doe-2024.01.02-1080p'
      : 'TestStudio-Alpha Beta Gamma-Jane Doe-2024.01.02-2160p';
    return {
      text: `<article class="resource"><h2><a href="/hash/${hash}.html">${title}</a></h2>
        <div class="resource-meta"><span>添加时间：2024-01-05</span><span>大小：2.00 GB</span></div></article>`,
      url, status: 200,
    };
  };
  const result = await searchScene(scene, { fetchText: fetcher, cache: false });
  assert.ok(result.queries.length >= 2);
  assert.ok(result.raw_count >= 1);
  assert.ok(result.candidates.length >= 1);
  assert.equal(result.candidates[0].best, true);
  assert.ok(calls.some(url => url.includes(encodeURIComponent('TestStudio'))));
});

test('anti-scrape spacing is repaired for matching', () => {
  assert.match(normalizeMagnetWords('Sophi a'), /sophia/);
  assert.match(normalizeMagnetWords('A ll A n a l'), /allanal/);
  assert.ok(magnetTokens('Isabel Love & Sweet Sophi a').includes('sophia'));
  assert.ok(!magnetTokens('Straight Up Anal 3').includes('anal3'));
});

test('scene identity extracts volume and scene number', () => {
  const identity = parseSceneIdentity({
    title: 'Straight Up Anal #03, Scene #02',
    movie_title: 'Straight Up Anal #03',
    series: 'Straight Up Anal',
  });
  assert.equal(identity.series_base, 'Straight Up Anal');
  assert.equal(identity.volume, 3);
  assert.equal(identity.scene_number, 2);
  assert.equal(identity.has_series, true);
  assert.equal(parseSceneIdentity({ title: 'Straight Up Anal, Scene #02', movie_title: 'Straight Up Anal' }).volume, null);
});

test('query plan uses actor/studio for generic titles and series volume for collections', () => {
  const generic = buildSearchQueryPlan({ title: 'Our Scenes', studio_name: 'AllAnal', date_iso: '2026-10-19', actors: ['Isabel Love'] });
  assert.ok(generic.some(item => item.kind === 'generic_actor_studio'));
  const collection = buildSearchQueryPlan({
    title: 'Straight Up Anal #03, Scene #02', movie_title: 'Straight Up Anal #03',
    series: 'Straight Up Anal', studio_name: 'Evil Angel', actors: ['August Taylor'],
  });
  assert.ok(collection.some(item => item.kind === 'series_volume' && item.query.includes('3')));
});

test('collection file list maps numeric files to the scene number', () => {
  const html = `<ul class="files">
    <li>Straight Up Anal 3 (540p)/50981_02_hd.mp4 · 880.3 MB</li>
    <li>Straight Up Anal 3 (540p)/50981_01_hd.mp4 · 696.5 MB</li>
    <li>Straight Up Anal 3 (540p)/Cover.jpg · 304.9 KB</li>
  </ul>`;
  const files = parseCilidogFiles(html);
  assert.equal(files.length, 3);
  assert.equal(files[0].size_bytes, Math.round(880.3 * 1024 ** 2));
  const scene = {
    title: 'Straight Up Anal #03, Scene #02', movie_title: 'Straight Up Anal #03',
    series: 'Straight Up Anal', actors: ['August Taylor'],
  };
  assert.equal(fileSceneNumber('50981_02_hd.mp4'), 2);
  const mapping = mapCollectionTarget(scene, files);
  assert.equal(mapping.target_file, '50981_02_hd.mp4');
  assert.equal(mapping.confidence, 'high');
  assert.equal(mapping.video_count, 2);
});

test('server-derived scene_number maps descriptive movie scenes into collections', () => {
  const identity = parseSceneIdentity({
    title: "Buxom Angela's Jugs And Butt Fucked", movie_title: 'Straight Up Anal #03',
    series: 'Straight Up Anal', scene_number: 2,
  });
  assert.equal(identity.scene_number, 2);
  assert.equal(identity.volume, 3);
  const scene = {
    title: "Buxom Angela's Jugs And Butt Fucked", movie_title: 'Straight Up Anal #03',
    series: 'Straight Up Anal', studio_name: 'Evil Angel', date_iso: '2017-01-09',
    duration: 0, actors: ['Angela White'], scene_number: 2,
  };
  const candidate = {
    info_hash: HASH_A, title: 'Straight Up Anal 3 (Evil Angel) Split Scenes',
    size_bytes: 3 * 1024 ** 3, magnet: buildMagnet(HASH_A), source: 'bitsearch',
    seeders: null, added_at: null, source_url: 'x',
  };
  const ranked = rankCandidates(scene, [candidate]);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].collection, true);
  const mapping = mapCollectionTarget(scene, [
    { path: 'Straight Up Anal 3 (540p)/50981_02_hd.mp4', name: '50981_02_hd.mp4', size_bytes: 900 },
    { path: 'Straight Up Anal 3 (540p)/50981_01_hd.mp4', name: '50981_01_hd.mp4', size_bytes: 800 },
  ]);
  assert.equal(mapping.target_file, '50981_02_hd.mp4');
});

test('ranking accepts a matching collection and rejects a wrong volume', () => {
  const scene = {
    title: 'Straight Up Anal #03, Scene #02', movie_title: 'Straight Up Anal #03',
    series: 'Straight Up Anal', studio_name: 'Evil Angel', date_iso: '2016-03-14', duration: 1800,
    actors: ['August Taylor'],
  };
  const base = { added_at: null, seeders: null, source: 'bitsearch', source_url: 'x' };
  const results = [
    { ...base, info_hash: HASH_A, title: 'Straight Up Anal 3 (Evil Angel) Split Scenes', size_bytes: 3 * 1024 ** 3, magnet: buildMagnet(HASH_A) },
    { ...base, info_hash: HASH_B, title: 'Straight Up Anal 02 (Scene 01)', size_bytes: 1 * 1024 ** 3, magnet: buildMagnet(HASH_B) },
  ];
  const ranked = rankCandidates(scene, results);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].kind, 'collection');
  assert.equal(ranked[0].collection, true);
});

test('query plan generates scene release date queries and ranking accepts exact scene releases', () => {
  const scene = {
    title: 'Taming Liliths Ass',
    studio_name: 'TrueAnal',
    studio_id: 'trueanal',
    actors: ['Lilith Grace'],
    date_iso: '2026-10-29',
  };
  const plan = buildSearchQueryPlan(scene);
  assert.ok(plan.some(item => item.kind === 'studio_date_actor' && item.query.includes('26 10 29')), 'should generate studio_date_actor');
  assert.ok(plan.some(item => item.kind === 'actor_studio' && item.query.includes('Lilith Grace TrueAnal')), 'should generate actor_studio');

  const base = { added_at: null, seeders: null, source: 'cilidog', source_url: 'x' };
  const candidates = [
    { ...base, info_hash: HASH_A, title: 'TrueAnal.26.10.29.Lilith.Grace.XXX.1080p.MP4-NBQ[XC]', size_bytes: 5 * 1024 ** 3, magnet: buildMagnet(HASH_A) },
    { ...base, info_hash: HASH_B, title: 'Unrelated.Scene.2024.1080p', size_bytes: 2 * 1024 ** 3, magnet: buildMagnet(HASH_B) },
  ];
  const ranked = rankCandidates(scene, candidates);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].info_hash, HASH_A);
  assert.equal(ranked[0].resolution, 1080);
  assert.ok(ranked[0].score >= 120, 'exact scene release should receive high score');
});

test('album series queries come first and cross-studio PervCity<->EvilAngel equivalent extracts target scene', async () => {
  const pervcityScene = {
    title: "Dirty Girl Juelz Ventura's First Anal Penetration",
    studio_name: 'PervCity',
    studio_id: 'pervcity',
    date_iso: '2014-04-25',
    duration: 4040,
    actors: ['Juelz Ventura'],
    equivalents: [{
      id: 'evilangel:b234a356da4b216c',
      studio_id: 'evilangel',
      studio_name: 'Evil Angel',
      title: 'Anal Intensity, Scene #01',
      movie_title: 'Anal Intensity',
      series: 'Anal Intensity',
      scene_number: 1,
      date_iso: '2011-11-14',
      duration: 4041,
    }],
  };

  const plan = buildSearchQueryPlan(pervcityScene);
  assert.equal(plan[0].query, 'Anal Intensity');
  assert.equal(plan[0].kind, 'series');
  assert.ok(plan.some(item => item.kind === 'series_actor' && item.query === 'Anal Intensity Juelz Ventura'));

  const fetcher = async url => {
    if (String(url).includes('xn--tfr036ez7d')) return { text: releaseHtml, url, status: 200 };
    if (String(url).includes(`/hash/${HASH_A}.html`)) {
      return {
        text: `<ul class="files">
          <li>Anal Intensity (2011)/Anal Intensity - Scene 01.mp4 · 1.45 GB</li>
          <li>Anal Intensity (2011)/Anal Intensity - Scene 02.mp4 · 1.52 GB</li>
        </ul>`,
        url, status: 200,
      };
    }
    return {
      text: `<article class="resource"><h2><a href="/hash/${HASH_A}.html">Anal Intensity (Evil Angel 2011) DVDRip</a></h2>
        <div class="resource-meta"><span>添加时间：2011-12-01</span><span>大小：5.20 GB</span></div></article>`,
      url, status: 200,
    };
  };

  const result = await searchScene(pervcityScene, { fetchText: fetcher, cache: false });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].kind, 'collection');
  assert.equal(result.candidates[0].target_file, 'Anal Intensity - Scene 01.mp4');
  assert.equal(result.candidates[0].mapping_confidence, 'high');
});

test('rejects wrong series volume and single-file merged full movie collections', async () => {
  const scene = {
    title: "Bangin' Assholes, Scene #02",
    movie_title: "Bangin' Assholes",
    series: "Bangin' Assholes",
    studio_name: 'Evil Angel',
    studio_id: 'evilangel',
    date_iso: '2015-05-28',
    duration: 2969,
    actors: ['Kate England', 'Pristine Edge'],
  };

  // 1. Volume 2 release must not match Volume 1 scene
  const vol2 = {
    info_hash: HASH_A,
    title: 'EvilAngel.Bangin.Assholes.2.XXX.1080p.MP4-KTR',
    size_bytes: 12.65 * 1024 ** 3,
    magnet: buildMagnet(HASH_A),
    source: 'cilidog',
    seeders: null, added_at: null, source_url: 'x',
  };
  assert.deepEqual(rankCandidates(scene, [vol2]), []);

  // 2. Even for Volume 1, a single merged 12.65GB file in a collection must be rejected
  const mapping = mapCollectionTarget(scene, [
    { path: 'evilangel.bangin.assholes.1.fullhd.mp4', name: 'evilangel.bangin.assholes.1.fullhd.mp4', size_bytes: 12.65 * 1024 ** 3 },
  ]);
  assert.equal(mapping.is_merged_full_movie, true);
  assert.equal(mapping.target_file, null);
  assert.equal(mapping.confidence, 'rejected');

  const fetcher = async url => {
    if (String(url).includes('xn--tfr036ez7d')) return { text: releaseHtml, url, status: 200 };
    if (String(url).includes(`/hash/${HASH_B}.html`)) {
      return {
        text: `<ul class="files"><li>evilangel.bangin.assholes.fullhd.mp4 · 12.65 GB</li></ul>`,
        url, status: 200,
      };
    }
    return {
      text: `<article class="resource"><h2><a href="/hash/${HASH_B}.html">Bangin Assholes (Evil Angel) Complete</a></h2>
        <div class="resource-meta"><span>添加时间：2015-06-01</span><span>大小：12.65 GB</span></div></article>`,
      url, status: 200,
    };
  };
  const searched = await searchScene(scene, { fetchText: fetcher, cache: false });
  assert.equal(searched.candidates.length, 0);
});

test('supports knaben, apibay and torrents-csv providers with mergeProviders', async () => {
  const fetcher = async url => {
    const u = String(url);
    if (u.includes('api.knaben.org')) {
      return {
        text: JSON.stringify({
          hits: [{
            hash: HASH_A,
            title: 'TrueAnal Demo Scene 2160p',
            bytes: 3.5 * 1024 ** 3,
            seeders: 25,
            date: '2026-11-20T00:00:00Z',
          }],
        }),
        url, status: 200,
      };
    }
    if (u.includes('apibay.org')) {
      return {
        text: JSON.stringify([{
          id: '12345',
          info_hash: HASH_B.toUpperCase(),
          name: 'TrueAnal Demo Scene 1080p',
          size: String(2.1 * 1024 ** 3),
          seeders: '12',
          added: '1763596800',
        }]),
        url, status: 200,
      };
    }
    if (u.includes('torrents-csv.com')) {
      return {
        text: JSON.stringify({
          torrents: [{
            infohash: HASH_C,
            name: 'TrueAnal Demo Scene 720p',
            size_bytes: 900 * 1024 ** 2,
            seeders: 3,
            created_unix: 1763596800,
          }],
        }),
        url, status: 200,
      };
    }
    throw new Error(`unexpected ${u}`);
  };

  const results = await searchMagnet('TrueAnal Demo Scene', {
    providers: ['knaben', 'apibay', 'torrents-csv'],
    fetchText: fetcher,
    mergeProviders: true,
    cache: false,
  });
  assert.equal(results.length, 3);
  assert.deepEqual(results.map(r => r.source).sort(), ['apibay', 'knaben', 'torrents-csv']);
  assert.equal(results.find(r => r.source === 'knaben').seeders, 25);
  assert.equal(results.find(r => r.source === 'apibay').info_hash, HASH_B);
});

test('rankOptimalSource penalizes suspicious low-bitrate fake 2160p and rewards healthy sources', () => {
  const scene = { duration: 2400 };
  const ranked = rankOptimalSource(scene, [
    {
      info_hash: HASH_A, title: 'Fake 2160p Tiny', resolution: 2160, resolution_rank: 4,
      size_bytes: 250 * 1024 ** 2, seeders: 2, kind: 'single', score: 110, date_delta_days: 0,
    },
    {
      info_hash: HASH_B, title: 'Healthy 1080p', resolution: 1080, resolution_rank: 3,
      size_bytes: 2.4 * 1024 ** 3, seeders: 22, kind: 'single', score: 110, date_delta_days: 0,
    },
  ]);
  assert.equal(ranked[0].info_hash, HASH_B);
  assert.equal(ranked[0].optimal, true);
  assert.ok(ranked[0].optimal_reason.includes('1080p'));
  assert.equal(ranked[1].suspicious_bitrate, true);
});

