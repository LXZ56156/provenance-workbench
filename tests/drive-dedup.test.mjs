import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  loadCoStarWhitelist,
  runFullDedupAudit,
  detectL1ExactDuplicates,
  detectL2QualityDuplicates,
  detectL3SubsumedClips,
  isProtectedPath,
} from '../scripts/lib/drive-dedup.mjs';
import { openDriveState, upsertCloudFile, upsertSceneCloud } from '../scripts/lib/drive-state.mjs';

function makeTempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-dedup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

test('L1 exact dedup respects co-star whitelist while catching same-folder and staging duplicates', t => {
  const root = makeTempRoot(t);
  fs.mkdirSync(path.join(root, 'data/cloud-organize'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data/cloud-organize/co-star-links.json'), JSON.stringify({
    links: [
      { scene_id: 'allanal:duo', actors: ['Alice Star', 'Bella Star'], source_file_id: 'f-a1' },
    ],
  }));

  const db = openDriveState(path.join(root, 'drive-state.sqlite'));
  try {
    // 1. Whitelisted co-star pair across Alice Star & Bella Star
    upsertCloudFile(db, {
      file_id: 'f-a1', name: 'Duo.mp4', path: 'Actress/Alice Star/Duo.mp4', size: 2_000_000_000, sha1: 'SHA_DUO',
    });
    upsertCloudFile(db, {
      file_id: 'f-b1', name: 'Duo.mp4', path: 'Actress/Bella Star/Duo.mp4', size: 2_000_000_000, sha1: 'SHA_DUO',
    });

    // 2. Same-folder copy (_2) -> safe_auto
    upsertCloudFile(db, {
      file_id: 'f-s1', name: 'Solo - 1080p.mp4', path: 'Actress/Clara/Solo - 1080p.mp4', size: 1_500_000_000, sha1: 'SHA_SOLO', height: 1080,
    });
    upsertCloudFile(db, {
      file_id: 'f-s2', name: 'Solo - 1080p_2.mp4', path: 'Actress/Clara/Solo - 1080p_2.mp4', size: 1_500_000_000, sha1: 'SHA_SOLO', height: 1080,
    });

    // 3. Staging copy in My Pack superseded by Actress/ -> safe_auto
    upsertCloudFile(db, {
      file_id: 'f-m1', name: 'Archived - 1080p.mp4', path: 'Actress/Diana/Archived - 1080p.mp4', size: 1_200_000_000, sha1: 'SHA_STAGE', height: 1080,
    });
    upsertCloudFile(db, {
      file_id: 'f-m2', name: 'raw_pack.mp4', path: 'My Pack/raw_pack.mp4', size: 1_200_000_000, sha1: 'SHA_STAGE', height: 1080,
    });

    const whitelist = loadCoStarWhitelist(root);
    const groups = detectL1ExactDuplicates(db, { whitelist });
    assert.equal(groups.length, 3);

    const duo = groups.find(g => g.key_hash.startsWith('SHA_DUO'));
    assert.equal(duo.subtype, 'whitelisted_costar');
    assert.equal(duo.safety, 'whitelisted');
    assert.equal(duo.targets.length, 0);
    assert.equal(duo.reclaimable_bytes, 0);

    const solo = groups.find(g => g.key_hash.startsWith('SHA_SOLO'));
    assert.equal(solo.safety, 'safe_auto');
    assert.equal(solo.keep_file_id, 'f-s1');
    assert.deepEqual(solo.targets.map(x => x.file_id), ['f-s2']);

    const staged = groups.find(g => g.key_hash.startsWith('SHA_STAGE'));
    assert.equal(staged.safety, 'safe_auto');
    assert.equal(staged.keep_file_id, 'f-m1');
    assert.deepEqual(staged.targets.map(x => x.file_id), ['f-m2']);
  } finally {
    db.close();
  }
});

test('L2 detects lower-res duplicates and L3 detects subsumed My Twitter clips', t => {
  const root = makeTempRoot(t);
  const db = openDriveState(path.join(root, 'drive-state.sqlite'));
  const exDb = new DatabaseSync(path.join(root, 'explorer.sqlite'));
  try {
    upsertCloudFile(db, {
      file_id: 'v-4k', name: 'Scene - 2160p.mp4', path: 'Actress/Eva/Scene - 2160p.mp4', size: 5_000_000_000, sha1: 'SHA_4K', height: 2160,
    });
    upsertSceneCloud(db, { scene_id: 'trueanal:s1', file_id: 'v-4k', tier: 'complete', score: 1.0 });
    upsertCloudFile(db, {
      file_id: 'sem-1', name: 'TrueAnal - Big Scene - Eva - 2026-01-01 - 2160p.mp4',
      path: 'Actress/Eva/TrueAnal - Big Scene - Eva - 2026-01-01 - 2160p.mp4', size: 4_000_000_000, sha1: 'SHA_S1', height: 2160,
    });
    upsertCloudFile(db, {
      file_id: 'sem-2', name: 'TrueAnal - Big Scene - Eva - 2026-01-01 - 720p.mp4',
      path: '片库补全/TrueAnal - Big Scene - Eva - 2026-01-01 - 720p.mp4', size: 700_000_000, sha1: 'SHA_S2', height: 720,
    });
    exDb.exec('CREATE TABLE scenes (id TEXT, title TEXT, studio_name TEXT, actors_json TEXT);');
    exDb.prepare('INSERT INTO scenes VALUES (?, ?, ?, ?)').run('trueanal:s1', 'Big Scene', 'TrueAnal', '["Eva"]');

    const l2 = detectL2QualityDuplicates(db, { explorerDb: exDb });
    assert.equal(l2.length, 1);
    assert.equal(l2[0].keep_file_id, 'sem-1');
    assert.equal(l2[0].safety, 'plan_only');
    assert.deepEqual(l2[0].targets.map(x => x.file_id), ['sem-2']);

    upsertCloudFile(db, {
      file_id: 'tw-clip-1', name: 'TW-0001.mp4', path: 'My Twitter/TW-0001.mp4', size: 15_000_000, sha1: 'SHA_CLIP',
    });
    fs.mkdirSync(path.join(root, 'runs/twitter-match-current'), { recursive: true });
    fs.writeFileSync(path.join(root, 'runs/twitter-match-current/results.json'), JSON.stringify({
      tasks: [{ task_id: 'TW-0001', file_id: 'tw-clip-1', auto: { auto_scene_match: true, scene_id: 'trueanal:s1' } }],
    }));
    const l3 = detectL3SubsumedClips(db, { root });
    assert.equal(l3.length, 1);
    assert.equal(l3[0].subtype, 'subsumed_by_complete');
    assert.deepEqual(l3[0].targets.map(x => x.file_id), ['tw-clip-1']);

    // Also match via sha1 + task_name when results.json omits file_id (real schema)
    upsertCloudFile(db, {
      file_id: 'tw-clip-sha', name: 'Random Handle - Clip.mp4', path: 'My Twitter/Random Handle - Clip.mp4', size: 12_000_000, sha1: 'SHA_CLIP_2',
    });
    fs.writeFileSync(path.join(root, 'runs/twitter-match-current/results.json'), JSON.stringify({
      tasks: [{ task_id: 'TW-0002', task_name: 'Random Handle - Clip.mp4', sha1: 'SHA_CLIP_2', auto: { auto_scene_match: true, scene_id: 'trueanal:s1' } }],
    }));
    const l3Sha = detectL3SubsumedClips(db, { root });
    assert.equal(l3Sha.length, 1);
    assert.deepEqual(l3Sha[0].targets.map(x => x.file_id), ['tw-clip-sha']);
  } finally {
    exDb.close();
    db.close();
  }
});

test('L4 hygiene finds empty folders and sample/ad junk while protecting Illustrations and Hegre-Art', t => {
  const root = makeTempRoot(t);
  const db = openDriveState(path.join(root, 'drive-state.sqlite'));
  try {
    upsertCloudFile(db, { file_id: 'dir-empty', name: 'EmptyTemp', path: 'My Pack/EmptyTemp', kind: 'folder' });
    upsertCloudFile(db, { file_id: 'dir-ill', name: 'Illustrations', path: 'Illustrations', kind: 'folder' });
    upsertCloudFile(db, { file_id: 'img-ill', name: 'art1.jpg', path: 'Illustrations/art1.jpg', kind: 'file', size: 500_000 });
    upsertCloudFile(db, { file_id: 'hegre', name: 'Hegre-Art.com_promo.txt', path: 'Hegre-Art.com/Hegre-Art.com_promo.txt', kind: 'file', size: 1200 });
    upsertCloudFile(db, { file_id: 'seed-torrent', name: 'collection.torrent', path: '种子/种子/collection.torrent', kind: 'file', size: 120_000 });
    upsertCloudFile(db, { file_id: 'f-sample', name: 'scene-sample.mp4', path: 'My Pack/scene-sample.mp4', kind: 'file', size: 10_000_000 });
    upsertCloudFile(db, { file_id: 'f-rarbg', name: 'RARBG_DO_NOT_MIRROR.txt', path: 'My Pack/RARBG_DO_NOT_MIRROR.txt', kind: 'file', size: 200 });

    assert.equal(isProtectedPath('Illustrations/art1.jpg'), true);
    assert.equal(isProtectedPath("⚪'s games/save.bin"), true);
    assert.equal(isProtectedPath('Hegre-Art.com/set/01.jpg'), true);
    assert.equal(isProtectedPath('iPhone/IMG_001.JPG'), true);
    assert.equal(isProtectedPath('种子/种子/collection.torrent'), true);

    const report = runFullDedupAudit(db, { root });
    const l4 = report.groups.filter(g => g.level === 'L4');
    const subtypes = l4.map(g => g.subtype).sort();
    assert.deepEqual(subtypes, ['ad_or_txt_junk', 'empty_folder', 'sample_clip']);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dedup_groups').get().n, 3);
  } finally {
    db.close();
  }
});
