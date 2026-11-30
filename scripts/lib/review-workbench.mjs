/**
 * Loopback-only human review workbench.
 *
 * A click writes a local visual-result.json; a second explicit click writes a
 * local archive-approval.json. It never writes the cloud and never lowers the
 * visual gate. The archive apply step remains the existing auto.mjs --apply.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const DECISIONS = new Set(['visual_confirmed', 'rejected', 'needs_more_evidence']);
const DIMENSIONS = ['face', 'hair', 'clothing', 'scene', 'props', 'watermark'];

function readQueue(queueFile) {
  const value = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
  if (!Array.isArray(value.items)) throw new Error('queue items missing');
  return value;
}

function readQueueWithPath(root, queueFile) {
  return { ...readQueue(queueFile), queue_path: path.relative(root, queueFile).replaceAll('\\', '/') };
}

function findItem(queue, taskId) {
  return (queue.items || []).find(item => item.task_id === taskId) || null;
}

function safeRelative(root, target) {
  if (typeof target !== 'string' || !target) return null;
  const absolute = path.resolve(root, target);
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  if (!/\.(png|jpe?g|webp)$/i.test(absolute)) return null;
  return relative.replaceAll('\\', '/');
}

function candidateId(url) {
  return crypto.createHash('sha256').update(String(url || '')).digest('hex').slice(0, 16);
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temporary, file);
}

function readBody(request, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => {
      body += chunk;
      if (body.length > limit) { reject(new Error('BODY_TOO_LARGE')); request.destroy(); }
    });
    request.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('INVALID_JSON')); }
    });
    request.on('error', reject);
  });
}

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

function normalizeDimensions(value) {
  const result = {};
  for (const name of DIMENSIONS) {
    const current = value?.[name];
    result[name] = { status: current === true || current?.status === 'match' ? 'match' : 'not_checked',
      notes: typeof current?.notes === 'string' ? current.notes.slice(0, 500) : '' };
  }
  return result;
}

function buildVisualResult({ root, queue, item, body }) {
  const dimensions = normalizeDimensions(body.dimensions);
  const strongMatches = Object.values(dimensions).filter(value => value.status === 'match').length;
  const keyConflicts = Number(body.key_conflicts) || 0;
  const candidateUrl = item.candidate_url;
  const candidatePreview = item.candidate_preview_path
    ? [safeRelative(root, item.candidate_preview_path)].filter(Boolean) : [];
  const candidateImages = (item.candidate_reviews?.[0]?.preview_images || [])
    .map(value => safeRelative(root, value)).filter(Boolean);
  return {
    schema_version: 1,
    task_id: item.task_id,
    run_id: queue.run_id || null,
    worker_id: 'local-review-workbench',
    candidate_id: candidateId(candidateUrl),
    candidate_url: candidateUrl,
    decision: body.decision,
    dimensions,
    strong_matches: strongMatches,
    key_conflicts: keyConflicts,
    target_frame_refs: (item.frames || []).map(value => safeRelative(root, value)).filter(Boolean),
    candidate_image_refs: candidateImages.length ? candidateImages : candidatePreview,
    evidence_refs: [queue.queue_path].filter(Boolean),
    summary: String(body.notes || '').slice(0, 2000),
    decided_at_utc: new Date().toISOString(),
  };
}

function buildApproval({ root, queue, item, visualResult }) {
  const frames = (item.frames || []).map(value => safeRelative(root, value)).filter(Boolean);
  const candidateImages = (item.candidate_reviews?.[0]?.preview_images || [])
    .map(value => safeRelative(root, value)).filter(Boolean);
  const checks = [
    { name: 'visual_status', ok: visualResult.decision === 'visual_confirmed', detail: visualResult.decision },
    { name: 'visual_candidate', ok: Boolean(visualResult.candidate_url), detail: visualResult.candidate_id },
    { name: 'strong_matches', ok: visualResult.strong_matches >= 2, detail: String(visualResult.strong_matches) },
    { name: 'key_conflicts', ok: visualResult.key_conflicts === 0, detail: String(visualResult.key_conflicts) },
    { name: 'candidate_present', ok: Boolean(visualResult.candidate_url), detail: visualResult.candidate_url || '' },
    { name: 'task_frames_present', ok: frames.length >= 1, detail: String(frames.length) },
  ];
  return {
    schema_version: 1,
    task_id: item.task_id,
    run_id: queue.run_id || null,
    reviewed_at_utc: new Date().toISOString(),
    status: 'approved',
    approved_by: 'local-review-workbench',
    candidate_id: visualResult.candidate_id,
    candidate_url: visualResult.candidate_url,
    target_frame_refs: frames,
    candidate_image_refs: candidateImages,
    checks,
    visual_result_ref: `research/items/${item.task_id}/visual-result.json`,
    proposed_name: item.proposed_name || null,
    cloud_writes: 0,
  };
}

function imageResponse(root, requestUrl, response) {
  const relative = safeRelative(root, requestUrl.searchParams.get('path'));
  if (!relative) { response.writeHead(403); response.end('forbidden'); return; }
  const absolute = path.resolve(root, relative);
  if (!fs.existsSync(absolute)) { response.writeHead(404); response.end('not found'); return; }
  const lower = absolute.toLowerCase();
  const type = lower.endsWith('.png') ? 'image/png' : lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
  response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
  fs.createReadStream(absolute).pipe(response);
}

function html() {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>复核工作台</title>
<style>
:root{--bg:#f7f7f8;--card:#fff;--ink:#17181c;--muted:#666b76;--line:#d9dbe1;--accent:#2f6fed;--ok:#138a4b;--bad:#b42318}
@media(prefers-color-scheme:dark){:root{--bg:#141518;--card:#1d1f24;--ink:#f1f2f5;--muted:#a4a8b3;--line:#343841;--accent:#7aa2ff;--ok:#4ade80;--bad:#f87171}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,"Segoe UI",sans-serif}
main{max-width:1280px;margin:0 auto;padding:20px 16px;display:grid;grid-template-columns:280px 1fr;gap:16px}
h1{font-size:20px;margin:0 0 12px}h2{font-size:16px;margin:0 0 10px}.muted{color:var(--muted);font-size:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px}
button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:9px 14px;cursor:pointer;margin:4px 6px 4px 0}
button.secondary{background:transparent;color:var(--ink);border:1px solid var(--line)}
button:disabled{opacity:.5;cursor:wait}
#list{max-height:calc(100vh - 120px);overflow:auto;padding:0;list-style:none;margin:0}
#list li{padding:8px;border-bottom:1px solid var(--line);cursor:pointer;font-size:12px}
#list li.active{background:color-mix(in srgb,var(--accent) 14%,transparent)}
.compare{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.compare img{width:100%;aspect-ratio:16/9;object-fit:contain;background:#000;border-radius:8px}
.candidates{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px}
.candidates img{width:100%;aspect-ratio:3/2;object-fit:cover;border-radius:8px;background:#000}
label{display:block;margin:4px 0}textarea{width:100%;min-height:70px;background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:8px}
.row{display:flex;flex-wrap:wrap;gap:12px}.grow{flex:1;min-width:280px}
pre{white-space:pre-wrap;word-break:break-word;font-size:12px;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px}
@media(max-width:800px){main{grid-template-columns:1fr}#list{max-height:220px}.compare{grid-template-columns:1fr}}
</style></head><body><main>
<div><h1>复核工作台</h1><p class="muted" id="summary">加载中…</p><ul id="list" class="card"></ul></div>
<div><div class="card" id="detail"><p class="muted">选择左侧任务</p></div></div>
<script>
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const img=p=>'/api/image?path='+encodeURIComponent(p);
let queue=null,current=null;
async function load(){
  const r=await fetch('/api/queue');queue=await r.json();
  document.getElementById('summary').textContent=(queue.counts?Object.entries(queue.counts).map(([k,v])=>k+'='+v).join(' · '):'')+' · '+queue.run_id;
  const items=(queue.items||[]).filter(i=>i.review_type!=='frames');
  document.getElementById('list').innerHTML=items.map(i=>'<li data-id="'+esc(i.task_id)+'">'+esc(i.task_id)+'<br><span class="muted">'+esc(i.candidate_title||'无候选')+' · '+esc(i.review_type)+'</span></li>').join('');
  for(const li of document.querySelectorAll('#list li'))li.onclick=()=>show(li.dataset.id);
  if(items.length)show(items[0].task_id);
}
function show(id){
  current=(queue.items||[]).find(i=>i.task_id===id); if(!current)return;
  for(const li of document.querySelectorAll('#list li'))li.classList.toggle('active',li.dataset.id===id);
  const frames=(current.frames||[]).map(p=>'<img src="'+img(p)+'" alt="frame">').join('');
  const candidate=current.candidate_preview_path?'<img src="'+img(current.candidate_preview_path)+'" alt="candidate">':'';
  const reviews=(current.candidate_reviews||[]).map((r,i)=>'<div class="card"><b>#'+(i+1)+' '+esc(r.title||r.url||'')+'</b><div class="muted">score='+esc(r.score)+' · inliers='+esc(r.signals?.sift_inliers)+' · good='+esc(r.signals?.sift_good)+' · edge='+esc(r.signals?.edge)+'</div>'+(r.preview_images||[]).map(p=>'<img src="'+img(p)+'" alt="candidate">').join('')+'</div>').join('');
  const dims=['face','hair','clothing','scene','props','watermark'].map(d=>'<label><input type="checkbox" data-dim="'+d+'"> '+d+'</label>').join('');
  document.getElementById('detail').innerHTML='<h2>'+esc(current.task_id)+'</h2><div class="muted">'+esc(current.auto_status)+' / '+esc(current.reason)+'</div>'+
    '<p><b>建议文件名：</b>'+esc(current.proposed_name||'未生成')+'</p>'+
    '<p><b>官方候选：</b><a href="'+esc(current.candidate_url||'#')+'" target="_blank" rel="noopener">'+esc(current.candidate_url||'无')+'</a></p>'+
    '<h3>目标帧</h3><div class="compare">'+frames+'</div>'+
    '<h3>候选预览</h3><div class="compare">'+candidate+'</div>'+
    '<h3>候选重排</h3><div class="candidates">'+reviews+'</div>'+
    '<h3>人工判断</h3><div class="row"><div class="grow"><div>'+dims+'<label><input type="checkbox" id="conflict"> 有关键冲突</label></div></div>'+
    '<div class="grow"><textarea id="notes" placeholder="记录场景、人物、服装、道具、水印等证据；至少勾选 2 个强维度"></textarea></div></div>'+
    '<p><button id="confirm">确认视觉</button><button id="reject" class="secondary">拒绝</button><button id="more" class="secondary">需补证据</button><button id="approve" class="secondary" disabled>批准归档（本地）</button></p>'+
    '<pre id="result">尚未提交</pre>';
  const dimsState=()=>Object.fromEntries([...document.querySelectorAll('[data-dim]')].map(x=>[x.dataset.dim,x.checked]));
  const post=async(url,body)=>{const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();document.getElementById('result').textContent=JSON.stringify(j,null,2);if(r.ok&&body.decision==='visual_confirmed'){document.getElementById('approve').disabled=false;}};
  document.getElementById('confirm').onclick=()=>post('/api/decision',{task_id:id,decision:'visual_confirmed',dimensions:dimsState(),key_conflicts:document.getElementById('conflict').checked?1:0,notes:document.getElementById('notes').value});
  document.getElementById('reject').onclick=()=>post('/api/decision',{task_id:id,decision:'rejected',dimensions:dimsState(),key_conflicts:document.getElementById('conflict').checked?1:0,notes:document.getElementById('notes').value});
  document.getElementById('more').onclick=()=>post('/api/decision',{task_id:id,decision:'needs_more_evidence',dimensions:dimsState(),key_conflicts:document.getElementById('conflict').checked?1:0,notes:document.getElementById('notes').value});
  document.getElementById('approve').onclick=()=>{if(confirm('只写本地 archive-approval.json，不写云盘。继续？'))post('/api/approve',{task_id:id,confirm:'APPROVE'});};
}
load();
</script></main></body></html>`;
}

export function createReviewServer({ root, queueFile, port = 0, host = '127.0.0.1' } = {}) {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || '127.0.0.1'}`);
    if (request.method === 'GET' && url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      response.end(html());
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/queue') {
      try {
        const queue = readQueue(queueFile);
        json(response, 200, { ...queue, queue_path: path.relative(root, queueFile).replaceAll('\\', '/'),
          counts: queue.counts || {} });
      } catch (error) { json(response, 500, { error: String(error?.message || error) }); }
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/image') {
      imageResponse(root, url, response);
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/decision') {
      try {
        const body = await readBody(request);
        if (!DECISIONS.has(body.decision)) return json(response, 400, { error: 'invalid decision' });
        const queue = readQueueWithPath(root, queueFile);
        const item = findItem(queue, body.task_id);
        if (!item) return json(response, 404, { error: 'task not in queue' });
        if (body.decision === 'visual_confirmed') {
          const matches = Object.values(normalizeDimensions(body.dimensions)).filter(value => value.status === 'match').length;
          if (matches < 2) return json(response, 400, { error: 'visual_confirmed requires at least two matching dimensions' });
          if (Number(body.key_conflicts) > 0) return json(response, 400, { error: 'visual_confirmed requires zero key conflicts' });
        }
        const visualResult = buildVisualResult({ root, queue, item, body });
        const file = path.join(root, 'research', 'items', item.task_id, 'visual-result.json');
        writeJsonAtomic(file, visualResult);
        return json(response, 200, { ok: true, decision: visualResult.decision,
          path: path.relative(root, file).replaceAll('\\', '/'), cloud_writes: 0 });
      } catch (error) { return json(response, 400, { error: String(error?.message || error) }); }
    }
    if (request.method === 'POST' && url.pathname === '/api/approve') {
      try {
        const body = await readBody(request);
        if (body.confirm !== 'APPROVE') return json(response, 400, { error: 'explicit APPROVE required' });
        const queue = readQueueWithPath(root, queueFile);
        const item = findItem(queue, body.task_id);
        if (!item) return json(response, 404, { error: 'task not in queue' });
        const visualFile = path.join(root, 'research', 'items', item.task_id, 'visual-result.json');
        if (!fs.existsSync(visualFile)) return json(response, 409, { error: 'visual-result.json missing' });
        const visualResult = JSON.parse(fs.readFileSync(visualFile, 'utf8'));
        if (visualResult.decision !== 'visual_confirmed') return json(response, 409, { error: 'visual result is not confirmed' });
        const approvalFile = path.join(root, 'research', 'items', item.task_id, 'archive-approval.json');
        if (fs.existsSync(approvalFile)) {
          try {
            const existing = JSON.parse(fs.readFileSync(approvalFile, 'utf8'));
            if (existing.status === 'approved') return json(response, 409, { error: 'archive-approval.json already approved' });
          } catch {}
        }
        const approval = buildApproval({ root, queue, item, visualResult });
        writeJsonAtomic(approvalFile, approval);
        return json(response, 200, { ok: true, status: 'approved',
          path: path.relative(root, approvalFile).replaceAll('\\', '/'), cloud_writes: 0 });
      } catch (error) { return json(response, 400, { error: String(error?.message || error) }); }
    }
    response.writeHead(404); response.end('not found');
  });
  return new Promise(resolve => server.listen(port, host, () => resolve(server)));
}

export function reviewAddress(server) {
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}
