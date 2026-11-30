import test from 'node:test';
import assert from 'node:assert/strict';
import {externalLinks,collectLinks,lensIsFull,yandexIsFull,yandexUrlCropIsFull,probeImageQuery,normalizeLens,normalizeYandex,inspectUnselectedUpload,submitImage,collectImageQueries,finishImage,captureResultThumbnails} from '../scripts/image_search_browser.mjs';

test('remote thumbnails export only their observed IMG asset without navigating or downloading through the locator', async () => {
  const source = 'https://encrypted-tbn0.gstatic.com/images?q=fixture';
  const calls = [];
  const tab = { capabilities: { async get(name) { assert.equal(name, 'pageAssets'); return {
    async list() { return { id: 'inventory', assets: [{ id: 'thumb', kind: 'image', url: source },
      { id: 'video', kind: 'video', url: 'https://example.org/full.mp4' }] }; },
    async bundle(options) { calls.push(options); return { assets: [{ id: 'thumb', kind: 'image', url: source, path: 'D:/export/thumb.jpg' }] }; }
  }; } }, playwright: { locator(selector) { assert.equal(selector, '#search img'); return { nth(index) {
    assert.equal(index, 3); return { async evaluate() { return { src: source, complete: true, width: 225, height: 225 }; },
      async downloadMedia() { throw new Error('must not navigate to image'); } };
  } }; } }, async goto() { throw new Error('must not navigate'); } };
  const matches = [{ url: 'https://example.org/result', thumbnail: { src: source, dom_index: 3 } }];
  const result = await captureResultThumbnails(tab, matches);
  assert.equal(result[0].thumbnail.download_path, 'D:/export/thumb.jpg');
  assert.deepEqual(calls, [{ inventoryId: 'inventory', assetIds: ['thumb'] }]);
  matches[0].thumbnail.src = 'https://unobserved.example/image.jpg';
  assert.equal((await captureResultThumbnails(tab, matches))[0].thumbnail.capture_error, 'thumbnail_changed_or_loading');
  assert.equal(calls.length, 1);
});

test('Google Lens AI Overview refusal with a visible image and links still collects visual matches', async () => {
  const tab = mockTab('google_lens', { policyRefusal: true, exact: true });
  let current = await collectImageQueries(job({ google_lens: tab }));
  let result = current.record.results[0];
  for (let round = 0; round < 8 && result.status === 'awaiting_query'; round++) {
    current = await collectImageQueries(current);
    result = current.record.results[0];
  }
  assert.equal(result.status, 'query_ready');
  assert.equal(result.policy_note, 'ai_overview_refused');
  assert.ok((result.matches || []).length > 0, 'visual matches below the refusal are collected');
});

test('Google Lens refusal without image, scope controls, or links remains blocked_policy', async () => {
  const tab = mockTab('google_lens', { policyRefusal: true, noImage: true, noSliders: true, noLinks: true });
  const { record } = await collectImageQueries(job({ google_lens: tab }));
  const result = record.results[0];
  assert.equal(result.status, 'blocked_policy');
  assert.equal(result.reason, 'lens_content_policy_refusal');
});

test('Google explicit empty requires consecutive full-frame Exact observations and resets after returning to All', async () => {
  const tab = mockTab('google_lens', { exact: true, noLinks: true, noResults: true });
  const first = (await finishImage(tab, 'google_lens')).record;
  assert.equal(first.status, 'awaiting_query'); assert.equal(first.reason, 'results_settling');
  const second = (await finishImage(tab, 'google_lens', { previous: first })).record;
  assert.equal(second.status, 'query_ready'); assert.equal(second.full_frame_verified, true);
  const unstable = (await finishImage(tab, 'google_lens')).record;
  tab.state.exact = false;
  const rebound = (await finishImage(tab, 'google_lens', { previous: unstable })).record;
  assert.equal(rebound.status, 'awaiting_query'); assert.equal(rebound.reason, 'results_settling');
  assert.equal((await finishImage(tab, 'google_lens', { previous: rebound })).record.status, 'query_ready');
});

const bounds={x:100,y:100,width:200,height:100};
function mockTab(engine,options={}) {
  const trace=[];
  const state={loaded:true,finite:true,exact:false,collapsed:false,loading:false,sites:true,sitesSelected:false,freeze:false,cropLoading:false,resultCount:5,...options};
  let [left,top,right,bottom]=options.crop??(engine==='yandex'?[0,0,100,100]:[7,7,92,92]),chooser=false,dragCount=0;
  const element=(attrs={},rect=bounds,text='')=>({
    ...attrs,innerText:text,textContent:text,className:attrs.className??'',href:attrs.href,
    getAttribute:key=>attrs[key]??null,getBoundingClientRect:()=>({...rect}),
    tagName:attrs.tagName??'DIV',parentElement:null,
    closest(selector){return selector.includes('button')&&(attrs.tagName==='BUTTON'||attrs.role==='button')?this:null;},
    querySelector:selector=>attrs.current&&selector==='[aria-current=page]'?{}:attrs.hasButtons&&selector.includes('button')?{}:null,
  });
  const point=(x,y)=>({x:bounds.x+bounds.width*x/100-2,y:bounds.y+bounds.height*y/100-2,width:4,height:4});
  const image=()=>element({tagName:'IMG',alt:'Visually searched image',src:'not-exported-source',currentSrc:'not-exported-source',complete:state.loaded,naturalWidth:state.loaded?1024:0,naturalHeight:state.loaded?1024:0});
  const sliders=()=>state.loading||state.collapsed?[]:[
    ['top left',left,top],['top right',right,top],['bottom left',left,bottom],['bottom right',right,bottom],
  ].map(([corner,x,y])=>element({'aria-label':`${corner} corner of search area:${corner.includes('right')?'right':'left'}${state.finite?x:'NaN'}%,${corner.includes('bottom')?'bottom':'top'}${state.finite?y:'Infinity'}%`},point(x,y)));
  const location={get href(){return state.entryPage?engine==='yandex'?'https://yandex.com/images/':'https://www.google.com/':engine==='yandex'
    ? `https://yandex.com/images/search?cbir_page=${state.sitesSelected||state.sitesUrlSelected?'sites':'search-by-image'}&crop=${encodeURIComponent(state.urlCropOverride??`${left/100};${top/100};${right/100};${bottom/100}`)}`
    : 'https://www.google.com/results';}};
  const body={get innerText(){return state.captcha?'Verify you are human':state.safeSearchHidden?'Results hidden by SafeSearch':state.policyRefusal?'I must decline this request. I cannot discuss, describe, or engage with sexually explicit images or content.':state.noResults||state.unrelatedNoResults?'No results found':'ordinary results';},ownerDocument:{location,title:'Results',defaultView:{innerWidth:1280,innerHeight:960},elementFromPoint(x,y){
    const slider=sliders().find(e=>{const r=e.getBoundingClientRect();return Math.abs(r.x+r.width/2-x)<0.01&&Math.abs(r.y+r.height/2-y)<0.01;});
    const corner=slider?.getAttribute('aria-label').split(' corner')[0];
    if(state.blockedCorners?.includes(corner)){
      if(state.blockedHitKind==='button_image'){const hit=element({tagName:'IMG'}),button=element({tagName:'BUTTON'});hit.closest=()=>button;return hit;}
      return element({tagName:state.blockedHitKind==='button'?'BUTTON':'DIV',hasButtons:state.blockedHitKind!=='button'});
    }
    return image();
  }},querySelectorAll(selector){
    if(selector==='img[alt="Visually searched image"]'||selector==='.CbirPreview-Image')return state.noImage||state.noImageUntilSites&&!state.sitesSelected?[]:[image()];
    if(selector==='#search'||selector==='#search,#center_col,#rso,[role="main"]'||selector==='.CbirSitesPage')return [element({},bounds,state.noResults?'No results found':'ordinary results')];
    if(selector==='#search a[href]')return state.noLinks?[]:[element({href:'https://publisher.example/source'},bounds,'Publisher source')];
    if(selector==='[role="slider"], input[type="range"]')return state.noSliders?[]:sliders();
    if(selector==='button,[role="button"]')return state.expired?[element({'aria-label':'Expired visual search'},bounds)]:state.collapsed?[element({'aria-label':'Edit visual search'},bounds)]:[];
    if(selector==='a,[role=link]')return state.loading?[]:[element({'aria-disabled':state.exact?'true':null,current:state.exact},bounds,'Exact matches')];
    if(selector==='img[alt="Loading..."]')return state.loading?[element()]:[];
    if(selector==='[role="tab"],button')return state.sites&&!state.loading?[element({'aria-selected':state.sitesSelected?'true':'false'},bounds,'Sites')]:[];
    if(selector==='.CbirPreview-CropLayerInner')return state.loading||state.noCropUntilSites&&!state.sitesSelected&&!state.sitesUrlSelected?[]:[element()];
    if(selector==='.CbirPreview-Trimmer')return state.loading||state.noCropUntilSites&&!state.sitesSelected&&!state.sitesUrlSelected?[]:[element({style:`left:${state.finite?left:'NaN'}%;top:${top}%;width:${right-left}%;height:${bottom-top}%;`})];
    if(selector==='.Trimmer-Point_side_left-top,.Trimmer-Point_side_right-bottom')return state.loading||state.noCropUntilSites&&!state.sitesSelected&&!state.sitesUrlSelected?[]:[element({className:'Trimmer-Point_side_left-top'},point(left,top)),element({className:'Trimmer-Point_side_right-bottom'},point(right,bottom))];
    throw new Error('Unexpected DOM selector '+selector);
  }};
  function evaluate(fn,elements){const prior=globalThis.getComputedStyle;globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});try{return fn(elements);}finally{globalThis.getComputedStyle=prior;}}
  const tab={id:engine+'-tab',trace,state,playwright:{
    async domSnapshot(){trace.push('snapshot');return state.alerts?'- alert':'- main';},
    getByRole(role,{name}={}){return {
      async waitFor(){trace.push('wait:'+name);},
      async click(){trace.push('click:'+name);if(name==='Image search'||name==='Search by image')state.popup=!state.popup;if(name==='upload a file'||name==='Select file')assert.ok(chooser,'chooser registered before click');if(name==='Edit visual search')state.collapsed=false;if(name==='Exact matches')state.exact=true;if(name==='Sites')state.sitesSelected=true;},
      async getAttribute(attribute){return role==='link'&&name==='Exact matches'&&attribute==='href'?'https://www.google.com/search?udm=48':null;},
      async evaluateAll(fn){return evaluate(fn,role==='alert'?(state.alerts??[]).map(text=>element({},bounds,text)):role==='button'&&(name==='upload a file'||name==='Select file')&&state.popup?[element()]:[]);},
    };},
    async waitForEvent(event){assert.equal(event,'filechooser');chooser=true;trace.push('chooser');return {async setFiles(files){assert.deepEqual(files,['D:/original.png']);trace.push('setFiles');state.inputSelected=true;}};},
    locator(selector){return {
      async waitFor(){assert.equal(selector,'button.CbirPanel-FileControlsButton');trace.push('wait:Select file');},
      async click(){assert.equal(selector,'button.CbirPanel-FileControlsButton');trace.push('click:Select file');assert.ok(chooser,'chooser registered before click');},
      async evaluateAll(fn){trace.push('read:'+selector);if(state.onRead)state.onRead();if(state.readDelay)await new Promise(r=>setTimeout(r,state.readDelay));
      const resultSelector=['a','#search a','.CbirSites-ItemTitle a'].includes(selector);
      const links=state.noLinks||state.footerOnly?[]:[...Array.from({length:state.resultCount},(_,i)=>element({href:`https://publisher.example/source/${i}`},bounds,`Publisher source ${i}`)),element({href:'https://yandex.com/images/'},bounds,'Internal')];
      const footer=state.footerOnly&&selector==='a'?[element({href:'https://publisher.example/footer'},bounds,'Footer link')]:[];
      return evaluate(fn,selector==='body'?[body]:resultSelector?[...links,...footer]:selector==='input[type="file"]'?(state.noInput?[]:[element({value:state.inputSelected?'selected':''})]):selector==='button.CbirPanel-FileControlsButton'&&state.popup?[element()]:[]);
    }};},
  },async getScreenshot(options){assert.deepEqual(options,{emit:false});trace.push('screenshot');return new Uint8Array();},async drag(from,to){if(state.returnAllOnDrag&&state.exact){state.exact=false;state.returnAllOnDrag=false;}trace.push('drag');assert.equal(from.length,2);dragCount++;if(!state.freeze&&dragCount>(state.dragFailures??0)){assert.ok([[100,100],[300,100],[100,200],[300,200]].some(point=>point[0]===to[0]&&point[1]===to[1]));if(to[0]===100)left=0;else right=100;if(to[1]===100)top=0;else bottom=100;}if(state.cropLoading){state.loading=true;state.cropLoading=false;}}};
  return tab;
}
const job=(tabs,overrides={})=>({record:{input:{image_path:'D:/original.png',sha256:'fixture'},results:Object.entries(tabs).map(([engine,tab])=>({engine,status:'awaiting_query',file_selected:true,tab_id:tab.id,upload_attempted:true,...overrides[engine]}))},tabs});

test('exact host filtering, dimensions and realistic directional coordinates',()=>{
  assert.deepEqual(externalLinks([{url:'https://www.google.com/a',text:'Internal'},{url:'https://yandex.com/a',text:'Internal'},{url:'https://publisher.example/?source=yandex.com',text:'Publisher'},{url:'https://evil-google.com',text:'External'},{url:'https://a.example',text:'1024 × 768'}]).map(x=>new URL(x.url).hostname),['publisher.example','evil-google.com']);
  assert.equal(lensIsFull(['top left corner of search area:left0%,top0%','top right corner of search area:right100%,top0%','bottom left corner of search area:left0%,bottom100%','bottom right corner of search area:right100%,bottom100%']),true);
  assert.equal(lensIsFull(['top left corner of search area:right100%,top0%','top right corner of search area:left0%,top0%','bottom left corner of search area:right100%,bottom100%','bottom right corner of search area:left0%,bottom100%']),false,'each named handle must match its own full-frame corner');
  assert.equal(lensIsFull(['top left corner of search area:left0%,top0%','top left corner of search area:left0%,top0%','bottom left corner of search area:left0%,bottom100%','bottom right corner of search area:right100%,bottom100%']),false,'duplicate corner labels cannot prove full scope');
  assert.equal(lensIsFull(['NaN','Infinity','NaN','Infinity']),false);
  assert.equal(yandexIsFull('left:0%;top:0%;width:100%;height:100%;'),true);
  assert.equal(yandexUrlCropIsFull('https://yandex.com/images/search?crop=0%3B0%3B1%3B1'),true);
  assert.equal(yandexUrlCropIsFull('https://yandex.com/images/search?crop=0%3B0%3B0.984%3B0.984'),false);
  assert.equal(yandexUrlCropIsFull('https://yandex.com/images/search'),false);
});

test('Lens candidates are not collected when the saved crop range is partial', async () => {
  const tab = mockTab('google_lens', { exact: true });
  const previous = { file_selected: true, upload_verified: true, matches: [],
    normalization: { full_frame_verified: false, drags: [
      ...Array.from({ length: 3 }, () => ({ corner: 'top left' })),
      ...Array.from({ length: 3 }, () => ({ corner: 'bottom right' })),
    ] } };
  const record = (await finishImage(tab, 'google_lens', { previous })).record;
  assert.equal(record.status, 'needs_scope_verification');
  assert.equal(record.full_frame_verified, false);
  assert.deepEqual(record.matches, []);
  assert.equal(tab.trace.some(event => event === 'read:a' || event === 'read:#search a'), false,
    'partial-region result links must not be read');
});

test('readonly probe executes real DOM extraction including implicit range roles',async()=>{
  const lens=mockTab('google_lens');const yandex=mockTab('yandex');
  const l=await probeImageQuery(lens,'google_lens'),y=await probeImageQuery(yandex,'yandex');
  assert.equal(l.loaded,true);assert.equal(l.finite_scope,true);assert.equal(l.state.sliders.length,4);
  assert.equal(y.loaded,true);assert.equal(y.finite_scope,true);
  assert.ok(!JSON.stringify(l).includes('not-exported-source'),'no source URL/base64 in probe');
});

test('no image, incomplete pixels and nonfinite geometry defer immediately without waits or native actions',async()=>{
  for(const options of [{noImage:true},{loaded:false},{finite:false}]){
    const tab=mockTab('google_lens',options);const {record}=await collectImageQueries(job({google_lens:tab}));const r=record.results[0];
    assert.equal(r.status,'awaiting_query');assert.equal(r.next_action,'collect_existing_query');assert.equal(r.full_frame_verified,false);
    assert.ok(!tab.trace.some(t=>t.startsWith('wait:')||t.startsWith('click:')||t==='drag'||t==='screenshot'));
    assert.equal(tab.trace.filter(t=>t==='read:body').length,1);
  }
});

test('an empty result pane without an explicit no-results message stays pending until links appear',async()=>{
  const tab=mockTab('yandex',{noLinks:true,sitesSelected:true,resultCount:1});
  const first=await collectImageQueries(job({yandex:tab}));
  assert.equal(first.record.results[0].status,'awaiting_query');
  assert.equal(first.record.results[0].reason,'results_loading_or_empty_unverified');
  tab.state.noLinks=false;
  const next=await collectImageQueries(first);
  assert.equal(next.record.results[0].status,'awaiting_query');
  assert.equal(next.record.results[0].reason,'results_settling');
  const settled=await collectImageQueries(next);
  assert.equal(settled.record.results[0].status,'query_ready');
  assert.equal(settled.record.results[0].matches.length,1);
});

test('footer links and unrelated no-results text cannot complete a query',async()=>{
  for(const engine of ['google_lens','yandex']){
    const tab=mockTab(engine,{footerOnly:true,unrelatedNoResults:true,sitesSelected:true});
    const {record}=await collectImageQueries(job({[engine]:tab}));
    assert.equal(record.results[0].status,'awaiting_query');
    assert.equal(record.results[0].matches.length,0);
  }
});

test('partial result cards settle before ready while five current cards complete immediately',async()=>{
  const tab=mockTab('yandex',{resultCount:1,sitesSelected:true});
  const first=await collectImageQueries(job({yandex:tab}));
  assert.equal(first.record.results[0].reason,'results_settling');
  tab.state.resultCount=5;
  const complete=await collectImageQueries(first);
  assert.equal(complete.record.results[0].status,'query_ready');
  assert.equal(complete.record.results[0].matches.length,5);
});

test('an explicit no-results message may complete a verified empty query',async()=>{
  const tab=mockTab('yandex',{noLinks:true,noResults:true,sitesSelected:true});
  const {record}=await collectImageQueries(job({yandex:tab}));
  assert.equal(record.results[0].status,'query_ready');
  assert.equal(record.results[0].full_frame_verified,true);
  assert.equal(record.results[0].matches.length,0);
});

test('temporary empty page preserves previously collected candidate evidence',async()=>{
  const tab=mockTab('yandex',{noLinks:true,sitesSelected:true});
  const prior={title:'Earlier candidate',url:'https://publisher.example/earlier'};
  const {record}=await finishImage(tab,'yandex',{previous:{file_selected:true,matches:[prior]}});
  assert.equal(record.status,'awaiting_query');
  assert.deepEqual(record.matches,[prior]);
});

test('quiet normalization uses observed geometry without screenshots; Yandex never drags',async()=>{
  for(const engine of ['google_lens','yandex']){
    const tab=mockTab(engine);const normalize=engine==='google_lens'?normalizeLens:normalizeYandex;
    const expected=engine==='google_lens'?2:0;
    const first=await normalize(tab);assert.equal(first.full_frame_verified,true);assert.equal(first.drags.length,expected);
    if(engine==='yandex')assert.equal(first.read_only,true);
    assert.equal(tab.trace.filter(t=>t==='screenshot').length,0);
    const second=await normalize(tab,{previous:first});assert.equal(second.drags.length,expected);
    assert.equal(tab.trace.filter(t=>t==='drag').length,expected);
  }
});

test('submission selects only queued engines and publishes tab ID before file selection starts',async()=>{
  const tab=mockTab('yandex'),progress=[];let created=0;
  const submitted=await submitImage({async createBrowserTab(id,url){assert.equal(id,'discovered-edge');assert.equal(url,'https://yandex.com/images/');created++;return tab;}},{browserId:'discovered-edge',imagePath:'D:/original.png',engine_options:{yandex:{timeoutMs:12000}},onProgress:async e=>progress.push(e)});
  assert.equal(created,1);assert.equal(submitted.record.results[0].status,'awaiting_query');assert.equal(submitted.record.results[0].file_selected,true);assert.equal(submitted.record.results[0].upload_verified,false);
  for(const event of progress.filter(e=>e.stage==='file_selected'||e.stage==='opening'&&e.phase==='completed'))assert.equal(event.tab_id,tab.id);
  assert.ok(!tab.trace.some(t=>t==='read:body'||t==='drag'));
  assert.ok(tab.trace.indexOf('chooser')<tab.trace.indexOf('click:Select file'));
  assert.equal(tab.trace[tab.trace.indexOf('click:Image search')+1],'snapshot');
});

test('chooser timeout is bounded and records that no chooser or file was received',async()=>{
  const tab=mockTab('yandex');
  tab.playwright.waitForEvent=async(event,options)=>{assert.equal(event,'filechooser');assert.ok(options.timeoutMs<=8000);throw new Error('Timed out waiting for file chooser');};
  const original=tab.playwright.getByRole;
  tab.playwright.getByRole=(role,options)=>{
    const locator=original(role,options);
    return options?.name==='Select file'?{...locator,async click(){tab.trace.push('click:Select file');}}:locator;
  };
  const originalLocator=tab.playwright.locator;
  tab.playwright.locator=selector=>selector==='button.CbirPanel-FileControlsButton'
    ? {...originalLocator(selector),async click(){tab.trace.push('click:Select file');}}
    : originalLocator(selector);
  const result=await submitImage({async createBrowserTab(){return tab;}},{browserId:'edge',imagePath:'D:/original.png',engines:['yandex']});
  assert.equal(result.record.results[0].status,'timeout');
  assert.equal(result.record.results[0].chooser_requested,true);
  assert.equal(result.record.results[0].chooser_received,false);
  assert.equal(result.record.results[0].selection_performed,false);
});

test('unselected upload proof requires the original entry page and an empty file input',async()=>{
  const tab=mockTab('yandex',{entryPage:true,popup:true,noImage:true});
  assert.deepEqual(await inspectUnselectedUpload(tab,'yandex'),{
    entry_page:true,popup_present:true,file_input_present:true,file_input_empty:true,query_image_loaded:false,
  });
  tab.state.inputSelected=true;
  assert.equal((await inspectUnselectedUpload(tab,'yandex')).file_input_empty,false);
  tab.state.noInput=true;
  const beforePopup=await inspectUnselectedUpload(tab,'yandex');
  assert.equal(beforePopup.file_input_present,false);
  assert.equal(beforePopup.file_input_empty,false);
});

test('waiting for another engine file chooser does not consume this engine upload budget',async()=>{
  const lens=mockTab('google_lens'),yandex=mockTab('yandex');
  const realNow=Date.now;let now=0,snapshots=0;
  const originalSnapshot=lens.playwright.domSnapshot;
  lens.playwright.domSnapshot=async()=>{const value=await originalSnapshot();if(++snapshots===2)now+=30;return value;};
  Date.now=()=>now;
  try {
    const submitted=await submitImage({async createBrowserTab(id,url){return url.includes('lens.google')?lens:yandex;}},
      {browserId:'edge',imagePath:'D:/original.png',engines:['google_lens','yandex'],timeoutMs:10});
    assert.deepEqual(submitted.record.results.map(x=>x.status),['awaiting_query','awaiting_query']);
    assert.deepEqual(submitted.record.results.map(x=>x.file_selected),[true,true]);
  } finally {Date.now=realNow;}
});

test('Yandex defers while the query image loads, then accepts the API full-frame URL without dragging',async()=>{
  const tab=mockTab('yandex',{loaded:false});let current=job({yandex:tab});
  current=await collectImageQueries(current);let r=current.record.results[0];
  assert.equal(r.status,'awaiting_query');assert.equal(r.full_frame_verified,false);
  tab.state.loaded=true;current=await collectImageQueries(current);r=current.record.results[0];
  assert.equal(r.status,'query_ready');assert.equal(r.full_frame_verified,true);assert.equal(r.normalization.drags.length,0);
  assert.equal(tab.trace.filter(t=>t==='drag').length,0);assert.ok(!tab.trace.includes('setFiles'));assert.ok(!tab.trace.some(t=>t.startsWith('wait:')));
});

test('current Exact full scope is valid without redoing a failed historical All scope',async()=>{
  const tab=mockTab('google_lens',{exact:true});await normalizeLens(tab);tab.trace.length=0;
  const previous={file_selected:true,normalization_all:{full_frame_verified:false,drags:[],after:{sliders:[]}},historical_all_scope:'not_verified'};
  const {record}=await finishImage(tab,'google_lens',{previous});
  assert.equal(record.status,'query_ready');assert.equal(record.full_frame_verified,true);assert.equal(record.historical_all_scope,'not_verified');
  assert.equal(record.normalization_all.full_frame_verified,false);assert.ok(!tab.trace.includes('click:Exact matches'));assert.ok(!tab.trace.includes('drag'));
});

test('unknown historical All scope is explicit and a frozen logo ROI never becomes ready',async()=>{
  const tab=mockTab('google_lens',{exact:true,freeze:true});let current=job({google_lens:tab});
  current=await collectImageQueries(current);
  assert.equal(current.record.results[0].status,'awaiting_query');
  assert.equal(tab.trace.filter(t=>t==='drag').length,1,'an unchanged label defers after one dispatched action');
  for(let round=0;round<8&&current.record.results[0].status==='awaiting_query';round++)current=await collectImageQueries(current);
  const first=current.record.results[0];
  assert.equal(first.status,'needs_scope_verification');assert.equal(first.historical_all_scope,'not_checked');assert.equal(first.full_frame_verified,false);assert.equal(first.matches.length,0);
  assert.equal(tab.trace.some(event=>event==='read:a'||event==='read:#search a'),false,'partial-region links are not collected');
  assert.equal(tab.trace.filter(t=>t==='drag').length,6,'each corner has at most three automatic attempts');
});

test('each engine has its own budget; one timed-out readonly probe cannot consume the next engine budget',async()=>{
  const realNow=Date.now;let now=0;Date.now=()=>now;
  try {
    const lens=mockTab('google_lens',{onRead:()=>{now+=13000;},exact:true}),yandex=mockTab('yandex');
    const {record}=await collectImageQueries(job({google_lens:lens,yandex}),{timeoutMs:12000});
    assert.equal(record.results[0].status,'timeout');assert.equal(record.results[1].status,'query_ready');
  } finally {Date.now=realNow;}
});

test('subset collection leaves the other engine untouched and never creates or uploads',async()=>{
  const lens=mockTab('google_lens'),yandex=mockTab('yandex');
  const {record}=await collectImageQueries(job({google_lens:lens,yandex}),{engines:['yandex']});
  assert.equal(record.results[0].status,'awaiting_query');assert.equal(record.results[1].status,'query_ready');assert.equal(lens.trace.length,0);
  assert.ok(!yandex.trace.includes('setFiles'));
});

test('policy and CAPTCHA are terminal without repeated native controls or accidental reupload',async()=>{
  const tab=mockTab('google_lens',{captcha:true});const first=await collectImageQueries(job({google_lens:tab}));
  assert.equal(first.record.results[0].status,'blocked_captcha');const count=tab.trace.length;await collectImageQueries(first);assert.equal(tab.trace.length,count);
  const policy=mockTab('yandex');const original=policy.playwright.getByRole;policy.playwright.getByRole=(role,options)=>({...original(role,options),async click(){throw new Error('Blocked by policy');}});
  const submitted=await submitImage({async createBrowserTab(){return policy;}},{browserId:'edge',imagePath:'D:/original.png',engines:['yandex']});
  assert.equal(submitted.record.results[0].status,'blocked_policy');assert.equal(submitted.record.results[0].file_selected,false);assert.ok(!policy.trace.includes('snapshot'));
});

test('empty alerts and benign notices do not block submission; missing tabs preserve identity',async()=>{
  const tab=mockTab('yandex',{alerts:['','Loading image…','Success: uploaded','Unknown notice']});
  const submitted=await submitImage({async createBrowserTab(){return tab;}},{browserId:'edge',imagePath:'D:/original.png',engines:['yandex']});
  assert.equal(submitted.record.results[0].status,'awaiting_query');assert.deepEqual(submitted.record.results[0].notices,['Loading image…','Success: uploaded','Unknown notice']);
  const missing=await collectImageQueries({...submitted,tabs:{}});assert.equal(missing.record.results[0].status,'tab_unavailable');assert.equal(missing.record.results[0].tab_id,tab.id);
});

test('CAPTCHA in a normal result title is not a blocker; a visible challenge alert is',async()=>{
  const tab=mockTab('yandex');
  tab.playwright.domSnapshot=async()=>'- main\n  - link JavaScript captcha solver - 2Captcha';
  const submitted=await submitImage({async createBrowserTab(){return tab;}},{browserId:'edge',imagePath:'D:/original.png',engines:['yandex']});
  assert.equal(submitted.record.results[0].status,'awaiting_query');
  const challenge=mockTab('yandex',{alerts:['Verify you are human']});
  const blocked=await submitImage({async createBrowserTab(){return challenge;}},{browserId:'edge',imagePath:'D:/original.png',engines:['yandex']});
  assert.equal(blocked.record.results[0].status,'blocked_captcha');
});


test('expired visual query returns immediately without controls or reupload, preserving saved candidates',async()=>{
  const tab=mockTab('google_lens',{expired:true,noImage:true});
  const {record}=await finishImage(tab,'google_lens',{previous:{file_selected:true,matches:[{title:'Saved publisher',url:'https://publisher.example/saved'}]}});
  assert.equal(record.status,'query_expired');assert.equal(record.next_action,'use_saved_results_or_manual_refresh');assert.equal(record.matches.length,1);assert.equal(record.negative_search_claimed,false);
  assert.ok(!tab.trace.some(t=>t.startsWith('wait:')||t.startsWith('click:')||t==='drag'||t==='setFiles'));
});

test('ready cached results are not overwritten by a now-expired transient query page',async()=>{
  const tab=mockTab('google_lens',{expired:true,noImage:true});
  const current=job({google_lens:tab},{google_lens:{status:'query_ready',full_frame_verified:true,matches:[{title:'Saved',url:'https://publisher.example/saved'}]}});
  const {record}=await collectImageQueries(current);
  assert.equal(record.results[0].status,'query_ready');assert.equal(record.results[0].matches.length,1);assert.equal(tab.trace.length,0);
});


test('a navigating readonly page defers on no_matches without any future wait or retry',async()=>{
  const tab=mockTab('yandex');let reads=0;
  tab.playwright.locator=()=>({async evaluateAll(){reads++;throw new Error('no_matches during navigation');}});
  const {record}=await collectImageQueries(job({yandex:tab}));
  assert.equal(record.results[0].status,'awaiting_query');assert.equal(record.results[0].reason,'query_navigation_processing');assert.equal(reads,1);assert.ok(!tab.trace.includes('setFiles'));
});


test('an interrupted entry tab with an open upload popup is reused without toggling or recreating it',async()=>{
  const tab=mockTab('yandex',{noImage:true,finite:false,popup:true}),events=[];
  const submitted=await submitImage({async createBrowserTab(){throw new Error('must reuse own entry tab');}},{browserId:'edge',imagePath:'D:/original.png',engines:['yandex'],existingTabs:{yandex:tab},onProgress:async e=>events.push(e)});
  const record=submitted.record.results[0];assert.equal(record.status,'awaiting_query');assert.equal(record.entry_tab_reused,true);assert.equal(record.selection_performed,true);
  assert.ok(!tab.trace.includes('click:Image search'));assert.equal(tab.trace.filter(t=>t==='setFiles').length,1);
  assert.equal(events.find(e=>e.stage==='opening'&&e.phase==='completed').tab_id,tab.id);
});

test('a reused empty entry tab can open the chooser through a trusted pointer retry',async()=>{
  const tab=mockTab('yandex',{noImage:true,finite:false,popup:true});
  tab.click=async point=>{assert.deepEqual(point,[200,150]);tab.trace.push('native-click');};
  const submitted=await submitImage({async createBrowserTab(){throw new Error('reuse required');}},
    {browserId:'edge',imagePath:'D:/original.png',engines:['yandex'],existingTabs:{yandex:tab}});
  assert.equal(submitted.record.results[0].native_upload_click,true);
  assert.equal(submitted.record.results[0].file_selected,true);
  assert.ok(tab.trace.indexOf('chooser')<tab.trace.indexOf('native-click'));
  assert.ok(!tab.trace.includes('click:Select file'));
});

test('an unproven reused query is submission_uncertain and cannot be bound to the current image',async()=>{
  const tab=mockTab('google_lens',{loaded:false,finite:false});
  const submitted=await submitImage({async createBrowserTab(){throw new Error('unexpected create');}},{browserId:'edge',imagePath:'D:/original.png',engines:['google_lens'],existingTabs:{google_lens:tab}});
  const record=submitted.record.results[0];assert.equal(record.status,'submission_uncertain');assert.equal(record.file_selected,false);assert.equal(record.existing_query_detected,true);assert.equal(record.selection_performed,false);assert.equal(record.upload_verified,false);assert.equal(record.next_action,'verify_existing_query_identity');
  assert.ok(!tab.trace.some(t=>t.startsWith('click:')||t==='setFiles'||t==='chooser'));
  const count=tab.trace.length;const collected=await collectImageQueries(submitted);assert.equal(collected.record.results[0].status,'submission_uncertain');assert.equal(tab.trace.length,count,'unverified binding must not proceed to collection');
});

test('an expired reused tab never receives another upload',async()=>{
  const tab=mockTab('google_lens',{noImage:true,finite:false,expired:true});
  const submitted=await submitImage({async createBrowserTab(){throw new Error('unexpected create');}},{browserId:'edge',imagePath:'D:/original.png',engines:['google_lens'],existingTabs:{google_lens:tab}});
  assert.equal(submitted.record.results[0].status,'query_expired');assert.equal(submitted.record.results[0].file_selected,false);assert.ok(!tab.trace.some(t=>t==='setFiles'||t.startsWith('click:')));
});

test('collapsed Exact is expanded once, then defers newly loading pixels without dragging',async()=>{
  const tab=mockTab('google_lens',{exact:true,collapsed:true});
  const original=tab.playwright.getByRole;
  tab.playwright.getByRole=(role,options)=>{
    const locator=original(role,options);
    if(options?.name==='Edit visual search')return {...locator,async click(){await locator.click();tab.state.loaded=false;}};
    return locator;
  };
  let current=await collectImageQueries(job({google_lens:tab}));
  assert.equal(current.record.results[0].status,'awaiting_query');
  assert.ok(!tab.trace.includes('drag'));
  tab.state.loaded=true;
  current=await collectImageQueries(current);
  assert.equal(current.record.results[0].status,'query_ready');
  assert.equal(tab.trace.filter(t=>t==='click:Edit visual search').length,1);
  assert.ok(!tab.trace.some(t=>t.startsWith('wait:')));
});


test('stale Exact and Sites dispatch markers retry their current-page tab switches',async()=>{
  const lens=mockTab('google_lens',{exact:false}),yandex=mockTab('yandex',{sitesSelected:false});
  await normalizeLens(lens);await normalizeYandex(yandex);lens.trace.length=0;yandex.trace.length=0;
  const {record}=await collectImageQueries(job({google_lens:lens,yandex},{google_lens:{resume:{exact_clicked:true},historical_all_scope:'not_verified'},yandex:{resume:{sites_clicked:true}}}));
  assert.equal(record.results[0].status,'query_ready');assert.equal(record.results[1].status,'query_ready');
  assert.equal(lens.trace.filter(x=>x==='click:Exact matches').length,1);assert.equal(yandex.trace.filter(x=>x==='click:Sites').length,1);
  assert.equal(record.results[0].historical_all_scope,'verified');
});

test('a previously expanded Lens editor reopens when navigation collapses it again',async()=>{
  const tab=mockTab('google_lens',{exact:true,collapsed:true});
  tab.scroll=async(target,direction,pages)=>{assert.deepEqual(target,[500,300]);assert.equal(direction,'up');assert.equal(pages,5);tab.trace.push('scroll:up');};
  const {record}=await finishImage(tab,'google_lens',{previous:{file_selected:true,resume:{expanded_initial:true,expanded_initial_attempts:1,exact_clicked:true,exact_click_completed:true}}});
  assert.equal(record.status,'query_ready');
  assert.equal(record.full_frame_verified,true);
  assert.equal(tab.trace.filter(x=>x==='click:Edit visual search').length,1);
  assert.ok(tab.trace.indexOf('scroll:up')<tab.trace.indexOf('click:Edit visual search'));
  assert.equal(record.resume.expanded_initial_attempts,2);
});

test('Lens follows its observed Exact link when a normal click leaves All selected',async()=>{
  const tab=mockTab('google_lens');
  const original=tab.playwright.getByRole;
  tab.playwright.getByRole=(role,options)=>{
    const locator=original(role,options);
    if(options?.name==='Exact matches')return {...locator,async click(){tab.trace.push('click:Exact matches without navigation');}};
    return locator;
  };
  tab.goto=async url=>{assert.equal(new URL(url).searchParams.get('udm'),'48');tab.trace.push('goto:Exact matches');tab.state.exact=true;};
  const {record}=await finishImage(tab,'google_lens',{previous:{file_selected:true}});
  assert.equal(record.status,'query_ready');
  assert.equal(record.full_frame_verified,true);
  assert.equal(record.resume.exact_direct_attempted,true);
  assert.ok(tab.trace.indexOf('click:Exact matches without navigation')<tab.trace.indexOf('goto:Exact matches'));
});

test('Lens avoids a second navigation when Exact selection appears on the next probe',async()=>{
  const tab=mockTab('google_lens');
  let postClickReads=0,clicked=false;
  tab.state.onRead=()=>{if(clicked&&++postClickReads===2)tab.state.exact=true;};
  const original=tab.playwright.getByRole;
  tab.playwright.getByRole=(role,options)=>{
    const locator=original(role,options);
    if(options?.name==='Exact matches')return {...locator,async click(){clicked=true;tab.trace.push('click:Exact matches delayed');}};
    return locator;
  };
  tab.goto=async()=>{throw new Error('duplicate navigation');};
  const {record}=await finishImage(tab,'google_lens',{previous:{file_selected:true}});
  assert.equal(record.status,'query_ready');
  assert.equal(record.resume.exact_direct_attempted,undefined);
});

test('an unacknowledged Sites click gets one bounded retry and then stops',async()=>{
  const tab=mockTab('yandex');let clicks=0;const original=tab.playwright.getByRole;
  tab.playwright.getByRole=(role,options)=>options?.name==='Sites'?{...original(role,options),async click(){clicks++;throw new Error('no_matches during navigation');}}:original(role,options);
  let current=await collectImageQueries(job({yandex:tab}));
  assert.equal(current.record.results[0].resume.sites_clicked,true);assert.equal(current.record.results[0].resume.sites_click_completed,false);
  current=await collectImageQueries(current);assert.equal(current.record.results[0].status,'awaiting_query');assert.equal(clicks,2);
  current=await collectImageQueries(current);assert.equal(current.record.results[0].reason,'sites_selection_uncertain');assert.equal(clicks,2);
});

test('Yandex enters Sites before crop controls appear and accepts the full-frame URL without dragging',async()=>{
  const tab=mockTab('yandex',{noCropUntilSites:true});
  const {record}=await collectImageQueries(job({yandex:tab}));
  assert.equal(record.results[0].status,'query_ready');assert.equal(record.results[0].full_frame_verified,true);
  assert.equal(yandexUrlCropIsFull(record.results[0].result_url),true);
  assert.ok(tab.trace.includes('click:Sites'));
  assert.equal(tab.trace.filter(x=>x==='drag').length,0);
  assert.equal(record.results[0].normalization.read_only,true);
});

test('Yandex can enter Sites before the query image first appears there',async()=>{
  const tab=mockTab('yandex',{noImageUntilSites:true,noCropUntilSites:true});
  const {record}=await collectImageQueries(job({yandex:tab}));
  assert.equal(record.results[0].status,'query_ready');
  assert.equal(record.results[0].full_frame_verified,true);
  assert.equal(tab.trace.filter(x=>x==='click:Sites').length,1);
});

test('partial Yandex crop stays unverified across repeated collections and never drags',async()=>{
  const tab=mockTab('yandex',{sitesSelected:true,crop:[0,0,98.4,98.4]});
  const first=await collectImageQueries(job({yandex:tab}));
  assert.equal(first.record.results[0].status,'needs_scope_verification');
  assert.equal(first.record.results[0].normalization.reason,'crop_url_not_full');
  assert.equal(tab.trace.filter(x=>x==='drag').length,0);
  const repeated=await collectImageQueries(first);
  assert.equal(repeated.record.results[0].status,'needs_scope_verification');
  assert.equal(tab.trace.filter(x=>x==='drag').length,0);
});

test('automatic crop correction retries a lost Lens drag; Yandex accepts only observed full-frame scope',async()=>{
  for(const engine of ['google_lens','yandex']){
    const tab=mockTab(engine,{dragFailures:1});
    let result=await collectImageQueries(job({[engine]:tab}));
    for(let round=0;round<8&&result.record.results[0].status==='awaiting_query';round++)result=await collectImageQueries(result);
    const {record}=result;
    assert.equal(record.results[0].status,'query_ready');assert.equal(record.results[0].full_frame_verified,true);
    assert.equal(tab.trace.filter(x=>x==='drag').length,engine==='google_lens'?3:0);
  }
});

test('Yandex rejects full-looking crop controls when the query URL remains narrowed',async()=>{
  const tab=mockTab('yandex',{sitesSelected:true,urlCropOverride:'0;0;0.984;0.984'});
  const {record}=await collectImageQueries(job({yandex:tab}));
  assert.equal(record.results[0].status,'needs_scope_verification');
  assert.equal(record.results[0].full_frame_verified,false);
  assert.equal(record.results[0].normalization.reason,'crop_url_not_full');
});

test('Yandex accepts Sites URL when selected ARIA lags and SafeSearch resumes without reupload',async()=>{
  const yandex=mockTab('yandex',{sitesUrlSelected:true});
  const result=await collectImageQueries(job({yandex}));
  assert.equal(result.record.results[0].status,'query_ready');
  assert.ok(!yandex.trace.includes('click:Sites'));
  const lens=mockTab('google_lens',{safeSearchHidden:true});
  let current=await collectImageQueries(job({google_lens:lens}));
  assert.equal(current.record.results[0].reason,'safe_search_hidden');assert.ok(!lens.trace.includes('drag'));
  lens.state.safeSearchHidden=false;
  current=await collectImageQueries(current);
  assert.equal(current.record.results[0].status,'query_ready');assert.ok(!lens.trace.includes('setFiles'));
});


test('Lens overlapping transient handle centers defer without spending a drag attempt',async()=>{
  const tab=mockTab('google_lens',{exact:true});
  const locate=tab.playwright.locator.bind(tab.playwright);
  tab.playwright.locator=selector=>{
    const locator=locate(selector);
    return {...locator,async evaluateAll(fn){
      const result=await locator.evaluateAll(fn);
      if(selector==='body')for(const state of result)for(const slider of state.sliders??[])slider.rect={x:608,y:288,width:7,height:7};
      return result;
    }};
  };
  const result=await normalizeLens(tab);
  assert.equal(result.pending,true);assert.equal(result.reason,'corner_geometry_not_ready');
  assert.equal(result.full_frame_verified,false);assert.equal(result.drags.length,0);assert.equal(tab.trace.filter(x=>x==='drag').length,0);
});

test('Lens completed full-frame drag survives a clock that crosses the collection budget',async()=>{
  const tab=mockTab('google_lens',{exact:true});
  const realNow=Date.now;let now=0,drags=0;Date.now=()=>now;
  const drag=tab.drag.bind(tab);
  tab.drag=async(...args)=>{await drag(...args);if(++drags===2)now=13000;};
  try {
    const result=await normalizeLens(tab,{timeoutMs:12000});
    assert.equal(result.full_frame_verified,true);assert.equal(result.pending,false);assert.equal(result.drags.length,2);
    assert.equal(tab.trace.filter(x=>x==='drag').length,2);
  } finally {Date.now=realNow;}
});

test('Lens preserves a completed first corner when its drag exhausts the budget and resumes the other corner',async()=>{
  const tab=mockTab('google_lens',{exact:true});
  const realNow=Date.now;let now=0;Date.now=()=>now;
  const drag=tab.drag.bind(tab);tab.drag=async(...args)=>{await drag(...args);now+=13000;};
  try {
    const first=await normalizeLens(tab,{timeoutMs:12000});
    assert.equal(first.pending,true);assert.equal(first.full_frame_verified,false);assert.deepEqual(first.drags.map(x=>x.corner),['top left']);
    const second=await normalizeLens(tab,{timeoutMs:12000,previous:first});
    assert.equal(second.full_frame_verified,true);assert.deepEqual(second.drags.map(x=>x.corner),['top left','bottom right']);
    assert.equal(tab.trace.filter(x=>x==='drag').length,2);
  } finally {Date.now=realNow;}
});

test('Lens unchanged finite labels defer one attempted drag and never reset the cumulative corner cap',async()=>{
  const tab=mockTab('google_lens',{exact:true,freeze:true});
  let previous=await normalizeLens(tab);
  assert.equal(previous.pending,true);assert.equal(previous.drags.length,1);assert.equal(tab.trace.filter(x=>x==='drag').length,1);
  for(let i=0;i<7;i++)previous=await normalizeLens(tab,{previous});
  assert.equal(previous.full_frame_verified,false);assert.equal(previous.pending,false);
  assert.equal(previous.drags.filter(x=>x.corner==='top left').length,3);
  assert.equal(previous.drags.filter(x=>x.corner==='bottom right').length,3);
  assert.equal(tab.trace.filter(x=>x==='drag').length,6);
  previous=await normalizeLens(tab,{previous});assert.equal(tab.trace.filter(x=>x==='drag').length,6);
});

test('Lens a dispatched drag with uncertain native completion keeps its attempt and cannot become ready',async()=>{
  const tab=mockTab('google_lens',{exact:true});
  tab.drag=async()=>{tab.trace.push('drag');throw new Error('native pointer completion timed out');};
  const result=await normalizeLens(tab);
  assert.equal(result.pending,true);assert.equal(result.reason,'drag_completion_uncertain');
  assert.equal(result.full_frame_verified,false);assert.equal(result.drags.length,1);
});

test('Lens uses measured top-right and bottom-left controls when a button overlay obscures bottom-right',async()=>{
  for(const blockedHitKind of ['panel','button','button_image']){
    const tab=mockTab('google_lens',{exact:true,blockedCorners:['bottom right'],blockedHitKind});
    const observed=await probeImageQuery(tab,'google_lens');
    const obscured=observed.state.sliders.find(slider=>slider.label.startsWith('bottom right'));
    assert.equal(obscured.drag_hit.checked,true);assert.equal(obscured.drag_hit.blocked,true);
    assert.ok(observed.state.sliders.filter(slider=>!slider.label.startsWith('bottom right')).every(slider=>slider.drag_hit.blocked===false));
    const drag=tab.drag.bind(tab),targets=[];tab.drag=async(from,to)=>{targets.push(to);await drag(from,to);};
    const {record}=await finishImage(tab,'google_lens');
    assert.equal(record.status,'query_ready');assert.equal(record.full_frame_verified,true);
    assert.deepEqual(targets,[[100,100],[300,100],[100,200]]);
    assert.deepEqual(record.normalization.drags.map(item=>item.corner),['top left','top right','bottom left']);
    assert.ok(!targets.some(to=>to[0]===300&&to[1]===200));
  }
});

test('Lens fallback preserves exhausted bottom-right attempts and never drags its obscured center',async()=>{
  const tab=mockTab('google_lens',{exact:true,blockedCorners:['bottom right']});
  const previous={drags:Array.from({length:3},()=>({corner:'bottom right'}))};
  const result=await normalizeLens(tab,{previous});
  assert.equal(result.full_frame_verified,true);
  assert.equal(result.drags.filter(item=>item.corner==='bottom right').length,3);
  assert.deepEqual(result.drags.slice(3).map(item=>item.corner),['top left','top right','bottom left']);
  assert.equal(tab.trace.filter(x=>x==='drag').length,3);
});

test('Lens fallback corners each keep a three-attempt cap across deferred collections',async()=>{
  const tab=mockTab('google_lens',{exact:true,freeze:true,blockedCorners:['bottom right']});
  let previous={drags:Array.from({length:3},()=>({corner:'bottom right'}))};
  for(let i=0;i<12;i++)previous=await normalizeLens(tab,{previous});
  for(const corner of ['top left','top right','bottom left','bottom right'])assert.equal(previous.drags.filter(item=>item.corner===corner).length,3);
  assert.equal(tab.trace.filter(x=>x==='drag').length,9);assert.equal(previous.full_frame_verified,false);
  previous=await normalizeLens(tab,{previous});assert.equal(tab.trace.filter(x=>x==='drag').length,9);
});


test('result collector binds a visible thumbnail to its destination and retains result text',async()=>{
 const bounds={width:120,height:80};
 const image={currentSrc:'data:image/png;base64,abcd',naturalWidth:240,naturalHeight:160,getAttribute:n=>n==='alt'?'Observed poster':null,getBoundingClientRect:()=>bounds};
 const anchor={href:'https://source.example/item',innerText:'Observed title',parentElement:null,querySelector:s=>s==='img'?image:null,ownerDocument:{querySelectorAll:()=>[image]},getBoundingClientRect:()=>bounds};
 const tab={playwright:{locator(selector){assert.equal(selector,'#search a');return {async evaluateAll(fn){const old=globalThis.getComputedStyle;globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});try{return fn([anchor])}finally{globalThis.getComputedStyle=old}}}}}};
 const [result]=await collectLinks(tab,{engine:'google_lens',limit:50});
 assert.equal(result.url,anchor.href);assert.equal(result.result_text,'Observed title');assert.equal(result.thumbnail.src,image.currentSrc);assert.equal(result.thumbnail.dom_index,0);assert.equal(result.thumbnail.width,240);assert.equal(result.result_rank,1);
});

test('image-only and title anchors merge without losing thumbnail or destination',()=>{
 const result=externalLinks([{url:'https://source.example/item',text:'',thumbnail:{src:'https://thumb.example/a.jpg'}},{url:'https://source.example/item',text:'Observed title',snippet:'Observed snippet'}]);
 assert.equal(result.length,1);assert.equal(result[0].thumbnail.src,'https://thumb.example/a.jpg');assert.equal(result[0].title,'Observed title');assert.equal(result[0].snippet,'Observed snippet');
});


test('a scope change that returns Lens to All reselects Exact before marking the full frame ready',async()=>{
 const tab=mockTab('google_lens',{exact:true,returnAllOnDrag:true});const first=(await finishImage(tab,'google_lens')).record;
 assert.equal(first.status,'query_ready');assert.equal(first.full_frame_verified,true);assert.equal(first.matches.length,5);
 assert.equal(tab.state.exact,true);assert.ok(tab.trace.includes('click:Exact matches'));
});


test('DOM collection bounds inline image transfer and result count before crossing the browser bridge',async()=>{
 const rect={width:120,height:80};const anchors=Array.from({length:6},(_,i)=>{const img={currentSrc:'data:image/png;base64,'+'A'.repeat(2*1024*1024),naturalWidth:240,naturalHeight:160,getAttribute:()=>'',getBoundingClientRect:()=>rect};return {href:'https://source.example/'+i,innerText:'Candidate '+i,parentElement:null,querySelector:()=>img,ownerDocument:{querySelectorAll:()=>[img]},getBoundingClientRect:()=>rect}});
 let transferBytes=0;const tab={playwright:{locator:()=>({evaluateAll:async(fn,arg)=>{const old=globalThis.getComputedStyle;globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});try{const value=fn(anchors,arg);transferBytes=JSON.stringify(value).length;return value}finally{globalThis.getComputedStyle=old}}})}};
 const result=await collectLinks(tab,{engine:'google_lens',limit:1});assert.equal(result.length,1);assert.ok(transferBytes<3000);assert.equal(result[0].thumbnail.capture_error,'thumbnail_dom_transfer_budget');assert.equal(result[0].thumbnail.src,undefined);
});


test('a result card includes its snippet and selects the poster instead of a favicon',async()=>{
 const box=(w,h)=>({width:w,height:h});const icon={currentSrc:'https://example.test/icon.png',naturalWidth:16,naturalHeight:16,getAttribute:()=>'',getBoundingClientRect:()=>box(16,16)};const poster={currentSrc:'https://example.test/poster.jpg',naturalWidth:148,naturalHeight:83,getAttribute:()=>'',getBoundingClientRect:()=>box(148,83)};
 const heading={innerText:'Clean title'};const anchor={href:'https://source.example/item',innerText:'Clean title domain',querySelector:s=>s==='img'?icon:s==='h3'?heading:null,getBoundingClientRect:()=>box(300,100),ownerDocument:{querySelectorAll:()=>[icon,poster]}};
 const card={innerText:'Clean title domain Full observed snippet 7:16',parentElement:null,querySelectorAll:s=>s==='a[href]'?[anchor]:s==='img'?[icon,poster]:[]};anchor.parentElement=card;
 const tab={playwright:{locator:()=>({evaluateAll:async(fn,arg)=>{const old=globalThis.getComputedStyle;globalThis.getComputedStyle=()=>({visibility:'visible',display:'block'});try{return fn([anchor],arg)}finally{globalThis.getComputedStyle=old}}})}};
 const [result]=await collectLinks(tab,{engine:'google_lens'});assert.equal(result.title,'Clean title');assert.ok(result.result_text.includes('Full observed snippet'));assert.equal(result.thumbnail.src,poster.currentSrc);assert.equal(result.thumbnail.dom_index,1);
});
