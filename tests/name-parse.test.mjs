import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeName, stripNoise, parseDate, parseResolution,
  parseName, createNameParser, buildArchiveName,
} from '../scripts/lib/name-parse.mjs';

const performers = [
  { name: 'Alexa Chains' },
  { name: 'Chloe Cherry' },
  { name: 'Elsa Jean' },
  { name: 'Mike Adriano' },
  { name: 'Kenzie Reeves' },
  { name: 'Lexi Lore' },
  { name: 'Myra Moans' },
  { name: 'Jillian Janson' },
];
const studios = [
  { name: 'Dirty Auditions', aliases: ['dirtyauditions'] },
  { name: 'Evil Angel', aliases: ['evilangel'] },
  { name: 'Nympho', aliases: ['nympho'] },
  { name: 'TrueAnal', aliases: ['trueanal', 'true anal'] },
  { name: 'AllAnal', aliases: ['allanal', 'all anal'] },
];
const parser = createNameParser({ performers, studios });

test('normalizeName folds accents, separators and media extensions', () => {
  assert.equal(normalizeName('Èvil.Angel_2024-11-01.mp4'), 'evil angel 2024 11 01');
  assert.equal(normalizeName('Chloe’s Anal & A2M Debauchery.mkv'), 'chloes anal a2m debauchery');
  assert.equal(normalizeName(''), '');
});

test('stripNoise removes handles, platform markers, codecs and resolutions', () => {
  const cleaned = stripNoise("EvilAngel-Title-TwitterClip-@iiksse-Post2026.10.04-1080p-x265.mp4");
  assert.ok(!/@|TwitterClip|1080p|x265/i.test(cleaned), cleaned);
  assert.match(cleaned, /EvilAngel-Title/);
});

test('parseDate recognises every supported format and prefers release dates', () => {
  assert.equal(parseDate('2024.12.07'), '2024-12-07');
  assert.equal(parseDate('24.12.07'), '2024-12-07');
  assert.equal(parseDate('2024-12-07'), '2024-12-07');
  assert.equal(parseDate('07.12.2024'), '2024-12-07');
  assert.equal(parseDate('Post2026.10.16'), '2026-10-16');
  assert.equal(parseDate('Post2026.10.04-Release2018.06.10'), '2018-06-10');
  assert.equal(parseDate('2024.13.01'), null);
  assert.equal(parseDate('no date here'), null);
});

test('parseResolution maps 4K, p-suffix and dimension tokens to heights', () => {
  assert.equal(parseResolution('2160p'), 2160);
  assert.equal(parseResolution('4K'), 2160);
  assert.equal(parseResolution('1080p'), 1080);
  assert.equal(parseResolution('720p'), 720);
  assert.equal(parseResolution('544p'), 544);
  assert.equal(parseResolution('3840x2160'), 2160);
  assert.equal(parseResolution('1080р'), 1080, 'Cyrillic р is common in torrent names');
  assert.equal(parseResolution('no resolution'), null);
});

test('parseName reads a canonical My Pack name without guessing', () => {
  const parsed = parser.parseName('DirtyAuditions-Alexa’s Up For The Challenge-Alexa Chains-2024.11.01-2160p.mp4');
  assert.equal(parsed.studio, 'Dirty Auditions');
  assert.equal(parsed.title, 'Alexa’s Up For The Challenge');
  assert.deepEqual(parsed.actors, ['Alexa Chains']);
  assert.equal(parsed.date, '2024-11-01');
  assert.equal(parsed.resolution, 2160);
  assert.equal(parsed.isClip, false);
  assert.equal(parsed.confidence, 'high');
});

test('parseName reads a My Twitter clip, strips handles and prefers the release date', () => {
  const name = "EvilAngel-Gaping Chloe's Anal & A2M Debauchery-Chloe Cherry-TwitterClip-@iiksse-Post2026.10.04-Release2018.06.10-1080p.mp4";
  const parsed = parser.parseName(name);
  assert.equal(parsed.studio, 'Evil Angel');
  assert.equal(parsed.title, "Gaping Chloe's Anal & A2M Debauchery");
  assert.deepEqual(parsed.actors, ['Chloe Cherry']);
  assert.equal(parsed.date, '2018-06-10', 'Post date must not win over Release date');
  assert.equal(parsed.resolution, 1080);
  assert.equal(parsed.isClip, true);
  const archive = buildArchiveName(parsed);
  assert.equal(archive, "Evil Angel-Gaping Chloe's Anal & A2M Debauchery-Chloe Cherry-TwitterClip-2018.06.10-1080p.mp4");
  assert.ok(!archive.includes('@iiksse'));
});

test('parseName keeps multiple performers in order', () => {
  const parsed = parser.parseName(
    'EvilAngel-Teen Slut Tryouts, Scene #02-Elsa Jean&Mike Adriano-TwitterClip-@goonietoon09-Post2026.09.30-Release2016.06.13-1080p.mp4');
  assert.deepEqual(parsed.actors, ['Elsa Jean', 'Mike Adriano']);
  assert.equal(parsed.title, 'Teen Slut Tryouts, Scene #02');
  assert.equal(parsed.date, '2016-06-13');
});

test('Twitter clips without a release date leave date empty instead of using the post date', () => {
  const parsed = parser.parseName(
    'EvilAngel-Some Title-Chloe Cherry-TwitterClip-@someone-Post2026.10.04-1080p.mp4');
  assert.equal(parsed.isClip, true);
  assert.equal(parsed.date, null);
});

test('parseName reads dotted torrent names and parent-directory context', () => {
  const torrent = parser.parseName('evilangel.20.06.07.kenzie.reeves.and.lexi.lore.oily.anal.4k.mp4');
  assert.equal(torrent.studio, 'Evil Angel');
  assert.equal(torrent.date, '2020-06-07');
  assert.deepEqual(torrent.actors, ['Kenzie Reeves', 'Lexi Lore']);
  assert.equal(torrent.title, 'oily anal');
  assert.equal(torrent.resolution, 2160);

  const parented = parser.parseName('Scene_01_1080p.mp4', { parentName: 'Rectal Romance 2 (720p)' });
  assert.equal(parented.title, 'Rectal Romance 2');
  assert.equal(parented.resolution, 1080, 'name resolution wins over parent');
  assert.equal(parented.studio, null);

  const archiveName = parser.parseName('TrueAnal-Emma’s First Anal-Emma Starletto-2020.02.27-1080p.mp4', {
    parentName: 'TrueAnal.Complete.SiteRip.1080p.2017-2020_Part_0',
  });
  assert.equal(archiveName.studio, 'TrueAnal');
});

test('parseName works without dictionaries but reports lower confidence', () => {
  const parsed = parseName('SomeStudio-Some Title-Some Actor-2024.05.06-720p.mp4');
  assert.match(parsed.title, /Some Title/);
  assert.equal(parsed.date, '2024-05-06');
  assert.equal(parsed.resolution, 720);
  assert.equal(parsed.confidence, 'low');
  assert.deepEqual(parsed.actors, []);
});

test('buildArchiveName refuses names without studio or title evidence', () => {
  assert.throws(() => buildArchiveName({ title: 'Only Title' }), /NAMING_MISSING_EVIDENCE/);
  assert.throws(() => buildArchiveName({ studio: 'Studio Only' }), /NAMING_MISSING_EVIDENCE/);
});
