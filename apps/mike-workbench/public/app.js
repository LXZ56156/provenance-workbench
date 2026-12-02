const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ico=(name,size=14)=>(typeof window!=='undefined'&&window.PikPakUI?.icon)?window.PikPakUI.icon(name,size):'';
const img=p=>(typeof window!=='undefined'&&window.__STUDIO_PROXY_PREFIX__?window.__STUDIO_PROXY_PREFIX__:'')+'/api/image?path='+encodeURIComponent(p);
const fmtTime=value=>Number(value).toFixed(1).replace(/\.0$/,'');
const LABEL_TEXT={correct:'正确',wrong:'错误',partial:'部分正确',unsure:'存疑',unreviewed:'待复核'};
let data=null,current=null,selectedScene=null,dirty=false,savedLabel=null,showToken=0;
let focusedSegment=null,filteredTasks=[],zoom=1,lbImages=[],lbTitle='',lbCompare=null;
let dragging=null,toastTimer=null,segmentDrafts={};
let batchState=null,batchTaskMap=new Map(),lastBatchStamp=null,batchTimer=null;
let runState=null,runTimer=null;
let frameIndex=0,previewIndex=0,pinCompare=false,compareMode='side',compareFit='contain',splitPos=50,flickerCand=false,loupeEnabled=false,labelInFlight=false;
let cmpBright=100,cmpContrast=100,cmpZoom=1,cmpPanX=0,cmpPanY=0,bwFocusIdx=0,cmpOnionAlpha=50,zenFocusMode=false,contactSheetOpen=false;
const reviewTimestamps=[];
const bwCheckOverrides=new Map();
try{
  const dr=JSON.parse(localStorage.getItem('mike-workbench-darkroom')||'null');
  if(dr&&Number.isFinite(dr.b))cmpBright=Math.max(60,Math.min(220,dr.b));
  if(dr&&Number.isFinite(dr.c))cmpContrast=Math.max(70,Math.min(180,dr.c));
}catch{}
function saveDarkroomPrefs(){try{localStorage.setItem('mike-workbench-darkroom',JSON.stringify({b:cmpBright,c:cmpContrast}));}catch{}}
try{pinCompare=localStorage.getItem('mike-workbench-pin-compare')==='1';const sm=localStorage.getItem('mike-workbench-compare-mode');if(['side','split','flicker','onion','diff'].includes(sm))compareMode=sm;}catch{}
if (typeof window !== 'undefined') {
  window.getWorkbench = () => ({ data, current, selectedScene, savedLabel, focusedSegment });
}

function frameSecondsFromPath(value){
  const match=String(value||'').match(/-(\d+(?:\.\d+)?)s\.(?:png|jpe?g|webp)$/i);
  return match?Number(match[1]):null;
}
function frameAt(){
  const frames=current?.frames||[];
  if(!frames.length)return null;
  const index=Math.max(0,Math.min(frameIndex,frames.length-1));
  return {path:frames[index],index,total:frames.length,seconds:frameSecondsFromPath(frames[index])};
}
function previewList(candidate){return (candidate?.previews||[]).filter(Boolean);}
function previewAt(candidate){
  const list=previewList(candidate);
  if(!list.length)return null;
  const index=Math.max(0,Math.min(previewIndex,list.length-1));
  return {path:list[index],index,total:list.length};
}
function currentSegmentMatch(){
  const segment=segList(current).find(item=>String(Number(item.start_seconds))===focusedSegment);
  return segment?.match||null;
}
function activeCandidate(){
  if(current?.compilation)return currentSegmentEffectiveMatch();
  return (current?.candidates||[]).find(item=>item.scene_id===selectedScene)||current?.best||null;
}
function clampFramePreview(candidate){
  const frame=current?.compilation?currentSegmentFrame():frameAt();
  if(frame)frameIndex=frame.index;else frameIndex=0;
  const preview=previewAt(candidate);if(preview)previewIndex=preview.index;else previewIndex=0;
}

const zoomable=(src,caption,compareSrc,compareCaption)=>'class="zoomable" loading="lazy" data-src="'+esc(src)+'" data-caption="'+esc(caption||'')+'"'+(compareSrc?' data-compare-src="'+esc(compareSrc)+'" data-compare-caption="'+esc(compareCaption||'')+'"':'');

function recordReviewPace(labelKind){
  const now=Date.now();
  reviewTimestamps.push(now);
  while(reviewTimestamps.length>40||(reviewTimestamps.length&&now-reviewTimestamps[0]>600000))reviewTimestamps.shift();
  const pill=document.getElementById('wbPacePill');
  if(pill&&reviewTimestamps.length>=2){
    const spanMin=Math.max(0.25,(now-reviewTimestamps[0])/60000);
    const rate=(reviewTimestamps.length/spanMin).toFixed(1);
    pill.textContent=rate+'/min';
    pill.hidden=false;
  }
  const tc=document.getElementById('topCompare');
  if(tc&&(labelKind==='correct'||labelKind==='wrong')){
    const cls=labelKind==='correct'?'v12-pulse-ok':'v12-pulse-bad';
    tc.classList.remove('v12-pulse-ok','v12-pulse-bad');
    void tc.offsetWidth;
    tc.classList.add(cls);
  }
}
function toggleZenFocus(force){
  zenFocusMode=typeof force==='boolean'?force:!zenFocusMode;
  document.body.classList.toggle('v12-zen',zenFocusMode);
  const btn=document.getElementById('zenToggleBtn');
  if(btn)btn.classList.toggle('loupe-active',zenFocusMode);
  showToast(zenFocusMode?'已开启 Zen 专注暗房模式（按 F 或 Esc 恢复）':'已恢复任务队列侧栏','info');
}
function toggleContactSheet(force){
  contactSheetOpen=typeof force==='boolean'?force:!contactSheetOpen;
  if(current&&!batchWallMode)updateSelected(false);
}
function showToast(text,kind=''){if(typeof window!=='undefined'&&window.PikPakUI?.toast){window.PikPakUI.toast(text,kind||'info');return;}const el=document.getElementById('toast');if(!el)return;el.textContent=text;el.className='toast'+(kind?' '+kind:'');el.hidden=false;if(toastTimer)clearTimeout(toastTimer);toastTimer=setTimeout(()=>{el.hidden=true;},kind==='bad'?3500:kind==='warn'?2800:2100);}

function segmentLabelCurrent(task,seg){
  const key=String(Number(seg.start_seconds));
  const saved=task.segmentLabels?.[key];
  if(!task.userSegments||!task.userSegments[key])return false;
  return !(saved?.audit_title&&seg.match?.title&&saved.audit_title!==seg.match.title);
}
function taskReviewed(task){
  if(task.ignored)return true;
  if(task.compilation)return segList(task).length>0&&segList(task).every(seg=>segmentLabelCurrent(task,seg));
  return Boolean(task.userLabel);
}
function batchInfo(task){return batchTaskMap.get(task?.task_id)||task||null;}
function stageBadge(task){
  const info=batchInfo(task);
  if(!info?.stage_text)return '';
  const percent=info.progress!=null&&info.progress<100?' '+info.progress+'%':'';
  const text=info.stage==='auto_accept'?'自动建议（待确认）':info.stage_text;
  return '<span class="badge stage">'+esc(text+percent)+'</span>';
}
function renderBatch(){
  const box=document.getElementById('batchSummary');
  if(!box)return;
  if(!batchState){box.style.display='none';return;}
  box.style.display='';
  const counts=batchState.counts||{};
  const statusText={running:'运行中',complete:'已完成',partial:'部分完成',error:'错误',starting:'启动中'}[batchState.status]||batchState.status||'';
  const title=document.getElementById('batchTitle');
  if(title)title.textContent='批次 '+String(batchState.run_id||'');
  const progress=Number(counts.total)?Math.round(Number(counts.done||0)/Number(counts.total)*100):Number(batchState.progress||0);
  const status=document.getElementById('batchStatus');
  if(status){status.className='batch-pill '+String(batchState.status||'');status.textContent=statusText+' '+progress+'%';}
  const target=document.getElementById('batchCounts');
  if(target)target.innerHTML='共 '+esc(counts.total??0)+' 个任务 · 已完成 '+esc(counts.done??0)+
    ' · 待复核 '+esc(counts.needs_review??0)+' · 自动建议 '+esc(counts.auto_accept??0);
  const fill=document.getElementById('batchFill');
  if(fill)fill.style.width=progress+'%';
  const tiles=document.getElementById('batchTiles');
  if(tiles)tiles.innerHTML=[
    ['自动建议',counts.auto_accept??0,'ok'],['待复核',counts.needs_review??0,'review'],
    ['无候选',counts.blocked_no_candidates??0,'review'],['缺帧',counts.blocked_no_frames??0,'review'],
    ['无结论',counts.abstain??0,'review'],['错误',counts.error??0,'bad']
  ].map(([label,value,tone])=>'<div class="tile '+tone+'"><b>'+esc(value)+'</b><span>'+esc(label)+'</span></div>').join('');
}
async function loadBatchState(){
  try{
    const value=await fetch('/api/batch-state').then(response=>response.json());
    batchState=value?.enabled?value:null;
    batchTaskMap=new Map((batchState?.tasks||[]).map(task=>[task.task_id,task]));
    renderBatch();
    return batchState;
  }catch{return null;}
}
async function syncResults(){
  try{
    const results=await fetch('/api/results').then(response=>response.json());
    const cache=new Map((data?.tasks||[]).map(task=>[task.task_id,task]));
    for(const task of results.tasks||[]){
      const old=cache.get(task.task_id);
      if(old){
        task.userLabel=old.userLabel;task.userNotes=old.userNotes;
        task.userSegments=old.userSegments;task.segmentLabels=old.segmentLabels;
      }
    }
    const hasDraft=dirty||Object.keys(segmentDrafts).length>0;
    data=results;
    if(current&&!hasDraft){
      const fresh=data.tasks.find(task=>task.task_id===current.task_id);
      if(fresh){
        fresh.savedNotes=current.savedNotes;fresh.pendingLabel=current.pendingLabel;
        fresh.userLabel=current.userLabel;fresh.userNotes=current.userNotes;
        current=fresh;
        const selected=(current.candidates||[]).find(candidate=>candidate.scene_id===selectedScene);
        if(!selected)selectedScene=current.best?.scene_id||null;
      }
    }
    renderList();
    syncRunSegmentsFromResults();
    if(current&&!hasDraft)renderDetail();
  }catch{}
}
if(typeof document!=='undefined'&&document.documentElement?.dataset&&!document.documentElement.dataset.v112VisPoll){
  document.documentElement.dataset.v112VisPoll='1';
  document.addEventListener?.('visibilitychange',()=>{
    if(!document.hidden){pollBatch();pollRun();}
  });
}
function pollBatch(){
  if(typeof document!=='undefined'&&document.hidden){clearTimeout(batchTimer);batchTimer=null;return;}
  if(batchTimer)clearTimeout(batchTimer);
  if(!batchState||['complete','partial','error'].includes(batchState.status))return;
  batchTimer=setTimeout(async()=>{
    const previousStamp=lastBatchStamp;
    const state=await loadBatchState();
    if(state&&state.updated_at_utc!==previousStamp){
      lastBatchStamp=state.updated_at_utc;
      await syncResults();
    }
    pollBatch();
  },batchState?.status==='running'?2000:5000);
}
function formatDuration(ms){
  if(!Number.isFinite(ms)||ms<0)return '';
  const total=Math.round(ms/1000);
  const hours=Math.floor(total/3600),minutes=Math.floor((total%3600)/60),seconds=total%60;
  if(hours)return hours+'h '+String(minutes).padStart(2,'0')+'m';
  if(minutes)return minutes+'m '+String(seconds).padStart(2,'0')+'s';
  return seconds+'s';
}
function stageElapsed(stage, runStatus){
  if(!stage?.started_at_utc)return '';
  const start=Date.parse(stage.started_at_utc);
  const isRunning=stage.status==='running'&&(!runStatus||runStatus==='running');
  const endStr=stage.finished_at_utc||(isRunning?null:stage.updated_at_utc);
  const end=endStr?Date.parse(endStr):(isRunning?Date.now():start);
  if(!Number.isFinite(start)||!Number.isFinite(end))return '';
  return formatDuration(Math.max(0,end-start));
}
function stagePercent(name,stage){
  if(!stage)return 0;
  if(name==='frames'&&stage.selected!=null){
    const selected=Number(stage.selected||0);return selected?Math.min(100,Math.round(Number(stage.prepared||0)/selected*100)):(stage.status==='complete'?100:0);
  }
  if(name==='match'&&stage.batch_state?.progress!=null)return Math.max(0,Math.min(100,Number(stage.batch_state.progress||0)));
  if(name==='image_search'&&stage.tasks_selected!=null){
    const selected=Number(stage.tasks_selected||0);return selected?Math.min(100,Math.round(Number(stage.tasks_complete||0)/selected*100)):(stage.status==='complete'?100:0);
  }
  if(stage.progress!=null&&stage.progress!=='')return Math.max(0,Math.min(100,Number(stage.progress||0)));
  if(['complete','dry_run','complete_no_eligible'].includes(stage.status))return 100;
  if(['error','blocked','paused','interrupted'].includes(stage.status))return 0;
  return stage.status==='running'?5:0;
}
function computeRunSummary(rs, bs){
  const stageNames=['scan','ingest','frames','match','image_search','leads','segments'];
  const status=String(rs?.status||'');
  const statusText={running:'运行中',complete:'已完成',paused:'已暂停',interrupted:'已中断（可点继续）',error:'错误'}[status]||status;
  const targetTasks=Array.isArray(rs?.target_tasks)?rs.target_tasks:[];
  const rerunMode=targetTasks.length>0;
  const activeStageNames=rerunMode?['frames','match','image_search','leads','segments']:stageNames;
  const runningStage=status==='running'?activeStageNames.find(name=>rs?.stages?.[name]?.status==='running'):null;
  const completedCount=activeStageNames.filter(name=>['complete','dry_run','complete_no_eligible'].includes(rs?.stages?.[name]?.status)).length;
  const stageAvg=Math.round(activeStageNames.reduce((sum,name)=>{
    const st=rs?.stages?.[name];
    const effectiveStage=(name==='match'&&st&&!st.batch_state&&bs&&rs?.status==='running')?{...st,batch_state:bs}:st;
    return sum+stagePercent(name,effectiveStage);
  },0)/activeStageNames.length)||0;
  const rawOverall=rs?.overall_pct;
  const hasExplicitOverall=rawOverall!=null&&rawOverall!==''&&Number.isFinite(Number(rawOverall));
  const overall=status==='complete'
    ?100
    :(hasExplicitOverall&&!(Number(rawOverall)===0&&stageAvg>0)
      ?Math.max(0,Math.min(100,Math.round(Number(rawOverall))))
      :stageAvg);
  const startTimes=[rs?.started_at_utc,...Object.values(rs?.stages||{}).map(s=>s?.started_at_utc)]
    .map(t=>t?Date.parse(t):NaN).filter(Number.isFinite);
  const started=startTimes.length?Math.min(...startTimes):NaN;
  const endCandidates=[rs?.finished_at_utc,rs?.updated_at_utc,
    ...Object.values(rs?.stages||{}).flatMap(s=>[s?.finished_at_utc,s?.updated_at_utc])]
    .map(t=>t?Date.parse(t):NaN).filter(Number.isFinite);
  const ended=rs?.finished_at_utc&&Number.isFinite(Date.parse(rs.finished_at_utc))
    ?Date.parse(rs.finished_at_utc)
    :(status==='running'?Date.now():(endCandidates.length?Math.max(...endCandidates):NaN));
  const elapsed=Number.isFinite(started)&&Number.isFinite(ended)?formatDuration(Math.max(0,ended-started)):'';
  return { stageNames, status, statusText, targetTasks, rerunMode, activeStageNames, runningStage, completedCount, overall, elapsed };
}
const STAGE_LABELS={scan:'扫描',ingest:'入库',frames:'抽帧',match:'匹配',image_search:'图搜',leads:'线索',segments:'分段'};
const STAGE_STATUS_LABELS={pending:'未开始',running:'运行中',complete:'完成',dry_run:'试运行',
  complete_no_eligible:'无任务',error:'错误',paused:'暂停',blocked:'阻断',incomplete:'未完整'};
function stageDetail(name,stage){
  const status=stage?.status||'pending';
  let count='';
  if(name==='frames'&&stage?.selected!=null)count=Number(stage.prepared||0)+'/'+Number(stage.selected||0)
    +(stage.blocked?' · 阻断 '+Number(stage.blocked||0):'');
  if(name==='match'&&stage?.batch_state?.counts)count='auto '+Number(stage.batch_state.counts.auto_accept||0)+' / review '+Number(stage.batch_state.counts.needs_review||0);
  if(name==='image_search'&&stage?.tasks_selected!=null)count=Number(stage.tasks_complete||0)+'/'+Number(stage.tasks_selected||0)
    +(stage.frame_jobs_total!=null?' · 帧 '+Number(stage.frame_jobs_done||0)+'/'+Number(stage.frame_jobs_total):'')
    +(stage.active_frames!=null?' · 活跃 '+Number(stage.active_frames||0)+'/'+Number(stage.adaptive_limit||stage.image_concurrency||0):'')
    +(stage.current_task?' · 当前 '+stage.current_task:'')
    +(stage.feedback_excluded?' · 排除 '+Number(stage.feedback_excluded):'')
    +(stage.no_official_match?' · 无官方 '+Number(stage.no_official_match):'')
    +(stage.errors?' · 错误 '+Number(stage.errors):'');
  if(name==='leads'&&stage?.official_found!=null)count='官方 '+Number(stage.official_found||0);
  if(name==='segments'&&stage?.segments!=null)count=Number(stage.tasks_compilation||0)+' 合集 · '+Number(stage.segments||0)+' 段'
    +(stage.auto_segments!=null?' · auto '+Number(stage.auto_segments||0):'')
    +(stage.feedback_excluded?' · 排除 '+Number(stage.feedback_excluded):'');
  const base=STAGE_STATUS_LABELS[status]||status;
  return count?base+' · '+count:base;
}
function syncRunSegmentsFromResults(){
  if(!runState||!data||runState.stages?.segments)return;
  const compilationTasks=(data.tasks||[]).filter(task=>task.compilation);
  if(!compilationTasks.length)return;
  const allSegments=compilationTasks.flatMap(task=>segList(task));
  runState.stages={...(runState.stages||{}),segments:{status:'complete',
    tasks_compilation:compilationTasks.length,segments:allSegments.length,
    auto_segments:allSegments.filter(seg=>seg.match?.auto_scene_match).length,
    review_segments:allSegments.filter(seg=>seg.match&&!seg.match.auto_scene_match).length}};
  renderRun();
}
function engineStatusText(frame){
  const names={google_lens:'Lens',yandex:'Yandex'};
  const listText=(frame.engines||[]).map(engine=>(names[engine.engine]||engine.engine)+':'+(engine.status||'?'));
  const blocked=(frame.blocked_engines||[]).map(engine=>(names[engine.engine]||engine.engine)+' 阻断:'+(engine.status||'?'));
  return [...listText, ...blocked].join(' · ')||'无引擎记录';
}
function renderImageDetail(detail){
  const tasks=(detail.tasks||[]).map(task=>{
    const reasonCounts={};
    for(const frame of task.frames||[]){
      const reason=frame.error||frame.blocked_reason||null;
      if(reason)reasonCounts[reason]=(reasonCounts[reason]||0)+1;
    }
    const reasonSummary=Object.entries(reasonCounts)
      .map(([reason,count])=>esc(String(reason).slice(0,70))+' ×'+count).join(' · ');
    const frames=(task.frames||[]).map((frame,index)=>{
      const time=frame.time_seconds!=null?fmtTime(frame.time_seconds)+'s':'帧 '+(index+1);
      const failed=Boolean(frame.error||frame.blocked_reason||(frame.status&&frame.status!=='complete'));
      return '<div class="frame-row'+(failed?' failed':'')+'"><span class="frame-time">'+esc(time)+'</span>'+
        '<span class="badge '+(failed?'review':'ok')+'">'+esc(frame.status||'-')+'</span>'+
        '<span class="muted">'+esc(engineStatusText(frame))+'</span>'+
        (frame.matches?'<span class="badge ok">match '+frame.matches+'</span>':'')+
        '</div>';
    }).join('')||'<div class="muted">无帧</div>';
    return '<details class="run-task"'+(task.status!=='complete'?' open':'')+'><summary>'+
      esc(task.task_id||'-')+' · '+esc(task.status||'-')+' · '+(task.frames||[]).length+' 帧'+
      (reasonSummary?' · 失败原因 '+reasonSummary:'')+'</summary>'+frames+'</details>';
  }).join('');
  const imageOpen=runState?.stages?.image_search?.status==='running'||Number(detail.error_count||0)>0;
  return '<details class="run-detail"'+(imageOpen?' open':'')+'><summary>图搜帧明细（'+
    Number(detail.tasks.length||0)+' 任务 · 错误 '+Number(detail.error_count||0)+
    (detail.stop_reason?' · 停止原因 '+esc(detail.stop_reason):'')+'）</summary>'+tasks+'</details>';
}
function renderRun(){
  const target=document.getElementById('runState');if(!target)return;
  const stagesBox=document.getElementById('runStages');
  const quick=document.getElementById('runStateQuick');
  const dot=document.getElementById('runPulseDot');
  if(!runState){
    target.textContent='全自动链路就绪';
    if(stagesBox)stagesBox.innerHTML='';
    if(quick)quick.textContent='就绪';
    if(dot)dot.className='status-dot';
    const stagesSummary=document.getElementById('runStagesSummary');
    if(stagesSummary)stagesSummary.textContent='阶段进度';
    return;
  }
  const summary=computeRunSummary(runState,batchState);
  const { stageNames, status, statusText, targetTasks, activeStageNames, runningStage, completedCount, overall, elapsed }=summary;
  if(dot)dot.className='status-dot '+(status==='running'?'running':status==='complete'?'complete':status==='error'?'error':(status==='paused'||status==='interrupted')?'paused':'');
  const targetSummary=targetTasks.length>3?(targetTasks.length+' 项 ('+targetTasks.slice(0,2).join(', ')+' 等)'):targetTasks.join(', ');
  const image=runState.stages?.image_search;
  const framesText=image&&image.frame_jobs_total!=null?Number(image.frame_jobs_done||0)+'/'+Number(image.frame_jobs_total)+' 帧':'';
  const blockedStages=status==='complete'?stageNames.filter(name=>['blocked','error'].includes(runState.stages?.[name]?.status)).map(name=>STAGE_LABELS[name]):[];
  if(quick)quick.textContent=status==='running'
    ?('● '+(runningStage?STAGE_LABELS[runningStage]:'运行中')+' '+overall+'%'+(framesText?' · '+framesText:'')+(targetTasks[0]?' · '+targetTasks[0]:''))
    :(statusText+' '+overall+'%'+(elapsed?' · '+elapsed:'')+(targetTasks.length?' · '+targetTasks.length+' 项':''));
  const top='<div class="run-top"><span class="run-pill '+esc(status)+'">'+esc(statusText)+'</span>'+
    '<span class="run-meta">'+esc(runState.run_id||'')+'</span>'+
    (elapsed?'<span class="run-meta">用时 '+esc(elapsed)+'</span>':'')+
    (targetTasks.length?'<span class="run-meta" title="'+esc(targetTasks.join(', '))+'">目标 '+esc(targetSummary)+'</span>':'')+'</div>';
  const bar='<div id="runTotalBar" title="总进度 '+overall+'%"><div id="runTotalFill" style="width:'+overall+'%"></div></div>';
  const currentStage=runningStage?runState.stages[runningStage]:null;
  const current=runningStage
    ?'<div id="runCurrent">▶ 当前：'+esc(STAGE_LABELS[runningStage])+' · '+esc(stageDetail(runningStage,currentStage))+'</div>'
    :'';
  const health=blockedStages.length?'<div class="run-meta" style="color:var(--warn);margin-top:4px">'+esc(blockedStages.join('、'))+' 有阻断</div>':'';
  const error=runState.error?('<div style="color:var(--bad);margin-top:4px">'+esc(runState.error.code||'')+' '+esc(runState.error.message||'')+'</div>'):'';
  const metrics=status==='running'&&image?('<div class="run-meta" style="margin-top:4px">帧队列 '+Number(image.frame_jobs_done||0)+'/'+Number(image.frame_jobs_total||0)+
    ' · 活跃帧 '+Number(image.active_frames||0)+'/'+Number(image.adaptive_limit||image.image_concurrency||0)+
    (image.current_task?' · 当前 '+esc(image.current_task):'')+'</div>'):'';
  const detail=runState.image_search_detail;
  target.innerHTML=top+bar+current+metrics+health+error+(detail?.tasks?.length?renderImageDetail(detail):'');
  const cards=stageNames.map(name=>{
    const stage=runState.stages?.[name];
    const stageStatus=stage?.status||'pending';
    const percent=stagePercent(name,stage);
    const label=STAGE_LABELS[name]||name;
    const skipped=!stage&&targetTasks.length>0;
    const statusLabel=skipped?'未参与本次重跑':(STAGE_STATUS_LABELS[stageStatus]||stageStatus);
    const stageTime=stageElapsed(stage,status);
    const detail=stageDetail(name,stage);
    const showDetail=!skipped&&(stageStatus==='running'||stageStatus==='error'||stageStatus==='blocked'||stageStatus==='paused')&&detail!==statusLabel;
    return '<div class="stage-card '+esc(stageStatus)+(skipped?' skipped':'')+'" title="'+esc(label+' · '+statusLabel+(detail&&detail!==statusLabel?' · '+detail:''))+'">'+
      '<div class="stage-head"><span class="stage-dot"></span><b>'+esc(label)+'</b>'+
      '<span class="stage-state">'+esc(statusLabel)+'</span>'+
      '<span class="stage-pct">'+(skipped?'':percent+'%')+(stageTime?' · '+esc(stageTime):'')+'</span></div>'+
      (showDetail?'<span class="stage-detail">'+esc(detail)+'</span>':'')+
      '<div class="meter"><i style="width:'+(skipped?0:percent)+'%"></i></div></div>';
  }).join('');
  if(stagesBox)stagesBox.innerHTML=cards;
  const stagesSummary=document.getElementById('runStagesSummary');
  if(stagesSummary)stagesSummary.textContent='阶段进度 · 已完成 '+completedCount+'/'+activeStageNames.length+
    (runningStage?' · 当前 '+STAGE_LABELS[runningStage]:'')+
    (Number(runState.stages?.image_search?.errors||0)?' · 错误 '+Number(runState.stages.image_search.errors):'');
  const ctrlDet=document.getElementById('runControlsDetails');
  const stgDet=document.getElementById('runStagesDetails');
  if(['running','paused','error'].includes(status)){
    if(ctrlDet&&!ctrlDet.dataset.userToggled)ctrlDet.open=true;
    if(stgDet&&!stgDet.dataset.userToggled)stgDet.open=true;
  }
  renderLiveRunBanner(status,statusText,overall,elapsed,runningStage,activeStageNames,framesText,targetTasks);
  if (window.PikPakUI?.reportBgTask) {
    if (status === 'running') {
      window.PikPakUI.reportBgTask({
        id: 'wb-run', port: 8790, app: '工作台',
        label: runningStage ? (STAGE_LABELS[runningStage] || runningStage) : '全自动链路',
        detail: statusText + (elapsed ? ' · ' + elapsed : ''),
        pct: overall, status: 'running', url: 'http://127.0.0.1:8790/',
        onFocus: () => openLiveRunLogModal(),
      });
    } else if (status === 'complete' || status === 'error') {
      window.PikPakUI.reportBgTask({
        id: 'wb-run', port: 8790, app: '工作台',
        label: status === 'complete' ? '全自动链路已完成' : '全自动链路异常',
        detail: statusText, pct: status === 'complete' ? 100 : overall,
        status: status === 'complete' ? 'done' : 'error', url: 'http://127.0.0.1:8790/',
        onFocus: () => openLiveRunLogModal(),
      });
    } else {
      window.PikPakUI.reportBgTask({ id: 'wb-run', port: 8790, status: 'idle', clear: true });
    }
  }
}

let liveBannerDismissedRunId=null;
function renderLiveRunBanner(status,statusText,overall,elapsed,runningStage,activeStageNames,framesText,targetTasks){
  const banner=document.getElementById('liveRunBanner');
  if(!banner)return;
  const runId=runState?.run_id||'';
  if(!runState||(!['running','error'].includes(status)&&liveBannerDismissedRunId===runId)){
    banner.hidden=true;return;
  }
  if(!['running','paused','interrupted','error','complete'].includes(status)){banner.hidden=true;return;}
  const isPausedLike=status==='paused'||status==='interrupted';
  banner.className='live-run-banner'+(status==='error'?' is-error':status==='complete'?' is-complete':isPausedLike?' is-paused':'');
  const image=runState.stages?.image_search;
  const targetSummary=targetTasks.length>3?(targetTasks.length+' 项 ('+targetTasks.slice(0,2).join(', ')+' 等)'):targetTasks.join(', ');
  const curDetail=status==='error'
    ?(runState.error||runState.last_error||'链路执行异常中断，请点击实时日志查看堆栈')
    :(runningStage?stageDetail(runningStage,runState.stages[runningStage])
      :(isPausedLike?'当前后台进程已停止/暂停，可点击右侧「继续运行」恢复，或点击「收起」隐藏横幅'
        :(status==='complete'?'全部阶段已执行完毕':'')));
  const stepsHtml=['scan','ingest','frames','match','image_search','leads','segments'].map(name=>{
    const st=runState.stages?.[name];
    const sStatus=st?.status||'pending';
    const pct=stagePercent(name,st);
    const skipped=!st&&targetTasks.length>0;
    const cls=skipped?'skipped':(['complete','dry_run','complete_no_eligible'].includes(sStatus)?'complete':sStatus);
    return '<div class="live-step '+esc(cls)+'">'+
      '<div class="live-step-name"><span>'+esc(STAGE_LABELS[name]||name)+'</span><span class="live-step-pct">'+(skipped?'—':pct+'%')+'</span></div>'+
      '<div class="live-step-bar"><i style="width:'+(skipped?0:pct)+'%"></i></div>'+
    '</div>';
  }).join('');
  banner.innerHTML='<div class="live-run-top">'+
      '<div class="live-run-title"><span class="status-dot '+esc(isPausedLike?'paused':status)+'"></span><span>全自动链路 · '+esc(statusText)+' ('+overall+'%)</span>'+
      (runningStage?'<span class="badge stage">当前：'+esc(STAGE_LABELS[runningStage])+'</span>':'')+
      (targetTasks.length?'<span class="badge" title="'+esc(targetTasks.join(', '))+'">目标 '+esc(targetSummary)+'</span>':'')+
      '</div>'+
      '<div class="live-run-meta">'+
        (framesText?'<span>图搜 '+esc(framesText)+'</span>':'')+
        (image?.current_task?'<span>正在处理 '+esc(image.current_task)+'</span>':'')+
        (elapsed?'<span>已耗时 '+esc(elapsed)+'</span>':'')+
        (isPausedLike?'<button type="button" class="v8-btn primary sm" id="bannerResumeBtn">继续运行</button>':'')+
        '<button type="button" class="v8-btn sm" id="bannerLogBtn">实时日志</button>'+
        (status!=='running'?'<button type="button" class="v8-btn ghost sm" id="bannerDismissBtn">收起</button>':'')+
      '</div>'+
    '</div>'+
    (curDetail?'<div class="muted" style="font-size:12px">'+esc(curDetail)+'</div>':'')+
    '<div class="live-stepper">'+stepsHtml+'</div>';
  banner.hidden=false;
  document.getElementById('bannerResumeBtn')?.addEventListener('click',()=>postRun('/api/resume',{}));
  document.getElementById('bannerLogBtn')?.addEventListener('click',()=>openLiveRunLogModal());
  document.getElementById('bannerDismissBtn')?.addEventListener('click',()=>{liveBannerDismissedRunId=runId;banner.hidden=true;});
}

function openLiveRunLogModal(){
  if(!window.PikPakUI?.openModal){window.open((window.__STUDIO_PROXY_PREFIX__||'')+'/api/run-log','_blank','noopener');return;}
  let timer=null;
  const {el}=window.PikPakUI.openModal({
    title:'全自动链路实时日志',
    width:760,
    html:'<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><span class="muted" id="liveLogMeta">正在拉取最新 200 行日志…</span><label class="check"><input type="checkbox" id="liveLogAutoScroll" checked> 自动滚动到底部</label></div><pre id="liveLogPre" class="live-log-pre">加载中…</pre>',
    footerHtml:'<button type="button" class="v7-btn" id="liveLogRefresh">立即刷新</button><button type="button" class="v7-btn primary" data-v7-close>关闭</button>',
    onClose:()=>{if(timer){clearInterval(timer);timer=null;}},
  });
  const refreshLog=async()=>{
    if(el.hidden){clearInterval(timer);return;}
    try{
      const txt=await fetch('/api/run-log',{cache:'no-store'}).then(r=>r.text());
      const pre=el.querySelector('#liveLogPre');
      const meta=el.querySelector('#liveLogMeta');
      if(pre){
        pre.textContent=txt||'（暂无日志输出）';
        if(el.querySelector('#liveLogAutoScroll')?.checked)pre.scrollTop=pre.scrollHeight;
      }
      if(meta)meta.textContent='最后更新：'+new Date().toLocaleTimeString()+' · 状态：'+(runState?.status||'idle');
    }catch(e){
      const pre=el.querySelector('#liveLogPre');
      if(pre)pre.textContent='日志读取失败：'+(e?.message||e);
    }
  };
  el.querySelector('#liveLogRefresh')?.addEventListener('click',refreshLog);
  refreshLog();
  timer=setInterval(refreshLog,1500);
  
}
async function loadRunState(){
  try{
    const value=await fetch('/api/run-state').then(response=>response.json());
    runState=value?.enabled?value:null;renderRun();return runState;
  }catch{return null;}
}
function setRunButtons(){
  const running=runState?.status==='running';
  const paused=runState?.status==='paused';
  const isCurrentRerunning=running&&Array.isArray(runState?.target_tasks)&&runState.target_tasks.includes(current?.task_id);
  const start=document.getElementById('runAll');if(start){start.disabled=running;start.textContent=running?'运行中…':'一键运行 / 刷新';}
  const pause=document.getElementById('runPause');if(pause)pause.disabled=!running;
  const resume=document.getElementById('runResume');if(resume)resume.disabled=!paused;
  const rerun=document.getElementById('rerunTask');
  if(rerun){
    rerun.disabled=running;
    if(isCurrentRerunning)rerun.innerHTML=ico('refresh',14)+'正在重跑本任务…';
    else rerun.innerHTML=ico('refresh',14)+'重新进行本任务 (R)';
  }
}
function pollRun(){
  if(typeof document!=='undefined'&&document.hidden){clearTimeout(runTimer);runTimer=null;return;}
  if(runTimer)clearTimeout(runTimer);
  runTimer=setTimeout(async()=>{
    const previousStatus=runState?.status;
    const previousRunId=runState?.run_id;
    await loadRunState();setRunButtons();syncRunSegmentsFromResults();
    if(previousStatus&&previousStatus!==runState?.status&&!['running','paused'].includes(runState?.status)){
      await loadBatchState();
      await syncResults();
      if(previousStatus==='running'&&runState?.status==='complete'){
        showToast('链路执行完成，结果已自动刷新','ok');
      }else if(runState?.status==='error'){
        showToast('链路执行中断，请点击「实时日志」排查','bad');
      }
    }
    if(runState&&['running','paused'].includes(runState.status))pollRun();
  },runState?.status==='running'?1200:4000);
}
async function postRun(path,body){
  try{
    const response=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body||{})});
    const result=await response.json();
    if(!result.ok){
      const errMap={
        RUN_LOCK_BUSY:'后台已有任务正在执行中，请稍候再试',
        SCAN_REF_MISSING:'未找到云盘扫描基准索引',
        RUN_CONTROLS_DISABLED:'工作台运行控制未开启',
        INVALID_TASK_ID:'无效的任务 ID',
        TASK_NOT_IN_RESULTS:'该任务未在当前批次结果中',
        RUNNER_MISSING:'运行入口脚本不存在',
      };
      showToast(errMap[result.error]||('运行失败：'+(result.error||'unknown')),'bad');
      return result;
    }
    const isRerun=path.includes('rerun-task');
    showToast(isRerun?('已开始重跑 '+body.task_id+'（抽帧/匹配/图搜/线索）'):path.endsWith('/pause')?'已请求暂停（阶段边界生效）':path.endsWith('/resume')?'已继续运行':path.includes('approval-draft')?'审批草稿已生成本地 pending':'已启动全自动链路',isRerun?'info':'ok');
    const runBox=document.getElementById('runControlsDetails');
    if(runBox)runBox.open=true;
    await loadRunState();setRunButtons();pollRun();return result;
  }catch(error){showToast('运行请求失败：'+(error?.message||error),'bad');return null;}
}
async function rerunTask(){
  if(!current)return;
  const taskId=current.task_id;
  const ok=(typeof window!=='undefined'&&window.PikPakUI?.confirmModal)
    ? await window.PikPakUI.confirmModal({
        title:'重跑当前任务 '+taskId,
        message:'将按最新备注与反馈依次执行：抽帧 → 匹配 → 图搜 → 外部线索 → 分段。旧本地证据会自动备份，不会写入云盘。',
        confirmText:'立即重跑',
        tone:'primary',
      })
    : confirm('重跑 '+taskId+'：抽帧→匹配→图搜→外部线索。旧的本地证据会备份，不会写云盘。继续？');
  if(!ok)return;
  if(dirty){await postLabel('notes',{silent:true});}
  if(Object.keys(segmentDrafts).length){await saveSegmentDrafts();}
  const rerun=document.getElementById('rerunTask');
  if(rerun){rerun.disabled=true;rerun.innerHTML='<span class="spin">'+ico('refresh',14)+'</span> 启动中…';}
  const result=await postRun('/api/rerun-task',{task_id:taskId});
  if(result?.ok){
    if(!runState)runState={status:'running',target_tasks:[taskId]};
    else{runState.status='running';runState.target_tasks=[taskId];}
    setRunButtons();
    renderDetail();
    pollRun();
  }else{
    setRunButtons();
  }
}
function segList(task){
  if(Array.isArray(task?.segments))return task.segments;
  if(task?.segments&&typeof task.segments==='object'){
    return Object.entries(task.segments).map(([k,v])=>{
      const row=(v&&typeof v==='object')?v:{};
      const start=Number(k);const sNum=Number.isFinite(start)?start:0;
      const end=Number(row.end_seconds);const eNum=Number.isFinite(end)?end:sNum;
      const cand=row.match||((row.scene_id||row.title)?{scene_id:row.scene_id||null,title:row.title||null,studio:row.studio||null,url:row.url||null,previews:Array.isArray(row.previews)?row.previews:[],auto_scene_match:true,confidence:'high'}:null);
      return {segment_id:row.segment_id||((task?.task_id||'seg')+'-seg-'+k),start_seconds:sNum,end_seconds:eNum,frames:Array.isArray(row.frames)?row.frames:[],performers:Array.isArray(row.performers)?row.performers:[],candidates:Array.isArray(row.candidates)?row.candidates:(cand?[cand]:[]),match:cand,status:row.status||'auto_accept'};
    }).sort((a,b)=>a.start_seconds-b.start_seconds);
  }
  return [];
}
function segmentDone(task){return segList(task).filter(seg=>segmentLabelCurrent(task,seg)).length;}
function searchText(task){
  const segmentText=segList(task).map(seg=>(seg.performers||[]).join(' ')+' '+(seg.match?.title||'')).join(' ');
  const segNotes=Object.values(task.segmentLabels||{}).map(s=>s?.notes||'').join(' ');
  const external=[...(task.external_leads||[]).map(lead=>lead.title||''),
    ...((task.official_page_lookup?.leads||[]).map(lead=>lead.best?.url||''))].join(' ');
  const feedback=[...(task.search_feedback?.excluded_urls||[]),...(task.search_feedback?.excluded_terms||[])].join(' ');
  return [task.task_id,task.task_name||'',task.userNotes||'',segNotes,task.stage_text||'',task.provenance?.detected_studio||'',(task.actor_hints||[]).join(' '),task.best?.title||'',task.auto?.title||'',segmentText,external,feedback].join(' ').toLowerCase();
}
const PROV_FILTER_MAP = {
  __prov_in_catalog: 'in_catalog_matched',
  __prov_suspected_local: 'suspected_local_studio',
  __prov_external_commercial: 'external_commercial_studio',
  __prov_amateur_misc: 'amateur_or_miscellaneous',
};
function provClassOf(task){
  const p=task?.provenance;
  return p?(p.provenance_class||p.primary_class||''):'';
}
function provBadge(task){
  const p=task?.provenance;
  const cls=provClassOf(task);
  if(!cls)return '';
  const stName=p.detected_studio||p.studio||'';
  const st=stName?(' · '+esc(stName)):'';
  if(cls==='in_catalog_matched')return '<span class="badge ok">本库'+st+'</span>';
  if(cls==='suspected_local_studio')return '<span class="badge review">疑似漏录'+st+'</span>';
  if(cls==='external_commercial_studio')return '<span class="badge info">外厂'+st+'</span>';
  const sub=p.sub_class==='amateur_creator'?'个人/业余':'未分类';
  return '<span class="badge">'+sub+'</span>';
}
function renderList(){
  const query=(document.getElementById('search')?.value||'').trim().toLowerCase();
  const onlyUn=Boolean(document.getElementById('onlyUnreviewed')?.checked);
  const stage=(document.getElementById('stageFilter')?.value||'');
  const provChipsEl=document.getElementById('provChips');
  if(provChipsEl){
    const counts={
      __prov_in_catalog:0,
      __prov_suspected_local:0,
      __prov_external_commercial:0,
      __prov_amateur_misc:0,
    };
    for(const task of data.tasks||[]){
      const cls=provClassOf(task);
      if(cls==='in_catalog_matched')counts.__prov_in_catalog+=1;
      else if(cls==='suspected_local_studio')counts.__prov_suspected_local+=1;
      else if(cls==='external_commercial_studio')counts.__prov_external_commercial+=1;
      else if(cls)counts.__prov_amateur_misc+=1;
    }
    const suspectedUnrev=(data.tasks||[]).filter(t=>provClassOf(t)==='suspected_local_studio'&&!taskReviewed(t)).length;
    const isHotCombo=stage==='__prov_suspected_local'&&onlyUn;
    const items=[
      ['__prov_in_catalog','本库 '+counts.__prov_in_catalog],
      ['__prov_suspected_local','漏录 '+counts.__prov_suspected_local],
      ['__prov_external_commercial','外厂 '+counts.__prov_external_commercial],
      ['__prov_amateur_misc','业余 '+counts.__prov_amateur_misc],
    ];
    provChipsEl.innerHTML=items.map(([key,label])=>'<button type="button" class="prov-chip'+(stage===key?' active':'')+'" data-prov-filter="'+key+'">'+label+'</button>').join('')
      +'<button type="button" class="prov-chip hot'+(isHotCombo?' active':'')+'" data-hot-combo="1" title="筛选：疑似漏录且尚未复核">高潜待审 '+suspectedUnrev+'</button>';
    for(const btn of (typeof provChipsEl.querySelectorAll==='function'?provChipsEl.querySelectorAll('[data-prov-filter]'):[])){
      btn.onclick=()=>{
        const sel=document.getElementById('stageFilter');
        if(!sel)return;
        sel.value=(sel.value===btn.dataset.provFilter)?'':btn.dataset.provFilter;
        if(typeof syncQuickStagePills==='function')syncQuickStagePills();
        renderList();
      };
    }
    const hotBtn=typeof provChipsEl.querySelector==='function'?provChipsEl.querySelector('[data-hot-combo]'):null;
    if(hotBtn){
      hotBtn.onclick=()=>{
        const sel=document.getElementById('stageFilter');
        const un=document.getElementById('onlyUnreviewed');
        if(!sel||!un)return;
        if(sel.value==='__prov_suspected_local'&&un.checked){sel.value='';un.checked=false;}
        else{sel.value='__prov_suspected_local';un.checked=true;}
        if(typeof syncQuickStagePills==='function')syncQuickStagePills();
        renderList();
      };
    }
  }
  filteredTasks=(data.tasks||[]).filter(task=>{
    const info=batchInfo(task);
    const provTarget=PROV_FILTER_MAP[stage];
    const stageMatch=stage==='__feedback_wrong'
      ?Number(task.search_feedback?.counts?.wrong||0)>0
      :stage==='__compilation'?Boolean(task.compilation||segList(task).length>1||/(合集|分段不彻底|拼接|compilation|pmv)/i.test(task.userNotes||''))
      :stage==='__has_notes'?Boolean((task.userNotes||'').trim()||Object.values(task.segmentLabels||{}).some(s=>(s?.notes||'').trim()))
      :stage==='__wrong_or_partial'?Boolean(['wrong','partial','unsure'].includes(task.userLabel)||Object.values(task.segmentLabels||{}).some(s=>['wrong','partial','unsure'].includes(s?.label)))
      :stage==='__ignored'?Boolean(task.ignored)
      :provTarget?(provClassOf(task)===provTarget)
      :(!stage||info?.stage===stage);
    return stageMatch&&(!onlyUn||!taskReviewed(task))&&(!query||searchText(task).includes(query));
  });
  const normal=data.tasks.filter(task=>!task.compilation);
  const segments=data.tasks.filter(task=>task.compilation).flatMap(task=>segList(task));
  const labeledTasks=normal.filter(task=>task.userLabel).length;
  const labeledSegments=data.tasks.filter(task=>task.compilation).flatMap(task=>segList(task).filter(seg=>segmentLabelCurrent(task,seg))).length;
  const totalReviewed=(data.tasks||[]).filter(taskReviewed).length;
  const pct=data.tasks.length?Math.round(totalReviewed/data.tasks.length*100):0;
  const meterFill=document.getElementById('queueMeterFill');
  if(meterFill)meterFill.style.width=pct+'%';
  document.getElementById('summary').textContent=data.tasks.length+' 个任务 · 已审 '+totalReviewed+' ('+pct+'%)';
  document.getElementById('progress').textContent='显示 '+filteredTasks.length+'/'+data.tasks.length+' · 普通 '+labeledTasks+'/'+normal.length+(segments.length?' · 分段 '+labeledSegments+'/'+segments.length:'');
  document.getElementById('list').innerHTML=filteredTasks.map(task=>{
    const stateCls=task.ignored?'st-ignored':task.conflict?'st-bad':(task.userLabel==='correct'||(task.compilation&&segmentDone(task)===segList(task).length&&segList(task).length))?'st-ok':(task.auto?.auto_scene_match||task.strong_local)?'st-auto':'';
    const primaryTag=task.ignored
      ?'<span class="badge">已忽略</span>'
      :task.conflict
        ?'<span class="badge bad">冲突</span>'
        :task.compilation
          ?'<span class="badge review">分段 '+segmentDone(task)+'/'+segList(task).length+'</span>'
          :(task.userLabel&&task.userLabel!=='unreviewed'
            ?'<span class="badge '+(task.userLabel==='correct'?'ok':'review')+'">'+(LABEL_TEXT[task.userLabel]||task.userLabel)+'</span>'
            :stageBadge(task));
    const subtitle=task.compilation
      ?'合集 · '+segList(task).length+' 段'
      :(task.auto?.auto_scene_match?task.auto.title:((task.best?.title||'无候选')+(task.best?.low_confidence?' · 低置信':'')));
    return '<li class="'+stateCls+'" data-id="'+esc(task.task_id)+'"><div class="li-top"><span class="li-id">'+esc(task.task_id)+'</span><span class="li-tags">'+primaryTag+'</span></div><span class="li-sub">'+esc(subtitle)+'</span></li>';
  }).join('')||'<li class="muted" style="padding:18px;text-align:center">没有匹配的任务</li>';
  for(const li of document.querySelectorAll('#list li')){
    li.onclick=()=>show(li.dataset.id);
    li.classList.toggle('active',Boolean(current&&li.dataset.id===current.task_id));
  }
}

function nextTask(step){
  if(!filteredTasks.length)return;
  const index=filteredTasks.findIndex(task=>task.task_id===current?.task_id);
  if(index>=0){
    const next=filteredTasks[(index+step+filteredTasks.length)%filteredTasks.length];
    show(next.task_id);return;
  }
  // 当前任务可能因刚标记而被过滤条件隐藏（如“只看未标”）：
  // 按完整任务顺序跳到它之后（step>0）或之前（step<0）的第一个可见任务，而不是回到列表开头。
  const pos=new Map((data.tasks||[]).map((task,i)=>[task.task_id,i]));
  const base=pos.get(current?.task_id);
  if(base==null){show(filteredTasks[0].task_id);return;}
  const visible=filteredTasks.filter(task=>pos.has(task.task_id));
  const after=visible.find(task=>pos.get(task.task_id)>base);
  const before=visible.filter(task=>pos.get(task.task_id)<base).pop();
  const target=step>0?(after||visible[0]):(before||visible[visible.length-1]);
  if(target)show(target.task_id);
}
function nextUnreviewed(){
  const pool=data.tasks.filter(task=>!taskReviewed(task));
  if(!pool.length){showToast('全部已标');return;}
  const index=pool.findIndex(task=>task.task_id===current?.task_id);
  const next=pool[(index+1)%pool.length];
  show(next.task_id);
}

let lastLabelAction=null;
async function undoLastLabel(){
  if(!lastLabelAction)return showToast('暂无可撤销的定性操作','warn');
  const act=lastLabelAction;
  lastLabelAction=null;
  const restoreLabel=act.prevLabel||'unreviewed';
  try{
    const res=await fetch('/api/label',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({task_id:act.task_id,label:restoreLabel,scene_id:act.prevSceneId||null,notes:act.prevNotes||''})}).then(r=>r.json());
    if(!res.ok){showToast('撤销失败：'+(res.error||'unknown'),'bad');return;}
    const t=(data?.tasks||[]).find(x=>x.task_id===act.task_id);
    if(t){
      t.userLabel=restoreLabel==='unreviewed'?null:restoreLabel;
      t.pendingLabel=restoreLabel==='unreviewed';
      t.userNotes=act.prevNotes||'';
    }
    if(batchWallMode){
      renderList();renderBatchWall();
    }else if(current?.task_id!==act.task_id){await show(act.task_id);}
    else{
      savedLabel=restoreLabel==='unreviewed'?null:restoreLabel;
      if(act.prevSceneId)selectedScene=act.prevSceneId;
      renderList();renderDetail();
    }
    showToast('已撤销 '+act.task_id+' 的定性','ok');
  }catch(e){showToast('撤销失败：'+(e?.message||e),'bad');}
}
async function postLabel(label,{silent=false,taskId=null,notes=null}={}){
  const id=taskId||current?.task_id;if(!id)return null;
  if(current?.compilation&&label!=='notes')return null;
  if(!silent&&labelInFlight)return null;
  if(!silent)labelInFlight=true;
  try{
  const prevSnapshot=(!silent&&label!=='notes'&&current&&current.task_id===id)
    ?{task_id:id,prevLabel:current.userLabel||null,prevSceneId:selectedScene,prevNotes:current.userNotes||''}
    :null;
  const noteValue=notes!=null?notes:(document.getElementById('notes')?.value||'');
  const response=await fetch('/api/label',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({task_id:id,label,scene_id:selectedScene,notes:noteValue})});
  const result=await response.json();
  if(!silent){
    if(!result.ok){document.getElementById('saveStatus').textContent='保存失败：'+(result.error||'unknown');return result;}
    if(prevSnapshot)lastLabelAction=prevSnapshot;
    savedLabel=result.label;
    let switchedNextCand=false;
    if(current&&current.task_id===id){
      current.savedNotes=result.notes||'';current.pendingLabel=Boolean(result.pending_label);
      current.userLabel=result.pending_label?null:(result.label||null);current.userNotes=result.notes||'';
      if(result.feedback)current.search_feedback={...(current.search_feedback||{}),...result.feedback};
      // P0-3: Auto-switch to next unrejected candidate after rejecting current one
      if(label==='wrong'&&!document.getElementById('autoNext')?.checked){
        const cands=(current.candidates||[]);
        const excluded=new Set((current.search_feedback?.excluded_scene_ids||[]).map(String));
        if(selectedScene)excluded.add(String(selectedScene));
        const nextCand=cands.find(c=>c.scene_id&&!excluded.has(String(c.scene_id)));
        if(nextCand){selectedScene=nextCand.scene_id;previewIndex=0;switchedNextCand=true;}
      }
    }
    dirty=false;renderList();renderDetail();
    const feedbackBlock=document.getElementById('feedbackBlock');
    if(feedbackBlock)feedbackBlock.innerHTML=feedbackHtml();
    const line=document.getElementById('savedLabelLine');
    if(line)line.textContent=current?.compilation
      ?'备注已保存（合集整体备注）'
      :(result.pending_label?'备注已保存（尚未选择结论）':'当前结论：'+(LABEL_TEXT[result.label]||result.label));
    document.getElementById('saveStatus').textContent='已保存 '+new Date().toLocaleTimeString();
    const resultBox=document.getElementById('result');if(resultBox)resultBox.textContent=JSON.stringify(result,null,2);
    const toastMsg=label==='notes'
      ?'备注已保存'
      :(switchedNextCand?'已否决，已自动切换下一候选':'已保存：'+(LABEL_TEXT[result.label]||result.label));
    if(label!=='notes'&&window.PikPakUI?.toast){
      window.PikPakUI.toast(toastMsg,'ok',5200,{label:'撤销 (Z)',onClick:undoLastLabel});
    }else{
      showToast(toastMsg,'ok');
    }
    if(result.results_updated){await syncResults();}
    if(label!=='notes'&&!current?.compilation&&document.getElementById('autoNext')?.checked)nextTask(1);
  }
  return result;
  }finally{if(!silent)labelInFlight=false;}
}
async function setIgnored(ignored){
  if(!current)return;
  const response=await fetch('/api/ignore',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({task_id:current.task_id,ignored})});
  const result=await response.json();
  if(!result.ok){showToast('操作失败：'+(result.error||'unknown'));return;}
  for(const task of data.tasks||[])if(task.task_id===current.task_id)task.ignored=ignored;
  current.ignored=ignored;
  renderList();renderDetail();
  showToast(ignored?'已忽略：不参与默认批次（云盘未改动）':'已恢复：重新进入默认批次');
}
async function saveNotesSilent(){
  if(!dirty||!current)return true;
  try{
    const result=await postLabel('notes',{silent:true,taskId:current.task_id});
    if(result?.ok){dirty=false;return true;}
    return false;
  }catch{return false;}
}

async function show(id){
  if(batchWallMode){batchWallMode=false;syncBatchWallBtn();}
  if(current&&dirty){
    const savedNotes=await saveNotesSilent();
    if(!savedNotes){showToast('备注保存失败，未切换任务');return;}
  }
  if(current?.compilation&&Object.keys(segmentDrafts).length){
    const savedDrafts=await saveSegmentDrafts();
    if(!savedDrafts)return;
  }
  const task=(data.tasks||[]).find(item=>item.task_id===id);if(!task)return;
  cmpZoom=1;cmpPanX=0;cmpPanY=0;
  const token=++showToken;
  const [label,savedSegments]=await Promise.all([
    fetch('/api/label?task_id='+encodeURIComponent(id)).then(r=>r.json()).catch(()=>({})),
    fetch('/api/segment-labels?task_id='+encodeURIComponent(id)).then(r=>r.json()).catch(()=>({segments:{}})),
  ]);
  if(token!==showToken)return;
  // An unreviewed task can still carry a remembered candidate id; in that case
  // the fresh machine verdict / note ground truth should own the default focus.
  const hasVerdict=label.label&&label.label!=='unreviewed'&&!label.pending_label;
  const savedScene=hasVerdict&&label.scene_id&&(task.candidates||[]).some(c=>c.scene_id===label.scene_id)
    ?label.scene_id:null;
  current=task;selectedScene=savedScene||task.best?.scene_id||null;
  frameIndex=0;previewIndex=0;
  current.savedNotes=label.notes||'';current.pendingLabel=Boolean(label.pending_label);
  current.userLabel=(label.pending_label||label.label==='unreviewed')?null:(label.label||task.userLabel||null);
  current.segmentLabels=savedSegments.segments||{};
  current.userSegments={};
  for(const [start,value] of Object.entries(current.segmentLabels))if(!value?.pending_label)current.userSegments[start]=value.label||null;
  if(current.compilation){
    const segments=segList(current);
    const first=segments.find(seg=>!current.userSegments[String(Number(seg.start_seconds))])||segments[0];
    focusedSegment=first?String(Number(first.start_seconds)):null;
  }else focusedSegment=null;
  savedLabel=label.label||null;dirty=false;segmentDrafts={};
  try{localStorage.setItem('mike-workbench-last-task',id);}catch{}
  try{if(typeof location!=='undefined'&&typeof history!=='undefined'&&typeof history.replaceState==='function'){const u=new URL(location.href);if(u.searchParams.get('task')!==id){u.searchParams.set('task',id);history.replaceState(null,'',u);}}}catch{}
  renderList();
  renderDetail();
  scrollActiveListItem();
  focusBigCompare(false);
}

function scrollActiveListItem(){
  const list=document.getElementById('list');
  if(!list||typeof list.querySelector!=='function'||typeof list.getBoundingClientRect!=='function')return;
  const item=list.querySelector('li.active');
  if(!item||typeof item.getBoundingClientRect!=='function')return;
  const listRect=list.getBoundingClientRect();
  const itemRect=item.getBoundingClientRect();
  if(itemRect.top<listRect.top)list.scrollTop-=listRect.top-itemRect.top+4;
  else if(itemRect.bottom>listRect.bottom)list.scrollTop+=itemRect.bottom-listRect.bottom+4;
}

function statusBadges(){
  const task=current;
  const parts=[];
  if(task.conflict)parts.push('<span class="badge bad">结论冲突</span>');
  if(task.ignored)parts.push('<span class="badge">已忽略</span>');
  else if(task.compilation)parts.push('<span class="badge stage">合集 '+segmentDone(task)+'/'+segList(task).length+'</span>');
  else if(task.userLabel&&task.userLabel!=='unreviewed')parts.push('<span class="badge '+(task.userLabel==='correct'?'ok':'review')+'">'+(LABEL_TEXT[task.userLabel]||task.userLabel)+'</span>');
  else{const sb=stageBadge(task);if(sb)parts.push(sb);}
  const pb=provBadge(task);if(pb)parts.push(pb);
  if(current.cloud_coverage?.complete_in_cloud)parts.push('<span class="badge ok">云盘已有正片</span>');
  return parts.join('');
}
function segmentBadges(match){
  if(!match)return '<span class="badge review">无候选</span>';
  const vdec = match.vlm?.decision || null;
  const segVlm = vdec
    ? '<span class="badge ' + (vdec.verdict === 'EXACT_MATCH' ? 'ok' : (vdec.verdict === 'REJECTED' ? 'bad' : 'review')) + '">VLM ' + esc(vdec.verdict) + (vdec.confidence != null ? ' ' + Math.round(Number(vdec.confidence) * 100) + '%' : '') + '</span>'
    : '';
  return segVlm+
    (match.visual_mismatch?'<span class="badge bad">视觉冲突</span>':'')+
    (match.auto_scene_match?'<span class="badge ok">自动匹配</span>':'')+
    (match.feedback_excluded?'<span class="badge">已排除 '+Number(match.feedback_excluded)+'</span>':'');
}
function notesBlock(withLabels){
  const line=withLabels
    ?(current.pendingLabel?'备注已存':savedLabel?'当前结论：'+(LABEL_TEXT[savedLabel]||savedLabel):'待判定')
    :'合集整体备注（逐段判定在上方分段表）';
  const placeholder=withLabels?'补充真值线索、排除演员/厂牌或复核说明（切换任务自动保存）':'合集整体备注（可选）';
  const noteChipsHtml=withLabels
    ? '<div class="note-chips">' +
        '<button type="button" class="note-chip" data-note-insert="业余自拍/非厂牌">+ 业余/非厂牌</button>' +
        '<button type="button" class="note-chip" data-note-insert="合集/多个视频拼接">+ 合集/多段</button>' +
        '<button type="button" class="note-chip" data-note-insert="不是">+ 排除演员</button>' +
        '<button type="button" class="note-chip" data-note-insert="片商不是">+ 排除厂牌</button>' +
        '<button type="button" class="note-chip" data-note-insert="正解是 片商-标题-Scene 01-演员-2026.01.01">+ 标准正解模板</button>' +
      '</div>'
    : '';
  return '<section class="notes-panel"><div class="notes-head"><h3>'+(withLabels?'复核备注':'合集整体备注')+'</h3><span class="muted" id="savedLabelLine">'+esc(line)+'</span></div>'+
    noteChipsHtml+
    '<textarea id="notes" placeholder="'+esc(placeholder)+'">'+esc(current.savedNotes||'')+'</textarea>'+
    '<div class="savebar"><button id="saveNotes" class="secondary">保存备注 <kbd>S</kbd></button>'+
    '<span id="saveStatus">'+(dirty?'未保存':'已保存')+'</span></div>'+
    (withLabels?'<details class="result-box"><summary>调试 JSON</summary><pre id="result">'+esc(JSON.stringify({label:savedLabel,notes:current.savedNotes||'',cloud_writes:0},null,2))+'</pre></details>':'<pre id="result" style="display:none"></pre>')+
    '</section>';
}
function segmentTable(){
  const rows=segList(current).map(segment=>{
    const key=String(Number(segment.start_seconds));
    const saved=current.segmentLabels[key];
    let effectiveMatch = segment.match;
    if (saved?.label === 'correct') {
      const foundCand = (segment.candidates || []).find(c =>
        (saved.scene_id && (c.scene_id === saved.scene_id || c.auto_scene_id === saved.scene_id)) ||
        (saved.audit_title && c.title === saved.audit_title)
      );
      if (foundCand) {
        effectiveMatch = foundCand;
      } else if (saved.audit_title) {
        effectiveMatch = {
          title: saved.audit_title,
          url: saved.candidate_url || segment.match?.url || '',
          scene_id: saved.scene_id || '',
          previews: (segment.match && (segment.match.scene_id === saved.scene_id || segment.match.title === saved.audit_title))
            ? segment.match.previews : (segment.candidates?.[0]?.previews || []),
          audit_note: '用户确认权威正解（已锁定）'
        };
      }
    }

    const frame=(segment.frames||[])[0];
    const previews=effectiveMatch?.previews||[];
    const previewPosition=(key===focusedSegment&&previews.length)
      ?Math.min(previewIndex,previews.length-1):0;
    const preview=previews[previewPosition];
    const startLabel=fmtTime(segment.start_seconds);
    const allCompare=previews.length>1
      ?'<button class="secondary" data-seg-compare="'+key+'">全部 '+previews.length+' 张</button>':'';
    let pair = '';
    if (frame && preview) {
      pair = '<div class="minipair">' +
        '<img src="'+img(frame)+'" '+zoomable(frame,'目标帧 '+startLabel+'s',preview,'候选：'+(effectiveMatch?.title||''))+' alt="target">' +
        '<img src="'+img(preview)+'" '+zoomable(preview,'候选：'+(effectiveMatch?.title||'')+' 图 '+(previewPosition+1)+'/'+previews.length,frame,'目标帧 '+startLabel+'s')+' alt="candidate">' +
        '</div>' +
        '<div class="muted">目标帧 · 候选图 '+(previewPosition+1)+'/'+previews.length+(key===focusedSegment?'（,/. 切图）':'')+' '+allCompare+'</div>';
    } else if (frame) {
      pair = '<div class="minipair">' +
        '<img src="'+img(frame)+'" '+zoomable(frame,'目标帧 '+startLabel+'s',null,'')+' alt="target">' +
        '<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;background:color-mix(in srgb,var(--line) 25%,transparent);border:1px dashed var(--line);border-radius:6px;padding:8px;font-size:11px;color:var(--muted);min-width:130px;min-height:90px;text-align:center">' +
          (saved?.label === 'wrong' ? '<span style="color:var(--bad);font-weight:bold;margin-bottom:4px">候选已被否决</span><span style="font-size:10px;color:var(--muted)">目标帧始终保留供对比</span>' : '<span style="color:var(--muted)">暂无对照候选图</span><span style="font-size:10px">目标帧保留</span>') +
        '</div>' +
        '</div>' +
        '<div class="muted">目标帧（'+startLabel+'s）· 暂无候选图</div>';
    } else {
      pair = '<span class="muted">无目标帧</span>';
    }

    const isConflict=saved?.label!=='correct'&&saved?.audit_title&&effectiveMatch?.title&&saved.audit_title!==effectiveMatch.title;
    const savedBadge=saved
      ?(saved.label === 'correct'
        ?'<span class="badge ok">你已标：正确（权威锁定）</span>'
        :(isConflict
          ?'<span class="badge review">旧结论已失效（候选已更换）</span>'
          :(saved.pending_label?'<span class="badge review">备注已存（未判定）</span>':'<span class="badge review">你已标：'+(LABEL_TEXT[saved.label]||saved.label)+'</span>')))
      :'';

    let candInfo = '';
    if (effectiveMatch?.title) {
      const offLink = effectiveMatch.url ? ' <a href="'+esc(effectiveMatch.url)+'" target="_blank" rel="noopener">官方页</a>' : '';
      candInfo = '<div style="font-weight:600;font-size:13px">' + esc(effectiveMatch.title) + offLink + '</div>';
    } else if (saved?.audit_title && saved.label === 'wrong') {
      const offLink = saved.candidate_url ? ' <a href="'+esc(saved.candidate_url)+'" target="_blank" rel="noopener">原官方页</a>' : '';
      candInfo = '<div style="color:var(--muted);font-size:12px">原候选：<del>' + esc(saved.audit_title) + '</del>' + offLink + '</div>' +
        '<div style="color:var(--bad);font-weight:bold;font-size:12px;margin:2px 0">已否决此候选（暂无其它候选）</div>';
    } else {
      candInfo = '<div class="muted">（当前无候选，待补充）</div>';
    }

    let verdictHistory = '';
    const rejectedList=Array.isArray(segment.rejected_candidates)?segment.rejected_candidates:[];
    if(rejectedList.length){
      verdictHistory += '<div style="font-size:11px;margin-top:4px"><b style="color:var(--bad)">已否决（'+rejectedList.length+'）：</b>'+
        rejectedList.map(c=>'<span style="display:inline-flex;align-items:center;gap:4px;margin:2px 8px 2px 0"><del style="color:var(--muted)">'+
          esc(c.title||c.scene_id||'候选')+'</del><button class="secondary restore-btn" data-task="'+esc(current.task_id)+'" data-start="'+key+
          '" data-scene="'+esc(c.scene_id||'')+'" style="padding:1px 6px;font-size:10px;color:var(--ok);border-color:var(--ok);margin:0" title="恢复此候选并撤销否决">↩ 恢复</button></span>').join('')+'</div>';
    }
    if (saved?.label === 'wrong' && saved.audit_title && segment.match?.title && segment.match.title !== saved.audit_title
        && !rejectedList.some(c=>c.title===saved.audit_title)) {
      verdictHistory += '<div style="font-size:11px;color:var(--bad);margin-top:3px">已否决上一候选：<del>' + esc(saved.audit_title) + '</del></div>';
    }
    if (saved?.notes) {
      verdictHistory += '<div style="font-size:11px;color:var(--ink);background:color-mix(in srgb,var(--line) 30%,transparent);border-radius:4px;padding:3px 6px;margin-top:3px">备注 备注：' + esc(saved.notes) + '</div>';
    }

    const note=segment.match?.audit_note?'<details class="audit"><summary>审计说明</summary><div>'+esc(segment.match.audit_note)+'</div></details>':'';
    const focused=focusedSegment===key?' class="focused"':'';
    return '<tr data-segment="'+key+'"'+focused+'>' +
      '<td>'+esc(startLabel)+'–'+esc(fmtTime(segment.end_seconds))+'s</td>' +
      '<td>'+esc((segment.performers||[]).join(', ')||'-')+'<br><span class="muted">'+esc((segment.studios||[]).join(', ')||'-')+'</span></td>' +
      '<td>'+pair+'</td>' +
      '<td>'+candInfo+segmentBadges(segment.match)+savedBadge+'<br><span class="muted">auto '+esc(segment.match?.auto_score!=null?segment.match.auto_score.toFixed(3):'-')+' · margin '+esc(segment.match?.auto_margin!=null?segment.match.auto_margin.toFixed(3):'-')+'</span>'+verdictHistory+note+'</td>' +
      '<td class="seg-actions"><input class="seg-notes" data-start="'+key+'" placeholder="这段备注（可选）" value="'+esc(segmentDrafts[key]??saved?.notes??'')+'"><div><button data-seg-label="correct" data-start="'+key+'">正确</button><button data-seg-label="wrong" data-start="'+key+'">有问题</button><button data-seg-label="unsure" data-start="'+key+'">存疑</button></div></td>' +
      '</tr>';
  }).join('');
  return '<h3>分段复核（每段单独判断；[ ] 选段，1/2/3 评分）</h3><div class="scroll"><table><thead><tr><th>时间</th><th>演员/厂牌</th><th>对照（目标 / 候选，点击放大）</th><th>候选与状态</th><th>你的结论</th></tr></thead><tbody>'+rows+'</tbody></table></div>';
}
function candidateStatusText(c){
  return c.lead_review_only?'image lead':c.strong_eligible?'strong':c.auto_scene_match?'auto':
    c.review_match?'review match':c.segment_review?'segment review':c.single_frame_review?'single frame':'review';
}
let batchWallMode = false;
function confBarsHtml(c) {
  if (!c) return '';
  const rawScore = Number(c.score ?? c.qwen_rerank_score ?? 0);
  const visPct = Math.max(0, Math.min(100, Math.round(rawScore <= 1 ? rawScore * 100 : rawScore)));
  const faceRaw = c.face_similarity ?? c.face_index_sim ?? null;
  const hasFaceTxt = /face/i.test(String(c.reason || ''));
  const facePct = faceRaw != null ? Math.max(0, Math.min(100, Math.round(Number(faceRaw) <= 1 ? Number(faceRaw) * 100 : Number(faceRaw)))) : (hasFaceTxt ? 88 : 0);
  const castMap = { explicit: 96, dedicated: 84, series: 72, text: 60 };
  const metaPct = castMap[String(c.cast_kind || '').toLowerCase()] || (c.studio ? 65 : 40);
  const cls = v => v >= 85 ? 'hi' : v >= 60 ? 'mid' : 'lo';
  const item = (label, val, text) => '<div class="conf-item"><div class="conf-item-head"><span>' + label + '</span><b>' + text + '</b></div><div class="conf-track"><div class="conf-fill ' + cls(val) + '" style="width:' + val + '%"></div></div></div>';
  return '<div class="conf-bars">' +
    item('画面综合', visPct, visPct + '%') +
    item('人脸佐证', facePct, facePct > 0 ? facePct + '%' : '—') +
    item('厂牌/出演', metaPct, esc(c.cast_kind || c.studio || '常规')) +
  '</div>';
}

function renderBatchWall() {
  const host = document.getElementById('detail');
  if (!host) return;
  const tasks = (data?.tasks || []).filter(t => !t.ignored && !t.compilation && !taskReviewed(t) && (t.best || (t.candidates && t.candidates.length)));
  if (!tasks.length) {
    host.innerHTML = '<div class="bw-head"><div><h2>高置信批审墙</h2><div class="muted">当前所有单视频候选任务均已复核完毕</div></div><button type="button" class="secondary" id="bwExitBtn">返回单条精审</button></div><div class="preview-empty" style="min-height:200px"><b>暂无待批审任务</b><span>可以切换筛选条件或返回单条精审视图</span></div>';
    document.getElementById('bwExitBtn')?.addEventListener('click', () => { batchWallMode = false; syncBatchWallBtn(); if (current) renderDetail(); });
    return;
  }
  const cardsHtml = tasks.map(t => {
    const best = t.best || t.candidates[0];
    const framePath = (t.frames || [])[0] || '';
    const prevPath = (best?.previews || [])[0] || '';
    const isAuto = t.stage === 'auto_accept' || Number(best?.score || 0) >= 0.9;
    const isChecked = bwCheckOverrides.has(t.task_id) ? bwCheckOverrides.get(t.task_id) : isAuto;
    return '<div class="bw-card' + (isChecked ? ' checked' : '') + '" data-bw-task="' + esc(t.task_id) + '">' +
      '<div class="bw-card-top">' +
        '<label class="bw-card-lbl"><input type="checkbox" class="bw-chk" data-task="' + esc(t.task_id) + '" data-scene="' + esc(best?.scene_id || '') + '" ' + (isChecked ? 'checked' : '') + '><span class="li-id">' + esc(t.task_id) + '</span>' + (isAuto ? '<span class="badge ok">自动建议</span>' : '<span class="badge review">待复核</span>') + '</label>' +
        '<div style="display:inline-flex;align-items:center;gap:4px">' +
          '<button type="button" class="danger-outline bw-reject-btn" data-task="' + esc(t.task_id) + '" data-scene="' + esc(best?.scene_id || '') + '" style="height:26px;padding:0 8px;font-size:11.5px" title="直接否决此候选并从批审墙移除">' + ico('x', 12) + '否决</button>' +
          '<button type="button" class="ghost bw-inspect-btn" data-task="' + esc(t.task_id) + '" style="height:26px;padding:0 8px;font-size:11.5px">精审 →</button>' +
        '</div>' +
      '</div>' +
      '<div style="font-size:12.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(best?.title || '未命名候选') + '</div>' +
      confBarsHtml(best) +
      '<div class="bw-pair">' +
        '<div>' + (framePath ? '<img src="' + img(framePath) + '" alt="target">' : '<div class="preview-empty">无目标帧</div>') + '<div class="bw-pair-cap">目标帧 · ' + esc((t.actor_hints || []).slice(0, 2).join(', ') || t.task_id) + '</div></div>' +
        '<div>' + (prevPath ? '<img src="' + img(prevPath) + '" alt="candidate">' : '<div class="preview-empty">无候选图</div>') + '<div class="bw-pair-cap">Top-1 · ' + esc(best?.studio || '') + '</div></div>' +
      '</div>' +
    '</div>';
  }).join('');

  host.innerHTML = '<div class="bw-head">' +
      '<div><h2>高置信批审墙 <span class="badge">' + tasks.length + ' 条待审</span></h2><div class="muted">默认仅勾选高置信「自动建议」，支持纯键盘极速批审</div></div>' +
      '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">' +
        '<button type="button" class="secondary" id="bwSelectAllBtn">全选</button>' +
        '<button type="button" class="save" id="bwApproveBtn">' + ico('check', 14) + '批量确认已选</button>' +
        '<button type="button" class="ghost" id="bwExitBtn">返回单条精审</button>' +
      '</div>' +
    '</div>' +
    '<div class="bw-kbd-bar"><span><kbd>↑</kbd><kbd>↓</kbd><kbd>←</kbd><kbd>→</kbd>移动焦点</span><span><kbd>Space</kbd>勾选/取消</span><span><kbd>X</kbd>就地否决</span><span><kbd>Enter</kbd>进入精审</span><span><kbd>Shift+Enter</kbd>批量确认已选</span><span><kbd>Z</kbd>撤销</span></div>' +
    '<div class="bw-grid" id="bwGrid">' + cardsHtml + '</div>';

  const syncApproveCount = () => {
    const chks = [...host.querySelectorAll('.bw-chk:checked')];
    const btn = document.getElementById('bwApproveBtn');
    if (btn) {
      btn.disabled = chks.length === 0;
      btn.innerHTML = ico('check', 14) + (chks.length ? '批量确认已选 (' + chks.length + ')' : '批量确认已选');
    }
  };
  host.querySelectorAll('.bw-chk').forEach(chk => {
    chk.onchange = () => {
      if (chk.dataset.task) bwCheckOverrides.set(chk.dataset.task, chk.checked);
      chk.closest('.bw-card')?.classList.toggle('checked', chk.checked);
      syncApproveCount();
    };
  });
  host.querySelectorAll('.bw-reject-btn').forEach(btn => {
    btn.onclick = async () => {
      const tid = btn.dataset.task;
      const sid = btn.dataset.scene;
      btn.disabled = true;
      try {
        const res = await fetch('/api/label', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task_id: tid, label: 'wrong', scene_id: sid, notes: '' }) }).then(r => r.json());
        if (res.ok) {
          const t = (data?.tasks || []).find(x => x.task_id === tid);
          if (t) {
            lastLabelAction = { task_id: tid, prevLabel: t.userLabel || null, prevSceneId: sid || null, prevNotes: t.userNotes || '' };
            t.userLabel = 'wrong'; t.pendingLabel = false;
          }
          renderList();
          renderBatchWall();
          if (window.PikPakUI?.toast) window.PikPakUI.toast('已就地否决 ' + tid, 'info', 5200, { label: '撤销 (Z)', onClick: undoLastLabel });
          else showToast('已就地否决 ' + tid, 'info');
        }
      } catch { btn.disabled = false; }
    };
  });
  host.querySelectorAll('.bw-inspect-btn').forEach(btn => {
    btn.onclick = () => {
      batchWallMode = false;
      syncBatchWallBtn();
      show(btn.dataset.task);
    };
  });
  document.getElementById('bwSelectAllBtn')?.addEventListener('click', () => {
    const boxes = [...host.querySelectorAll('.bw-chk')];
    const allChecked = boxes.every(b => b.checked);
    boxes.forEach(b => { b.checked = !allChecked; if (b.dataset.task) bwCheckOverrides.set(b.dataset.task, b.checked); b.closest('.bw-card')?.classList.toggle('checked', b.checked); });
    syncApproveCount();
  });
  document.getElementById('bwExitBtn')?.addEventListener('click', () => {
    bwCheckOverrides.clear();
    batchWallMode = false;
    syncBatchWallBtn();
    if (current) renderDetail();
  });
  document.getElementById('bwApproveBtn')?.addEventListener('click', async () => {
    const targets = [...host.querySelectorAll('.bw-chk:checked')].map(c => ({ task_id: c.dataset.task, scene_id: c.dataset.scene }));
    if (!targets.length) return;
    if (targets.length > 5 && window.PikPakUI?.confirmModal) {
      const ok = await window.PikPakUI.confirmModal({
        title: '批量确认高置信匹配',
        message: '将把已勾选的 ' + targets.length + ' 条任务标记为「正确」(仅写本地标签，不改动云盘)。',
        items: targets.slice(0, 20).map(t => ({ label: t.task_id, meta: t.scene_id || '' })),
        confirmText: '确认提交 ' + targets.length + ' 条',
        tone: 'primary',
      });
      if (!ok) return;
    }
    const btn = document.getElementById('bwApproveBtn');
    if (btn) btn.disabled = true;
    let okCount = 0;
    let failCount = 0;
    for (let i = 0; i < targets.length; i++) {
      const item = targets[i];
      if (btn) btn.textContent = '提交中 (' + (i + 1) + '/' + targets.length + ')…';
      try {
        const res = await fetch('/api/label', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ task_id: item.task_id, label: 'correct', scene_id: item.scene_id, notes: '' }) }).then(r => r.json());
        if (res.ok) {
          okCount += 1;
          const t = (data?.tasks || []).find(x => x.task_id === item.task_id);
          if (t) { t.userLabel = 'correct'; t.pendingLabel = false; }
        } else { failCount += 1; }
      } catch { failCount += 1; }
    }
    bwCheckOverrides.clear();
    renderList();
    renderBatchWall();
    showToast(failCount ? ('批审完成：成功 ' + okCount + ' 条，失败 ' + failCount + ' 条') : ('批审完成：已确认 ' + okCount + ' 条高置信匹配'), failCount ? 'warn' : 'ok');
  });
  syncApproveCount();
  const cards = [...host.querySelectorAll('.bw-card')];
  if (cards.length) {
    bwFocusIdx = Math.max(0, Math.min(bwFocusIdx, cards.length - 1));
    cards[bwFocusIdx].classList.add('bw-focused');
    cards.forEach((card, idx) => {
      card.addEventListener('click', ev => {
        if (ev.target.closest('button, input, label')) return;
        setBwFocus(idx, false);
      });
    });
  }
}

function setBwFocus(nextIdx, shouldScroll = true) {
  const cards = [...document.querySelectorAll('#detail .bw-card')];
  if (!cards.length) return;
  bwFocusIdx = Math.max(0, Math.min(nextIdx, cards.length - 1));
  cards.forEach((c, i) => c.classList.toggle('bw-focused', i === bwFocusIdx));
  if (shouldScroll) cards[bwFocusIdx]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function moveBwFocus2D(dir) {
  const cards = [...document.querySelectorAll('#detail .bw-card')];
  if (!cards.length) return;
  if (dir === 'left') { setBwFocus(bwFocusIdx - 1); return; }
  if (dir === 'right') { setBwFocus(bwFocusIdx + 1); return; }
  // Compute columns per row from actual rendered offsetTop
  let cols = 1;
  const firstTop = cards[0].offsetTop;
  for (let i = 1; i < cards.length; i++) {
    if (Math.abs(cards[i].offsetTop - firstTop) < 8) cols++;
    else break;
  }
  if (dir === 'up') setBwFocus(bwFocusIdx - cols);
  else if (dir === 'down') setBwFocus(bwFocusIdx + cols);
}

function syncBatchWallBtn() {
  const btn = document.getElementById('batchWallToggleBtn');
  if (btn) {
    btn.classList.toggle('active', batchWallMode);
    btn.textContent = batchWallMode ? '退出批审' : '批审墙';
  }
}
function candidateTable(){
  const list = current.candidates || [];
  const selectedIndex = list.findIndex(c => c.scene_id === selectedScene);
  const head = '<div class="section-head">' +
    '<h3>候选作品画廊 <span class="badge">' + list.length + '</span>' +
    (selectedIndex >= 0 ? '<span class="selection-badge">当前比对 #' + (selectedIndex + 1) + '</span>' : '') +
    '</h3>' +
    '</div>';

  if (!list.length) {
    return head + '<div class="preview-empty">暂无候选记录</div>' + rejectedCandidatesHtml();
  }

  const userConfirmedScene = (savedLabel === 'correct') ? (selectedScene || current.userSceneId || current.best?.scene_id) : null;
  const userRejectedScene = (savedLabel === 'wrong') ? (selectedScene || current.userSceneId) : null;

  const cards = list.map((c, index) => {
    const isConfirmed = Boolean(userConfirmedScene && c.scene_id === userConfirmedScene);
    const isRejected = Boolean(userRejectedScene && c.scene_id === userRejectedScene);
    const isOtherDimmed = Boolean(userConfirmedScene && !isConfirmed);
    const isSel = c.scene_id === selectedScene || (!selectedScene && index === 0);

    let cardStateClass = '';
    if (isConfirmed) cardStateClass = 'confirmed-correct';
    else if (isRejected) cardStateClass = 'rejected';
    else if (isOtherDimmed) cardStateClass = 'dimmed';
    else if (isSel) cardStateClass = 'selected';

    const previews = c.previews || [];
    const cv = c.vlm || null;
    const prevImages = previews.length ? previews.map((p, pidx) => {
      const isImgActive = isSel && previewIndex === pidx;
      return '<img src="' + img(p) + '" data-role="cand-gallery-img" data-scene="' + esc(c.scene_id) + '" data-pindex="' + pidx + '" data-src="' + esc(p) + '" class="zoomable' + (isImgActive ? ' active' : '') + '" title="点击设为对照大图" loading="lazy" alt="preview">';
    }).join('') : '<div class="preview-empty"><b>暂无本地预览图</b><span>可重跑任务尝试回填</span></div>';

    let actionButtons = '';
    if (isConfirmed) {
      actionButtons = '<span class="badge ok">已确认正解</span>' +
        '<button class="btn-card-action ghost" data-action="unsure" data-scene="' + esc(c.scene_id) + '" title="撤销锁定">撤销</button>';
    } else if (isRejected) {
      actionButtons = '<span class="badge bad">已否决</span>' +
        '<button class="btn-card-action secondary" data-action="unsure" data-scene="' + esc(c.scene_id) + '" title="撤销否决并恢复">恢复</button>';
    } else if (isOtherDimmed) {
      actionButtons = '<button class="btn-card-action secondary" data-action="correct" data-scene="' + esc(c.scene_id) + '">改选正解</button>';
    } else {
      const vlmRejected = cv?.verdict === 'REJECTED';
      const compareBtn = isSel ? '' : '<button class="secondary btn-select-cand" data-scene="' + esc(c.scene_id) + '">比对</button>';
      actionButtons = compareBtn +
        '<button class="btn-card-action ' + (vlmRejected ? 'secondary' : 'save') + '" data-action="correct" data-scene="' + esc(c.scene_id) + '"' +
        ' title="' + (vlmRejected ? 'VLM 判为排除，请核对后确认' : '确认此候选 (1)') + '">' +
        ico('check', 13) + (vlmRejected ? '仍确认' : '确认') + '</button>' +
        '<button class="btn-card-action danger-outline" data-action="wrong" data-scene="' + esc(c.scene_id) + '" title="否决并排除此候选 (2)">' + ico('x', 13) + '否决</button>';
    }
    const cand8791Btn = c.scene_id
      ? '<a class="btn-cand-8791 svc-link" data-svc-port="8791" data-same-tab="1" href="http://127.0.0.1:8791/?scene=' + encodeURIComponent(c.scene_id) + '" title="在 8791 片库检索查看高清剧照与云盘状态">' + ico('film', 13) + '片库</a>'
      : '';
    actionButtons += cand8791Btn;

    const officialLink = c.url ? '<a class="btn-cand-8791" href="' + esc(c.url) + '" target="_blank" rel="noopener" title="打开官方页面">' + ico('external', 12) + '</a>' : '';
    const studioDisplay = c.studio || (c.scene_id && c.scene_id.includes(':') ? c.scene_id.split(':')[0] : '') || '未知';
    const tv = current?.vlm || null;
    const isVlmMatch = Boolean(cv?.verdict === 'EXACT_MATCH' || (tv?.matched_scene_id && tv.matched_scene_id === c.scene_id && tv?.verdict !== 'NONE_MATCH'));
    const pairGuardBadge = cv?.guardrail_triggered
      ? '<span class="badge review" title="触发护栏">' + esc(cv.guardrail_triggered) + '</span>'
      : '';
    const signalBadge = (cv
      ? (isVlmMatch
          ? '<span class="badge ok">VLM 命中' + (cv.confidence != null ? ' ' + Math.round(Number(cv.confidence) * 100) + '%' : '') + '</span>'
          : '<span class="badge bad">VLM 排除</span>')
      : '') + pairGuardBadge;
    const warnBadge = (c.preview_low_res || (c.max_preview_width > 0 && c.max_preview_width < 240))
      ? '<span class="badge review" title="缩略图宽度低于 240px">低清图</span>'
      : c.studio_set_trap_risk
        ? '<span class="badge review" title="同厂牌相似布景风险">同布景风险</span>'
        : previews.length < 2
          ? '<span class="badge review">仅 ' + previews.length + ' 图</span>'
          : '';
    const fatalSummary = (Array.isArray(cv?.fatal_contradictions) && cv.fatal_contradictions.length)
      ? '<div class="decision-note-bar" style="border-color:color-mix(in srgb,var(--bad) 40%,var(--line));color:var(--bad);margin-bottom:8px"><b>冲突：</b>' + cv.fatal_contradictions.map(esc).join(' · ') + '</div>'
      : '';
    const garment = cv?.garment_verification || null;
    const garmentText = garment
      ? '<div><b>服饰专项：</b>' +
          (garment.garment_match === false ? '<span style="color:var(--bad);font-weight:600">不一致</span>'
            : garment.garment_match === true ? '<span style="color:var(--ok);font-weight:600">一致</span>' : '未确认') +
          (garment.color_match === false ? ' · 颜色不符' : '') +
          (garment.style_match === false ? ' · 款式不符' : '') +
          (garment.material_match === false ? ' · 材质不符' : '') +
          (garment.accessory_match === false ? ' · 配饰不符' : '') +
          (garment.target_outfit ? '<div><b>目标：</b>' + esc(garment.target_outfit) + '</div>' : '') +
          (Array.isArray(garment.candidate_outfits) && garment.candidate_outfits.length
            ? '<div><b>候选：</b>' + garment.candidate_outfits.map(esc).join(' · ') + '</div>' : '') +
          (Array.isArray(garment.differences) && garment.differences.length
            ? '<div style="color:var(--bad)"><b>差异：</b>' + garment.differences.map(esc).join(' · ') + '</div>' : '') +
        '</div>'
      : '';
    const vlmDetailHtml = cv
      ? '<details class="cand-vlm"><summary>VLM 取证详情</summary>' +
          '<div class="decision-note-bar" style="margin-top:6px">' +
            (cv.face_hair_makeup ? '<div><b>面容/妆发：</b>' + esc(cv.face_hair_makeup) + '</div>' : '') +
            (cv.tattoo_and_marks ? '<div><b>纹身/印记：</b>' + esc(cv.tattoo_and_marks) + '</div>' : '') +
            garmentText +
            (!garment && cv.outfit_and_accessories ? '<div><b>服饰/配饰：</b>' + esc(cv.outfit_and_accessories) + '</div>' : '') +
            (cv.background_set_trap ? '<div><b>布景排查：</b>' + esc(cv.background_set_trap) + '</div>' : '') +
            (!garment && Array.isArray(cv.per_image_findings) && cv.per_image_findings.length
              ? '<div><b>逐图核对：</b>' + cv.per_image_findings.map(esc).join(' · ') + '</div>' : '') +
          '</div></details>'
      : '';

    const faceTxt = c.face_similarity != null
      ? Number(c.face_similarity).toFixed(3)
      : (c.face_index_sim != null ? '库:' + Number(c.face_index_sim).toFixed(3) : '-');
    const geomTxt = c.fg_inliers != null
      ? '前景' + c.fg_inliers + ' / 背景' + (c.bg_inliers ?? 0) + ' (总' + (c.ransac_inliers ?? 0) + ')'
      : String(c.ransac_inliers ?? '-');

    return '<div class="cand-card ' + cardStateClass + '" data-cand-card="' + esc(c.scene_id) + '">' +
      '<div class="cand-card-head">' +
        '<div class="cand-card-title">' +
          '<span class="cand-index">#' + (index + 1) + '</span>' +
          '<span class="badge studio">' + esc(studioDisplay) + '</span>' +
          '<span>' + esc(c.title || '无标题') + '</span>' +
          signalBadge + warnBadge +
        '</div>' +
        '<div class="cand-card-actions">' + actionButtons + officialLink + '</div>' +
      '</div>' +
      confBarsHtml(c) +
      fatalSummary +
      (Array.isArray(c.equivalent_aliases) && c.equivalent_aliases.length
        ? '<div class="eq-alias-banner">同场别名：' +
          c.equivalent_aliases.map(al => '[' + esc(al.studio_id) + '] ' + esc(al.title) + (al.date_iso ? ' (' + esc(al.date_iso) + ')' : '')).join(' ｜ ') +
          '</div>'
        : '') +
      '<div class="cand-card-previews">' + prevImages + '</div>' +
      '<div class="cand-fold-row">' +
        '<details class="cand-tech"><summary>指标 · 得分 ' + (c.score != null ? Number(c.score).toFixed(2) : '-') + ' · ' + previews.length + ' 图</summary><div class="tech-grid">' +
          '<span><b>ID</b> <code>' + esc(c.scene_id || '-') + '</code></span>' +
          (c.qwen_rerank_score != null ? '<span><b>Qwen</b> ' + Number(c.qwen_rerank_score).toFixed(3) + '</span>' : '') +
          '<span><b>人脸</b> ' + esc(faceTxt) + '</span>' +
          '<span><b>几何</b> ' + esc(geomTxt) + '</span>' +
          (c.garment_outfit_sim != null ? '<span><b>服饰</b> ' + Number(c.garment_outfit_sim).toFixed(2) + '</span>' : '') +
          (c.dino_similarity != null ? '<span><b>DINO</b> ' + Number(c.dino_similarity).toFixed(3) + '</span>' : '') +
        '</div></details>' +
        vlmDetailHtml +
      '</div>' +
    '</div>';
  }).join('');

  return head + '<div class="cand-card-list">' + cards + '</div>' + rejectedCandidatesHtml();
}
function rejectedCandidatesHtml(){
  const list=Array.isArray(current?.rejected_candidates)?current.rejected_candidates:[];
  if(!list.length)return '';
  const cards=list.map(c=>{
    const previews=Array.isArray(c.previews)?c.previews:[];
    const studio=c.studio||(c.scene_id&&c.scene_id.includes(':')?c.scene_id.split(':')[0]:'')||'未知';
    const previewHtml=previews.length
      ?'<div class="cand-card-previews">'+previews.map(path=>'<img src="'+img(path)+'" data-role="candidate" data-src="'+esc(path)+'" data-caption="'+esc(c.title||'')+'" class="zoomable" loading="lazy" alt="rejected preview">').join('')+'</div>'
      :'';
    return '<div class="cand-card rejected-history">' +
      '<div class="cand-card-head">' +
        '<div class="cand-card-title">' +
          '<span class="badge bad">已否决</span>' +
          '<span class="badge studio">' + esc(studio) + '</span>' +
          '<span style="text-decoration:line-through;opacity:.75">' + esc(c.title || '无标题') + '</span>' +
        '</div>' +
        '<div class="cand-card-actions">' +
          '<button class="secondary restore-btn" data-task="' + esc(current.task_id) + '" data-scene="' + esc(c.scene_id || '') + '" title="撤销否决并恢复">' + ico('undo', 13) + '恢复</button>' +
        '</div>' +
      '</div>' +
      previewHtml +
    '</div>';
  }).join('');
  return '<div class="rejected-block"><h3>已否决候选 <span class="badge">' + list.length + '</span></h3><div class="cand-card-list">' + cards + '</div></div>';
}
function selectedPreview(){
  const candidate=selectedCandidate();
  const list=previewList(candidate);
  const active=Math.max(0,Math.min(previewIndex,list.length-1));
  const images=list.map((path,index)=>'<img src="'+img(path)+'" data-role="preview-set" data-index="'+index+'" data-src="'+esc(path)+'" class="zoomable'+(index===active?' active':'')+'" loading="lazy" alt="candidate preview">').join('');
  return '<h3>所选候选：<span id="selectedTitle">'+esc(candidate?.title||'无')+'</span> <span class="muted">（'+list.length+' 张预览；点击任意一张设为右侧对照图）</span></h3><div class="grid" id="selectedPreviews">'+(images||'<p class="muted">该候选没有 preview。</p>')+'</div>';
}
function targetGrid(){
  const isComp = Boolean(current.compilation);
  let frames = [];
  let titlePrefix = '目标帧';
  if (isComp) {
    const segment = segList(current).find(item=>String(Number(item.start_seconds))===focusedSegment);
    if (segment && segment.frames && segment.frames.length) {
      frames = segment.frames;
      titlePrefix = fmtTime(segment.start_seconds) + 's 分段帧';
    } else {
      frames = current.frames || [];
    }
  } else {
    frames = current.frames || [];
  }
  const active = Math.max(0, Math.min(frameIndex, frames.length - 1));
  return '<div class="section-head"><h3>' + titlePrefix + ' <span class="badge">' + frames.length + '</span></h3></div>' +
    '<div class="grid">' + frames.map((path, index) =>
      '<img src="' + img(path) + '" data-role="target-set" data-index="' + index + '" data-src="' + esc(path) + '" class="zoomable' + (index === active ? ' active' : '') + '" loading="lazy" alt="frame">'
    ).join('') + '</div>';
}
function selectedCandidate(){
  return (current?.candidates||[]).find(item=>item.scene_id===selectedScene)||current?.best||null;
}
function thumbStripHtml(paths,active,role){
  if(!paths||!paths.length)return '';
  return '<div class="strip">'+paths.map((path,index)=>'<img src="'+img(path)+'" data-role="'+role+'" data-index="'+index+'" data-src="'+esc(path)+'" class="zoomable'+(index===active?' active':'')+'" loading="lazy" alt="thumb">').join('')+'</div>';
}
function pairNavHtml(frame,preview,candidate){
  const isComp=Boolean(current?.compilation);
  const candidates=current?.candidates||[];
  const segments=isComp?segList(current):[];
  const segIndex=segments.findIndex(item=>String(Number(item.start_seconds))===focusedSegment);
  const candIndex=candidates.findIndex(item=>item.scene_id===(candidate?.scene_id||selectedScene));
  const candNav=isComp
    ?'<span class="pairnav-group">段 <b id="segPos">'+(segIndex>=0?segIndex+1:'-')+'</b>/'+segments.length+
      '<button id="segPrev" title="上一分段 [ / ←">◀</button><button id="segNext" title="下一分段 ] / →">▶</button></span>'
    :'<span class="pairnav-group">候选 <b id="candPos">'+(candIndex>=0?candIndex+1:'-')+'</b>/'+candidates.length+
      '<button id="candPrev" title="上一候选 [">◀</button><button id="candNext" title="下一候选 ]">▶</button></span>';
  return '<div class="pairnav">'+
    '<span class="pairnav-group">帧 <b id="framePos">'+(frame?frame.index+1:0)+'/'+(frame?frame.total:0)+'</b>'+(frame&&frame.seconds!=null?' · '+fmtTime(frame.seconds)+'s':'')+
    '<button id="framePrev" title="上一帧 ←">◀</button><button id="frameNext" title="下一帧 →">▶</button></span>'+
    '<span class="pairnav-group">图 <b id="previewPos">'+(preview?preview.index+1:0)+'/'+(preview?preview.total:0)+'</b>'+
    '<button id="previewPrev" title="上一张候选图 ,">◀</button><button id="previewNext" title="下一张候选图 .">▶</button></span>'+
    candNav+
    '<button id="openCompareBtn" title="全屏连续对比 (E)">'+ico('expand',13)+'全屏</button>'+
    '<button id="togglePinCompare" class="'+(pinCompare?'pin-active':'')+'" title="吸顶固定对比区">'+ico('pin',13)+(pinCompare?'已吸顶':'吸顶')+'</button>'+
    '</div>';
}
function currentSegmentEffectiveMatch(seg) {
  const segment = seg || segList(current).find(item=>String(Number(item.start_seconds))===focusedSegment);
  if (!segment) return null;
  const key = String(Number(segment.start_seconds));
  const saved = current?.segmentLabels?.[key];
  let effectiveMatch = segment.match;
  if (saved?.label === 'correct') {
    const foundCand = (segment.candidates || []).find(c =>
      (saved.scene_id && (c.scene_id === saved.scene_id || c.auto_scene_id === saved.scene_id)) ||
      (saved.audit_title && c.title === saved.audit_title)
    );
    if (foundCand) return foundCand;
    if (saved.audit_title) {
      return {
        title: saved.audit_title,
        url: saved.candidate_url || segment.match?.url || '',
        scene_id: saved.scene_id || '',
        previews: (segment.match && (segment.match.scene_id === saved.scene_id || segment.match.title === saved.audit_title))
          ? segment.match.previews : (segment.candidates?.[0]?.previews || []),
        audit_note: '用户确认权威正解（已锁定）'
      };
    }
  }
  return effectiveMatch;
}

function currentSegmentFrame() {
  const segment = segList(current).find(item=>String(Number(item.start_seconds))===focusedSegment);
  if (!segment) return frameAt();
  const segFrames = segment.frames || [];
  if (!segFrames.length) return frameAt();
  const index = Math.max(0, Math.min(frameIndex, segFrames.length - 1));
  return { path: segFrames[index], index, total: segFrames.length, seconds: segment.start_seconds };
}

function comparePairHtml(candidate){
  const isComp = Boolean(current?.compilation);
  const frame = isComp ? currentSegmentFrame() : frameAt();
  const preview = previewAt(candidate);
  const evidence = preview?.path || ((candidate?.sprite?.evidence_paths || [])[0]);
  const nav = pairNavHtml(frame, preview, candidate);
  let framePaths = current.frames || [];
  if (isComp) {
    const segment = segList(current).find(item=>String(Number(item.start_seconds))===focusedSegment);
    if (segment && segment.frames && segment.frames.length) framePaths = segment.frames;
  }
  const frameStrip = thumbStripHtml(framePaths, frame ? frame.index : 0, 'target-set');
  const previewStrip = thumbStripHtml(previewList(candidate), preview ? preview.index : 0, 'preview-set');
  if (!frame) return '<div class="compare-head"><h3>无目标帧</h3>' + nav + '</div><p class="muted">当前任务暂无目标帧图片。</p>';
  const frameCap = '目标帧 ' + (frame.index + 1) + '/' + frame.total + (frame.seconds != null ? ' · ' + fmtTime(frame.seconds) + 's' : '');
  const segPrefix = isComp ? '【' + fmtTime(frame.seconds) + 's 分段】' : '';

  if (!evidence) {
    const noticeText = (savedLabel === 'wrong' || (isComp && current?.segmentLabels?.[focusedSegment]?.label === 'wrong'))
      ? '<b style="color:var(--bad);font-size:14px">已否决此候选</b><span class="muted">可在上方恢复或重跑</span>'
      : '<b style="font-size:14px">暂无候选对照图</b><span class="muted">目标帧已保留供核验</span>';
    return '<div class="compare-head"><h3>' + segPrefix + '目标帧 vs 暂无候选图</h3>' + nav + '</div>' +
      '<div class="pair">' +
      '<figure><img src="' + img(frame.path) + '" ' + zoomable(frame.path, frameCap, null, '') + ' alt="target frame"><figcaption><span>' + esc(frameCap) + '</span></figcaption>' + frameStrip + '</figure>' +
      '<figure><div class="pair-empty">' + noticeText + '</div><figcaption><span>无候选预览</span></figcaption></figure>' +
      '</div>';
  }

  const candCap = '候选图 ' + (preview ? preview.index + 1 : 1) + '/' + (preview ? preview.total : 1) + ' · ' + (candidate?.title || '');
  const modeTabs = '<div class="cmp-mode-tabs" role="tablist" aria-label="比对视图">' +
    '<button type="button" class="cmp-mode-btn' + (compareMode==='side'?' active':'') + '" data-cmp-mode="side" title="左右并排对比">并排</button>' +
    '<button type="button" class="cmp-mode-btn' + (compareMode==='split'?' active':'') + '" data-cmp-mode="split" title="拖动卷帘叠图对比">卷帘</button>' +
    '<button type="button" class="cmp-mode-btn' + (compareMode==='flicker'?' active':'') + '" data-cmp-mode="flicker" title="点击或按空格快速闪烁叠图对比">闪烁</button>' +
    '<button type="button" class="cmp-mode-btn' + (compareMode==='onion'?' active':'') + '" data-cmp-mode="onion" title="洋葱皮半透明叠图对比">洋葱皮</button>' +
    '<button type="button" class="cmp-mode-btn' + (compareMode==='diff'?' active':'') + '" data-cmp-mode="diff" title="光学像素差异高亮（相同区域呈纯黑）">差异</button>' +
    '</div>' +
    (compareMode==='side' ? '<button type="button" id="loupeToggleBtn" class="cmp-mode-btn' + (loupeEnabled?' loupe-active':'') + '" style="height:28px;background:var(--l3-elevated)" title="双图联动放大镜 (L / Shift)">' + ico('search', 12) + '放大镜</button>' : '') +
    '<button type="button" id="fitToggleBtn" class="cmp-mode-btn' + (compareFit==='cover'?' loupe-active':'') + '" style="height:28px;background:var(--l3-elevated)" title="切换适应/填满以对齐不同比例画面">' + (compareFit==='cover'?'填满':'适应') + '</button>' +
    '<button type="button" id="contactSheetToggleBtn" class="cmp-mode-btn' + (contactSheetOpen?' loupe-active':'') + '" style="height:28px;background:var(--l3-elevated)" title="展开或收起候选联络表横评 (G)">联络表</button>' +
    '<button type="button" id="zenToggleBtn" class="cmp-mode-btn' + (zenFocusMode?' loupe-active':'') + '" style="height:28px;background:var(--l3-elevated)" title="隐藏左侧队列最大化暗房画布 (F)">专注</button>';
  const drStyle = '--cmp-bright:' + (cmpBright / 100).toFixed(2) + ';--cmp-contrast:' + (cmpContrast / 100).toFixed(2) + ';--cmp-zoom:' + cmpZoom.toFixed(2) + ';--cmp-pan-x:' + Math.round(cmpPanX) + 'px;--cmp-pan-y:' + Math.round(cmpPanY) + 'px;';
  const isBoosted = cmpBright > 115;
  const darkroomBar = '<div class="cmp-darkroom-bar" id="cmpDarkroomBar">' +
    '<div class="cmp-dr-group">' +
      '<button type="button" id="cmpBoostBtn" class="cmp-dr-btn' + (isBoosted ? ' active' : '') + '" title="一键暗部提亮核验细节 (B)">' + ico('sun', 12) + '暗部提亮</button>' +
      '<label class="cmp-dr-slider" title="画面亮度">亮度<input id="cmpBrightRange" type="range" min="60" max="220" step="5" value="' + cmpBright + '"><span id="cmpBrightVal" class="cmp-dr-val">' + cmpBright + '%</span></label>' +
      '<label class="cmp-dr-slider" title="画面对比度">对比<input id="cmpContrastRange" type="range" min="70" max="180" step="5" value="' + cmpContrast + '"><span id="cmpContrastVal" class="cmp-dr-val">' + cmpContrast + '%</span></label>' +
    '</div>' +
    '<div class="cmp-dr-group">' +
      '<span id="cmpRatioBadge" class="cmp-ratio-pill" hidden></span>' +
      '<button type="button" id="cmpZoomOutBtn" class="cmp-dr-btn" title="同步缩小">' + ico('zoomOut', 12) + '</button>' +
      '<span id="cmpZoomVal" class="cmp-dr-val">' + Math.round(cmpZoom * 100) + '%</span>' +
      '<button type="button" id="cmpZoomInBtn" class="cmp-dr-btn" title="同步放大（放大后拖动画面可双图同步平移）">' + ico('zoomIn', 12) + '</button>' +
      '<button type="button" id="cmpResetDrBtn" class="cmp-dr-btn" title="重置暗房调光与缩放平移">重置</button>' +
    '</div>' +
  '</div>';
  let stageHtml = '';
  if (compareMode === 'split') {
    stageHtml = '<div class="cmp-stage' + (compareFit==='cover'?' fit-cover':'') + (cmpZoom>1?' is-zoomed':'') + '" id="splitStage" style="--split:' + splitPos + '%;' + drStyle + '">' +
      '<img src="' + img(evidence) + '" alt="selected candidate">' +
      '<div class="cmp-split-top"><img src="' + img(frame.path) + '" alt="target frame"></div>' +
      '<span class="cmp-tag left">' + esc(frameCap) + '</span>' +
      '<span class="cmp-tag right">候选 ' + (preview ? preview.index + 1 : 1) + '/' + (preview ? preview.total : 1) + '</span>' +
      '<div class="cmp-split-line"></div>' +
      '<div class="cmp-split-knob">' + ico('split', 15) + '</div>' +
      '<input id="splitRange" class="cmp-split-range" type="range" min="0" max="100" value="' + splitPos + '" aria-label="卷帘对比滑块">' +
      '</div><div class="cmp-strips-row">' + frameStrip + previewStrip + '</div>';
  } else if (compareMode === 'flicker') {
    const activeSrc = flickerCand ? evidence : frame.path;
    const activeTag = flickerCand ? ('候选 ' + (preview ? preview.index + 1 : 1) + '/' + (preview ? preview.total : 1)) : frameCap;
    stageHtml = '<div class="cmp-stage cmp-flicker' + (compareFit==='cover'?' fit-cover':'') + (cmpZoom>1?' is-zoomed':'') + '" id="flickerStage" style="' + drStyle + '" title="点击切换目标帧与候选图">' +
      '<img id="flickerImg" src="' + img(activeSrc) + '" data-target-src="' + esc(img(frame.path)) + '" data-cand-src="' + esc(img(evidence)) + '" data-target-tag="' + esc(frameCap) + '" data-cand-tag="候选 ' + (preview ? preview.index + 1 : 1) + '/' + (preview ? preview.total : 1) + '" alt="flicker compare">' +
      '<span class="cmp-tag left" id="flickerTag">' + esc(activeTag) + '</span>' +
      '<span class="cmp-flicker-hint">点击画面瞬切：目标帧 ⇄ 候选图</span>' +
      '</div><div class="cmp-strips-row">' + frameStrip + previewStrip + '</div>';
  } else if (compareMode === 'onion') {
    stageHtml = '<div class="cmp-stage' + (compareFit==='cover'?' fit-cover':'') + (cmpZoom>1?' is-zoomed':'') + '" id="onionStage" style="' + drStyle + '">' +
      '<img src="' + img(frame.path) + '" alt="target frame">' +
      '<div class="cmp-onion-top" id="onionTopLayer" style="opacity:' + (cmpOnionAlpha / 100).toFixed(2) + '"><img src="' + img(evidence) + '" alt="candidate onion overlay"></div>' +
      '<span class="cmp-tag left">' + esc(frameCap) + '</span>' +
      '<span class="cmp-tag right">洋葱皮叠图 · 候选 ' + (preview ? preview.index + 1 : 1) + '/' + (preview ? preview.total : 1) + '</span>' +
      '<div class="cmp-onion-bar"><span>候选透明度</span><input id="onionRange" type="range" min="0" max="100" value="' + cmpOnionAlpha + '" aria-label="洋葱皮透明度"><span class="cmp-onion-val" id="onionVal">' + cmpOnionAlpha + '%</span></div>' +
      '</div><div class="cmp-strips-row">' + frameStrip + previewStrip + '</div>';
  } else if (compareMode === 'diff') {
    stageHtml = '<div class="cmp-stage mode-diff' + (compareFit==='cover'?' fit-cover':'') + (cmpZoom>1?' is-zoomed':'') + '" id="diffStage" style="' + drStyle + '">' +
      '<img src="' + img(frame.path) + '" alt="target frame">' +
      '<img class="cmp-diff-top" src="' + img(evidence) + '" alt="difference blend candidate">' +
      '<span class="cmp-tag left">光学差异高亮 (Difference)</span>' +
      '<span class="cmp-tag right">一致区域呈纯黑 · 差异区域反色</span>' +
      '</div><div class="cmp-strips-row">' + frameStrip + previewStrip + '</div>';
  } else {
    stageHtml = '<div class="pair" id="dualComparePair" style="' + drStyle + '">' +
      '<figure><div class="pair-img-wrap' + (compareFit==='cover'?' fit-cover':'') + (cmpZoom>1?' is-zoomed':'') + '" data-loupe-pane="0"><img src="' + img(frame.path) + '" ' + zoomable(frame.path, frameCap, evidence, candCap) + ' alt="target frame"><div class="pair-loupe" id="loupe0"></div></div><figcaption><span>' + esc(frameCap) + '</span><span class="muted">按住 Shift 放大镜 · 放大后拖动同步平移</span></figcaption>' + frameStrip + '</figure>' +
      '<figure><div class="pair-img-wrap' + (compareFit==='cover'?' fit-cover':'') + (cmpZoom>1?' is-zoomed':'') + '" data-loupe-pane="1"><img src="' + img(evidence) + '" ' + zoomable(evidence, candCap, frame.path, frameCap) + ' alt="selected candidate"><div class="pair-loupe" id="loupe1"></div></div><figcaption><span>' + esc(candCap) + '</span></figcaption>' + previewStrip + '</figure>' +
      '</div>';
  }
  let contactHtml = '';
  if (contactSheetOpen && Array.isArray(current?.candidates) && current.candidates.length) {
    const csCards = current.candidates.slice(0, 8).map((c, idx) => {
      const p0 = (c.previews || []).find(Boolean);
      const isSel = c.scene_id === candidate?.scene_id;
      const sc = c.score != null ? Math.round(Number(c.score) * 100) + '%' : ('#' + (idx + 1));
      return '<button type="button" class="v12-cs-card' + (isSel ? ' active' : '') + '" data-cs-scene="' + esc(c.scene_id) + '" title="悬停或点击即时切至主对比舞台">' +
        (p0 ? '<img src="' + img(p0) + '" loading="lazy" alt="cand">' : '<div style="aspect-ratio:16/9;display:grid;place-items:center;font-size:11px;color:var(--dim)">无预览</div>') +
        '<div class="v12-cs-meta"><span class="v12-cs-title">#' + (idx + 1) + ' ' + esc(c.title || c.scene_id) + '</span><span class="v12-cs-score">' + esc(sc) + '</span></div></button>';
    }).join('');
    contactHtml = '<div class="v12-contact-sheet" id="v12ContactSheet">' + csCards + '</div>';
  }
  return '<div class="compare-head"><h3>' + segPrefix + esc(candidate?.title || '未选候选') + '</h3><div class="compare-head-right">' + modeTabs + nav + '</div></div>' + darkroomBar + stageHtml + contactHtml;
}
function candidateInfoHtml(candidate){
  if(!candidate)return '<p><b>当前所选候选：</b>无</p>';
  const list=current?.candidates||[];
  const index=list.findIndex(item=>item.scene_id===candidate.scene_id);
  return '<p><b>已选 #'+(index>=0?index+1:'-')+' / '+list.length+'：</b>'+esc(candidate.title||'无')+
    '<span class="selection-badge">当前对照候选</span><br><span class="muted">'+esc(candidate.cast_kind||'-')+' · '+esc(candidate.reason||'-')+'</span><br><b>官方：</b><a href="'+esc(candidate.url||'#')+'" target="_blank" rel="noopener">'+esc(candidate.url||'无')+'</a></p>';
}
function spriteEvidenceHtml(candidate){
  const paths=candidate?.sprite?.evidence_paths||[];
  return '<h3>雪碧图匹配证据</h3><div class="grid">'+(paths.map(path=>'<img src="'+img(path)+'" data-role="candidate" data-src="'+esc(path)+'" data-caption="雪碧图格子" class="zoomable" loading="lazy" alt="sprite cell">').join('')||'<p class="muted">该候选没有雪碧图证据（公开镜像/新线索候选常见）。</p>')+'</div>';
}
function normalizeLeadUrl(value){
  try{const url=new URL(String(value));url.hash='';
    for(const key of [...url.searchParams.keys()])if(/^(utm_.+|fbclid|gclid|yclid|ref|referrer)$/i.test(key))url.searchParams.delete(key);
    url.pathname=url.pathname.replace(/\/+$/,'')||'/';return url.href;
  }catch{return String(value||'').trim();}
}
function normalizeLeadTitle(value){
  return String(value||'').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]+/g,' ').trim();
}
function leadExcluded(lead,feedback){
  const fb=feedback||{};
  const urls=new Set((fb.excluded_urls||[]).map(normalizeLeadUrl));
  const titles=new Set(fb.excluded_titles||[]);
  const scenes=new Set((fb.excluded_scene_ids||[]).map(String));
  if(!lead)return false;
  if(lead.url&&urls.has(normalizeLeadUrl(lead.url)))return true;
  if(lead.scene_id&&scenes.has(String(lead.scene_id)))return true;
  const title=normalizeLeadTitle(lead.title);
  if(title&&titles.has(title))return true;
  if(lead.url){
    const slug=normalizeLeadTitle(String(lead.url).split('/').filter(Boolean).pop()?.replace(/-/g,' '));
    if(slug&&titles.has(slug))return true;
  }
  return false;
}
function externalLeadsHtml(){
  const leads=current?.external_leads||[];
  const lookup=current?.official_page_lookup||null;
  if(!leads.length&&!lookup)return '';
  const feedback=current?.search_feedback||{};
  const byTitle=new Map((lookup?.leads||[]).map(lead=>[lead.title,lead]));
  const rows=leads.map(lead=>{
    const thumb=(lead.sources||[]).map(source=>source.thumbnail_path).find(Boolean);
    const found=byTitle.get(lead.title);
    const sourceLinks=(lead.sources||[]).map(source=>source.url).filter(Boolean).slice(0,2)
      .map(url=>'<a href="'+esc(url)+'" target="_blank" rel="noopener">'+esc(url)+'</a>').join('<br>');
    const official=(found?.official_results||[]).filter(result=>!leadExcluded(result,feedback))
      .map(result=>'<a href="'+esc(result.url)+'" target="_blank" rel="noopener">'+
      esc(result.platform_name||result.host)+' · '+esc(result.title||result.url)+'</a>').join('<br>');
    const visual=found?.best?.visual||found?.visual||null;
    const visualText=visual?' · 视觉 '+esc(visual.status)+(visual.signals?
      ' (SIFT '+esc(visual.signals.sift_inliers??'-')+'/'+esc(visual.signals.sift_good??'-')+
      ', edge '+esc(visual.signals.edge??'-')+')':'') : '';
    const status=found?'<div>官方页查询：<b>'+esc(found.status)+'</b>'+
      (found.best?' · '+esc(found.best.platform_name||found.best.host)+' · '+esc(found.best.score):'')+
      visualText+'</div>':'';
    return '<div class="external-lead">'+
      (thumb?'<img src="'+img(thumb)+'" loading="lazy" alt="external lead">':'<div></div>')+
      '<div><b>'+esc(lead.title||'无标题')+'</b>'+
      '<div class="muted">'+esc((lead.performers||[]).join(', ')||'演员未识别')+' · '+esc(lead.source_site||'-')+
      ' · lead '+esc(lead.score??'-')+'</div>'+
      '<div class="lead-links">'+sourceLinks+'</div>'+status+
      (official?'<div class="lead-links"><b>官方结果：</b><br>'+official+'</div>':'')+
      '</div></div>';
  }).join('');
  const header='<h3>外部线索 <span class="muted">（第三方来源；未确认场次）</span></h3>';
  const state=lookup&&!leads.length?'<p class="muted">官方页查询状态：'+esc(lookup.status||'-')+'</p>':'';
  const best=lookup?.best&&!leadExcluded(lookup.best,feedback)?lookup.best:null;
  const bestLine=best?'<p><b>最佳官方页：</b><a href="'+esc(best.url)+'" target="_blank" rel="noopener">'+
    esc(best.platform_name||best.host||best.url)+' · '+esc(best.title||best.url)+'</a> · score '+esc(best.score)+
    (best.watermark_profile?' · 官方 profile（具体帖子未打开）':'')+
    (best.visual_status?' · 视觉 '+esc(best.visual_status):'')+'</p>':'';
  const partial=lookup?.partial?'<p class="muted">本次查询未完整结束；主结果未被覆盖，partial 状态见运行摘要。</p>':'';
  return header+state+bestLine+partial+'<div class="external-leads">'+rows+'</div>';
}
function feedbackHtml(){
  const feedback=current?.search_feedback;
  const counts=feedback?.counts||{};
  const wrong=Number(counts.wrong||0), correct=Number(counts.correct||0);
  if(!wrong&&!correct)return '<div class="feedback muted">尚无候选否决记录。判错后，重跑会自动排除该候选 URL/场次，并把否决词作为搜索方向提示。</div>';
  const urls=(feedback?.excluded_urls||[]).slice(0,3).map(url=>'<div class="mono">'+esc(url)+'</div>').join('');
  const terms=(feedback?.excluded_terms||[]).slice(0,8).map(term=>'<span class="badge review">'+esc(term)+'</span>').join('');
  const providers=(feedback?.wrong_providers||[]).map(provider=>'<span class="badge review">否决 '+esc(provider)+'</span>').join('');
  return '<h3>候选反馈 / 搜索方向</h3><div class="feedback"><b>已否决 '+wrong+' 个候选</b> · 已确认 '+correct+' 个'+
    (providers?'<br>'+providers:'')+
    (urls?'<br><span class="muted">重跑排除：</span>'+urls:'')+
    (terms?'<br><span class="muted">方向提示词：</span>'+terms:'')+
    '<div class="muted" style="margin-top:5px">“重新进行”会从抽帧、匹配、图搜到外部线索重跑当前任务；不会写云盘。</div></div>';
}

function candidateIndexOf(sceneId) {
  return (current?.candidates || []).findIndex(candidate => candidate.scene_id === sceneId);
}
function candidateSourceLabel(candidate) {
  if (!candidate) return '';
  if (candidate.user_ground_truth || candidate.source === 'user_note_ground_truth') return '你的备注真值';
  if (candidate.lead_review_only || candidate.cast_kind === 'public_mirror') return '图搜线索';
  if (candidate.strong_eligible) return '几何+人脸强匹配';
  if (candidate.auto_scene_match) return '视觉匹配';
  if (candidate.review_match) return '视觉匹配（待复核）';
  if (candidate.cast_kind === 'face_index_recall') return '人脸召回';
  return '候选召回';
}
function conflictView() {
  if (current?.conflict?.type) return current.conflict;
  const best = current?.best;
  const tv = current?.vlm;
  if (!best || !tv || !tv.matched_scene_id) return null;
  const candidates = current?.candidates || [];
  const matched = candidates.find(candidate => candidate.scene_id === tv.matched_scene_id) || null;
  const bestVlm = best.vlm || candidates.find(candidate => candidate.scene_id === best.scene_id)?.vlm || null;
  const signals = [];
  if (tv.matched_scene_id !== best.scene_id && tv.verdict === 'EXACT_MATCH') signals.push('vlm_matched_other_candidate');
  if (bestVlm?.verdict === 'REJECTED') signals.push('candidate_vlm_rejected');
  if (!signals.length) return null;
  return {
    type: 'user_ground_truth_vs_vlm',
    user_ground_truth: { scene_id: best.scene_id, title: best.title },
    vlm_matched: { scene_id: tv.matched_scene_id, title: matched?.title || tv.matched_title,
      verdict: tv.verdict, confidence: tv.confidence,
      previews: (matched?.previews || []).length },
    candidate_vlm: { scene_id: best.scene_id, title: best.title,
      verdict: bestVlm?.verdict,
      fatal_contradictions: bestVlm?.fatal_contradictions || [] },
    signals,
  };
}
function conflictBannerHtml() {
  const info = conflictView();
  if (!info) return '';
  const gt = info.user_ground_truth || {};
  const vm = info.vlm_matched || {};
  const cv = info.candidate_vlm || {};
  const gtIndex = candidateIndexOf(gt.scene_id);
  const vlmIndex = candidateIndexOf(vm.scene_id);
  const gtLabel = (gtIndex >= 0 ? '#' + (gtIndex + 1) + ' ' : '') + (gt.title || gt.scene_id || '-');
  const vlmLabel = (vlmIndex >= 0 ? '#' + (vlmIndex + 1) + ' ' : '') + (vm.title || vm.scene_id || '-');
  const signals = Array.isArray(info.signals) ? info.signals : [];
  return '<div class="conflict-banner"><b>结论冲突，需你二次确认</b><ul>' +
    '<li>你的备注锁定：<b>' + esc(gtLabel) + '</b></li>' +
    (vm.scene_id ? '<li>VLM 终审匹配：<b>' + esc(vlmLabel) + '</b>（' + esc(vm.verdict || '-') +
      (vm.confidence != null ? ' · ' + Math.round(Number(vm.confidence) * 100) + '%' : '') +
      (vm.previews != null ? ' · ' + Number(vm.previews) + ' 张预览' : '') + '）</li>' : '') +
    (cv.verdict ? '<li>备注候选的候选级 VLM：<b>' + esc(cv.verdict) + '</b>' +
      (Array.isArray(cv.fatal_contradictions) && cv.fatal_contradictions.length
        ? ' · 致命冲突：' + cv.fatal_contradictions.map(esc).join(' · ') : '') + '</li>' : '') +
    (signals.includes('vlm_preview_insufficient') ? '<li>VLM 匹配候选的预览图不足 2 张，视觉结论强度有限。</li>' : '') +
    '</ul><div class="hint">系统不会自动收口：请先对比 ' +
    (gtIndex >= 0 ? '#' + (gtIndex + 1) : '备注候选') + (vlmIndex >= 0 ? ' 与 #' + (vlmIndex + 1) : '') +
    '，再按 1（确认备注）/ 2（否决）/ 3（存疑）。</div></div>';
}

function decisionCardHtml(isCompilation) {
  if (isCompilation) {
    const segment = segList(current).find(item => String(Number(item.start_seconds)) === focusedSegment);
    const saved = focusedSegment ? current.segmentLabels[focusedSegment] : null;
    const modelCand = segment?.match || null;
    const titleHtml = modelCand?.title
      ? '<span>' + esc(modelCand.title) + '</span>'
      : '<span class="muted">当前分段无候选</span>';

    let statusPill = '<span class="badge">待判定</span>';
    let restoreBtn = '';
    if (saved?.label === 'correct') {
      statusPill = '<span class="badge ok">已确认正解</span>';
    } else if (saved?.label === 'wrong') {
      statusPill = '<span class="badge bad">已否决</span>';
      const restoreScene = saved.scene_id || saved.auto_scene_id || '';
      restoreBtn = '<button class="secondary btn-restore-current" data-task="' + esc(current.task_id) + '" data-start="' + esc(focusedSegment) + '" data-scene="' + esc(restoreScene) + '">' + ico('undo', 13) + '恢复候选</button>';
    } else if (saved?.label === 'unsure') {
      statusPill = '<span class="badge review">存疑</span>';
    }

    const segVdec = modelCand?.vlm?.decision || null;
    const vlmPill = segVdec
      ? '<span class="badge ' + (segVdec.verdict === 'EXACT_MATCH' ? 'ok' : (segVdec.verdict === 'REJECTED' ? 'bad' : 'review')) + '">VLM ' + esc(segVdec.verdict || '-') + (segVdec.confidence != null ? ' ' + Math.round(Number(segVdec.confidence) * 100) + '%' : '') + '</span>'
      : '';
    const vlmReason = segVdec?.reason ? '<div class="decision-note-bar"><b>VLM：</b>' + esc(segVdec.reason) + '</div>' : '';

    return '<div class="decision-card' + (saved?.label === 'correct' ? ' is-confirmed' : '') + '">' +
      '<div class="decision-main">' +
        '<div class="decision-target">' +
          '<div class="decision-target-line"><span class="badge stage">' + esc(focusedSegment || 0) + 's 段</span>' + titleHtml + vlmPill + statusPill + '</div>' +
          '<div class="decision-target-sub"><span>演员 ' + esc((segment?.performers || []).join(', ') || '-') + '</span>' +
            (modelCand?.url ? '<a href="' + esc(modelCand.url) + '" target="_blank" rel="noopener">官方页</a>' : '') + '</div>' +
        '</div>' +
        '<div class="decision-actions">' +
          restoreBtn +
          '<button class="success btn-quick-seg" data-start="' + esc(focusedSegment) + '" data-label="correct">' + ico('check', 14) + '确认 <kbd>1</kbd></button>' +
          '<button class="danger-outline btn-quick-seg" data-start="' + esc(focusedSegment) + '" data-label="wrong">' + ico('x', 14) + '否决 <kbd>2</kbd></button>' +
          '<button class="secondary btn-quick-seg" data-start="' + esc(focusedSegment) + '" data-label="unsure">存疑 <kbd>3</kbd></button>' +
        '</div>' +
      '</div>' +
      vlmReason +
    '</div>';
  }

  const tv = current.vlm || null;
  const sel = selectedCandidate();
  const cands = current.candidates || [];
  const selIdx = cands.findIndex(c => c.scene_id === (sel?.scene_id || selectedScene));
  const conflictBanner = conflictBannerHtml();
  const hasConflict = Boolean(conflictBanner || current.provenance?.watermark_conflict);

  const prov = current?.provenance || null;
  const provCls = prov ? (prov.provenance_class || prov.primary_class || '') : '';
  const provStudio = prov ? (prov.detected_studio || prov.studio || '') : '';
  const searchQuery8791 = sel?.title || current.auto?.title || provStudio || (current.actor_hints || [])[0] || current.task_id;
  const targetSceneId8791 = sel?.scene_id || current.vlm?.matched_scene_id || current.auto?.scene_id || null;
  const url8791 = targetSceneId8791
    ? 'http://127.0.0.1:8791/?scene=' + encodeURIComponent(targetSceneId8791)
    : 'http://127.0.0.1:8791/?scope=all&q=' + encodeURIComponent(searchQuery8791);
  const needComplete8791 = Boolean((provCls === 'in_catalog_matched' || provCls === 'suspected_local_studio' || sel?.scene_id) && !current.cloud_coverage?.complete_in_cloud);
  const deepLink8791 = needComplete8791
    ? '<a class="btn-cand-8791 svc-link" data-svc-port="8791" data-same-tab="1" href="' + url8791 + '">' + ico('film', 13) + (targetSceneId8791 ? '片库详情' : '去片库检索') + '</a>'
    : '';

  const vlmPill = String(tv?.source || '').startsWith('vlm_judge')
    ? '<span class="badge ' + (tv.verdict === 'EXACT_MATCH' ? 'ok' : (tv.verdict === 'NONE_MATCH' ? 'bad' : 'review')) + '">VLM ' + esc(tv.verdict || '-') + (tv.pairwise ? ' · 1v1高精' : '') + (tv.confidence != null ? ' ' + Math.round(Number(tv.confidence) * 100) + '%' : '') + '</span>' +
      (tv.guardrail_triggered ? '<span class="badge review">' + esc(tv.guardrail_triggered) + '</span>' : '')
    : '';
  const targetMismatch = Boolean(tv?.matched_scene_id && sel?.scene_id && tv.matched_scene_id !== sel.scene_id);
  const mismatchPill = targetMismatch ? '<span class="badge review">与 VLM 目标不同</span>' : '';
  const lowConfPill = (sel?.low_confidence || sel?.confidence === 'low') ? '<span class="badge review">低置信</span>' : '';
  const wmPill = prov?.watermark_conflict ? '<span class="badge bad">水印冲突: ' + esc(prov.watermark_text || '-') + '</span>' : '';

  let actionCluster = '';
  if (savedLabel === 'correct') {
    actionCluster = '<span class="badge ok" style="padding:6px 12px;font-size:12.5px">' + ico('check', 14) + '已确认正解</span>' +
      '<button id="wrong" class="danger-outline" title="改判否决 (2)">否决 <kbd>2</kbd></button>' +
      '<button id="unsure" class="secondary" title="改判存疑 (3)">撤销 <kbd>3</kbd></button>';
  } else if (savedLabel === 'wrong') {
    const restoreScene = selectedScene || (current.best?.scene_id) || '';
    actionCluster = '<span class="badge bad" style="padding:6px 12px;font-size:12.5px">已否决</span>' +
      '<button class="success btn-restore-current" data-task="' + esc(current.task_id) + '" data-scene="' + esc(restoreScene) + '">' + ico('undo', 14) + '恢复候选</button>' +
      '<button id="correct" class="secondary">确认 <kbd>1</kbd></button>' +
      '<button id="unsure" class="secondary">存疑 <kbd>3</kbd></button>' + (sel?.scene_id ? '<a class="secondary" style="height:36px;padding:0 12px;border-radius:9px;display:inline-flex;align-items:center;gap:5px;border:1px solid var(--line);background:var(--panel);color:var(--ink);font-size:12.5px;font-weight:550;text-decoration:none" data-svc-port="8791" data-same-tab="1" href="http://127.0.0.1:8791/?scene=' + encodeURIComponent(sel.scene_id) + '" title="跳转到 8791 片库检索该场次并补源/洗版">' + ico('film',13) + '片库补源</a>' : '') + '';
  } else {
    actionCluster = '<button id="correct" class="success" title="确认当前候选为正解 (1)">' + ico('check', 14) + '确认 <kbd>1</kbd></button>' +
      '<button id="wrong" class="danger-outline" title="否决当前候选 (2 / W)">' + ico('x', 14) + '否决 <kbd>2</kbd></button>' +
      '<button id="unsure" class="secondary" title="标记存疑 (3)">存疑 <kbd>3</kbd></button>';
  }

  const vlmReasonHtml = (String(tv?.source || '').startsWith('vlm_judge') && (tv.reason || (Array.isArray(tv.confirmed_anchors) && tv.confirmed_anchors.length)))
    ? '<div class="decision-note-bar">' +
        (Array.isArray(tv.confirmed_anchors) && tv.confirmed_anchors.length ? '<b>锚点：</b>' + tv.confirmed_anchors.map(esc).join(' · ') + (tv.reason ? '<br>' : '') : '') +
        (tv.reason ? esc(tv.reason) : '') +
      '</div>'
    : '';
  const collapseNotes = Boolean(savedLabel === 'correct' && current.cloud_coverage?.complete_in_cloud && (conflictBanner || vlmReasonHtml));
  const detailNotes = collapseNotes
    ? '<details class="guardrail-collapsed"><summary>模型对照注记（已确认且已有正片）</summary>' + conflictBanner + vlmReasonHtml + '</details>'
    : (conflictBanner + vlmReasonHtml);

  const subMeta = [
    sel ? candidateSourceLabel(sel) : '',
    sel?.cast_kind && sel.cast_kind !== '-' ? sel.cast_kind : '',
    prov?.watermark_text ? ('水印 ' + prov.watermark_text) : '',
    cands.length ? ('共 ' + cands.length + ' 个候选') : '无候选',
  ].filter(Boolean).map(esc).join(' · ');

  return '<div class="decision-card' + (hasConflict ? ' has-conflict' : (savedLabel === 'correct' ? ' is-confirmed' : '')) + '">' +
    '<div class="decision-main">' +
      '<div class="decision-target">' +
        '<div class="decision-target-line">' +
          (sel ? '<span class="cand-index">#' + (selIdx >= 0 ? selIdx + 1 : 1) + '</span>' : '') +
          '<span>' + esc(sel?.title || '暂无匹配候选') + '</span>' +
          vlmPill + mismatchPill + lowConfPill + wmPill +
        '</div>' +
        '<div class="decision-target-sub">' +
          '<span>' + subMeta + '</span>' +
          deepLink8791 +
          (sel?.url ? '<a href="' + esc(sel.url) + '" target="_blank" rel="noopener">官方页</a>' : '') +
        '</div>' +
      '</div>' +
      '<div class="decision-actions">' + actionCluster + '</div>' +
    '</div>' +
    detailNotes +
  '</div>';
}

function segmentStripHtml() {
  if (!current.compilation) return '';
  const segments = segList(current);
  const pills = segments.map((seg, idx) => {
    const key = String(Number(seg.start_seconds));
    const saved = current.segmentLabels[key];
    const isAct = key === focusedSegment;
    let statusClass = '';
    let icon = '';
    if (saved?.label === 'correct') { statusClass = 'ok'; icon = ' ✓'; }
    else if (saved?.label === 'wrong') { statusClass = 'bad'; icon = ' ✗'; }
    else if (saved?.label === 'unsure') { statusClass = 'review'; icon = ' ?'; }
    const title = '分段 ' + Number(seg.start_seconds).toFixed(0) + 's–' + fmtTime(seg.end_seconds) + 's（' + (seg.match?.title || '无候选') + '）';
    return '<div class="seg-pill ' + (isAct ? 'active' : '') + ' ' + statusClass + '" data-seg-key="' + key + '" title="' + esc(title) + '" role="button" tabindex="0">' +
      '<b>' + Number(seg.start_seconds).toFixed(0) + 's</b>' + icon +
    '</div>';
  }).join('');
  let okCnt = 0, badCnt = 0, unsureCnt = 0, totalDur = 0;
  const durations = segments.map(seg => {
    const d = Math.max(5, Number(seg.end_seconds || 0) - Number(seg.start_seconds || 0) || 15);
    totalDur += d;
    return d;
  });
  const blocks = segments.map((seg, idx) => {
    const key = String(Number(seg.start_seconds));
    const saved = current.segmentLabels[key];
    const isAct = key === focusedSegment;
    let statusClass = '';
    if (saved?.label === 'correct') { statusClass = 'ok'; okCnt++; }
    else if (saved?.label === 'wrong') { statusClass = 'bad'; badCnt++; }
    else if (saved?.label === 'unsure') { statusClass = 'review'; unsureCnt++; }
    const flexGrow = (durations[idx] / Math.max(1, totalDur) * 100).toFixed(2);
    const tip = '分段 ' + Number(seg.start_seconds).toFixed(0) + 's–' + fmtTime(seg.end_seconds) + 's · ' + (LABEL_TEXT[saved?.label] || '未审') + ' · ' + (seg.match?.title || '无候选');
    return '<button type="button" class="seg-tl-block ' + statusClass + (isAct ? ' active' : '') + '" data-seg-key="' + key + '" style="flex:' + flexGrow + ' 1 0%" title="' + esc(tip) + '" aria-label="' + esc(tip) + '"></button>';
  }).join('');
  const revCnt = okCnt + badCnt + unsureCnt;
  const timelineHtml = '<div class="seg-timeline-wrap" id="segTimelineBar">' +
    '<div class="seg-timeline-head">' +
      '<span>合集分段轴 · 已审 <b>' + revCnt + '/' + segments.length + '</b> 段</span>' +
      '<div class="seg-timeline-legend">' +
        '<span><i class="seg-tl-dot ok"></i>确认 ' + okCnt + '</span>' +
        '<span><i class="seg-tl-dot bad"></i>否决 ' + badCnt + '</span>' +
        '<span><i class="seg-tl-dot unsure"></i>存疑 ' + unsureCnt + '</span>' +
        '<span><i class="seg-tl-dot unrev"></i>未审 ' + (segments.length - revCnt) + '</span>' +
      '</div>' +
    '</div>' +
    '<div class="seg-timeline-track">' + blocks + '</div>' +
  '</div>';
  return timelineHtml + '<div class="seg-strip-wrap">' +
    '<button class="secondary seg-nav-btn" data-seg-nav="-1" title="上一分段 [">◀</button>' +
    '<div class="seg-strip">' + pills + '</div>' +
    '<button class="secondary seg-nav-btn" data-seg-nav="1" title="下一分段 ]">▶</button>' +
  '</div>';
}

function auditDrawerHtml(selected) {
  return '<details class="audit-drawer">' +
    '<summary>底层算法证据与外部线索（雪碧图 / 外部线索 / 反馈）</summary>' +
    '<div style="margin-top:10px">' +
      spriteEvidenceHtml(selected) +
      externalLeadsHtml() +
      feedbackHtml() +
    '</div>' +
  '</details>';
}

function renderDetail(){
  const isCompilation=Boolean(current.compilation);
  const isCurrentRerunning=runState?.status==='running'&&Array.isArray(runState?.target_tasks)&&runState.target_tasks.includes(current.task_id);
  const rerunBadge=isCurrentRerunning?'<span class="badge stage pulse">重跑中…</span>':'';
  const srcFile=current.source_cloud_file||null;
  const playSourceBtn=srcFile?.file_id
    ?'<button id="playSourceBtn" class="secondary" data-file-id="'+esc(srcFile.file_id)+'" title="PotPlayer 核验原片">'+ico('play',13)+'播原片</button>'
    :'';
  const locate8792Item=(srcFile?.name||current.sha1)
    ?'<a class="v8-menu-item svc-link" data-svc-port="8792" data-same-tab="1" href="http://127.0.0.1:8792/?tab=browse&q='+encodeURIComponent(srcFile?.name||current.task_id)+'">'+ico('folder',14)+'在网盘管家定位原文件</a>'
    :'';
  const rerunItem=document.getElementById('runAll')
    ?'<button type="button" id="rerunTask" class="v8-menu-item" '+(runState?.status==='running'?'disabled':'')+'>'+ico('refresh',14)+(isCurrentRerunning?'正在重跑本任务…':'重新进行本任务 (R)')+'</button>'
    :'';
  const ignoreItem='<button type="button" id="ignoreTask" class="v8-menu-item danger'+(current.ignored?'':' hold')+'" title="'+(current.ignored?'恢复到默认队列':'长按 1.5 秒移出待办，不删云盘')+'">'+ico(current.ignored?'undo':'trash',14)+(current.ignored?'恢复此任务':'长按 1.5s 忽略任务')+'</button>';
  const moreMenu='<div class="v8-menu-wrap"><button type="button" id="moreActionsBtn" class="secondary" style="width:32px;padding:0" title="更多操作" aria-label="更多操作">'+ico('more',15)+'</button><div id="moreActionsMenu" class="v8-menu-pop" hidden>'+locate8792Item+rerunItem+(locate8792Item||rerunItem?'<div class="v8-menu-sep"></div>':'')+ignoreItem+'</div></div>';

  const actors=(current.actor_hints||[]);
  const actorText=actors.slice(0,5).join(', ')+(actors.length>5?' 等'+actors.length+'人':'');
  const metaParts=[
    current.frame_count+' 帧',
    actorText?('演员 '+actorText):'',
    (current.ocr_brands||[]).length?('OCR '+(current.ocr_brands||[]).join(', ')):'',
    srcFile?.path?srcFile.path:'',
  ].filter(Boolean);
  const header='<div class="wb-task-head"><div class="wb-task-title-wrap"><div class="wb-task-title-row"><span class="wb-task-id">'+esc(current.task_id)+'</span>'+statusBadges()+rerunBadge+'</div><div class="wb-task-meta">'+metaParts.map(p=>'<span>'+esc(p)+'</span>').join('')+'</div></div><div class="wb-task-actions">'+playSourceBtn+moreMenu+'</div></div>';

  const decisionBanner = '<div id="decisionHost">' + decisionCardHtml(isCompilation) + '</div>';
  const stickyClass = 'compare-sticky-wrap' + (pinCompare ? ' pinned' : '');
  let body = '';
  if(isCompilation){
    const activeSegMatch = currentSegmentEffectiveMatch();
    body = '<div id="segStripHost">' + segmentStripHtml() + '</div>' +
      '<div id="topCompare" class="' + stickyClass + '">' + comparePairHtml(activeSegMatch) + '</div>' +
      '<div id="targetGridHost">' + targetGrid() + '</div>' +
      '<div id="segTableHost">' + segmentTable() + '</div>' +
      '<div id="auditDrawerHost">' + auditDrawerHtml(activeSegMatch) + '</div>';
  } else {
    const selected = selectedCandidate();
    body = '<div id="topCompare" class="' + stickyClass + '">' + comparePairHtml(selected) + '</div>' +
      '<div id="targetGridHost">' + targetGrid() + '</div>' +
      candidateTable() +
      notesBlock(true) +
      auditDrawerHtml(selected);
  }
  const kbdStrip = '<div class="wb-kbd-strip"><span><kbd>1</kbd> 确认</span><span><kbd>2</kbd> 否决</span><span><kbd>3</kbd> 存疑</span><span><kbd>Z</kbd> 撤销</span><span><kbd>M</kbd> 切模式</span><span><kbd>L</kbd> 放大镜</span><span><kbd>B</kbd> 暗部提亮</span><span><kbd>J</kbd><kbd>K</kbd> 切任务</span><span><kbd>←</kbd><kbd>→</kbd> 切帧</span><span><kbd>,</kbd><kbd>.</kbd> 切候选图</span><span><kbd>E</kbd> 全屏</span></div>';
  const detEl = document.getElementById('detail');
  detEl.classList.toggle('compare-pinned', Boolean(pinCompare));
  detEl.innerHTML = header + decisionBanner + body + (isCompilation ? notesBlock(false) : '') + kbdStrip;
  bindDetailEvents(!isCompilation);
  applyFocus();
  if(typeof updateTopbarStatus==='function')updateTopbarStatus();
}

function bindDecisionButtons(withLabels){
  if(!withLabels)return;
  for(const [id,label] of [['correct','correct'],['wrong','wrong'],['unsure','unsure']]){
    const button=document.getElementById(id);
    if(button)button.onclick=()=>postLabel(label);
  }
}

function bindPairNav(){
  const bind=(id,handler)=>{const element=document.getElementById(id);if(element)element.onclick=handler;};
  bind('framePrev',()=>stepFrame(-1));
  bind('frameNext',()=>stepFrame(1));
  bind('previewPrev',()=>stepPreview(-1));
  bind('previewNext',()=>stepPreview(1));
  bind('candPrev',()=>cycleFocus(-1));
  bind('candNext',()=>cycleFocus(1));
  bind('segPrev',()=>cycleFocus(-1));
  bind('segNext',()=>cycleFocus(1));
  bind('openCompareBtn',()=>openCurrentCompare());
  bind('togglePinCompare',()=>{
    pinCompare=!pinCompare;
    try{localStorage.setItem('mike-workbench-pin-compare',pinCompare?'1':'0');}catch{}
    const top=document.getElementById('topCompare');
    if(top)top.classList.toggle('pinned',pinCompare);
    document.getElementById('detail')?.classList.toggle('compare-pinned',pinCompare);
    const btn=document.getElementById('togglePinCompare');
    if(btn){btn.classList.toggle('pin-active',pinCompare);btn.innerHTML=ico('pin',13)+(pinCompare?'已吸顶':'吸顶');}
  });
  document.querySelectorAll('[data-cmp-mode]').forEach(btn=>{
    btn.onclick=()=>{
      const next=btn.dataset.cmpMode||'side';
      if(next===compareMode)return;
      compareMode=next;
      try{localStorage.setItem('mike-workbench-compare-mode',compareMode);}catch{}
      updateSelected(false);
    };
  });
  const splitRange=document.getElementById('splitRange');
  const splitStage=document.getElementById('splitStage');
  if(splitRange&&splitStage){
    splitRange.oninput=()=>{
      splitPos=Number(splitRange.value);
      splitStage.style.setProperty('--split',splitPos+'%');
    };
  }
  const flickerStage=document.getElementById('flickerStage');
  if(flickerStage){
    flickerStage.onclick=()=>{
      flickerCand=!flickerCand;
      const im=document.getElementById('flickerImg');
      const tg=document.getElementById('flickerTag');
      if(im){im.src=flickerCand?im.dataset.candSrc:im.dataset.targetSrc;}
      if(tg&&im){tg.textContent=flickerCand?im.dataset.candTag:im.dataset.targetTag;}
    };
  }
  const onionRange=document.getElementById('onionRange');
  const onionTop=document.getElementById('onionTopLayer');
  const onionVal=document.getElementById('onionVal');
  if(onionRange&&onionTop){
    onionRange.oninput=()=>{
      cmpOnionAlpha=Number(onionRange.value);
      onionTop.style.opacity=(cmpOnionAlpha/100).toFixed(2);
      if(onionVal)onionVal.textContent=cmpOnionAlpha+'%';
    };
  }
  const zenBtn=document.getElementById('zenToggleBtn');
  if(zenBtn)zenBtn.onclick=()=>toggleZenFocus();
  const csBtn=document.getElementById('contactSheetToggleBtn');
  if(csBtn)csBtn.onclick=()=>toggleContactSheet();
  document.querySelectorAll('#v12ContactSheet [data-cs-scene]').forEach(card=>{
    const pick=()=>{
      const sid=card.dataset.csScene;
      if(!sid||sid===selectedScene)return;
      selectedScene=sid;previewIndex=0;updateSelected(false);
    };
    card.onclick=pick;
    card.onmouseenter=pick;
  });
  const fitBtn=document.getElementById('fitToggleBtn');
  if(fitBtn){
    fitBtn.onclick=()=>{
      compareFit=compareFit==='cover'?'contain':'cover';
      updateSelected(false);
    };
  }
  const loupeBtn=document.getElementById('loupeToggleBtn');
  if(loupeBtn){
    loupeBtn.onclick=()=>{
      loupeEnabled=!loupeEnabled;
      loupeBtn.classList.toggle('loupe-active',loupeEnabled);
      if(!loupeEnabled){
        document.getElementById('loupe0')?.classList.remove('visible');
        document.getElementById('loupe1')?.classList.remove('visible');
      }
    };
  }
  const dualPair=document.getElementById('dualComparePair');
  if(dualPair&&typeof dualPair.querySelectorAll==='function'){
    const panes=[...dualPair.querySelectorAll('.pair-img-wrap')];
    const hideLoupes=()=>panes.forEach(p=>p.querySelector('.pair-loupe')?.classList.remove('visible'));
    const renderBox=(im,boxW,boxH)=>{
      const nw=im.naturalWidth||boxW, nh=im.naturalHeight||boxH;
      const isCover=compareFit==='cover';
      const scale=isCover?Math.max(boxW/nw,boxH/nh):Math.min(boxW/nw,boxH/nh);
      const rw=nw*scale, rh=nh*scale;
      return {left:(boxW-rw)/2,top:(boxH-rh)/2,w:rw,h:rh};
    };
    const syncLoupes=(ev,srcPane)=>{
      if(!loupeEnabled&&!ev.shiftKey){hideLoupes();return;}
      const srcImg=srcPane.querySelector('img');
      const rect=srcPane.getBoundingClientRect();
      if(!srcImg||!rect.width||!rect.height)return;
      const sBox=renderBox(srcImg,rect.width,rect.height);
      const relX=ev.clientX-rect.left-sBox.left;
      const relY=ev.clientY-rect.top-sBox.top;
      if(relX<0||relX>sBox.w||relY<0||relY>sBox.h){hideLoupes();return;}
      const nx=Math.max(0,Math.min(1,relX/sBox.w));
      const ny=Math.max(0,Math.min(1,relY/sBox.h));
      const zoomFactor=2.6;
      panes.forEach(p=>{
        const im=p.querySelector('img');
        const lp=p.querySelector('.pair-loupe');
        if(!im||!lp||!im.src)return;
        const pr=p.getBoundingClientRect();
        const box=renderBox(im,pr.width,pr.height);
        const imgX=nx*box.w, imgY=ny*box.h;
        lp.style.left=(box.left+imgX)+'px';
        lp.style.top=(box.top+imgY)+'px';
        lp.style.backgroundImage='url("'+im.src+'")';
        lp.style.backgroundSize=(box.w*zoomFactor)+'px '+(box.h*zoomFactor)+'px';
        lp.style.backgroundPosition=(84-imgX*zoomFactor)+'px '+(84-imgY*zoomFactor)+'px';
        lp.classList.add('visible');
      });
    };
    panes.forEach(p=>{
      p.onmousemove=ev=>{
        if(cmpZoom>1)return;
        syncLoupes(ev,p);
      };
      p.onmouseleave=hideLoupes;
    });
  }
  const applyDrStyles=()=>{
    const stage=document.getElementById('dualComparePair')||document.getElementById('splitStage')||document.getElementById('flickerStage')||document.getElementById('onionStage')||document.getElementById('diffStage');
    if(stage){
      stage.style?.setProperty?.('--cmp-bright',(cmpBright/100).toFixed(2));
      stage.style?.setProperty?.('--cmp-contrast',(cmpContrast/100).toFixed(2));
      stage.style?.setProperty?.('--cmp-zoom',cmpZoom.toFixed(2));
      stage.style?.setProperty?.('--cmp-pan-x',Math.round(cmpPanX)+'px');
      stage.style?.setProperty?.('--cmp-pan-y',Math.round(cmpPanY)+'px');
      stage.classList?.toggle?.('is-zoomed',cmpZoom>1);
      if(typeof stage.querySelectorAll==='function')stage.querySelectorAll('.pair-img-wrap').forEach(w=>w.classList.toggle('is-zoomed',cmpZoom>1));
    }
    const bv=document.getElementById('cmpBrightVal');if(bv)bv.textContent=cmpBright+'%';
    const cv=document.getElementById('cmpContrastVal');if(cv)cv.textContent=cmpContrast+'%';
    const zv=document.getElementById('cmpZoomVal');if(zv)zv.textContent=Math.round(cmpZoom*100)+'%';
    const br=document.getElementById('cmpBrightRange');if(br)br.value=String(cmpBright);
    const cr=document.getElementById('cmpContrastRange');if(cr)cr.value=String(cmpContrast);
    const boost=document.getElementById('cmpBoostBtn');if(boost)boost.classList.toggle('active',cmpBright>115);
  };
  const brEl=document.getElementById('cmpBrightRange');
  if(brEl)brEl.oninput=()=>{cmpBright=Number(brEl.value)||100;saveDarkroomPrefs();applyDrStyles();};
  const crEl=document.getElementById('cmpContrastRange');
  if(crEl)crEl.oninput=()=>{cmpContrast=Number(crEl.value)||100;saveDarkroomPrefs();applyDrStyles();};
  bind('cmpBoostBtn',()=>{
    if(cmpBright>115){cmpBright=100;cmpContrast=100;}
    else{cmpBright=145;cmpContrast=115;}
    saveDarkroomPrefs();applyDrStyles();
  });
  bind('cmpZoomInBtn',()=>{cmpZoom=Math.min(3,Math.round((cmpZoom+0.4)*10)/10);applyDrStyles();});
  bind('cmpZoomOutBtn',()=>{cmpZoom=Math.max(1,Math.round((cmpZoom-0.4)*10)/10);if(cmpZoom<=1){cmpPanX=0;cmpPanY=0;}applyDrStyles();});
  bind('cmpResetDrBtn',()=>{cmpBright=100;cmpContrast=100;cmpZoom=1;cmpPanX=0;cmpPanY=0;saveDarkroomPrefs();applyDrStyles();});

  // Synchronized drag-to-pan when zoomed > 1x (in split mode, pan works directly except on the narrow center knob; or hold Shift/middle-button)
  const onionStage=document.getElementById('onionStage');
  const diffStage=document.getElementById('diffStage');
  const panTargets=(dualPair&&typeof dualPair.querySelectorAll==='function')?[...dualPair.querySelectorAll('.pair-img-wrap')]:[splitStage,flickerStage,onionStage,diffStage].filter(Boolean);
  panTargets.forEach(el=>{
    el.onmousedown=ev=>{
      if(cmpZoom<=1)return;
      if(ev.target.id==='onionRange')return;
      if(ev.target.tagName==='INPUT'){
        const rect=el.getBoundingClientRect();
        const knobX=rect.left+(splitPos/100)*rect.width;
        if(Math.abs(ev.clientX-knobX)<22&&ev.button===0)return;
      }else if(ev.button!==0&&ev.button!==1){return;}
      ev.preventDefault();
      const startX=ev.clientX,startY=ev.clientY,origX=cmpPanX,origY=cmpPanY;
      el.classList.add('is-panning');
      const onMove=mv=>{
        const maxPan=180*(cmpZoom-1);
        cmpPanX=Math.max(-maxPan,Math.min(maxPan,origX+(mv.clientX-startX)));
        cmpPanY=Math.max(-maxPan,Math.min(maxPan,origY+(mv.clientY-startY)));
        applyDrStyles();
      };
      const onUp=()=>{
        el.classList.remove('is-panning');
        window.removeEventListener('mousemove',onMove);
        window.removeEventListener('mouseup',onUp);
      };
      window.addEventListener('mousemove',onMove);
      window.addEventListener('mouseup',onUp);
    };
  });

  // Detect aspect ratio mismatch between target frame and candidate preview
  const ratioBadge=document.getElementById('cmpRatioBadge');
  const stageEl=dualPair||splitStage||flickerStage||onionStage||diffStage;
  if(ratioBadge&&stageEl&&typeof stageEl.querySelectorAll==='function'){
    const imgs=[...stageEl.querySelectorAll('img')].slice(0,2);
    const checkRatio=()=>{
      if(imgs.length<2)return;
      const [a,b]=imgs;
      if(!a.naturalWidth||!a.naturalHeight||!b.naturalWidth||!b.naturalHeight)return;
      const ra=a.naturalWidth/a.naturalHeight, rb=b.naturalWidth/b.naturalHeight;
      if(Math.abs(ra-rb)/Math.max(ra,rb)>0.14){
        ratioBadge.textContent='比例差异 '+ra.toFixed(2)+' vs '+rb.toFixed(2)+'（建议切填满）';
        ratioBadge.hidden=false;
      }else{ratioBadge.hidden=true;}
    };
    imgs.forEach(im=>{if(im.complete)checkRatio();else im.addEventListener('load',checkRatio,{once:true});});
  }
}
function focusBigCompare(smooth=true){
  if(lbCompare)return;
  const top=document.getElementById('topCompare');
  if(!top||typeof top.getBoundingClientRect!=='function'||typeof top.scrollIntoView!=='function')return;
  const viewportHeight=typeof window!=='undefined'&&window.innerHeight?window.innerHeight:800;
  const rect=top.getBoundingClientRect();
  if(rect.top>=0&&rect.top<viewportHeight*0.45)return;
  top.scrollIntoView({block:'start',behavior:smooth?'smooth':'auto'});
}
function stepFrame(step){
  const isComp = Boolean(current?.compilation);
  let frames = current?.frames || [];
  if (isComp) {
    const segment = segList(current).find(item => String(Number(item.start_seconds)) === focusedSegment);
    if (segment && segment.frames && segment.frames.length) frames = segment.frames;
  }
  if (!frames.length) return;
  frameIndex = (frameIndex + step + frames.length) % frames.length;
  updateSelected(false);
  focusBigCompare(true);
}
function stepPreview(step){
  const candidate = current?.compilation ? currentSegmentEffectiveMatch() : selectedCandidate();
  const list = previewList(candidate);
  if (!list.length) return;
  previewIndex = (previewIndex + step + list.length) % list.length;
  updateSelected(false);
  focusBigCompare(true);
}
function updateSelected(announce=false){
  const candidate = current?.compilation ? currentSegmentEffectiveMatch() : selectedCandidate();
  clampFramePreview(candidate);
  const top = document.getElementById('topCompare'); if (top) top.innerHTML = comparePairHtml(candidate);
  const info = document.getElementById('candidateInfo'); if (info) info.innerHTML = candidateInfoHtml(candidate);
  const sprite = document.getElementById('spriteEvidence'); if (sprite) sprite.innerHTML = spriteEvidenceHtml(candidate);
  const title = document.getElementById('selectedTitle'); if (title) title.textContent = candidate?.title || '无';
  const list = previewList(candidate);
  const activePreview = Math.max(0, Math.min(previewIndex, list.length - 1));
  const grid = document.getElementById('selectedPreviews');
  if (grid) grid.innerHTML = list.map((path, index) => '<img src="' + img(path) + '" data-role="preview-set" data-index="' + index + '" data-src="' + esc(path) + '" class="zoomable' + (index === activePreview ? ' active' : '') + '" loading="lazy" alt="selected candidate">').join('');
  for (const radio of document.querySelectorAll('input[name=cand]')) radio.checked = radio.value === selectedScene;
  for (const row of document.querySelectorAll('tr[data-cand-row]')) row.classList.toggle('selected', row.dataset.candRow === selectedScene);
  for (const card of document.querySelectorAll('[data-cand-card]')) {
    const isAct = card.dataset.candCard === selectedScene;
    card.classList.toggle('selected', isAct);
  }
  for (const imgEl of document.querySelectorAll('[data-role=cand-gallery-img]')) {
    const isThisCard = imgEl.dataset.scene === selectedScene;
    const isThisIdx = Number(imgEl.dataset.pindex) === activePreview;
    imgEl.classList.toggle('active', isThisCard && isThisIdx);
  }
  for (const image of document.querySelectorAll('[data-role=target-set]')) image.classList.toggle('active', Number(image.dataset.index) === frameIndex);
  for (const image of document.querySelectorAll('[data-role=preview-set]')) image.classList.toggle('active', Number(image.dataset.index) === activePreview);
  const decision=document.getElementById('decisionHost');
  if(decision){decision.innerHTML=decisionCardHtml(Boolean(current?.compilation));bindDecisionButtons(!current?.compilation);}
  bindPairNav();
  document.querySelectorAll('.seg-pill[role="button"]').forEach(el=>{
    if(el.dataset.v11Kbd)return;
    el.dataset.v11Kbd='1';
    el.addEventListener('keydown',ev=>{
      if(ev.key==='Enter'||ev.key===' '){ev.preventDefault();if(el.dataset.segKey)focusSegment(el.dataset.segKey);}
    });
  });
  if (announce && candidate) showToast('已选择：' + (candidate.title || ''));
  if (announce) focusBigCompare(true);
}

function applyFocus(){
  for(const row of document.querySelectorAll('tr[data-segment]'))row.classList.toggle('focused',row.dataset.segment===focusedSegment);
}
function refreshCompilationViews(){
  if(!current?.compilation)return;
  const activeSegMatch=currentSegmentEffectiveMatch();
  const strip=document.getElementById('segStripHost');if(strip)strip.innerHTML=segmentStripHtml();
  const decision=document.getElementById('decisionHost');if(decision)decision.innerHTML=decisionCardHtml(true);
  const top=document.getElementById('topCompare');if(top)top.innerHTML=comparePairHtml(activeSegMatch);
  const grid=document.getElementById('targetGridHost');if(grid)grid.innerHTML=targetGrid();
  const table=document.getElementById('segTableHost');if(table)table.innerHTML=segmentTable();
  const audit=document.getElementById('auditDrawerHost');if(audit)audit.innerHTML=auditDrawerHtml(activeSegMatch);
  bindPairNav();
  bindSegmentTableEvents();
}
function focusSegment(start){
  focusedSegment=String(Number(start));
  frameIndex=0;
  previewIndex=0;
  if(current?.compilation)refreshCompilationViews();
  else renderDetail();
  focusBigCompare(true);
}

function openLightbox(images,title){
  lbCompare=null;
  const chips=document.getElementById('lbChips');if(chips)chips.innerHTML='';
  lbImages=(images||[]).filter(image=>image&&image.src);
  if(!lbImages.length)return;
  lbTitle=title||current?.task_id||'对比大图';
  zoom=1;
  renderLightbox();
  const box=document.getElementById('lightbox');box.hidden=false;
  document.body.classList.add('lb-open');
}
function renderLightbox(){
  if(lbCompare){renderCompareLightbox();return;}
  const body=document.getElementById('lbBody');
  body.className='lb-body'+(lbImages.length===1?' single':'');
  body.innerHTML=lbImages.map(image=>'<figure class="lb-figure"><div class="lb-panel"><img src="'+img(image.src)+'" alt=""></div><figcaption>'+esc(image.caption||'')+'</figcaption></figure>').join('');
  document.getElementById('lbCaption').textContent=lbTitle;
  applyZoom();
}
function lbCompareState(){
  if(!current)return null;
  if(current.compilation){
    const segments=segList(current);
    const segment=segments.find(item=>String(Number(item.start_seconds))===focusedSegment)||segments[0];
    if(!segment)return null;
    const frames=(segment.frames&&segment.frames.length)?segment.frames:(current.frames||[]);
    const candidate=currentSegmentEffectiveMatch(segment);
    const basePreviews=previewList(candidate);
    const previews=basePreviews.length?basePreviews:(candidate?.sprite?.evidence_paths||[]);
    return {mode:'segment',segments,segment,segmentIndex:segments.indexOf(segment),frames,candidate,previews,
      fi:frames.length?Math.max(0,Math.min(frameIndex,frames.length-1)):0,
      pi:previews.length?Math.max(0,Math.min(previewIndex,previews.length-1)):0};
  }
  const frames=current.frames||[];
  const candidates=current.candidates||[];
  const candidate=selectedCandidate();
  const basePreviews=previewList(candidate);
  const previews=basePreviews.length?basePreviews:(candidate?.sprite?.evidence_paths||[]);
  return {mode:'task',candidates,candidate,frames,previews,
    fi:frames.length?Math.max(0,Math.min(frameIndex,frames.length-1)):0,
    pi:previews.length?Math.max(0,Math.min(previewIndex,previews.length-1)):0};
}
function lbStripHtml(paths,active,key){
  if(!paths.length)return '';
  return '<div class="lb-strip">'+paths.map((path,index)=>'<img src="'+img(path)+'" data-'+key+'="'+index+'" class="'+(index===active?'active':'')+'" loading="lazy" alt="thumb">').join('')+'</div>';
}
function renderCompareLightbox(){
  const state=lbCompareState();
  if(!state){closeLightbox();return;}
  const body=document.getElementById('lbBody');
  body.className='lb-body compare';
  const framePath=state.frames[state.fi]||null;
  const previewPath=state.previews[state.pi]||null;
  const candTitle=state.candidate?.title||'无候选';
  const segText=state.mode==='segment'?' · '+fmtTime(state.segment.start_seconds)+'s 分段':'';
  const leftFig=framePath
    ? '<figure class="lb-figure"><div class="lb-panel"><img src="'+img(framePath)+'" alt="target frame"></div><figcaption>目标帧 '+(state.fi+1)+'/'+state.frames.length+segText+'</figcaption>'+lbStripHtml(state.frames,state.fi,'lb-frame')+'</figure>'
    : '<figure class="lb-figure"><div class="lb-panel lb-empty">当前任务无目标帧</div></figure>';
  const rightFig=previewPath
    ? '<figure class="lb-figure"><div class="lb-panel"><img src="'+img(previewPath)+'" alt="candidate preview"></div><figcaption>候选图 '+(state.pi+1)+'/'+state.previews.length+'：'+esc(candTitle)+'</figcaption>'+lbStripHtml(state.previews,state.pi,'lb-preview')+'</figure>'
    : '<figure class="lb-figure"><div class="lb-panel lb-empty">'+esc(candTitle)+' 暂无预览图</div></figure>';
  body.innerHTML=leftFig+rightFig;
  const caption=document.getElementById('lbCaption');
  const chips=document.getElementById('lbChips');
  if(state.mode==='segment'){
    caption.textContent=current.task_id+' · 分段 '+(state.segmentIndex+1)+'/'+state.segments.length+' · '+fmtTime(state.segment.start_seconds)+'s · '+candTitle;
    if(chips)chips.innerHTML=state.segments.map((segment,index)=>{
      const key=String(Number(segment.start_seconds));
      const saved=current.segmentLabels?.[key];
      const status=saved?.label==='correct'?'ok':saved?.label==='wrong'?'bad':saved?.label==='unsure'?'review':'';
      const icon=saved?.label==='correct'?' ✓':saved?.label==='wrong'?' ✗':saved?.label==='unsure'?' ?':'';
      return '<button class="lb-chip '+(status?status+' ':'')+(index===state.segmentIndex?'active':'')+'" data-lb-seg="'+index+'" title="'+esc(fmtTime(segment.start_seconds)+'s–'+fmtTime(segment.end_seconds)+'s（'+(segment.match?.title||'无候选')+'）')+'">分段 '+(index+1)+icon+'</button>';
    }).join('');
  }else{
    const candIndex=state.candidates.findIndex(item=>item.scene_id===state.candidate?.scene_id);
    caption.textContent=current.task_id+' · 候选 '+(candIndex>=0?candIndex+1:'-')+'/'+state.candidates.length+'：'+candTitle;
    if(chips)chips.innerHTML=state.candidates.map((item,index)=>'<button class="lb-chip'+(item.scene_id===state.candidate?.scene_id?' active':'')+'" data-lb-cand="'+index+'" title="'+esc(item.title||'')+'">#'+(index+1)+'</button>').join('');
  }
  applyZoom();
}
function openCompareViewer(){
  if(!current)return;
  lbCompare={mode:current.compilation?'segment':'task'};
  zoom=1;
  renderCompareLightbox();
  const box=document.getElementById('lightbox');box.hidden=false;
  document.body.classList.add('lb-open');
}
function lbStepFrame(step){
  const state=lbCompareState();if(!state||!state.frames.length)return;
  frameIndex=(state.fi+step+state.frames.length)%state.frames.length;
  renderCompareLightbox();
}
function lbStepPreview(step){
  const state=lbCompareState();if(!state||!state.previews.length)return;
  previewIndex=(state.pi+step+state.previews.length)%state.previews.length;
  renderCompareLightbox();
}
function lbStepCandidate(step){
  if(!current)return;
  if(current.compilation){
    const segments=segList(current);if(!segments.length)return;
    let index=segments.findIndex(item=>String(Number(item.start_seconds))===focusedSegment);
    if(index<0)index=0;
    const next=segments[(index+step+segments.length)%segments.length];
    focusedSegment=String(Number(next.start_seconds));
    frameIndex=0;previewIndex=0;
    renderCompareLightbox();
    return;
  }
  const candidates=current.candidates||[];if(!candidates.length)return;
  let index=candidates.findIndex(item=>item.scene_id===selectedScene);
  if(index<0)index=0;
  const next=candidates[(index+step+candidates.length)%candidates.length];
  selectedScene=next.scene_id;previewIndex=0;
  renderCompareLightbox();
}
function lbSelectCandidate(index){
  const candidate=(current?.candidates||[])[index];if(!candidate)return;
  selectedScene=candidate.scene_id;previewIndex=0;
  renderCompareLightbox();
}
function lbSelectSegment(index){
  const segment=segList(current)[index];if(!segment)return;
  focusedSegment=String(Number(segment.start_seconds));frameIndex=0;previewIndex=0;
  renderCompareLightbox();
}
function applyZoom(){
  const label=document.getElementById('lbZoomLabel');if(label)label.textContent=Math.round(zoom*100)+'%';
  for(const image of document.querySelectorAll('#lbBody .lb-panel img'))image.style.width=(zoom*100)+'%';
}
function zoomBy(factor){zoom=Math.min(4,Math.max(1,zoom*factor));applyZoom();}
function closeLightbox(){
  const wasCompare=Boolean(lbCompare);
  lbCompare=null;
  const box=document.getElementById('lightbox');if(box)box.hidden=true;
  document.body.classList.remove('lb-open');
  const chips=document.getElementById('lbChips');if(chips)chips.innerHTML='';
  const body=document.getElementById('lbBody');if(body)body.className='lb-body';
  zoom=1;
  if(wasCompare&&current){
    if(current.compilation)refreshCompilationViews();
    else updateSelected(false);
  }
}
function openHelp(){document.getElementById('help').hidden=false;}
function closeHelp(){document.getElementById('help').hidden=true;}

function handleDetailClick(event){
  const target=event.target.closest('img.zoomable');if(!target)return;
  if(target.dataset.role==='target-set'){frameIndex=Number(target.dataset.index)||0;updateSelected(false);focusBigCompare(true);return;}
  if(target.dataset.role==='preview-set'){previewIndex=Number(target.dataset.index)||0;updateSelected(false);focusBigCompare(true);return;}
  const src=target.dataset.src;if(!src)return;
  const caption=target.dataset.caption||'';
  if(target.dataset.compareSrc){
    const row=target.closest('tr[data-segment]');
    if(row&&current?.compilation&&row.dataset.segment!==focusedSegment)focusSegment(row.dataset.segment);
    openCompareViewer();
    return;
  }
  if(target.dataset.role==='candidate'){
    const frame=current?.frames?.[0];
    if(frame)openLightbox([{src:frame,caption:'目标帧'},{src,caption}],current?.task_id);
    else openLightbox([{src,caption}],current?.task_id);
    return;
  }
  if(target.dataset.role==='target'){
    let candidatePath=null,candidateCaption='候选';
    if(current?.compilation){
      const segment=segList(current).find(item=>String(Number(item.start_seconds))===focusedSegment);
      candidatePath=segment?.match?.previews?.[0]||null;
      candidateCaption='候选：'+(segment?.match?.title||'');
    }else{
      const candidate=(current?.candidates||[]).find(item=>item.scene_id===selectedScene)||current?.best;
      candidatePath=candidate?.previews?.[0]||null;
      candidateCaption='候选：'+(candidate?.title||'');
    }
    if(candidatePath)openLightbox([{src,caption},{src:candidatePath,caption:candidateCaption}],current?.task_id);
    else openLightbox([{src,caption}],current?.task_id);
  }
}

function bindDetailEvents(withLabels){
  const notes=document.getElementById('notes');
  if(notes)notes.oninput=()=>{dirty=true;document.getElementById('saveStatus').textContent='未保存';};
  for(const chip of document.querySelectorAll('.note-chip[data-note-insert]')){
    chip.onclick=()=>{
      if(!notes)return;
      const snippet=chip.dataset.noteInsert||'';
      const cur=notes.value.trim();
      notes.value=cur?(cur+'；'+snippet):snippet;
      dirty=true;
      const st=document.getElementById('saveStatus');if(st)st.textContent='未保存';
      notes.focus();
    };
  }
  const save=document.getElementById('saveNotes');
  if(save)save.onclick=()=>postLabel('notes');
  const rerun=document.getElementById('rerunTask');
  if(rerun)rerun.onclick=()=>rerunTask();
  const playSource=document.getElementById('playSourceBtn');
  if(playSource)playSource.onclick=async()=>{
    playSource.disabled=true;
    try{
      const resp=await fetch('/api/play-source',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({task_id:current.task_id,file_id:playSource.dataset.fileId||''})});
      const res=await resp.json().catch(()=>({}));
      if(resp.ok&&res.ok)showToast('已调用 PotPlayer 打开云盘原片核验','ok');
      else if((res?.auth_required||/UNAUTHENTICATED|TOKEN_EXPIRED/i.test(String(res?.error||'')))&&window.PikPakUI?.promptPikPakAuth)window.PikPakUI.promptPikPakAuth({actionLabel:'PotPlayer 核验原片',onAuthed:()=>playSource.click()});
      else showToast('PotPlayer 启动失败：'+(res?.error||('HTTP '+resp.status)),'bad');
    }catch(err){showToast('PotPlayer 请求异常：'+(err?.message||err),'bad');}
    finally{playSource.disabled=false;}
  };
  const moreBtn=document.getElementById('moreActionsBtn');
  const moreMenu=document.getElementById('moreActionsMenu');
  if(moreBtn&&moreMenu){
    moreBtn.onclick=ev=>{ev.stopPropagation();moreMenu.hidden=!moreMenu.hidden;};
  }
  const ignore=document.getElementById('ignoreTask');
  if(ignore){
    if(current?.ignored){
      ignore.onclick=()=>setIgnored(false);
    }else{
      let holdTimer=null;
      const cancel=()=>{if(holdTimer){clearTimeout(holdTimer);holdTimer=null;}ignore.classList.remove('holding');};
      ignore.onclick=()=>showToast('忽略需要长按 1.5 秒（防止误触）');
      ignore.addEventListener('pointerdown',()=>{
        if(holdTimer)return;
        ignore.classList.add('holding');
        holdTimer=setTimeout(()=>{holdTimer=null;ignore.classList.remove('holding');setIgnored(true);},1500);
      });
      ignore.addEventListener('pointerup',cancel);
      ignore.addEventListener('pointerleave',cancel);
      ignore.addEventListener('pointercancel',cancel);
    }
  }
  bindDecisionButtons(withLabels);
  bindPairNav();
  for(const input of document.querySelectorAll('input[name=cand]')){
    input.onchange=()=>{selectedScene=input.value;updateSelected(true);};
  }
  for(const row of document.querySelectorAll('tr[data-cand-row]')){
    row.onclick=event=>{
      if(event.target.closest('input,a,details,summary'))return;
      selectedScene=row.dataset.candRow;updateSelected(true);
    };
  }
  for(const card of document.querySelectorAll('[data-cand-card]')){
    card.onclick=event=>{
      if(event.target.closest('button,a,img'))return;
      selectedScene=card.dataset.candCard;updateSelected(true);
    };
  }
  for(const btn of document.querySelectorAll('.btn-select-cand')){
    btn.onclick=event=>{
      event.stopPropagation();
      selectedScene=btn.dataset.scene;updateSelected(true);
    };
  }
  for(const btn of document.querySelectorAll('.btn-card-action')){
    btn.onclick=event=>{
      event.stopPropagation();
      selectedScene=btn.dataset.scene;
      const action=btn.dataset.action;
      updateSelected(false);
      postLabel(action);
    };
  }
  for(const imgEl of document.querySelectorAll('[data-role=cand-gallery-img]')){
    imgEl.onclick=event=>{
      event.stopPropagation();
      selectedScene=imgEl.dataset.scene;
      previewIndex=Number(imgEl.dataset.pindex);
      updateSelected(true);
    };
  }
  bindSegmentTableEvents();
}

function bindSegmentTableEvents(){
  for(const button of document.querySelectorAll('button[data-seg-compare]')){
    button.onclick=()=>{
      const start=button.dataset.segCompare;
      if(current?.compilation&&start!==focusedSegment)focusSegment(start);
      openCompareViewer();
    };
  }
  for(const input of document.querySelectorAll('.seg-notes')){
    input.oninput=()=>{segmentDrafts[input.dataset.start]=input.value;};
  }
  for(const button of document.querySelectorAll('button[data-seg-label]')){
    button.onclick=()=>saveSegment(button.dataset.start,button.dataset.segLabel);
  }
  for(const row of document.querySelectorAll('tr[data-segment]')){
    row.onclick=event=>{
      if(event.target.closest('button,input,textarea,select,a'))return;
      focusSegment(row.dataset.segment);
    };
  }
}

async function saveSegment(start,label){
  const input=document.querySelector('.seg-notes[data-start="'+start+'"]');
  const overall=document.getElementById('notes');
  if(overall&&overall.value!==(current.savedNotes||'')){current.savedNotes=overall.value;dirty=true;}
  const response=await fetch('/api/segment-label',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({task_id:current.task_id,start_seconds:Number(start),label,notes:input?.value??segmentDrafts[String(Number(start))]??''})});
  const result=await response.json();
  if(!result.ok){showToast('保存失败：'+(result.error||'unknown'));return;}
  const key=String(Number(start));
  delete segmentDrafts[key];
  current.segmentLabels[key]={label:result.label,notes:result.notes,pending_label:Boolean(result.pending_label)};
  if(result.pending_label)delete current.userSegments[key];
  else current.userSegments[key]=result.label;
  if(result.results_updated)await syncResults();
  const segments=segList(current);
  const index=segments.findIndex(segment=>String(Number(segment.start_seconds))===key);
  const next=segments[index+1]||null;
  if(next){focusedSegment=String(Number(next.start_seconds));frameIndex=0;previewIndex=0;}
  renderList();
  refreshCompilationViews();
  focusBigCompare(true);
  showToast('已保存：'+Number(start)+'s '+(LABEL_TEXT[label]||label));
}

async function saveSegmentDrafts(){
  if(!current?.compilation)return true;
  for(const [start,notes] of Object.entries(segmentDrafts)){
    const response=await fetch('/api/segment-label',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({task_id:current.task_id,start_seconds:Number(start),label:'notes',notes})});
    const result=await response.json();
    if(!result.ok){showToast('分段备注保存失败：'+(result.error||'unknown'));return false;}
    const key=String(Number(start));
    current.segmentLabels[key]={label:result.label,notes:result.notes,pending_label:Boolean(result.pending_label)};
    if(result.pending_label)delete current.userSegments[key];
    else current.userSegments[key]=result.label;
    delete segmentDrafts[key];
  }
  return true;
}

function cycleFocus(step){
  if(current?.compilation){
    const segments=segList(current);if(!segments.length)return;
    let index=segments.findIndex(segment=>String(Number(segment.start_seconds))===focusedSegment);
    index=(index+step+segments.length)%segments.length;
    focusSegment(segments[index].start_seconds);
  }else{
    const candidates=current?.candidates||[];if(!candidates.length)return;
    let index=candidates.findIndex(candidate=>candidate.scene_id===selectedScene);
    index=(index+step+candidates.length)%candidates.length;
    selectedScene=candidates[index].scene_id;
    updateSelected(true);
  }
}
function openCurrentCompare(){
  if(!current)return;
  openCompareViewer();
}
function applyScore(key){
  if(!current)return;
  if(current.compilation){
    const map={1:'correct',2:'wrong',3:'unsure'};
    const label=map[key];if(!label)return;
    const segments=segList(current);
    const segment=segments.find(item=>String(Number(item.start_seconds))===focusedSegment)||segments[0];
    if(segment)saveSegment(segment.start_seconds,label);
    return;
  }
  postLabel({1:'correct',2:'wrong',3:'unsure'}[key]);
}

function handleKey(event){
  const cmdkEl=document.getElementById('v8CmdkHost');
  const v7ModalEl=document.getElementById('v7ModalHost');
  if((cmdkEl&&!cmdkEl.hidden)||(v7ModalEl&&!v7ModalEl.hidden))return;
  const tag=event.target?.tagName;
  const typing=tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT'||event.target?.isContentEditable;
  if(event.key==='Escape'){
    const m=document.getElementById('moreActionsMenu');
    if(m&&!m.hidden){m.hidden=true;return;}
    if(!document.getElementById('lightbox').hidden){closeLightbox();return;}
    if(!document.getElementById('help').hidden){closeHelp();return;}
    if(batchWallMode){batchWallMode=false;syncBatchWallBtn();if(current)renderDetail();return;}
    if(zenFocusMode){toggleZenFocus(false);return;}
    return;
  }
  if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){
    event.preventDefault();if(current)postLabel('notes');return;
  }
  // Never turn browser shortcuts (Ctrl+C/V/R/W/P/J/K/U...) into labels or
  // task navigation. Ctrl+S is the only intentional combination above.
  if(event.ctrlKey||event.metaKey||event.altKey)return;
  if(typing)return;
  if(!document.getElementById('lightbox').hidden){
    if(lbCompare){
      const lbKey=event.key.toLowerCase();
      if(lbKey==='+'||lbKey==='='){event.preventDefault();zoomBy(1.25);}
      else if(lbKey==='-'){event.preventDefault();zoomBy(0.8);}
      else if(lbKey==='0'){event.preventDefault();zoom=1;applyZoom();}
      else if(lbKey==='arrowleft'){event.preventDefault();lbStepFrame(-1);}
      else if(lbKey==='arrowright'){event.preventDefault();lbStepFrame(1);}
      else if(lbKey===','){event.preventDefault();lbStepPreview(-1);}
      else if(lbKey==='.'){event.preventDefault();lbStepPreview(1);}
      else if(lbKey==='['){event.preventDefault();lbStepCandidate(-1);}
      else if(lbKey===']'){event.preventDefault();lbStepCandidate(1);}
      return;
    }
    if(event.key==='+'||event.key==='='){event.preventDefault();zoomBy(1.25);}
    else if(event.key==='-'){event.preventDefault();zoomBy(0.8);}
    else if(event.key==='0'){event.preventDefault();zoom=1;applyZoom();}
    return;
  }
  if(!document.getElementById('help').hidden){if(event.key==='?'){closeHelp();event.preventDefault();}return;}
  const key=event.key.toLowerCase();
  if(batchWallMode){
    if(key==='?'){openHelp();event.preventDefault();return;}
    if(key==='z'){if(lastLabelAction){event.preventDefault();undoLastLabel();}return;}
    if(key==='arrowleft'){event.preventDefault();moveBwFocus2D('left');return;}
    if(key==='arrowright'){event.preventDefault();moveBwFocus2D('right');return;}
    if(key==='arrowup'){event.preventDefault();moveBwFocus2D('up');return;}
    if(key==='arrowdown'){event.preventDefault();moveBwFocus2D('down');return;}
    if(event.code==='Space'){
      const cards=[...document.querySelectorAll('#detail .bw-card')];
      const chk=cards[bwFocusIdx]?.querySelector('.bw-chk');
      if(chk){event.preventDefault();chk.checked=!chk.checked;chk.dispatchEvent(new Event('change'));}
      return;
    }
    if(key==='x'){
      const cards=[...document.querySelectorAll('#detail .bw-card')];
      const rej=cards[bwFocusIdx]?.querySelector('.bw-reject-btn');
      if(rej){event.preventDefault();rej.click();}
      return;
    }
    if(event.key==='Enter'){
      event.preventDefault();
      if(event.shiftKey){document.getElementById('bwApproveBtn')?.click();}
      else{
        const cards=[...document.querySelectorAll('#detail .bw-card')];
        cards[bwFocusIdx]?.querySelector('.bw-inspect-btn')?.click();
      }
      return;
    }
    if(event.key==='/'){const sb=document.getElementById('search');if(sb){event.preventDefault();sb.focus();}return;}
    return;
  }
  if(key==='?'){openHelp();event.preventDefault();return;}
  if(key==='j'){nextTask(1);event.preventDefault();return;}
  if(key==='k'){nextTask(-1);event.preventDefault();return;}
  if(key==='u'){nextUnreviewed();event.preventDefault();return;}
  if(key==='w'){if(current){if(current.compilation)applyScore('2');else postLabel('wrong');}event.preventDefault();return;}
  if(key==='s'){if(current)postLabel('notes');event.preventDefault();return;}
  if(key==='r'){if(current)rerunTask();event.preventDefault();return;}
  if(key==='z'){if(lastLabelAction){event.preventDefault();undoLastLabel();}return;}
  if(event.code==='Space'&&compareMode==='flicker'){const fs=document.getElementById('flickerStage');if(fs){event.preventDefault();fs.click();}return;}
  if(key==='m'){
    const order=['side','split','flicker','onion','diff'];
    const labels={side:'并排对比',split:'卷帘对比',flicker:'闪烁对比',onion:'洋葱皮叠图',diff:'光学差异高亮'};
    compareMode=order[(order.indexOf(compareMode)+1)%order.length];
    try{localStorage.setItem('mike-workbench-compare-mode',compareMode);}catch{}
    updateSelected(false);
    showToast('已切换至：'+labels[compareMode],'info');
    event.preventDefault();return;
  }
  if(key==='f'){toggleZenFocus();event.preventDefault();return;}
  if(key==='g'){toggleContactSheet();showToast(contactSheetOpen?'已展开候选联络表横评':'已收起候选联络表','info');event.preventDefault();return;}
  if(key==='l'){
    if(compareMode!=='side'){compareMode='side';loupeEnabled=true;updateSelected(false);}
    else{document.getElementById('loupeToggleBtn')?.click();}
    showToast(loupeEnabled?'双图联动放大镜已开启':'双图联动放大镜已关闭','info');
    event.preventDefault();return;
  }
  if(key==='b'){
    document.getElementById('cmpBoostBtn')?.click();
    showToast(cmpBright>115?'暗部提亮已开启 (145%)':'暗部提亮已恢复标准','info');
    event.preventDefault();return;
  }
  if(key==='e'){openCurrentCompare();event.preventDefault();return;}
  if(event.key==='/'){const sb=document.getElementById('search');if(sb){event.preventDefault();sb.focus();return;}}
  if(key==='arrowleft'||key==='arrowright'){
    if(current?.compilation)cycleFocus(key==='arrowright'?1:-1);
    else stepFrame(key==='arrowright'?1:-1);
    event.preventDefault();return;
  }
  if(key===','||key==='.'){stepPreview(key==='.'?1:-1);event.preventDefault();return;}
  if(key==='['||key===']'){cycleFocus(key===']'?1:-1);event.preventDefault();return;}
  if(['1','2','3'].includes(key)){applyScore(key);event.preventDefault();}
}

async function load(){
  try{
    await loadBatchState();
    await loadRunState();
    setRunButtons();
    const [results,labels]=await Promise.all([
      fetch('/api/results').then(response=>response.json()),
      fetch('/api/labels').then(response=>response.json()).catch(()=>({labels:{}})),
    ]);
    data=results;
    syncRunSegmentsFromResults();
    for(const task of data.tasks){
      const saved=labels.labels?.[task.task_id];
      task.userLabel=(saved?.pending_label||saved?.label==='unreviewed')?null:(saved?.label||null);task.userNotes=saved?.notes||'';
      task.segmentLabels=saved?.segments||{};
      task.userSegments={};
      for(const [start,value] of Object.entries(saved?.segments||{}))if(!value?.pending_label)task.userSegments[start]=value?.label||null;
    }
    renderList();
    let urlTask=null;
    try{if(typeof location!=='undefined')urlTask=new URLSearchParams(location.search).get('task');}catch{}
    let last=null;try{last=localStorage.getItem('mike-workbench-last-task');}catch{}
    const initial=(urlTask&&data.tasks.find(task=>task.task_id===urlTask))?urlTask:((last&&data.tasks.find(task=>task.task_id===last))?last:data.tasks[0]?.task_id);
    if(initial)await show(initial);
  }catch(error){
    document.getElementById('detail').innerHTML='<p>加载失败：'+esc(error?.message||error)+'</p>';
  }
}

const searchEl=document.getElementById('search');
const searchClearEl=document.getElementById('searchClear');
if(searchEl){
  searchEl.oninput=()=>{if(searchClearEl)searchClearEl.hidden=!searchEl.value;renderList();};
}
if(searchClearEl){
  searchClearEl.onclick=()=>{if(searchEl){searchEl.value='';searchClearEl.hidden=true;renderList();searchEl.focus();}};
}
document.getElementById('onlyUnreviewed').onchange=renderList;
const syncQuickStagePills=()=>{const val=document.getElementById('stageFilter')?.value||'';const quickVals=new Set(['','needs_review','auto_accept','__compilation','__wrong_or_partial']);document.querySelectorAll('#quickStagePills .qs-pill').forEach(b=>b.classList.toggle('active',(b.dataset.qs||'')===val));const sum=document.querySelector('#moreFiltersFold > summary');if(sum)sum.textContent=val&&!quickVals.has(val)?'更多筛选（已启用筛选）':'更多筛选（状态 / 归属）';};
document.getElementById('stageFilter').onchange=()=>{syncQuickStagePills();renderList();};
document.getElementById('batchWallToggleBtn')?.addEventListener('click',()=>{
  batchWallMode=!batchWallMode;
  syncBatchWallBtn();
  if(batchWallMode)renderBatchWall();
  else if(current)renderDetail();
});
document.querySelectorAll('#quickStagePills .qs-pill').forEach(btn=>{btn.onclick=()=>{const sel=document.getElementById('stageFilter');if(!sel)return;sel.value=btn.dataset.qs||'';syncQuickStagePills();renderList();};});
syncQuickStagePills();
const runAllButton=document.getElementById('runAll');
if(runAllButton)runAllButton.onclick=()=>{
  const fastMode=document.getElementById('runMode')?.value==='fast';
  const filteredOnly=Boolean(document.getElementById('runFilteredOnly')?.checked);
  const payload={stages:'scan,ingest,frames,match,image_search,leads,segments',
    image_limit:Number(document.getElementById('imageLimit')?.value ?? 20),
    image_concurrency:Number(document.getElementById('imageConcurrency')?.value ?? 20),
    adaptive:document.getElementById('adaptiveEnabled')?.checked!==false,
    leads_concurrency:Number(document.getElementById('leadsConcurrency')?.value ?? 2),
    fast:fastMode};
  if(filteredOnly&&filteredTasks.length){
    payload.tasks=filteredTasks.map(t=>t.task_id).join(',');
  }
  return postRun('/api/run',payload);
};
const runPauseButton=document.getElementById('runPause');
if(runPauseButton)runPauseButton.onclick=()=>postRun('/api/pause',{});
const runResumeButton=document.getElementById('runResume');
if(runResumeButton)runResumeButton.onclick=()=>postRun('/api/resume',{});
const runLogButton=document.getElementById('runLog');
if(runLogButton)runLogButton.onclick=()=>openLiveRunLogModal();
const approvalButton=document.getElementById('approvalDraft');
if(approvalButton)approvalButton.onclick=async()=>{
  const res=await postRun('/api/approval-draft',{});
  if(res?.ok&&typeof window!=='undefined'&&window.PikPakUI?.openModal){
    const s=res.summary||{};
    const rows=Array.isArray(s.rows)?s.rows:[];
    const rowHtml=rows.slice(0,80).map(r=>'<div class="v7-modal-item"><span><b>'+esc(r.task_id)+'</b> · '+esc(r.label||'-')+'</span><span class="badge '+(r.status==='pending'?'ok':'review')+'">'+esc(r.status)+(r.reason?' ('+esc(r.reason)+')':'')+'</span></div>').join('')||'<div class="muted">暂无可处理标签记录</div>';
    window.PikPakUI.openModal({
      title:'审批草稿汇总（0 云盘写入）',
      width:680,
      html:'<div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:10px"><span>已标标签: <b>'+Number(s.labels||0)+'</b></span><span>正确(correct): <b>'+Number(s.correct||0)+'</b></span><span style="color:var(--ok)">待归档(pending): <b>'+Number(s.pending||0)+'</b></span><span style="color:var(--warn)">拦截: <b>'+Number(s.rejected||0)+'</b></span><span>已跳过: <b>'+Number(s.skipped||0)+'</b></span></div><div class="v7-modal-list">'+rowHtml+'</div><div class="muted" style="margin-top:10px">复核批准后可执行：<code>node scripts/research-archive-review.mjs --execute</code></div>',
      footerHtml:'<button type="button" class="v7-btn" id="v7CopyArchCmd">'+ico('copy',13)+'复制归档命令</button><button type="button" class="v7-btn primary" data-v7-close>完成</button>',
      onMount:({el})=>{
        el.querySelector('#v7CopyArchCmd')?.addEventListener('click',()=>{
          try{navigator.clipboard.writeText('node scripts/research-archive-review.mjs --execute');showToast('已复制归档执行命令','ok');}catch{showToast('复制失败，请手动复制','warn');}
        });
      },
    });
  }
};
const mineRerunsButton=document.getElementById('mineReruns');
if(mineRerunsButton){
  mineRerunsButton.onclick=async()=>{
    const prevMineHtml=mineRerunsButton.innerHTML;
    mineRerunsButton.disabled=true;mineRerunsButton.textContent='正在挖掘…';
    try{
      const res=await fetch('/api/mine-reruns').then(r=>r.json());
      if(res.ok){
        const opps=Array.isArray(res.opportunities)?res.opportunities:[];
        showToast('挖掘完成：发现 '+res.total_opportunities+' 个高潜力可重跑任务','ok');
        if(res.total_opportunities>0){
          if(typeof window!=='undefined'&&window.PikPakUI?.openModal){
            const listHtml=opps.slice(0,40).map((o,i)=>'<label class="v7-modal-item" style="cursor:pointer;align-items:center"><span style="display:flex;align-items:center;gap:8px"><input type="checkbox" class="v7-mine-chk" value="'+esc(o.task_id)+'" '+(i<5?'checked':'')+'><b>'+esc(o.task_id)+'</b> <span class="muted">'+esc((o.reasons||o.signals||[o.reason||'突破机会']).join?.(' · ')||o.reason||'')+'</span></span><span class="badge stage">'+(o.priority!=null?'P'+esc(o.priority):'推荐')+'</span></label>').join('');
            const m=window.PikPakUI.openModal({
              title:'高潜力重跑机会（共 '+res.total_opportunities+' 项）',
              width:680,
              html:'<p style="margin:0 0 8px">勾选希望立即定向重跑的任务（默认选中前 5 项）：</p><div class="v7-modal-list">'+listHtml+'</div>',
              footerHtml:'<button type="button" class="v7-btn" data-v7-close>取消</button><button type="button" class="v7-btn primary" id="v7RunMinedBtn">重跑所选任务</button>',
              onMount:({el,close})=>{
                el.querySelector('#v7RunMinedBtn')?.addEventListener('click',async()=>{
                  const picked=[...el.querySelectorAll('.v7-mine-chk:checked')].map(c=>c.value);
                  if(!picked.length){showToast('请至少勾选 1 个任务','warn');return;}
                  close();
                  await postRun('/api/run',{stages:'frames,match,image_search,leads,segments',tasks:picked.join(','),force:true,fresh:true});
                });
              },
            });
          } else {
            const tasks=opps.slice(0,10).map(o=>o.task_id).join(', ');
            if(confirm('挖掘到 '+res.total_opportunities+' 个具备突破机会的任务！\nTop 优先级: '+tasks+'\n\n是否立即启动对前 5 个任务的一键重跑？')){
              const top5=opps.slice(0,5).map(o=>o.task_id);
              await postRun('/api/run',{stages:'frames,match,image_search,leads,segments',tasks:top5.join(','),force:true,fresh:true});
            }
          }
        }
      }else{showToast('挖掘请求失败','bad');}
    }catch(e){showToast('挖掘异常: '+(e?.message||e),'bad');}
    finally{mineRerunsButton.disabled=false;mineRerunsButton.innerHTML=prevMineHtml;}
  };
}
const autoNextBox=document.getElementById('autoNext');
try{autoNextBox.checked=localStorage.getItem('mike-workbench-auto-next')!=='0';}catch{}
autoNextBox.onchange=()=>{try{localStorage.setItem('mike-workbench-auto-next',autoNextBox.checked?'1':'0');}catch{}};
document.getElementById('prevTask').onclick=()=>nextTask(-1);
document.getElementById('nextTask').onclick=()=>nextTask(1);
document.getElementById('nextUnreviewed').onclick=nextUnreviewed;
document.getElementById('helpButton').onclick=openHelp;
document.getElementById('helpClose').onclick=closeHelp;
document.getElementById('help').onclick=event=>{if(event.target.id==='help')closeHelp();};
document.getElementById('lightbox').onclick=event=>{if(event.target.id==='lightbox')closeLightbox();};
document.getElementById('lbClose').onclick=closeLightbox;
document.getElementById('lbFit').onclick=()=>{zoom=1;applyZoom();};
document.getElementById('lbZoomIn').onclick=()=>zoomBy(1.25);
document.getElementById('lbZoomOut').onclick=()=>zoomBy(0.8);
document.getElementById('lbChips').addEventListener('click',event=>{
  if(!lbCompare)return;
  const chip=event.target.closest('[data-lb-cand],[data-lb-seg]');
  if(!chip)return;
  if(chip.dataset.lbCand!=null)lbSelectCandidate(Number(chip.dataset.lbCand));
  if(chip.dataset.lbSeg!=null)lbSelectSegment(Number(chip.dataset.lbSeg));
});
document.getElementById('lbBody').addEventListener('click',event=>{
  if(!lbCompare)return;
  const thumb=event.target.closest('.lb-strip img');
  if(!thumb)return;
  if(thumb.dataset.lbFrame!=null){frameIndex=Number(thumb.dataset.lbFrame);renderCompareLightbox();return;}
  if(thumb.dataset.lbPreview!=null){previewIndex=Number(thumb.dataset.lbPreview);renderCompareLightbox();}
});
document.getElementById('lbBody').addEventListener('wheel',event=>{event.preventDefault();zoomBy(event.deltaY<0?1.25:0.8);},{passive:false});
document.getElementById('lbBody').addEventListener('pointerdown',event=>{
  const panel=event.target.closest('.lb-panel');if(!panel)return;
  dragging={panel,startX:event.clientX,startY:event.clientY,left:panel.scrollLeft,top:panel.scrollTop};
  try{panel.setPointerCapture(event.pointerId);}catch{}
});
document.getElementById('lbBody').addEventListener('pointermove',event=>{
  if(!dragging)return;
  dragging.panel.scrollLeft=dragging.left-(event.clientX-dragging.startX);
  dragging.panel.scrollTop=dragging.top-(event.clientY-dragging.startY);
});
document.getElementById('lbBody').addEventListener('pointerup',()=>{dragging=null;});
document.getElementById('lbBody').addEventListener('pointercancel',()=>{dragging=null;});
document.getElementById('detail').addEventListener('click',handleDetailClick);
document.addEventListener('keydown',handleKey);
function saveWbSessionState(){
  try{
    sessionStorage.setItem('v9-wb-state',JSON.stringify({
      task_id:current?.task_id||'',
      stage:document.getElementById('stageFilter')?.value||'',
      search:document.getElementById('search')?.value||'',
      onlyUnreviewed:Boolean(document.getElementById('onlyUnreviewed')?.checked),
      autoNext:Boolean(document.getElementById('autoNext')?.checked),
      frameIndex,previewIndex,
    }));
  }catch{}
}
window.addEventListener('pagehide',saveWbSessionState);
function updateTopbarStatus(){
  const el=document.getElementById('wbTopbarStatus');
  if(!el)return;
  if(!current){el.hidden=true;return;}
  const total=(data?.tasks||[]).length;
  const done=(data?.tasks||[]).filter(taskReviewed).length;
  el.innerHTML='<b>'+esc(current.task_id)+'</b><span>·</span><span>已复核 '+done+'/'+total+'</span>';
  el.hidden=false;
  saveWbSessionState();
}
if(typeof window!=='undefined'){window.addEventListener('beforeunload',event=>{if(dirty||Object.keys(segmentDrafts).length){event.preventDefault();event.returnValue='备注未保存';}});}

document.addEventListener('click', async e => {
  const nav = e.target.closest('.seg-nav-btn');
  if (nav && nav.dataset.segNav) {
    cycleFocus(Number(nav.dataset.segNav));
    return;
  }
  const pill = e.target.closest('.seg-pill, .seg-tl-block');
  if (pill && pill.dataset.segKey) {
    focusSegment(pill.dataset.segKey);
    return;
  }
  const qb = e.target.closest('.btn-quick-seg');
  if (qb && qb.dataset.start && qb.dataset.label) {
    saveSegment(qb.dataset.start, qb.dataset.label);
    return;
  }
  const btn = e.target.closest('.btn-restore-current, .restore-btn');
  if (btn) {
    const taskId = btn.dataset.task || current?.task_id;
    const sceneId = btn.dataset.scene || null;
    const segStart = btn.dataset.start || null;
    if (!taskId) return;
    btn.disabled = true;
    const originalText = btn.textContent;
    btn.textContent = '恢复中…';
    try {
      const res = await fetch('/api/restore-candidate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task_id: taskId, scene_id: sceneId, segment_start: segStart })
      }).then(r => r.json());
      if (res?.ok) {
        showToast('候选已成功恢复为待判定状态！', 'ok');
        await syncResults();
        await show(taskId);
      } else {
        showToast('恢复失败: ' + (res?.error || '未知错误'), 'bad');
        btn.disabled = false;
        btn.textContent = originalText;
      }
    } catch (err) {
      showToast('网络错误: ' + String(err), 'bad');
      btn.disabled = false;
      btn.textContent = originalText;
    }
  }
  const menu = document.getElementById('moreActionsMenu');
  if (menu && !menu.hidden && !e.target.closest('.v8-menu-wrap')) {
    menu.hidden = true;
  }
});

if (typeof window !== 'undefined' && window.PikPakUI) {
  window.PikPakUI.restoreAppRouteEarly?.(8790);
  try{
    const initQ=new URLSearchParams(location.search).get('q');
    if(initQ&&document.getElementById('search')){document.getElementById('search').value=initQ;const sc=document.getElementById('searchClear');if(sc)sc.hidden=false;}
    if(!new URLSearchParams(location.search).get('task')&&!initQ){
      const st=JSON.parse(sessionStorage.getItem('v9-wb-state')||'null');
      if(st){
        if(st.stage&&document.getElementById('stageFilter'))document.getElementById('stageFilter').value=st.stage;
        if(st.search&&document.getElementById('search'))document.getElementById('search').value=st.search;
        if(typeof st.onlyUnreviewed==='boolean'&&document.getElementById('onlyUnreviewed'))document.getElementById('onlyUnreviewed').checked=st.onlyUnreviewed;
        if(typeof st.autoNext==='boolean'&&document.getElementById('autoNext'))document.getElementById('autoNext').checked=st.autoNext;
        if(st.task_id){const u=new URL(location.href);u.searchParams.set('task',st.task_id);history.replaceState(null,'',u);}
      }
    }
  }catch{}
  window.PikPakUI.initTheme(['#themeBtn'], ['mike-workbench-theme']);
  window.PikPakUI.mountServiceLinks({ currentPort: 8790 });
}

if(typeof window!=='undefined'){
  window.openWorkbenchAction=action=>{
    if(action==='batch_wall'){
      batchWallMode=true;syncBatchWallBtn();renderBatchWall();
    }else if(action==='cycle_compare'){
      const order=['side','split','flicker','onion','diff'];
      compareMode=order[(order.indexOf(compareMode)+1)%order.length];
      if(batchWallMode){batchWallMode=false;syncBatchWallBtn();if(current)renderDetail();}
      else updateSelected(false);
    }else if(action==='zen_focus'){
      if(batchWallMode){batchWallMode=false;syncBatchWallBtn();if(current)renderDetail();}
      toggleZenFocus();
    }else if(action==='contact_sheet'){
      if(batchWallMode){batchWallMode=false;syncBatchWallBtn();if(current)renderDetail();}
      toggleContactSheet();
    }
  };
  window.openWorkbenchTask=async id=>{
    if(!id||!data?.tasks)return;
    const found=(data.tasks||[]).find(t=>t.task_id===id);
    if(!found)return;
    const visible=filteredTasks.some(t=>t.task_id===id);
    if(!visible){
      const sf=document.getElementById('stageFilter');if(sf)sf.value='';
      const un=document.getElementById('onlyUnreviewed');if(un)un.checked=false;
      const sb=document.getElementById('search');if(sb)sb.value='';
      syncQuickStagePills();
      renderList();
    }
    await show(id);
  };
}
load().finally(()=>{
  lastBatchStamp=batchState?.updated_at_utc||null;pollBatch();pollRun();
  const initAct=(typeof URLSearchParams!=='undefined'&&typeof location!=='undefined')?new URLSearchParams(location.search||'').get('action'):null;
  if(initAct&&typeof window!=='undefined'&&typeof window.openWorkbenchAction==='function')window.openWorkbenchAction(initAct);
});