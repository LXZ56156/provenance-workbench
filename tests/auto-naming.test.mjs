import test from 'node:test';
import assert from 'node:assert/strict';
import { buildArchiveName, cleanField, normaliseDate, normaliseResolution } from '../scripts/lib/auto-naming.mjs';

test('My Twitter name follows studio-title-performers-TwitterClip-date-resolution', () => {
  assert.equal(buildArchiveName({
    studio: 'TrueAnal', title: 'Butthole Pleasures With Daisy', performers: ['Daisy Stone'],
    date: '2026-10-21', resolution: '1080', extension: '.mp4',
  }), 'TrueAnal-Butthole Pleasures With Daisy-Daisy Stone-TwitterClip-2026.10.21-1080p.mp4');
});

test('handles are omitted, multiple performers joined and missing fields are not guessed', () => {
  const name = buildArchiveName({ studio: 'EvilAngel', title: 'Gaping Casey', performers: ['Casey Calvert', '@handle', 'Casey Calvert'],
    date: null, resolution: null, extension: 'mp4' });
  assert.equal(name, 'EvilAngel-Gaping Casey-Casey Calvert-TwitterClip.mp4');
  assert.ok(!name.includes('@'));
});

test('forbidden characters become single hyphens and trailing dots/spaces are removed', () => {
  assert.equal(cleanField('Fuck/BJ: Scene #01? '), 'Fuck-BJ-Scene #01');
  assert.equal(buildArchiveName({ studio: 'A/B', title: 'C:D', performers: [], date: '2026-1-2', resolution: 720, extension: '.mkv' }),
    'A-B-C-D-TwitterClip-2026.01.02-720p.mkv');
});

test('invalid dates/resolutions are omitted, missing evidence throws', () => {
  assert.equal(normaliseDate('24th Oct 2016'), '');
  assert.equal(normaliseDate('2026-13-40'), '');
  assert.equal(normaliseResolution('4k'), '');
  assert.throws(() => buildArchiveName({ title: 'Only title' }), /NAMING_MISSING_EVIDENCE/);
  assert.throws(() => buildArchiveName({ studio: 'A', title: 'B', extension: 'mp4.exe' }), /NAMING_INVALID_EXTENSION/);
});
