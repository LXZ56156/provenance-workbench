import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ImageSearchRunner, summarizeImageSearch } from '../scripts/image-search-runner.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'image-runner-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'sample.png');
  await fs.writeFile(file, 'synthetic benign fixture');
  const bytes = await fs.readFile(file);
  return { root, metadata: { path: file, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, width: 17, height: 23 } };
}

test('runner binds fresh existing Edge discovery rather than a previous session ID', async t => {
  const {root}=await fixture(t); let discoveries=0;
  const cua={async listBrowsers(){discoveries++;return [{id:'new-edge',family:'edge',type:'extension'},{id:'iab',type:'iab'}];}};
  const runner=await ImageSearchRunner.fromExistingEdge({root,cua});
  assert.equal(runner.browserId,'new-edge'); assert.equal(discoveries,1);
  await assert.rejects(ImageSearchRunner.fromExistingEdge({root,cua,browserId:'old-edge'}),/stale or ambiguous/);
});

test('runner does not guess among profiles or silently switch to another browser', async t => {
  const {root}=await fixture(t);
  const cua={async listBrowsers(){return [{id:'a',family:'edge',type:'extension'},{id:'b',family:'edge',type:'extension'}];}};
  await assert.rejects(ImageSearchRunner.fromExistingEdge({root,cua}),/stale or ambiguous/);
  assert.equal((await ImageSearchRunner.fromExistingEdge({root,cua,browserId:'b'})).browserId,'b');
  await assert.rejects(ImageSearchRunner.fromExistingEdge({root,cua:{async listBrowsers(){return [{id:'chrome',family:'chrome',type:'extension'}];}}}),/stale or ambiguous/);
});
function adapters({ beforeSelect, crash = false, status = 'awaiting_query' } = {}) {
  const calls = { submit: 0, select: 0, finish: 0, close: 0 };
  const tabs = { google_lens: { id: 'tab-lens', async markHandoff() {} }, yandex: { id: 'tab-yandex', async markHandoff() {} } };
  const liveTabIds = new Set(Object.values(tabs).map(tab => tab.id));
  for (const tab of Object.values(tabs)) tab.close = async () => { calls.close++; liveTabIds.delete(tab.id); };
  const adapter = {
    async submitImage(cua, options) {
      calls.submit++;
      const results = [];
      for (const engine of options.engines) {
        await options.onProgress({ engine, stage: 'opening', phase: 'completed', tab_id: tabs[engine].id });
        await options.onProgress({ engine, stage: 'file_selected', phase: 'started', tab_id: tabs[engine].id });
        await beforeSelect?.(engine);
        if (crash) throw new Error('Interrupted before upload receipt');
        calls.select++;
        await options.onProgress({ engine, stage: 'file_selected', phase: 'completed', tab_id: tabs[engine].id });
        results.push({ engine, status: 'awaiting_query', file_selected: true, tab_id: tabs[engine].id });
      }
      return { record: { results }, tabs };
    },
    async finishImage(tab, engine) {
      calls.finish++;
      return { tab, record: { engine, status, upload_verified: status === 'query_ready', full_frame_verified: status === 'query_ready',
        matches: status === 'query_ready' ? [{ url: 'https://publisher.example/source', title: 'Candidate' }] : [],
        result_url: `https://${engine === 'google_lens' ? 'www.google.com' : 'yandex.com'}/search?scope=all`,
        resume: { edit_opened: true }, normalization: { drags: [{ corner: 'top left', from: [1, 2], to: [0, 0] }] } } };
    },
  };
  const cua = {
    async getTab(id) { const tab = Object.values(tabs).find(tab => tab.id === id); if (!tab) throw new Error('Missing tab'); return tab; },
    async listTabs() { return [...liveTabIds].map(id => ({ id })); },
  };
  return { adapter, calls, cua, tabs, liveTabIds };
}

test('submission is persisted before file selection and pending collection never resubmits', async t => {
  const { root, metadata } = await fixture(t);
  let runner;
  const mock = adapters({ beforeSelect: async engine => {
    const jobs = await runner.jobs.list(); const job = await runner.jobs.get(jobs.jobs[0].id);
    assert.equal(job.engines[engine].status, 'submitting');
    assert.ok(job.engines[engine].tab_id); assert.ok(job.engines[engine].attempt_id);
  } });
  runner = await new ImageSearchRunner({ root, cua: mock.cua, browserId: '3', adapter: mock.adapter }).init();
  const submitted = await runner.submit(metadata);
  assert.equal(mock.calls.select, 2);
  const before = await runner.jobs.get(submitted.job_id);
  assert.equal(before.lease, undefined);
  const collected = await runner.collect(submitted.job_id);
  assert.equal(mock.calls.submit, 1); assert.equal(mock.calls.select, 2); assert.equal(mock.calls.finish, 2);
  assert.equal(collected.cached, false);
  const saved = await runner.jobs.get(submitted.job_id);
  assert.equal(saved.engines.google_lens.cursor.normalization.drags[0].corner, 'top left');
  assert.equal(saved.engines.google_lens.cursor.normalization.drags[0].from, undefined);
});

test('normal collection commits each engine cursor and result in one transaction',async t=>{
  const {root,metadata}=await fixture(t);const mock=adapters({status:'query_ready'});
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const submitted=await runner.submit(metadata);
  const before=(await fs.readdir(path.join(root,'state','transactions'))).filter(x=>x.endsWith('.json')).length;
  await runner.collect(submitted.job_id);
  const after=(await fs.readdir(path.join(root,'state','transactions'))).filter(x=>x.endsWith('.json')).length;
  assert.equal(after-before,4,'claim, one result per engine, release');
  const saved=await runner.jobs.get(submitted.job_id);
  assert.equal(saved.engines.yandex.cursor.normalization.drags[0].corner,'top left');
});

test('terminal results close and verify each exact tab before collecting the next engine', async t => {
  const { root, metadata } = await fixture(t); const mock = adapters({ status: 'query_ready' });
  let lensCloseAttempts = 0, yandexStarted = false;
  mock.tabs.google_lens.close = async () => {
    mock.calls.close++; lensCloseAttempts++;
    if (lensCloseAttempts === 1) throw new Error('transient close failure');
    mock.liveTabIds.delete('tab-lens');
  };
  mock.adapter.finishImage = async (tab, engine) => {
    mock.calls.finish++;
    if (engine === 'yandex') {
      yandexStarted = true;
      assert.equal(mock.liveTabIds.has('tab-lens'), false, 'Lens tab must be gone before the next engine starts');
    }
    return { tab, record: { engine, status: 'query_ready', upload_verified: true,
      full_frame_verified: true, matches: [{ url: `https://publisher.example/${engine}`, title: engine }],
      result_url: `https://${engine === 'google_lens' ? 'www.google.com' : 'yandex.com'}/search?scope=all` } };
  };
  const runner = await new ImageSearchRunner({ root, cua: mock.cua, browserId: '3', adapter: mock.adapter }).init();
  const submitted = await runner.submit(metadata);
  const result = await runner.collect(submitted.job_id);
  assert.equal(yandexStarted, true);
  assert.equal(lensCloseAttempts, 2, 'one bounded retry is made after a close failure');
  assert.deepEqual(result.record.tab_cleanup.map(item => [item.engine, item.outcome, item.close_attempts]), [
    ['google_lens', 'closed_after_retry', 2], ['yandex', 'closed', 1],
  ]);
  assert.equal(mock.liveTabIds.size, 0);
  const observation = JSON.parse(await fs.readFile(path.join(root, result.observation_ref), 'utf8'));
  assert.equal(observation.tab_cleanup.length, 2);
  const cleanupFiles = (await fs.readdir(path.join(root, 'runs', 'image-search', 'workers', 'coordinator')))
    .filter(name => name.startsWith(`${submitted.job_id}-tab-cleanup-`));
  assert.equal(cleanupFiles.length, 2, 'per-tab cleanup receipts are persisted immediately');
});

test('one engine browser failure leaves the other engine collectible',async t=>{
  const {root,metadata}=await fixture(t);const mock=adapters();
  mock.adapter.finishImage=async(tab,engine)=>{
    if(engine==='google_lens')throw new Error('Transient browser error');
    return {tab,record:{engine,status:'query_ready',upload_verified:true,full_frame_verified:true,
      matches:[{url:'https://publisher.example/source',title:'Candidate'}],result_url:'https://yandex.com/images/search?crop=0%3B0%3B1%3B1'}};
  };
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const submitted=await runner.submit(metadata);
  const collected=await runner.collect(submitted.job_id);
  assert.equal(collected.record.results.find(x=>x.engine==='google_lens').reason,'engine_collection_error');
  assert.equal((await runner.jobs.get(submitted.job_id)).engines.yandex.status,'ready');
  assert.equal((await runner.jobs.get(submitted.job_id)).engines.google_lens.status,'awaiting_query');
});

test('interrupted submission releases to uncertain and future submit calls only plan recovery', async t => {
  const { root, metadata } = await fixture(t); const mock = adapters({ crash: true });
  const runner = await new ImageSearchRunner({ root, cua: mock.cua, browserId: '3', adapter: mock.adapter }).init();
  await assert.rejects(runner.submit(metadata), /Interrupted/);
  const listed = await runner.jobs.list();
  const plan = await runner.jobs.plan(listed.jobs[0].id);
  assert.equal(plan.engines[0].action, 'recover_existing_query');
  const interrupted=JSON.parse(await fs.readFile(path.join(root,'runs','image-search','workers','coordinator',`${plan.job_id}-submission-interrupted.json`),'utf8'));
  assert.equal(interrupted.engines.google_lens.status,'submitting');
  assert.equal(interrupted.engines.google_lens.file_selection_confirmed,false);
  // The second queued engine can submit once, while the uncertain first is never replayed.
  mock.adapter.submitImage = async (cua, options) => {
    assert.deepEqual(options.engines, ['yandex']);
    return { record: { results: [{ engine: 'yandex', status: 'blocked_policy', file_selected: false }] }, tabs: {} };
  };
  await runner.submit(metadata);
  assert.equal(mock.calls.select, 0);
  assert.equal((await runner.jobs.plan(plan.job_id)).engines[0].action, 'recover_existing_query');
});

test('verified cache reuse performs no browser work, not even reattaching an expired tab', async t => {
  const { root, metadata } = await fixture(t);
  const mock = adapters();
  const runner = await new ImageSearchRunner({ root, adapter: mock.adapter }).init();
  const imported = await runner.jobs.importReady(metadata, ['google_lens', 'yandex'].map(engine => ({ engine,
    input_sha256: metadata.sha256, query_ready: true, full_frame_verified: true,
    matches: [{ url: 'https://publisher.example/source' }] })));
  const submitted = await runner.submit(metadata);
  const collected = await runner.collect(imported.job.id);
  assert.equal(submitted.cached, true); assert.equal(collected.cached, true);
  assert.equal(mock.calls.submit, 0); assert.equal(mock.calls.finish, 0);
  assert.deepEqual(summarizeImageSearch(collected).engines.map(engine => engine.next_action), ['reuse_results', 'reuse_results']);
});

test('one engine becoming ready is skipped on the next collection while the other can progress', async t => {
  const { root, metadata } = await fixture(t); const mock = adapters();
  const runner = await new ImageSearchRunner({ root, cua: mock.cua, browserId: '3', adapter: mock.adapter }).init();
  const submitted = await runner.submit(metadata);
  let firstPass = true;
  mock.adapter.finishImage = async (tab, engine) => {
    mock.calls.finish++;
    const ready = engine === 'google_lens' || !firstPass;
    return { tab, record: { engine, status: ready ? 'query_ready' : 'awaiting_query', upload_verified: ready,
      full_frame_verified: ready, matches: ready ? [{ url: 'https://publisher.example/source' }] : [], result_url: 'https://search.example/query' } };
  };
  await runner.collect(submitted.job_id);
  firstPass = false;
  const final = await runner.collect(submitted.job_id);
  assert.equal(mock.calls.finish, 3); assert.equal(mock.calls.select, 2); assert.equal(final.cached, true);
});

test('unverified preexisting query stops automatic collection and resubmission', async t => {
  const { root, metadata } = await fixture(t); const mock = adapters();
  mock.adapter.submitImage = async () => ({tabs:{},record:{results:[{engine:'google_lens',status:'submission_uncertain',file_selected:false,reason:'existing_query_input_unverified'}]}});
  const runner = await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const submitted = await runner.submit(metadata);
  assert.equal(submitted.plan.engines[0].action,'verify_existing_query_identity');
  // A queued engine is not uploaded by collect either.
  const collected = await runner.collect(submitted.job_id);
  assert.equal(mock.calls.finish,0);
  assert.equal(collected.plan.engines[0].action,'verify_existing_query_identity');
});

test('unverified scope requires an explicit scope review rather than repeated automatic collection', async t => {
  const {root,metadata}=await fixture(t); const mock=adapters();
  mock.adapter.finishImage=async (tab,engine)=>{mock.calls.finish++;return {tab,record:{engine,status:'needs_scope_verification',upload_verified:true,full_frame_verified:false,matches:[{url:'https://publisher.example/source'}]}};};
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const submitted=await runner.submit(metadata);
  await runner.collect(submitted.job_id);
  await runner.collect(submitted.job_id);
  assert.equal(mock.calls.finish,2);
  await runner.collect(submitted.job_id,{verifyScope:true});
  assert.equal(mock.calls.finish,4);
});

test('an earlier empty query can refresh from the same tab only when new evidence is requested', async t => {
  const {root,metadata}=await fixture(t);const mock=adapters();
  // Keep the empty-query tabs open: refreshEmpty is only possible while the
  // original page still exists. Normal terminal cleanup closes them.
  mock.tabs.google_lens.close=async()=>{mock.calls.close++;};
  mock.tabs.yandex.close=async()=>{mock.calls.close++;};
  let links=[];
  mock.adapter.finishImage=async(tab,engine)=>({tab,record:{engine,status:'query_ready',upload_verified:true,
    full_frame_verified:true,matches:links,result_url:'https://search.example/query'}});
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const submitted=await runner.submit(metadata);
  await runner.collect(submitted.job_id);
  assert.equal((await runner.jobs.get(submitted.job_id)).engines.yandex.status,'query_complete_no_links');
  links=[{url:'https://publisher.example/source',title:'Candidate'}];
  const skipped=await runner.collect(submitted.job_id);
  assert.equal(skipped.record,undefined);
  const refreshed=await runner.collect(submitted.job_id,{refreshEmpty:true});
  assert.equal(refreshed.cached,true);
  assert.equal(mock.calls.submit,1);
});

test('refreshEmpty after terminal cleanup reports tab_unavailable instead of resurrecting a dead tab', async t => {
  const {root,metadata}=await fixture(t);const mock=adapters();
  let links=[];
  mock.adapter.finishImage=async(tab,engine)=>({tab,record:{engine,status:'query_ready',upload_verified:true,
    full_frame_verified:true,matches:links,result_url:'https://search.example/query'}});
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const submitted=await runner.submit(metadata);
  await runner.collect(submitted.job_id);
  assert.equal(mock.liveTabIds.size,0);
  const finishBefore=mock.calls.finish;
  links=[{url:'https://publisher.example/source',title:'Candidate'}];
  const refreshed=await runner.collect(submitted.job_id,{refreshEmpty:true});
  assert.equal(refreshed.cached,false);
  assert.equal(mock.calls.finish,finishBefore);
  const saved=await runner.jobs.get(submitted.job_id);
  assert.equal(saved.engines.google_lens.status,'tab_unavailable');
  assert.equal(saved.engines.yandex.status,'tab_unavailable');
});

test('bounded run submits a new image once, collects pending pages automatically and then reuses cache', async t => {
  const {root,metadata}=await fixture(t);const mock=adapters();
  const attempts={google_lens:0,yandex:0};
  mock.adapter.finishImage=async(tab,engine)=>{
    mock.calls.finish++;attempts[engine]++;
    const ready=attempts[engine]===2;
    return {tab,record:{engine,status:ready?'query_ready':'awaiting_query',upload_verified:true,
      full_frame_verified:ready,matches:ready?[{url:'https://publisher.example/source',title:'Candidate'}]:[],
      result_url:`https://search.example/${engine}`}};
  };
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const first=await runner.runImage(metadata,{maxCollects:3,retryDelayMs:0});
  assert.equal(first.cached,true);assert.equal(first.collected_rounds,2);
  assert.ok(first.timings_ms.total>=first.timings_ms.collect);
  assert.equal(mock.calls.submit,1);assert.equal(mock.calls.select,2);assert.equal(mock.calls.finish,4);
  const second=await runner.runImage(metadata);
  assert.equal(second.cached,true);assert.equal(second.collected_rounds,0);
  assert.equal(mock.calls.submit,1);assert.equal(mock.calls.finish,4);
});

test('default run budget reaches an eighth collection for a slow new query', async t => {
  const {root,metadata}=await fixture(t);const mock=adapters();
  const attempts={google_lens:0,yandex:0};
  mock.adapter.finishImage=async(tab,engine)=>{
    const ready=++attempts[engine]===8;
    return {tab,record:{engine,status:ready?'query_ready':'awaiting_query',upload_verified:true,
      full_frame_verified:ready,matches:ready?[{url:'https://publisher.example/source',title:'Candidate'}]:[],
      result_url:`https://search.example/${engine}`}};
  };
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const result=await runner.runImage(metadata,{retryDelayMs:0});
  assert.equal(result.cached,true);
  assert.equal(result.collected_rounds,8);
  assert.equal(mock.calls.submit,1);
});

test('bounded run stops after a SafeSearch blocker and keeps the original attempt', async t => {
  const {root,metadata}=await fixture(t);const mock=adapters();
  mock.adapter.finishImage=async(tab,engine)=>{
    mock.calls.finish++;
    return {tab,record:{engine,status:'awaiting_query',reason:'safe_search_hidden',upload_verified:true,
      full_frame_verified:false,matches:[],result_url:`https://search.example/${engine}`}};
  };
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const result=await runner.runImage(metadata,{maxCollects:3,retryDelayMs:0});
  assert.equal(result.cached,false);assert.equal(result.collected_rounds,1);
  assert.equal(mock.calls.submit,1);assert.equal(mock.calls.select,2);assert.equal(mock.calls.finish,2);
});

test('one blocked engine does not stop the other engine from finishing',async t=>{
  const {root,metadata}=await fixture(t);const mock=adapters();
  const attempts={google_lens:0,yandex:0};
  mock.adapter.finishImage=async(tab,engine)=>{
    attempts[engine]++;
    const ready=engine==='yandex'&&attempts[engine]===2;
    return {tab,record:{engine,status:ready?'query_ready':'awaiting_query',
      reason:engine==='google_lens'?'safe_search_hidden':null,upload_verified:true,
      full_frame_verified:ready,matches:ready?[{url:'https://publisher.example/source',title:'Candidate'}]:[],
      result_url:`https://search.example/${engine}`}};
  };
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const result=await runner.runImage(metadata,{maxCollects:3,retryDelayMs:0});
  assert.equal(result.collected_rounds,2);
  assert.deepEqual(attempts,{google_lens:1,yandex:2});
  assert.equal((await runner.jobs.get(result.job_id)).engines.yandex.status,'ready');
});

test('resumed run retries only a chooser proven empty on the same tab and attempt', async t => {
  const {root,metadata}=await fixture(t);const mock=adapters({status:'query_ready'});
  const selected=[];let submissions=0;
  mock.adapter.submitImage=async(cua,options)=>{
    submissions++;selected.push([...options.engines]);
    const results=[];
    for(const engine of options.engines){
      const tab=mock.tabs[engine];
      await options.onProgress({engine,stage:'opening',phase:'completed',tab_id:tab.id});
      await options.onProgress({engine,stage:'file_selected',phase:'started',tab_id:tab.id});
      if(engine==='yandex'&&submissions===1)results.push({engine,status:'timeout',file_selected:false,selection_performed:false,tab_id:tab.id});
      else{await options.onProgress({engine,stage:'file_selected',phase:'completed',tab_id:tab.id});results.push({engine,status:'awaiting_query',file_selected:true,selection_performed:true,tab_id:tab.id});}
    }
    return {record:{results},tabs:mock.tabs};
  };
  let proofReads=0;
  mock.adapter.inspectUnselectedUpload=async()=>{
    const ready=++proofReads>1;
    return {entry_page:true,popup_present:ready,file_input_present:ready,file_input_empty:ready,query_image_loaded:false};
  };
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const initial=await runner.submit(metadata);
  const firstJob=await runner.jobs.get(initial.job_id),attempt=firstJob.engines.yandex.attempt_id;
  assert.equal(firstJob.engines.yandex.status,'submission_uncertain');
  const final=await runner.runImage(metadata,{maxCollects:2,retryDelayMs:0});
  assert.equal(final.cached,true);assert.deepEqual(final.unselected_retries,['yandex']);
  assert.equal(proofReads,2);
  assert.deepEqual(selected,[['google_lens','yandex'],['yandex']]);
  assert.equal((await runner.jobs.get(initial.job_id)).engines.yandex.attempt_id,attempt);
  const preserved=JSON.parse(await fs.readFile(path.join(root,'runs','image-search','workers','coordinator',`${initial.job_id}-submitted-before-unselected-retry.json`),'utf8'));
  assert.equal(preserved.results.find(x=>x.engine==='yandex').file_selected,false);
});

test('a chooser that never opens reloads only its proven unselected entry tab before retry',async t=>{
  const {root,metadata}=await fixture(t);const mock=adapters({status:'query_ready'});
  let submissions=0,reloads=0;
  mock.tabs.yandex.reload=async()=>{reloads++;};
  mock.adapter.submitImage=async(cua,options)=>{
    submissions++;const results=[];
    for(const engine of options.engines){
      const tab=mock.tabs[engine];
      await options.onProgress({engine,stage:'opening',phase:'completed',tab_id:tab.id});
      await options.onProgress({engine,stage:'file_selected',phase:'started',tab_id:tab.id});
      if(engine==='yandex'&&submissions===1)results.push({engine,status:'timeout',file_selected:false,selection_performed:false,chooser_requested:true,chooser_received:false,tab_id:tab.id});
      else {await options.onProgress({engine,stage:'file_selected',phase:'completed',tab_id:tab.id});results.push({engine,status:'awaiting_query',file_selected:true,selection_performed:true,tab_id:tab.id});}
    }
    return {record:{results},tabs:mock.tabs};
  };
  mock.adapter.inspectUnselectedUpload=async()=>({entry_page:true,popup_present:true,file_input_present:false,file_input_empty:false,query_image_loaded:false});
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const result=await runner.runImage(metadata,{maxCollects:2,retryDelayMs:0});
  assert.equal(result.cached,true);
  assert.deepEqual(result.unselected_retries,['yandex']);
  assert.equal(reloads,1);
  assert.equal(submissions,2);
});

test('tall Yandex crop gets a temporary usable viewport and restores it after collection', async () => {
  const events=[];
  const viewport={async set(size){events.push(['set',size]);},async reset(){events.push(['reset']);}};
  const cua={async getBrowser(){events.push(['browser']);return {capabilities:{async get(id){assert.equal(id,'viewport');return viewport;}}};}};
  const adapter={async probeImageQuery(){return {loaded:true,finite_scope:true,state:{frames:[{y:124,height:580}]}};}};
  const tab={playwright:{async evaluate(){return {width:1386,height:708};}}};
  const runner=new ImageSearchRunner({root:os.tmpdir(),cua,browserId:'3',adapter});
  const value=await runner.withScopeViewport(tab,'yandex',async()=>{events.push(['collect']);return 42;});
  assert.equal(value,42);
  assert.deepEqual(events,[['browser'],['set',{width:1386,height:1000}],['collect'],['reset']]);
});

test('viewport cleanup failure preserves the original collection error',async()=>{
  const viewport={async set(){},async reset(){throw new Error('Reset failed');}};
  const cua={async getBrowser(){return {capabilities:{async get(){return viewport;}}};}};
  const adapter={async probeImageQuery(){return {loaded:true,finite_scope:true,state:{frames:[{y:124,height:580}]}};}};
  const tab={playwright:{async evaluate(){return {width:1386,height:708};}}};
  const runner=new ImageSearchRunner({root:os.tmpdir(),cua,browserId:'3',adapter});
  await assert.rejects(runner.withScopeViewport(tab,'yandex',async()=>{throw new Error('Collection failed');}),error=>
    error.message==='Collection failed'&&error.viewport_cleanup_error==='Reset failed');
});

test('batch collection forwards a bounded budget and touches only the selected engine', async t => {
  const {root,metadata}=await fixture(t); const mock=adapters({status:'query_ready'});
  const seen=[]; const finish=mock.adapter.finishImage;
  mock.adapter.finishImage=async(tab,engine,options)=>{seen.push([engine,options.timeoutMs]);return finish(tab,engine,options);};
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const submitted=await runner.submit(metadata);
  await runner.collect(submitted.job_id,{skipEngines:['google_lens'],timeoutMs:1800});
  assert.deepEqual(seen,[['yandex',1800]]);
  const saved=await runner.jobs.get(submitted.job_id);
  assert.equal(saved.engines.google_lens.status,'awaiting_query');
  assert.equal(saved.engines.yandex.status,'ready');
  const revision=saved.revision;
  await assert.rejects(runner.collect(submitted.job_id,{timeoutMs:0}),/Invalid collection timeout/);
  assert.equal((await runner.jobs.get(submitted.job_id)).revision,revision);
});

test('two runners on one browser cannot overlap viewport mutation and collection', async () => {
  const events=[]; let releaseFirst;
  const firstHeld=new Promise(resolve=>{releaseFirst=resolve;});
  const viewport={async set(){events.push('set');},async reset(){events.push('reset');}};
  const cua={async getBrowser(){return {capabilities:{async get(){return viewport;}}};}};
  const adapter={async probeImageQuery(){return {loaded:true,finite_scope:true,state:{frames:[{y:124,height:580}]}};}};
  const tab={playwright:{async evaluate(){return {width:1386,height:708};}}};
  const a=new ImageSearchRunner({root:os.tmpdir(),cua,browserId:'3',adapter});
  const b=new ImageSearchRunner({root:os.tmpdir(),cua,browserId:'3',adapter});
  const first=a.withScopeViewport(tab,'yandex',async()=>{events.push('a');await firstHeld;});
  await new Promise(resolve=>setImmediate(resolve));
  const second=b.withScopeViewport(tab,'yandex',async()=>{events.push('b');});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(events,['set','a']);
  releaseFirst(); await Promise.all([first,second]);
  assert.deepEqual(events,['set','a','reset','set','b','reset']);
});

test('a platform-blocked engine can be skipped without uploading it or replaying the healthy engine', async t => {
  const {root,metadata}=await fixture(t);const mock=adapters();
  const submitted=[];const submit=mock.adapter.submitImage;
  mock.adapter.submitImage=async(cua,options)=>{submitted.push([...options.engines]);return submit(cua,options);};
  const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();
  const first=await runner.submit(metadata,{skipEngines:['yandex']});
  const state=await runner.jobs.get(first.job_id);
  assert.equal(state.engines.google_lens.status,'awaiting_query');
  assert.equal(state.engines.yandex.status,'queued');
  assert.equal(state.engines.yandex.attempt_id,null);
  await runner.submit(metadata);
  assert.deepEqual(submitted,[['google_lens'],['yandex']]);
  assert.equal(mock.calls.select,2);
});


test('automatic collection persists thumbnail files and metadata with per-stage submit timings',async t=>{
 const {root,metadata}=await fixture(t);const mock=adapters();const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXs8AAAAASUVORK5CYII=';
 mock.adapter.finishImage=async(tab,engine,opts)=>{assert.equal(opts.limit,50);return {tab,record:{engine,status:'query_ready',upload_verified:true,full_frame_verified:true,matches:[{url:'https://source.example/item',title:'Observed title',result_text:'Observed text',thumbnail:{src:'data:image/png;base64,'+png,width:1,height:1}}]}}};
 const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();const submitted=await runner.submit(metadata,{skipEngines:['yandex']});const result=await runner.collect(submitted.job_id,{skipEngines:['yandex']});const saved=await runner.jobs.get(submitted.job_id);
 assert.ok(submitted.timings_ms.job_prepare>=0);assert.ok(submitted.timings_ms.browser_submit>=0);assert.ok(submitted.timings_ms.lease.claim>=0);
 const match=saved.engines.google_lens.matches[0];assert.equal(match.result_text,'Observed text');assert.equal(match.thumbnail.capture_status,'saved');await fs.access(path.join(root,match.thumbnail.path));assert.ok(!JSON.stringify(result).includes('data:image'));
 assert.equal(saved.engines.yandex.status,'queued');assert.equal(result.record.results[0].result_capture.thumbnails_saved,1);
});


test('earlier candidates survive in immutable observations when the current stable set changes',async t=>{
 const {root,metadata}=await fixture(t);const mock=adapters();let round=0;mock.adapter.finishImage=async(tab,engine)=>{round++;return {tab,record:{engine,status:round===1?'awaiting_query':'query_ready',upload_verified:true,full_frame_verified:round>1,matches:(round===1?['earlier','current']:['current']).map(s=>({url:'https://source.example/'+s,title:s}))}}};
 const runner=await new ImageSearchRunner({root,cua:mock.cua,browserId:'3',adapter:mock.adapter}).init();const submitted=await runner.submit(metadata,{skipEngines:['yandex']});const first=await runner.collect(submitted.job_id,{skipEngines:['yandex']});const second=await runner.collect(submitted.job_id,{skipEngines:['yandex']});assert.notEqual(first.observation_ref,second.observation_ref);const saved=JSON.parse(await fs.readFile(path.join(root,first.observation_ref),'utf8'));assert.ok(saved.results[0].matches.some(m=>m.title==='earlier'));assert.deepEqual((await runner.jobs.get(submitted.job_id)).engines.google_lens.matches.map(m=>m.title),['current']);
});

async function blockedUploadFixture(t, patch = () => ({})) {
  const { root, metadata } = await fixture(t);
  const mock = adapters({ status: 'query_ready' });
  const runner = await new ImageSearchRunner({ root, cua: mock.cua, browserId: '3', adapter: mock.adapter }).init();
  const created = await runner.jobs.create(metadata);
  const jobId = created.job.id;
  await runner.jobs.claim(jobId, { worker: 'coordinator', run: 'image-search' });
  for (const engine of ['google_lens', 'yandex']) {
    const latest = await runner.jobs.get(jobId);
    await runner.jobs.progress(jobId, engine, { status: 'blocked_upload' },
      { revision: latest.revision, token: latest.lease.token, worker: 'coordinator' });
  }
  const last = await runner.jobs.get(jobId);
  await runner.jobs.release(jobId, { revision: last.revision, token: last.lease.token, worker: 'coordinator' });
  const proof = engine => ({ engine, status: 'upload_failed', upload_attempted: false, file_selected: false,
    selection_performed: false, chooser_requested: false, chooser_received: false, tab_id: null,
    query_performed: false, ...patch(engine) });
  const dir = path.join(root, 'runs', 'image-search', 'workers', 'coordinator');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${jobId}-submitted.json`), JSON.stringify({ results: ['google_lens', 'yandex'].map(proof) }));
  return { metadata, mock, runner, jobId };
}

test('a saved tab from a previous browser session is marked unavailable before collection', async t => {
  const { root, metadata } = await fixture(t);
  const mock = adapters({ status: 'query_ready' });
  const first = await new ImageSearchRunner({ root, cua: mock.cua, browserId: '3', adapter: mock.adapter }).init();
  const submitted = await first.submit(metadata);
  mock.liveTabIds.clear();
  const resumed = await new ImageSearchRunner({ root, cua: mock.cua, browserId: '3', adapter: mock.adapter }).init();
  const collected = await resumed.collect(submitted.job_id);
  assert.equal(mock.calls.finish, 0);
  const saved = await resumed.jobs.get(submitted.job_id);
  assert.equal(saved.engines.google_lens.status, 'tab_unavailable');
  assert.equal(saved.engines.yandex.status, 'tab_unavailable');
  assert.equal(collected.plan.engines.every(item => item.action === 'needs_manual_recovery'), true);
  assert.equal((await resumed.slots.active()).includes(submitted.job_id), false,
    'a job whose saved tabs are unavailable must not keep a browser slot');
});

test('a pre-tab upload failure is requeued only with proof that no file was selected', async t => {
  const { metadata, mock, runner, jobId } = await blockedUploadFixture(t);
  const retry = await runner.retryUnsubmitted(jobId);
  assert.deepEqual(retry.requeued.sort(), ['google_lens', 'yandex']);
  const submitted = await runner.submit(metadata);
  assert.equal(mock.calls.submit, 1);
  const saved = await runner.jobs.get(submitted.job_id);
  assert.equal(saved.engines.google_lens.status, 'awaiting_query');
  assert.equal(saved.engines.yandex.status, 'awaiting_query');
  const evidence = JSON.parse(await fs.readFile(path.join(runner.root, 'runs', 'image-search', 'workers', 'coordinator',
    `${jobId}-submitted-before-pretab-retry.json`), 'utf8'));
  assert.equal(evidence.pretab_retry.original_failure_before_tab, true);
});

test('pre-tab retry refuses a record whose file was already selected', async t => {
  const { runner, jobId } = await blockedUploadFixture(t, () => ({ file_selected: true, selection_performed: true }));
  const retry = await runner.retryUnsubmitted(jobId);
  assert.deepEqual(retry.requeued, []);
  const saved = await runner.jobs.get(jobId);
  assert.equal(saved.engines.google_lens.status, 'blocked_upload');
  assert.equal(saved.engines.yandex.status, 'blocked_upload');
});

test('slot acquisition can wait for a full project registry without submitting twice', async t => {
  const { root } = await fixture(t);
  const runner = await new ImageSearchRunner({ root, slotWaitMs: 400 }).init();
  let calls = 0;
  runner.slots = {
    async tryAcquire() {
      calls++;
      return calls < 3 ? { acquired: false, active: 20, limit: 20 } : { acquired: true, active: 20 };
    },
  };
  runner.reapSettledSearchSlots = async () => {};
  const slot = await runner.acquireSearchSlot('job-wait');
  assert.equal(slot.acquired, true);
  assert.equal(calls, 3);
});

test('slot acquisition still fails immediately when no wait budget is configured', async t => {
  const { root } = await fixture(t);
  const runner = await new ImageSearchRunner({ root }).init();
  runner.slots = { async tryAcquire() { return { acquired: false, active: 20, limit: 20 }; } };
  runner.reapSettledSearchSlots = async () => {};
  await assert.rejects(runner.acquireSearchSlot('job-full'), error => error.code === 'IMAGE_SEARCH_SLOTS_FULL');
});

test('a pending engine whose tabs are already gone releases its browser slot', async t => {
  const { root, metadata } = await fixture(t);
  const mock = adapters();
  const runner = await new ImageSearchRunner({ root, cua: mock.cua, browserId: '3', adapter: mock.adapter }).init();
  const submitted = await runner.submit(metadata);
  assert.equal((await runner.slots.active()).includes(submitted.job_id), true);
  mock.liveTabIds.clear();
  await runner.reapSettledSearchSlots();
  assert.equal((await runner.slots.active()).includes(submitted.job_id), false,
    'an awaiting_query job with no live tab must not hold capacity');
  const saved = await runner.jobs.get(submitted.job_id);
  assert.equal(saved.engines.google_lens.status, 'awaiting_query');
  assert.equal(saved.engines.yandex.status, 'awaiting_query');
});
