/** Minimal loopback-only dashboard for auto.mjs. */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadState } from './auto-state.mjs';

function statusPayload(root, runId) {
  const state = loadState(root, runId);
  if (!state) return { found: false };
  const last = state.tasks.at(-1) || null;
  return { found: true, run_id: state.run_id, status: state.status, paused: state.paused,
    cursor: state.cursor, selected: state.selected_tasks?.length || 0, counts: state.counts,
    cloud_writes: state.cloud_writes, current_task: last,
    exceptions: state.tasks.filter(task => !['applied', 'ready_for_apply'].includes(task.status)).slice(-30),
    updated_at_utc: state.updated_at_utc };
}

function imageResponse(root, requestUrl, response) {
  const target = requestUrl.searchParams.get('path');
  if (!target) { response.writeHead(400); response.end('path required'); return; }
  const absolute = path.resolve(root, target);
  const relative = path.relative(root, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative) || !/\.(png|jpe?g|webp)$/i.test(absolute)) {
    response.writeHead(403); response.end('forbidden'); return;
  }
  if (!fs.existsSync(absolute)) { response.writeHead(404); response.end('not found'); return; }
  response.writeHead(200, { 'content-type': absolute.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
    'cache-control': 'no-store' });
  fs.createReadStream(absolute).pipe(response);
}

function html() {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Auto 整理</title>
<style>
:root{--bg:#f7f7f8;--card:#fff;--ink:#17181c;--muted:#666b76;--line:#d9dbe1;--accent:#2f6fed}
@media(prefers-color-scheme:dark){:root{--bg:#141518;--card:#1d1f24;--ink:#f1f2f5;--muted:#a4a8b3;--line:#343841;--accent:#7aa2ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,"Segoe UI",sans-serif}
main{max-width:980px;margin:0 auto;padding:24px 16px}h1{font-size:20px;margin:0 0 16px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px}
.num{font-size:24px;font-weight:650}.muted{color:var(--muted);font-size:12px}
button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:10px 18px;font-size:15px;cursor:pointer}
button:disabled{opacity:.5;cursor:wait}section{margin-top:16px}table{width:100%;border-collapse:collapse}
td,th{padding:6px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top;font-size:13px}
.compare{display:grid;grid-template-columns:1fr 1fr;gap:10px}.compare img{width:100%;border-radius:8px;background:#000;min-height:80px;object-fit:contain}
pre{white-space:pre-wrap;word-break:break-word;font-size:12px;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px}
</style></head><body><main>
<h1>全自动整理 <span class="muted" id="run"></span></h1>
<div class="grid">
<div class="card"><div class="num" id="processed">0</div><div class="muted">已处理</div></div>
<div class="card"><div class="num" id="ready">0</div><div class="muted">可归档</div></div>
<div class="card"><div class="num" id="review">0</div><div class="muted">例外</div></div>
<div class="card"><div class="num" id="writes">0</div><div class="muted">云盘写入</div></div>
</div>
<section><button id="go">继续</button> <span class="muted" id="state"></span></section>
<section id="current"></section>
<section><h2 style="font-size:16px">例外队列</h2><table><thead><tr><th>任务</th><th>状态</th><th>原因</th><th>下一步</th></tr></thead><tbody id="exceptions"></tbody></table></section>
<script>
let busy=false;
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function refresh(){
  const r=await fetch('/api/status');const s=await r.json();
  if(!s.found){document.getElementById('state').textContent='尚无 run';return;}
  document.getElementById('run').textContent=s.run_id;
  document.getElementById('processed').textContent=s.counts.processed;
  document.getElementById('ready').textContent=s.counts.ready_for_apply;
  document.getElementById('review').textContent=(s.counts.needs_review||0)+(s.counts.blocked||0);
  document.getElementById('writes').textContent=s.cloud_writes;
  document.getElementById('state').textContent=s.status+' · '+s.cursor+'/'+s.selected;
  const t=s.current_task;
  document.getElementById('current').innerHTML=t?('<div class="card"><b>'+esc(t.task_id)+'</b> · '+esc(t.status)+
    '<div class="muted">'+esc(t.reason||'')+' → '+esc(t.next_action||'')+'</div>'+
    (t.proposed_name?'<div>'+esc(t.proposed_name)+'</div>':'')+'</div>'):'';
  document.getElementById('exceptions').innerHTML=(s.exceptions||[]).map(e=>'<tr><td>'+esc(e.task_id)+'</td><td>'+esc(e.status)+
    '</td><td>'+esc(e.reason)+'</td><td>'+esc(e.next_action)+'</td></tr>').join('');
}
document.getElementById('go').onclick=async()=>{
  if(busy)return;busy=true;const b=document.getElementById('go');b.disabled=true;
  try{await fetch('/api/continue',{method:'POST'});}finally{setTimeout(()=>{busy=false;b.disabled=false;refresh();},800);}
};
refresh();setInterval(refresh,2000);
</script></main></body></html>`;
}

export function createDashboardServer({ root, runId, autoRunner, port = 0, host = '127.0.0.1' } = {}) {
  let running = false;
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || '127.0.0.1'}`);
    if (request.method === 'GET' && url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      response.end(html());
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/status') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(statusPayload(root, runId)));
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/image') {
      imageResponse(root, url, response);
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/continue') {
      if (running) { response.writeHead(409, { 'content-type': 'application/json' }); response.end(JSON.stringify({ running: true })); return; }
      running = true;
      response.writeHead(202, { 'content-type': 'application/json' }); response.end(JSON.stringify({ started: true }));
      Promise.resolve()
        .then(() => autoRunner?.())
        .catch(error => { console.error(JSON.stringify({ dashboard_continue_error: String(error?.message || error) })); })
        .finally(() => { running = false; });
      return;
    }
    response.writeHead(404); response.end('not found');
  });
  return new Promise(resolve => server.listen(port, host, () => resolve(server)));
}

export function dashboardAddress(server) {
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}
