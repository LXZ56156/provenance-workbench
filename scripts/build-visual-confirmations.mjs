#!/usr/bin/env node
/** Write per-task visual confirmation records from the catalog-first review. */
import fs from 'node:fs/promises';
import path from 'node:path';

const runId = 'catalog-first-20261022-01';
const base = path.join('runs', runId, 'coordinator');
const worker = path.join('runs', runId, 'workers', 'visual_confirm');
await fs.mkdir(worker, { recursive: true });
const now = new Date().toISOString();

const scenes = {
  'TW-0052': { clip: '120757', title: "Six-Foot Amazonian's Porn Audition", movie: 'Slut Auditions #02',
    series: 'Slut Auditions', performers: ['Elena Koshka'], release: '2016-11-14', runtime: '57:34', seconds: 3454,
    page: 'https://www.evilangel.com/en/video/evilangel/Six-Foot-Amazonians-Porn-Audition/120757',
    preview: 'https://transform.gammacdn.com/movies/50475/50475_02/previews/2/128/top_1_960x544/50475_02_01.jpg',
    preview_sha256: '8e2f15a062fbab987ee801c6963043bc318e187fa29289343978ecfb426740d4',
    locals: [{ file_id: 'VP-wSIoMGHtBL9T32LVSICnjo2', sha1: 'D3D3D775AB50F828C1FC77F7EF4CAB0F0C6628D1', duration: 3455, resolution: '3840x2160' }],
    frames: [
      ['runs/my-twitter-archive-20261014/workers/worker_tw0052/TW0052-00005p000s.png', 5, '0bded5e91eb121990d401a55b684739128a01f589878ec9f52fb6ed1835cbcd4'],
      ['runs/my-twitter-archive-20261014/workers/worker_tw0052/TW0052-01727p750s.png', 1727.75, 'c79c14c874192b7407105d47e5277fe65759182d1ec89e58f31a3f578c30f312'],
      ['runs/my-twitter-archive-20261014/workers/worker_tw0052/TW0052-03452p501s.png', 3452.501, 'f72d13936a4b180faa4d071339b222f152decc86315fefa490cf4e4bb8c5ba85']],
    text_bridge: 'Task blocker had already recorded IMDb tt28640121 / Slut Auditions 2 as the lead; the official catalog maps that movie to this single Elena Koshka scene. Local file name carries nymphomaniac (account), and the status account is @cocotank_e3.',
    matches: ['Face and long straight brown hair match the official preview and the two close-up target frames.',
      'Pink halter top with white-striped band matches the official preview; the 5s target frame shows the same garment in full.',
      'White room, colorful abstract wall art, green/yellow pillows and donut props match between the 5s frame and the official preview.',
      'Official runtime 57:34 (3454s) versus local 3455s, delta +1s.'],
    conflicts: ['None observed. Other runtime-near candidates have different credited performers and different sets.'],
    limitation: 'No direct X status or media-object bridge; identification rests on the official scene page credit, movie-title lead and unique visual match.' },
  'TW-0118': { clip: '124300', title: "Gaping Casey's Rude Asshole Drilled", movie: "Drillin' Hotties #02",
    series: "Drillin' Hotties", performers: ['Casey Calvert'], release: '2017-05-09', runtime: '47:11', seconds: 2831,
    page: 'https://www.evilangel.com/en/video/evilangel/Gaping-Caseys-Rude-Asshole-Drilled/124300',
    preview: 'https://transform.gammacdn.com/movies/65188/65188_03/previews/2/128/top_1_960x544/65188_03_01.jpg',
    preview_sha256: '364db1bef03f439c51e21588d58865786f57f162ccc87ff28712b637a5455923',
    locals: [{ file_id: 'VOzBiODmVXrDxCH3REEvZdS0o2', sha1: 'AAFA5B8A2EE4D614D90F3E80532FE8AEF169A444', duration: 2831, resolution: '1920x1080' },
      { file_id: 'VOysnjxAFTWubwUMyusfSCC4o2', sha1: 'AAFA5B8A2EE4D614D90F3E80532FE8AEF169A444', duration: 2831, resolution: '1920x1080' }],
    frames: [
      ['runs/catalog-first-20261022-01/workers/visual_tw0118_tw0580/frames/TW-0118-000005s.png', 5, '6e44eebacb51c1cc33022279798b170cc6538f303b84b2e86cdfcfa53ec57700'],
      ['runs/catalog-first-20261022-01/workers/visual_tw0118_tw0580/frames/TW-0118-001416s.png', 1416, '36c83a562cc89728540327190c70aaa9549d14972139e8d925e341481ca3fc0a'],
      ['runs/catalog-first-20261022-01/workers/visual_tw0118_tw0580/frames/TW-0118-002827s.png', 2827, '44c7358d0ab22519dfcebcec9a03cbb9bae46ca1c33bf7412be6da791eebe73c']],
    text_bridge: 'Local file name names Casey Calvert; official page credits Casey Calvert as the sole female performer. The 1416s target frame reproduces the official preview frame (pink fuzzy glove) exactly in pose, garment, co-star and bedding.',
    matches: ['1416s frame and official preview both show Casey Calvert on her back in a pink string bikini, large hoop earrings, with the same oversized pink fuzzy glove on her chest and Mike Adriano at frame right.',
      'The same colorful cube toy, white bedding and yellow/white patterned throw are visible in both.',
      '5s frame shows the same performer, hair, pink outfit and white bedroom set with owl-print blanket and Buddha artwork.',
      'Official runtime 47:11 (2831s) equals local 2831s.'],
    conflicts: ['The competing 47:01 and 46:46 Casey Calvert scenes show different sets/outfits and are excluded.'],
    limitation: 'No direct X status or media-object bridge. TW-0126 is a second file ID with an identical SHA-1 and size; only one copy should be moved to found and the duplicate should remain at source with a pointer.' },
  'TW-0229': { clip: '119144', title: "Big-Assed AJ's Enema + Juicy Sodomy", movie: 'Ass Fucking Sessions #02',
    series: 'Ass Fucking Sessions', performers: ['AJ Applegate'], release: '2016-09-12', runtime: '1:02:48', seconds: 3768,
    page: 'https://www.evilangel.com/en/video/evilangel/Big-Assed-AJs-Enema-+-Juicy-Sodomy/119144',
    preview: 'https://transform.gammacdn.com/movies/49840/49840_02/previews/2/128/top_1_960x544/49840_02_01.jpg',
    preview_sha256: 'fd035bf5963c736bff69aee1f20b85e4aa4e0afbc0c84eec0baed213dc880229',
    locals: [{ file_id: 'VOwX2pSHpE4djwvggH6UxwNjo2', sha1: '8A435A5DD8ECD706EEBA5FC96B6EE9BD38E17B58', duration: 3768, resolution: '1920x1080' }],
    frames: [
      ['runs/my-twitter-archive-20261014/workers/worker_tw0229/TW0229-00005p000s.png', 5, 'd4350da6844611e390027303b67d4756f0c49ed0d169ec96fbe9ceea13ef2e03'],
      ['runs/my-twitter-archive-20261014/workers/worker_tw0229/TW0229-01884p334s.png', 1884.334149, '619f88b00fcd05d2a591c1bd0a56654264bc1320b233b95a53de1d82486679ae'],
      ['runs/my-twitter-archive-20261014/workers/worker_tw0229/TW0229-03765p668s.png', 3765.668299, '289c47cd9c46549f231deca666458945b7b759c3582b889fe863518031d5f5d8']],
    text_bridge: 'Local file name names AJ Applegate and EvilAngel; the official page credits AJ Applegate as the sole female performer, with an exact runtime match.',
    matches: ['3765s close-up shows the same blonde performer, large hoop earrings, red top and facial features as the official preview.',
      'The white room, green chair and white couch in the 3765s frame are consistent with the official preview white-room setting; the 5s frame shows the same performer in the red mesh top on the orange couch before the scene moves.',
      '1884s frame shows the same blonde performer smiling in the white room.',
      'Official runtime 1:02:48 (3768s) equals local 3768s.'],
    conflicts: ['The competing 1:02:52 BTS scene preview shows Adriana Chechik in a different set, and the 1:02:41 Ass Party scene shows a blue couch/strapon set; both are excluded.'],
    limitation: 'No direct X status or media-object bridge; identification rests on official credit, exact runtime and unique visual match.' },
  'TW-0307': { clip: '77776', title: 'Asshole Training, Scene #03', movie: 'Asshole Training',
    series: 'Asshole Training', performers: ['Casey Calvert'], release: '2015-08-21', runtime: '50:19', seconds: 3019,
    page: 'https://www.evilangel.com/en/video/evilangel/Asshole-Training-Scene-03/77776',
    preview: 'https://transform.gammacdn.com/movies/29697/29697_03/previews/2/128/top_1_960x544/29697_03_01.jpg',
    preview_sha256: 'caee7798cf1b15a12576feef19093253155c5ba748c5f3afb4b730670dbeb74e',
    locals: [{ file_id: 'VOvLgAOjrGpUIX3IW0wrLJq6o2', sha1: 'EC6C506AB434572C03070C0E3824418EE568BDC0', duration: 3019, resolution: '1920x1080' }],
    frames: [
      ['reports/execution-2026-10-11/twitter-wave878-frames-tw0307/TW0307-0002s.png', 2, 'ce5d0b2658579102b9b636b72c3c4f61db29f92545b7cea4960cf1ca10ed6950'],
      ['reports/execution-2026-10-11/twitter-wave878-frames-tw0307/TW0307-1510s.png', 1510, 'cdb089f701249d30a003fd28acf93ed10b79b68c05d49e26cb3d08aeffd38950'],
      ['reports/execution-2026-10-11/twitter-wave878-frames-tw0307/TW0307-3017s.png', 3017, '27222d0f751eebbb57038ba8cd085a71e1c3b4f617333a258b8db930ac3f60e6']],
    text_bridge: 'The task blocker had already tied the file to Casey Calvert and recorded several near-runtime Evil Angel records. The catalog adds the exact 50:19 scene. An already-archived found copy also exists under this exact scene name.',
    matches: ['2s frame and official preview both show the same colorful cupcake/duck mural, the same dark-haired performer with hair pulled back, pink lips and turquoise stud earring.',
      '1510s frame shows the same mural with Casey Calvert in the pink string bikini bottom and pink crop top, matching the official preview garment.',
      'Official runtime 50:19 (3019s) equals local 3019s.'],
    conflicts: ['The other near-runtime scenes have different credited performers (Adel Asanty, etc.) and do not show the mural.'],
    limitation: 'No direct X status or media-object bridge; identification rests on official credit, exact runtime and unique visual match.' },
  'TW-0580': { clip: '124300', title: "Gaping Casey's Rude Asshole Drilled", movie: "Drillin' Hotties #02",
    series: "Drillin' Hotties", performers: ['Casey Calvert'], release: '2017-05-09', runtime: '47:11', seconds: 2831,
    page: 'https://www.evilangel.com/en/video/evilangel/Gaping-Caseys-Rude-Asshole-Drilled/124300',
    preview: 'https://transform.gammacdn.com/movies/65188/65188_03/previews/2/128/top_1_960x544/65188_03_01.jpg',
    preview_sha256: '364db1bef03f439c51e21588d58865786f57f162ccc87ff28712b637a5455923',
    locals: [{ file_id: 'VP3qdtwFYNzzg6_-sazlO_KTo2', sha1: 'E02A2951830D0424DA0FC6D8C7F143C631F75D9A', duration: 2831, resolution: '1920x1080' }],
    frames: [
      ['runs/catalog-first-20261022-01/workers/visual_tw0118_tw0580/frames/TW-0580-000005s.png', 5, 'f86b92016c8db3723e581f72158836ee2547fda4b2bc3c21f9806c84cb2c6e2f'],
      ['runs/catalog-first-20261022-01/workers/visual_tw0118_tw0580/frames/TW-0580-001416s.png', 1416, '97cd61ff3206f595ebe48a99ad71428f84758369918d49f39c8787405e3b423d'],
      ['runs/catalog-first-20261022-01/workers/visual_tw0118_tw0580/frames/TW-0580-002827s.png', 2827, '726bdd894161a5f3aeb692cd2e5fab845f046b5a8ba8e1e3bd9f85af3561a6f9']],
    text_bridge: 'The repost caption already claimed Casey Calvert / Drillin\' Hotties 2; the official catalog identifies Gaping Casey\'s Rude Asshole Drilled as a Drillin\' Hotties #02 scene featuring Casey Calvert. The 1416s frame reproduces the official preview exactly.',
    matches: ['1416s frame and official preview both show the same pink fuzzy glove, pink string bikini, hoop earrings, pose, co-star and bedding.',
      '5s frame is visually identical to the TW-0118 opening frame of the same white bedroom scene; 2827s frame is the same final setting.',
      'Official runtime 47:11 (2831s) equals local 2831s.'],
    conflicts: ['Prior Leah Winters candidates are excluded: the official preview and target frames show Casey Calvert, and no Leah Winters scene matches the set.'],
    limitation: 'No direct X status or media-object bridge; the status URL comes from the task blocker/live CLI readback, not a fresh logged-in X read.' }
};

for (const [taskId, scene] of Object.entries(scenes)) {
  const record = {
    schema_version: 1,
    task_id: taskId,
    confirmed_at_utc: now,
    status: 'confirmed',
    research_only: true,
    method: 'official Evil Angel scene page + official Algolia catalog metadata + official static preview still + local target frames',
    official_scene: {
      studio: 'Evil Angel', title: scene.title, movie_title: scene.movie, series: scene.series,
      performers: scene.performers, release_date: scene.release, runtime: scene.runtime, runtime_seconds: scene.seconds,
      scene_url: scene.page, preview_url: scene.preview, preview_sha256: scene.preview_sha256,
      page_capture_ref: `${base}/official-pages/${scene.clip}.json`,
      catalog_match_ref: `${base}/candidates/${taskId}.json`,
      catalog_ref: 'research/catalogs/evilangel.json'
    },
    local_files: scene.locals.map(item => ({ ...item, file_id_case_sensitive: true })),
    runtime_delta_seconds: scene.locals[0].duration - scene.seconds,
    frames: scene.frames.map(([file, seconds, sha256]) => ({ path: file, seconds, sha256 })),
    visual_comparison: {
      official_preview_viewed: true,
      target_frames_viewed: true,
      match_points: scene.matches,
      conflicts: scene.conflicts,
      conclusion: `Unique match to Evil Angel "${scene.title}" (${scene.movie}); no competing candidate survives visual comparison.`
    },
    text_bridge: scene.text_bridge,
    confidence: 'high',
    limitation: scene.limitation,
    next_step: 'archive_to_my_twitter_found_after_current_manifest_preflight'
  };
  await fs.writeFile(path.join(worker, `${taskId}-visual-confirmation.json`), `${JSON.stringify(record, null, 2)}\n`);
}

const summary = { schema_version: 1, run_id: runId, generated_at_utc: now,
  confirmed: Object.keys(scenes).length, tasks: Object.fromEntries(Object.entries(scenes).map(([id, scene]) => [id, {
    scene: scene.title, movie: scene.movie, performers: scene.performers, release_date: scene.release,
    runtime: scene.runtime, local_duration: scene.locals[0].duration, confidence: 'high',
    evidence_ref: `${worker}/${id}-visual-confirmation.json`.replaceAll('\\', '/') }])) };
await fs.writeFile(path.join(base, 'visual-confirmation-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify({ worker, summary: `${base}/visual-confirmation-summary.json`, confirmed: Object.keys(scenes).length }, null, 2));
