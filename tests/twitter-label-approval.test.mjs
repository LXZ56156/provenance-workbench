import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApprovalDraft } from '../scripts/lib/twitter-label-approval.mjs';

const SHA1 = 'A'.repeat(40);
const task = {
  task_id: 'TW-9000', status: 'hold', sha1: SHA1,
  members: [{ review_id: 'TW-9000', file_id: 'VP-file-1', path: 'My Twitter/a.mp4' }],
};
const result = {
  task_id: 'TW-9000', frames: ['runs/x/frames/TW-9000-1s.png'],
  best: { scene_id: 'scene:1', title: 'Scene One', url: 'https://example.com/1', previews: ['p1.jpg'] },
  candidates: [{ scene_id: 'scene:1', title: 'Scene One', url: 'https://example.com/1', previews: ['p1.jpg'] }],
  decision: 'auto_accept',
};
const label = {
  task_id: 'TW-9000', label: 'correct', scene_id: 'scene:1', judged_scene_id: 'scene:1',
  auto_scene_id: 'scene:1', auto_decision: 'auto_accept', label_scope: 'auto',
  task_revision: 7, sha1: SHA1, file_id: 'VP-file-1',
  updated_at_utc: '2026-10-27T00:00:00.000Z',
};

test('correct labels produce a pending draft with exact task identity', () => {
  const draft = buildApprovalDraft({ label, task, result, runId: 'twitter-match-current' });
  assert.equal(draft.status, 'pending');
  assert.equal(draft.task_id, 'TW-9000');
  assert.equal(draft.candidate_id, 'scene:1');
  assert.equal(draft.sha1, SHA1);
  assert.equal(draft.file_id, 'VP-file-1');
  assert.deepEqual(draft.target_frame_refs, ['runs/x/frames/TW-9000-1s.png']);
  assert.equal(draft.checks.find(check => check.name === 'age_authorization_evidence').ok, false);
  assert.equal(draft.cloud_writes, 0);
  assert.equal(draft.archive_approval_written, false);
});

test('wrong or untraceable labels are rejected, never pending', () => {
  const wrong = buildApprovalDraft({ label: { ...label, label: 'wrong' }, task, result, runId: 'r' });
  assert.equal(wrong.status, 'rejected');
  assert.equal(wrong.checks.find(check => check.name === 'label_correct').ok, false);

  const missingScene = buildApprovalDraft({ label: { ...label, scene_id: 'scene:404', judged_scene_id: 'scene:404' }, task, result, runId: 'r' });
  assert.equal(missingScene.status, 'rejected');
  assert.equal(missingScene.checks.find(check => check.name === 'candidate_present').ok, false);

  const archived = buildApprovalDraft({ label, task: { ...task, status: 'archived' }, result, runId: 'r' });
  assert.equal(archived.status, 'rejected');
  assert.equal(archived.checks.find(check => check.name === 'task_not_archived').ok, false);
});

test('missing sha1/file id fails closed', () => {
  const draft = buildApprovalDraft({ label: { ...label, sha1: null, file_id: null }, task: { ...task, sha1: null, members: [] }, result, runId: 'r' });
  assert.equal(draft.status, 'rejected');
  assert.equal(draft.checks.find(check => check.name === 'sha1_present').ok, false);
  assert.equal(draft.checks.find(check => check.name === 'file_id_present').ok, false);
});
