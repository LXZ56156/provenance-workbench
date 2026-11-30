import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  feedbackExcludesResult, feedbackForTask, filterResultsByFeedback, recordLabelFeedback,
} from '../scripts/lib/search-feedback.mjs';

test('wrong labels exclude the exact candidate and a later correct label supersedes it', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'search-feedback-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const wrong = { label: 'wrong', scene_id: 'scene-1', candidate_url: 'https://tour.analonly.com/scenes/bad-scene',
    candidate_title: 'Bad Scene', notes: 'not this one' };
  let feedback = recordLabelFeedback(root, 'TW-9100', wrong, { provider: 'analonly' });
  assert.equal(feedback.counts.wrong, 1);
  assert.equal(feedback.excluded_scene_ids.includes('scene-1'), true);
  assert.equal(feedbackExcludesResult(feedback, { scene_id: 'scene-1',
    url: 'https://tour.analonly.com/scenes/bad-scene' }), true);
  assert.equal(feedbackExcludesResult(feedback, { scene_id: 'scene-2',
    url: 'https://tour.analonly.com/scenes/good-scene' }), false);
  const correct = { label: 'correct', scene_id: 'scene-1', candidate_url: 'https://tour.analonly.com/scenes/bad-scene',
    candidate_title: 'Bad Scene' };
  feedback = recordLabelFeedback(root, 'TW-9100', correct);
  assert.equal(feedback.counts.wrong, 0);
  assert.equal(feedbackExcludesResult(feedback, { scene_id: 'scene-1',
    url: 'https://tour.analonly.com/scenes/bad-scene' }), false);
});

test('feedback falls back to existing label files and filters result sets', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'search-feedback-label-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const labelsDir = path.join(root, 'labels');
  await fs.mkdir(labelsDir, { recursive: true });
  await fs.writeFile(path.join(labelsDir, 'TW-9101.json'), JSON.stringify({
    schema_version: 1, task_id: 'TW-9101', label: 'wrong', scene_id: 'scene-x',
    candidate_url: 'https://www.evilangel.com/en/video/evilangel/Wrong/1',
    candidate_title: 'Wrong', notes: '',
  }));
  const feedback = feedbackForTask(root, 'TW-9101', { labelsDir: 'labels' });
  assert.equal(feedback.counts.wrong, 1);
  assert.equal(feedback.wrong_providers.length, 0, 'label file does not store a provider');
  const rows = filterResultsByFeedback([
    { scene_id: 'scene-x', url: 'https://www.evilangel.com/en/video/evilangel/Wrong/1', title: 'Wrong' },
    { scene_id: 'scene-y', url: 'https://www.evilangel.com/en/video/evilangel/Right/2', title: 'Right' },
  ], feedback);
  assert.deepEqual(rows.map(row => row.scene_id), ['scene-y']);
});

test('segment label fallback keeps the segment start and candidate identity', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'search-feedback-segment-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const labelsDir = path.join(root, 'labels');
  await fs.mkdir(labelsDir, { recursive: true });
  await fs.writeFile(path.join(labelsDir, 'TW-9102.segments.json'), JSON.stringify({
    schema_version: 1, task_id: 'TW-9102', segments: {
      '10': { label: 'wrong', scene_id: 'analonly:bad', candidate_url: 'https://tour.analonly.com/scenes/bad',
        audit_title: 'Bad Scene' },
    },
  }));
  const feedback = feedbackForTask(root, 'TW-9102', { labelsDir: 'labels' });
  assert.equal(feedback.counts.wrong, 1);
  assert.equal(feedback.wrong_by_segment[0].segment_start_seconds, 10);
  assert.equal(feedback.wrong_by_segment[0].scene_id, 'analonly:bad');
  assert.equal(feedbackExcludesResult(feedback, { scene_id: 'analonly:bad',
    url: 'https://tour.analonly.com/scenes/bad' }), true);
});
