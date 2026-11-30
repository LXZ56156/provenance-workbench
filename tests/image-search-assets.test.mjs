import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { WorkflowStore } from '../scripts/lib/workflow-store.mjs';
import { materializeResultThumbnails, writeImageSearchResultReport } from '../scripts/lib/image-search-assets.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXs8AAAAASUVORK5CYII=';
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lens-assets-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, store: await new WorkflowStore(root).init() };
}
test('visible DOM thumbnail becomes a content-addressed image and survives query expiry', async t => {
  const {root,store}=await fixture(t);
  const input=[{url:'https://source.example/item',title:'Candidate',snippet:'Actual result text',result_rank:1,
    thumbnail:{src:`data:image/png;base64,${png}`,alt:'Poster',width:1,height:1,dom_index:4}}];
  const [saved]=await materializeResultThumbnails(store,'runs/pilot/workers/coordinator','image-one',input);
  assert.equal(saved.thumbnail.capture_status,'saved'); assert.equal(saved.snippet,input[0].snippet);
  assert.ok(!JSON.stringify(saved).includes('data:image')); assert.equal(saved.thumbnail.dom_index,undefined);
  const bytes=await fs.readFile(path.join(root,saved.thumbnail.path));
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),saved.thumbnail.sha256);
  const [reused]=await materializeResultThumbnails(store,'runs/pilot/workers/coordinator','image-one',[saved]);
  assert.deepEqual(reused,saved);
  assert.equal((await fs.readdir(path.dirname(path.join(root,saved.thumbnail.path)))).length,1);
});
test('unavailable, oversized and non-image thumbnails do not destroy result links', async t => {
  const {store}=await fixture(t);
  const data=['data:text/html;base64,PHNjcmlwdD4=','data:image/png;base64,'+'A'.repeat(800000),
    'data:image/png;base64,SGVsbG8=', 'javascript:alert(1)'];
  const output=await materializeResultThumbnails(store,'runs/pilot/workers/coordinator','image-one',data.map((src,i)=>({url:`https://source.example/${i}`,title:'Keep',thumbnail:{src}})));
  assert.equal(output.length,4);assert.ok(output.every(x=>x.title==='Keep'&&x.thumbnail.capture_status==='unavailable'));
  assert.ok(!JSON.stringify(output).includes('data:'));assert.ok(!JSON.stringify(output).includes('javascript:'));
});
test('a browser-downloaded IMG is copied as a bounded thumbnail and source path is not persisted', async t => {
  const {root,store}=await fixture(t);const downloaded=path.join(root,'download.png');await fs.writeFile(downloaded,Buffer.from(png,'base64'));
  const [saved]=await materializeResultThumbnails(store,'runs/pilot/workers/coordinator','image-one',[{url:'https://source.example/item',title:'Candidate',thumbnail:{src:'https://thumb.example/small.png',download_path:downloaded}}]);
  assert.equal(saved.thumbnail.capture_status,'saved');assert.equal(saved.thumbnail.url,'https://thumb.example/small.png');
  assert.ok(!JSON.stringify(saved).includes('download_path'));assert.ok(saved.thumbnail.path.startsWith('runs/pilot/workers/coordinator/thumbnails/'));
});
test('offline result sheet escapes page text and loads only captured local thumbnail files', async t => {
  const {root,store}=await fixture(t);
  const [match]=await materializeResultThumbnails(store,'runs/pilot/workers/coordinator','image-one',[{url:'https://source.example/item',title:'<img src=x onerror=alert(1)>',result_text:'<script>untrusted</script>',thumbnail:{src:`data:image/png;base64,${png}`}}]);
  const ref=await writeImageSearchResultReport(store,'runs/pilot/workers/coordinator',{id:'image-one',input:{sha256:'a'.repeat(64),width:1,height:1},engines:{google_lens:{status:'ready',query_ready:true,full_frame_verified:true,matches:[match]}}});
  const html=await fs.readFile(path.join(root,ref),'utf8');
  assert.ok(html.includes('&lt;script&gt;untrusted&lt;/script&gt;'));assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('thumbnails/image-one/'));assert.ok(!html.includes('src="https://'));assert.ok(html.includes('Scene and performer attribution are unconfirmed.'));
});
