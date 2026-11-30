import test from 'node:test';
import assert from 'node:assert/strict';
import { evilAngelRowsFromHits, parseEvilAngelConfig, searchEvilAngel } from '../scripts/lib/evilangel-search.mjs';

test('EvilAngel public config and hit mapping produce canonical scene URLs', () => {
  const config = parseEvilAngelConfig(`window.env = {"api":{"algolia":{"applicationID":"APP","apiKey":"KEY"}}};
    "searchIndex":"all_scenes","title":"Videos"`);
  assert.deepEqual(config, { applicationId: 'APP', apiKey: 'KEY', index: 'all_scenes' });
  const rows = evilAngelRowsFromHits([{ clip_id: 120612, title: "Alyssa's Nasty Anal Lesson",
    url_title: 'Alyssas-Nasty-Anal-Lesson', segment: 'evilangel', release_date: '2021-01-01',
    female_actors: [{ name: 'Alyssa Cole' }], actors: [{ name: 'Alyssa Cole' }, { name: 'Mike Adriano' }] }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].url, 'https://www.evilangel.com/en/video/evilangel/Alyssas-Nasty-Anal-Lesson/120612');
  assert.equal(rows[0].platform_id, 'evilangel');
  assert.match(rows[0].snippet, /Alyssa Cole/);
});

test('EvilAngel search uses the public page config and never returns member URLs', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === 'https://www.evilangel.com/en/videos') {
      return { ok: true, status: 200, async text() {
        return '"applicationID":"APP","apiKey":"KEY" "searchIndex":"all_scenes","title":"Videos"';
      } };
    }
    return { ok: true, status: 200, async json() {
      return { nbHits: 1, hits: [{ clip_id: 120612, title: 'Alyssa', url_title: 'Alyssa', segment: 'evilangel' }] };
    } };
  };
  const result = await searchEvilAngel('Alyssa Cole', { fetchImpl });
  assert.equal(result.rows.length, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.referer, undefined);
  assert.equal(calls[1].options.headers.referer, 'https://www.evilangel.com/en/videos');
  assert.equal(result.rows[0].url.includes('/member/'), false);
});
