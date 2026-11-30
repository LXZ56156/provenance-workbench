import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReviewServer, reviewAddress } from '../scripts/lib/review-workbench.mjs';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-workbench-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function fixture(root) {
  fs.mkdirSync(path.join(root, 'frames'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data/previews'), { recursive: true });
  fs.writeFileSync(path.join(root, 'frames/f1.png'), Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  fs.writeFileSync(path.join(root, 'data/previews/c1.jpg'), Buffer.from('ffd8ffe000104a464946', 'hex'));
  const queue = {
    schema_version: 1, run_id: 'review-test', counts: { visual: 1 }, items: [{
      task_id: 'TW-9001', review_type: 'visual', auto_status: 'needs_review', reason: 'visual_not_confirmed',
      candidate_url: 'https://example.com/scene', candidate_title: 'Scene One',
      candidate_preview_path: 'data/previews/c1.jpg', proposed_name: 'TrueAnal-Scene One-1080p.mp4',
      frames: ['frames/f1.png'], visual_rank: 1,
      candidate_reviews: [{ url: 'https://example.com/scene', title: 'Scene One', score: 100,
        signals: { sift_inliers: 10, sift_good: 20, edge: 0.6 }, auto_confirm_eligible: false, error: null,
        preview_images: ['data/previews/c1.jpg'] }],
    }],
  };
  const file = path.join(root, 'review-queue.json');
  fs.writeFileSync(file, JSON.stringify(queue));
  return file;
}

test('workbench writes visual-result and only explicit approval, never cloud', async t => {
  const root = temporary(t);
  const queueFile = fixture(root);
  const server = await createReviewServer({ root, queueFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = reviewAddress(server);
  const page = await (await fetch(`${base}/`)).text();
  assert.match(page, /复核工作台/);
  const queue = await (await fetch(`${base}/api/queue`)).json();
  assert.equal(queue.items.length, 1);
  assert.equal(queue.queue_path, 'review-queue.json');

  const weak = await fetch(`${base}/api/decision`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9001', decision: 'visual_confirmed', dimensions: { face: true } }) });
  assert.equal(weak.status, 400);

  const confirmed = await fetch(`${base}/api/decision`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9001', decision: 'visual_confirmed',
      dimensions: { face: true, clothing: true }, key_conflicts: 0, notes: 'face and clothing match' }) });
  assert.equal(confirmed.status, 200);
  const visualFile = path.join(root, 'research/items/TW-9001/visual-result.json');
  const visual = JSON.parse(fs.readFileSync(visualFile, 'utf8'));
  assert.equal(visual.decision, 'visual_confirmed');
  assert.equal(visual.strong_matches, 2);
  assert.equal(visual.cloud_writes, undefined);
  assert.equal(fs.existsSync(path.join(root, 'research/items/TW-9001/archive-approval.json')), false);

  const noConfirm = await fetch(`${base}/api/approve`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9001' }) });
  assert.equal(noConfirm.status, 400);
  const approved = await fetch(`${base}/api/approve`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9001', confirm: 'APPROVE' }) });
  assert.equal(approved.status, 200);
  const approval = JSON.parse(fs.readFileSync(path.join(root, 'research/items/TW-9001/archive-approval.json'), 'utf8'));
  assert.equal(approval.status, 'approved');
  assert.equal(approval.cloud_writes, 0);
  const second = await fetch(`${base}/api/approve`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9001', confirm: 'APPROVE' }) });
  assert.equal(second.status, 409);
});

test('workbench rejects path traversal and non-confirm decisions cannot be approved', async t => {
  const root = temporary(t);
  const queueFile = fixture(root);
  fs.writeFileSync(path.join(root, 'secret.txt'), 'secret');
  const server = await createReviewServer({ root, queueFile });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = reviewAddress(server);
  const traversal = await fetch(`${base}/api/image?path=${encodeURIComponent('../../secret.txt')}`);
  assert.equal(traversal.status, 403);
  const rejected = await fetch(`${base}/api/decision`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9001', decision: 'rejected', dimensions: {} }) });
  assert.equal(rejected.status, 200);
  const approve = await fetch(`${base}/api/approve`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task_id: 'TW-9001', confirm: 'APPROVE' }) });
  assert.equal(approve.status, 409);
});
