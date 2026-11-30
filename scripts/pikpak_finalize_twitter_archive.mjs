#!/usr/bin/env node
/** Reconcile one verified Twitter archive from a run manifest and postflight. */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { withArchiveLock, completedTaskWrites, progressSummary, commitLedger } from "./lib/legacy-bridge.mjs";

await withArchiveLock(async store => {

const manifestArg=process.argv[2];
if(!manifestArg)throw new Error("Usage: node scripts/pikpak_finalize_twitter_archive.mjs <run-manifest.json>");
const manifestPath=path.resolve(manifestArg),manifest=readJson(manifestPath);
const runId=manifest.runId,reviewId=manifest.reviewId,id=manifest.file?.id;
if(!runId||!reviewId||!id)throw new Error("Manifest missing runId/reviewId/file.id");
const base=path.dirname(manifestPath),stem=path.basename(manifestPath).replace(/-manifest\.json$/,""),
  preflightPath=path.join(base,stem+"-preflight.json"),postflightPath=path.join(base,stem+"-postflight.json"),
  rollbackPath=path.join(base,stem+"-rollback-plan.json"),txPath=path.join(base,stem+".jsonl"),
  txBackupPath=path.join(base,stem+"-pre-cloud.jsonl"),auditPath=path.join(base,stem+"-audit.json"),
  deltaPath=path.join(base,stem+"-index-delta.json"),executionPath=path.join(base,stem+"-execution.md"),
  readyPath=path.join(base,stem+"-ready.csv"),holdAuditPath=path.join(base,stem+"-hold-review.json"),
  proposalAuditPath=path.join(base,stem+"-proposal-evidence.json"),rollbackStatusPath=path.join(base,stem+"-rollback-status.json"),
  backupIntegrityPath=path.join(base,stem+"-backup-integrity.json");
const indexPath="reports/drive-index.csv",holdPath="reports/execution-2026-10-05/hold-review-index.csv",
  proposalPath="reports/execution-2026-10-05/twitter-found-proposals.csv",progressPath="EXECUTION_PROGRESS.md",
  centralPath="reports/execution-2026-10-05/full-run.jsonl",overridesPath="reports/execution-2026-10-05/manual-resolution-overrides.csv";

function fail(s){throw new Error(s)}
function readJson(p){return JSON.parse(fs.readFileSync(p,"utf8"))}
function sha256(b){return crypto.createHash("sha256").update(b).digest("hex").toUpperCase()}
function parseCsv(raw){const bom=raw.charCodeAt(0)===0xFEFF,text=bom?raw.slice(1):raw,rows=[];let row=[],v="",q=false;for(let i=0;i<text.length;i++){const c=text[i];if(q){if(c==='"'&&text[i+1]==='"'){v+='"';i++}else if(c==='"')q=false;else v+=c}else if(c==='"')q=true;else if(c===","){row.push(v);v=""}else if(c==="\n"){row.push(v.replace(/\r$/,""));rows.push(row);row=[];v=""}else v+=c}if(q)fail("CSV quote error");if(v!==""||row.length){row.push(v.replace(/\r$/,""));rows.push(row)}const headers=rows.shift();return{headers,rows:rows.filter(r=>r.length>1).map((r,i)=>{if(r.length>headers.length)fail("CSV extra cells at "+(i+2));return Object.fromEntries(headers.map((h,j)=>[h,r[j]??""]))}),bom,newline:raw.includes("\r\n")?"\r\n":"\n"}}
function csvOut(d){const cell=v=>{const s=String(v??"");return /[",\r\n]/.test(s)?'"'+s.replaceAll('"','""')+'"':s};return(d.bom?"\uFEFF":"")+[d.headers.join(","),...d.rows.map(r=>d.headers.map(h=>cell(r[h])).join(","))].join(d.newline)+d.newline}
function one(rows,p,label){const a=rows.filter(p);if(a.length!==1)fail(label+" count "+a.length);return a[0]}
function parseJsonl(raw,label){return raw.split(/\r?\n/).filter(Boolean).map((s,i)=>{try{return JSON.parse(s)}catch{fail("Bad "+label+" JSONL line "+(i+1))}})}
function byteCopy(src,dst){fs.copyFileSync(src,dst,fs.constants.COPYFILE_EXCL);if(!fs.readFileSync(src).equals(fs.readFileSync(dst)))fail("Backup mismatch "+dst)}
function fmtDate(d){return d?String(d).replaceAll("-","."):""}
function jsonText(v){return JSON.stringify(v,null,2)+"\n"}
function appendEventOnce(events,entry,label){const matches=events.filter(e=>e.actionId===entry.actionId&&e.event==="action-completed");if(matches.length>1)fail("Duplicate completed event for "+entry.actionId);if(matches.length===1){if(matches[0].fileId!==entry.fileId||matches[0].op!==entry.op||JSON.stringify(matches[0].args)!==JSON.stringify(entry.args))fail("Conflicting completed event for "+entry.actionId);return false}events.push(entry);return true}

for(const p of [preflightPath,postflightPath,rollbackPath,txPath,indexPath,holdPath,proposalPath,progressPath,centralPath,overridesPath])if(!fs.existsSync(p))fail("Missing run input "+p);
const pre=readJson(preflightPath),post=readJson(postflightPath),rollback=readJson(rollbackPath),imagePath=manifest.evidence?.imageEvidencePath?path.resolve(manifest.evidence.imageEvidencePath):null;
if(!imagePath||!fs.existsSync(imagePath))fail("Missing image/source evidence file");
const image=readJson(imagePath),file=manifest.file,target=manifest.target,scene=manifest.officialScene,actions=manifest.actions??[];
if(pre.runId!==runId||pre.preflightStatus!=="passed"||post.runId!==runId||post.readbackPassed!==true||post.primaryCloudActionsCompleted!==2||post.duplicateCloudActionsCompleted!==0)fail("Preflight/postflight status invalid");
if(actions.length!==2||actions[0].op!=="rename"||actions[1].op!=="mv"||actions.some(a=>a.id!==id))fail("This finalizer requires exactly one rename and one move for the manifest file");
const newName=target?.filename,targetPath=target?.path,sourcePath=file?.path,sourceParent=file?.parentId,targetParent=target?.parentId;
if(!newName||!targetPath||!sourcePath||!sourceParent||!targetParent||actions[0].from!==file.name||actions[0].to!==newName||actions[1].fromParent!==sourceParent||actions[1].toParent!==targetParent)fail("Manifest paths/actions inconsistent");
if(image.reviewId!==reviewId||image.fileId!==id||image.localFile?.sha1!==file.sha1)fail("Evidence belongs to another file");
const primary=post.primary;
if(primary?.id!==id||primary.parentId!==targetParent||primary.name!==newName||primary.sha1!==file.sha1||primary.sizeBytes!==file.sizeBytes||primary.durationSeconds!==file.durationSeconds||primary.width!==file.width||primary.height!==file.height||post.sourceRoot?.finished!==true||!Number.isInteger(post.sourceRoot?.pages)||post.sourceRoot.pages<1||post.sourceRoot?.totalItems!==pre.remote?.sourceRoot?.totalItems-1||post.sourceRoot?.idCount!==0||post.sourceRoot?.sameSha1Count!==0||post.foundFolder?.hasContinuation!==false||post.foundFolder?.idCount!==1||post.foundFolder?.nameCount!==1||post.foundFolder?.sameSha1Count!==1||post.foundFolder?.items!==pre.local.foundCount+1)fail("Remote postflight does not prove one exact move");
if(!scene?.studio||!scene?.title||!Array.isArray(scene.performers)||(!scene.releaseDate&&manifest.evidence?.releaseDateUnavailable!==true)||!manifest.proposedActorPaths?.length||!manifest.evidence?.confidence||!manifest.evidence?.summary)fail("Manifest missing normalized source fields or actor paths");
if(image.imageSearch?.negativeSearchClaimed===true)fail("Evidence incorrectly records a negative image search");
for(const b of pre.backups??[])if(!fs.existsSync(b.destination)||sha256(fs.readFileSync(b.destination))!==b.sha256)fail("Preflight backup missing/mismatch "+b.destination);

const index=parseCsv(fs.readFileSync(indexPath,"utf8")),holds=parseCsv(fs.readFileSync(holdPath,"utf8")),props=parseCsv(fs.readFileSync(proposalPath,"utf8")),overrides=parseCsv(fs.readFileSync(overridesPath,"utf8"));
const baseline=pre.local;
if(index.rows.length!==baseline.indexRows||holds.rows.length!==baseline.holdRows||props.rows.length!==baseline.proposalRows||overrides.rows.length!==baseline.overrideRows)fail("Local row counts differ from preflight");
const ir=one(index.rows,r=>r.id===id,"index row"),hr=one(holds.rows,r=>r.review_id===reviewId&&r.file_id===id,"hold row"),pr=one(props.rows,r=>r.file_id===id,"proposal row");
if(ir.hash!==file.sha1||ir.size_bytes!==String(file.sizeBytes)||ir.duration_seconds!==String(file.durationSeconds)||ir.width!==String(file.width)||ir.height!==String(file.height))fail("Index metadata differs from manifest");
const indexStateOld=ir.parent_id===sourceParent&&ir.name===file.name&&ir.path===sourcePath,indexStateNew=ir.parent_id===targetParent&&ir.name===newName&&ir.path===targetPath;
if(!indexStateOld&&!indexStateNew)fail("Index row is neither preflight nor final state");
const holdStateOld=hr.current_review_status==="hold"&&hr.current_path===sourcePath,holdStateNew=hr.current_review_status==="resolved"&&hr.current_path===targetPath;
if(!holdStateOld&&!holdStateNew)fail("Hold row is neither preflight nor final state");
const proposalStateOld=pr.status==="hold"&&pr.path===sourcePath,proposalStateNew=pr.status==="resolved"&&pr.path===targetPath;
if(!proposalStateOld&&!proposalStateNew)fail("Proposal row is neither preflight nor final state");
const currentFound=index.rows.filter(r=>r.path.startsWith("My Twitter/found/")&&r.entry_type==="file").length;
const currentTwitterHolds=holds.rows.filter(r=>r.source_group==="TW"&&r.current_review_status==="hold").length;
const currentAllHolds=holds.rows.filter(r=>r.current_review_status==="hold").length;
const foundBefore=baseline.foundCount,foundAfter=foundBefore+1,twBefore=baseline.twitterHolds,twAfter=twBefore-1,allBefore=baseline.allHolds,allAfter=allBefore-1,centralBefore=pre.centralSuccessfulActionsBefore,centralAfter=centralBefore+2;
if(![foundBefore,foundAfter].includes(currentFound)||![twBefore,twAfter].includes(currentTwitterHolds)||![allBefore,allAfter].includes(currentAllHolds))fail("Live counts differ from preflight and expected final state");
if(index.rows.filter(r=>r.hash===file.sha1).length!==1||index.rows.some(r=>r.path===targetPath&&r.id!==id))fail("Unexpected same-hash item or target path collision");

if(fs.existsSync(auditPath)){
 const savedAudit=readJson(auditPath);
 const completeTask=completedTaskWrites(reviewId,file.sha1,runId,auditPath,pre.structuredTask?.revision).length===0;
 const completedCentral=parseJsonl(fs.readFileSync(centralPath,"utf8"),"central");
 const completedTx=parseJsonl(fs.readFileSync(txPath,"utf8"),"transaction");
 if(savedAudit.runId===runId&&savedAudit.complete===true&&completeTask&&indexStateNew&&holdStateNew&&proposalStateNew&&currentFound===foundAfter&&currentTwitterHolds===twAfter&&currentAllHolds===allAfter&&completedCentral.filter(e=>e.event==="action-completed").length===centralAfter&&actions.every(a=>[completedCentral,completedTx].every(events=>events.filter(e=>e.event==="action-completed"&&e.actionId===a.actionId&&e.fileId===id).length===1))){
  console.log(JSON.stringify({complete:true,idempotent:true,runId,reviewId,id,localReadbackPassed:true,auditPath},null,2));return;
 }
 fail("Existing audit does not match completed structured task and ledger; inspect recovery journal");
}

const progress=progressSummary({found:foundAfter,twitterHolds:twAfter,allHolds:allAfter,indexRows:index.rows.length,centralActions:centralAfter});
const confidence=manifest.evidence.confidence,summary=manifest.evidence.summary,performers=scene.performers,releaseDateValue=scene.releaseDate,releaseDateLabel=scene.releaseDate||"发行日期未在官方页列出";
if(!scene.releaseDate)scene.releaseDate=releaseDateLabel;
const taskWrites=completedTaskWrites(reviewId,file.sha1,runId,auditPath,pre.structuredTask?.revision);

const beforeIndex={parent_id:ir.parent_id,name:ir.name,path:ir.path,modified_time:ir.modified_time};
const beforeHold={status:hr.current_review_status,current_path:hr.current_path,proposed_actor_paths:hr.proposed_actor_paths,proposed_filename:hr.proposed_filename,confidence:hr.confidence,evidence_or_gap:hr.evidence_or_gap,work_date:hr.work_date};
const beforeProposal={source_title:pr.source_title,scene:pr.scene,performers:pr.performers,work_date:pr.work_date,evidence:pr.evidence,confidence:pr.confidence,status:pr.status,path:pr.path};
ir.parent_id=targetParent;ir.name=newName;ir.path=targetPath;ir.modified_time=primary.modifiedTime;
hr.current_review_status="resolved";hr.current_path=targetPath;hr.proposed_actor_paths=manifest.proposedActorPaths.join(";");hr.proposed_filename=newName;hr.confidence=confidence;hr.evidence_or_gap=summary;hr.work_date=fmtDate(releaseDateValue);
pr.source_title=scene.title;pr.scene=scene.studio+" official scene: "+scene.title;pr.performers=performers.join("; ");pr.work_date=releaseDateValue;pr.evidence=summary;pr.confidence=confidence;pr.status="resolved";pr.path=targetPath;

const centralEvents=parseJsonl(fs.readFileSync(centralPath,"utf8"),"central"),txEvents=parseJsonl(fs.readFileSync(txPath,"utf8"),"transaction");
const currentCentralCount=centralEvents.filter(e=>e.event==="action-completed").length;
if(![centralBefore,centralAfter].includes(currentCentralCount))fail("Central successful-action count is neither preflight nor final");
if(pre.centralCheckpoint && currentCentralCount===centralBefore){const raw=fs.readFileSync(centralPath);if(raw.length!==pre.centralCheckpoint.bytes||sha256(raw)!==pre.centralCheckpoint.sha256)fail("Central baseline prefix differs from preflight checkpoint");}
const verifiedAt=post.postflightAt??primary.modifiedTime;
const before={id,parentId:sourceParent,name:file.name,sha1:file.sha1,sizeBytes:file.sizeBytes,durationSeconds:file.durationSeconds,width:file.width,height:file.height};
const renamed={...before,name:newName},moved={...renamed,parentId:targetParent};
const actionSpecs=[
 {actionId:actions[0].actionId,op:"rename",args:{id,name:newName},before,after:renamed,inverse:{op:"rename",args:{id,name:file.name},expectedParentId:sourceParent}},
 {actionId:actions[1].actionId,op:"mv",args:{id,target:targetParent},before:renamed,after:moved,inverse:{op:"mv",args:{id,target:sourceParent},expectedName:newName}}
];
let centralAdded=0,txAdded=0;
for(const a of actionSpecs){
 const entry={timestamp:verifiedAt,runId,event:"action-completed",index:centralEvents.filter(e=>e.runId===runId&&e.event==="action-completed").length,actionId:a.actionId,reviewId,fileId:id,op:a.op,args:a.args,before:a.before,after:a.after,result:{text:"Cloud action confirmed by current postflight readback"},readback:a.after,inverse:a.inverse,reconciledAfterInterruption:true};
 centralAdded+=appendEventOnce(centralEvents,entry,"central");txAdded+=appendEventOnce(txEvents,entry,"transaction");
}
if(currentCentralCount+centralAdded!==centralAfter)fail("Central log events do not reconcile to baseline+2");
const centralFinal=centralEvents.map(e=>JSON.stringify(e)).join("\n")+"\n",txFinal=txEvents.map(e=>JSON.stringify(e)).join("\n")+"\n";

const audit={runId,date:manifest.date,complete:true,reviewId,file:{id,parentId:targetParent,path:targetPath,name:newName,sha1:file.sha1,sizeBytes:file.sizeBytes,durationSeconds:file.durationSeconds,resolution:`${file.width}x${file.height}`,modifiedTime:primary.modifiedTime},officialScene:scene,cloud:{actionsCompleted:2,readbackPassed:true,sourceIdAbsent:true,targetIdPresentOnce:true,targetNamePresentOnce:true,hashPreserved:true,copies:0,permanentDeletes:0},counts:{foundBefore,foundAfter,twitterHoldsBefore:twBefore,twitterHoldsAfter:twAfter,allHoldsBefore:allBefore,allHoldsAfter:allAfter},index:{rowsBefore:index.rows.length,rowsAfter:index.rows.length,updatedRows:1,unrelatedRowsChanged:0},centralLog:{successfulActionsBefore:centralBefore,successfulActionsAfter:centralAfter,cloudActionEvents:2},imageSearch:{googleLensUploaded:image.imageSearch?.googleLensUploaded??false,yandexUploaded:image.imageSearch?.yandexUploaded??false,negativeResultClaimed:image.imageSearch?.negativeSearchClaimed??false,localFramesExtracted:image.imageSearch?.localSourceFramesExtracted??false,manualVisualComparison:image.manualVisualComparison?.performedByPrimaryAgent??image.manualVisualComparison?.performedByPrimaryAgent??image.visualComparison?.primaryAgentViewedOfficialSceneWholeStills??false,blocker:image.imageSearch?.blocker??null}};
const delta={runId,indexRowsBefore:index.rows.length,indexRowsAfter:index.rows.length,updatedRows:[{id,beforePath:sourcePath,afterPath:targetPath,fieldsChanged:["parent_id","name","path","modified_time"]}],addedRows:0,unrelatedRowsChanged:0,hashPreserved:true,complete:true};
const execution=["# "+reviewId+" "+scene.studio+" — "+stem+" 执行记录","","日期："+manifest.date+"","","## 场次确认","","- 唯一来源："+scene.studio+"《"+scene.title+"》（"+performers.join("、")+"；"+scene.releaseDate+"）。","- "+summary,"","## 云端操作与回读","","| 操作 | ID | 结果 |","|---|---|---|","| 改名 | "+id+" | 成功，按ID回读新名称 |","| 移动 | "+id+" | 成功，源目录全页无该ID/哈希，found内ID/名称/哈希各1份 |","| 合计 | 单文件 | 哈希、大小、时长、分辨率保持；0复制、0永久删除 |","","## 本地记录","","- found由"+foundBefore+"增至"+foundAfter+"；My Twitter待确认由"+twBefore+"降至"+twAfter+"；全局hold由"+allBefore+"降至"+allAfter+"。drive-index.csv保持"+index.rows.length+"行，仅更新该ID；中央成功操作累计"+centralAfter+"。","- 备份SHA-256、差异、恢复计划、postflight和事务日志与本文件同目录。",""].join("\n");
scene.releaseDate=releaseDateValue;
const readyHeaders=["status","review_id","file_id","current_path","status_url","performers","studio","work_title","scene_title","work_date","tweet_date_utc","target_filename","target_path","official_sources","confidence","evidence","sha1","size_bytes","duration_seconds","resolution","duplicate_file_ids","duplicate_handling"];
const ready={status:"ready",review_id:reviewId,file_id:id,current_path:sourcePath,status_url:file.tweetUrl,performers:performers.join("; "),studio:scene.studio,work_title:scene.title,scene_title:"",work_date:fmtDate(releaseDateValue),tweet_date_utc:file.tweetDateUtc,target_filename:newName,target_path:targetPath,official_sources:[scene.sceneUrl,...(scene.modelUrls??[]),file.tweetUrl,manifest.linkedSourcePost?.url].filter(Boolean).join(" ; "),confidence,evidence:summary,sha1:file.sha1,size_bytes:file.sizeBytes,duration_seconds:file.durationSeconds,resolution:`${file.width}x${file.height}`,duplicate_file_ids:"",duplicate_handling:"Unique SHA-1 item; no duplicate source file."};
const cell=v=>{const s=String(v??"");return /[",\r\n]/.test(s)?'"'+s.replaceAll('"','""')+'"':s},readyCsv=[readyHeaders.join(","),readyHeaders.map(k=>cell(ready[k])).join(",")].join("\r\n")+"\r\n";
const holdAudit={runId,reviewId,fileId:id,before:beforeHold,after:{status:hr.current_review_status,current_path:hr.current_path,proposed_actor_paths:hr.proposed_actor_paths,proposed_filename:hr.proposed_filename,confidence:hr.confidence,evidence_or_gap:hr.evidence_or_gap,work_date:hr.work_date},backup:pre.backups.find(b=>b.source===holdPath)?.destination};
const proposalAudit={runId,fileId:id,before:beforeProposal,after:{source_title:pr.source_title,scene:pr.scene,performers:pr.performers,work_date:pr.work_date,evidence:pr.evidence,confidence:pr.confidence,status:pr.status,path:pr.path},backup:pre.backups.find(b=>b.source===proposalPath)?.destination};
const rollbackStatus={runId,rollbackPlan:rollbackPath,cloudActionsCompleted:2,rollbackExecuted:false,permanentDelete:false,reason:"Both PikPak actions and current postflight readback succeeded; rollback not requested."};
if(!fs.existsSync(txBackupPath))byteCopy(txPath,txBackupPath);
const txBackupDigest=sha256(fs.readFileSync(txBackupPath));
if(fs.existsSync(backupIntegrityPath)){
 const prior=readJson(backupIntegrityPath);if(prior.transactionBackup?.sha256!==txBackupDigest)fail("Existing transaction backup checksum differs");
} else if(fs.existsSync(auditPath)||fs.existsSync(executionPath))fail("Some final outputs exist without backup-integrity manifest; inspect before resuming");
const backupIntegrity={runId,preflightBackups:pre.backups,transactionBackup:{source:txPath,destination:txBackupPath,sha256:txBackupDigest,bytes:fs.statSync(txBackupPath).size},verified:true,note:"Preflight backups were byte-compared when created and SHA-256 values were rechecked before finalization."};
const out=[[indexPath,csvOut(index)],[holdPath,csvOut(holds)],[proposalPath,csvOut(props)],[progressPath,progress],[centralPath,centralFinal],[txPath,txFinal],[backupIntegrityPath,jsonText(backupIntegrity)],[auditPath,jsonText(audit)],[deltaPath,jsonText(delta)],[executionPath,execution+"\n"],[readyPath,readyCsv],[holdAuditPath,jsonText(holdAudit)],[proposalAuditPath,jsonText(proposalAudit)],[rollbackStatusPath,jsonText(rollbackStatus)]];
for(const [p,content] of out){
 if(fs.existsSync(p)&&fs.readFileSync(p,"utf8")!==content&&![indexPath,holdPath,proposalPath,progressPath,centralPath,txPath].includes(p))fail("Immutable output differs on resume: "+p);
}
await commitLedger(store,runId,[...out,...taskWrites],{task_id:reviewId});

const fi=parseCsv(fs.readFileSync(indexPath,"utf8")),fh=parseCsv(fs.readFileSync(holdPath,"utf8")),fp=parseCsv(fs.readFileSync(proposalPath,"utf8"));
const finalIndex=one(fi.rows,r=>r.id===id,"final index"),finalHold=one(fh.rows,r=>r.review_id===reviewId&&r.file_id===id,"final hold"),finalProposal=one(fp.rows,r=>r.file_id===id,"final proposal");
const finalFound=fi.rows.filter(r=>r.path.startsWith("My Twitter/found/")&&r.entry_type==="file").length,finalTw=fh.rows.filter(r=>r.source_group==="TW"&&r.current_review_status==="hold").length,finalAll=fh.rows.filter(r=>r.current_review_status==="hold").length;
const finalCentral=parseJsonl(fs.readFileSync(centralPath,"utf8"),"central").filter(e=>e.event==="action-completed").length;
if(fi.rows.length!==baseline.indexRows||finalIndex.parent_id!==targetParent||finalIndex.name!==newName||finalIndex.path!==targetPath||finalIndex.hash!==file.sha1||finalHold.current_review_status!=="resolved"||finalHold.current_path!==targetPath||finalProposal.status!=="resolved"||finalProposal.path!==targetPath||finalFound!==foundAfter||finalTw!==twAfter||finalAll!==allAfter||finalCentral!==centralAfter)fail("Final readback failed after ledger write");
console.log(JSON.stringify({complete:true,runId,reviewId,id,targetPath,found:finalFound,twitterHolds:finalTw,allHolds:finalAll,indexRows:fi.rows.length,centralSuccessfulActions:finalCentral,cloudActions:2,localReadbackPassed:true,auditPath},null,2));

});
