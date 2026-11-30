#!/usr/bin/env node
/** Validate one researched candidate and snapshot local records before any cloud write. */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { withArchiveLock, archiveTask } from "./lib/legacy-bridge.mjs";

await withArchiveLock(async store => {

const [manifestArg,remoteArg]=process.argv.slice(2);
if(!manifestArg||!remoteArg)throw new Error("Usage: node scripts/pikpak_prepare_twitter_archive.mjs <manifest.json> <remote-preflight.json>");
const manifestPath=path.resolve(manifestArg),remotePath=path.resolve(remoteArg),manifest=readJson(manifestPath),remote=readJson(remotePath);
const {runId,reviewId,file,target,officialScene,evidence,actions=[]}=manifest;
if(!runId||!reviewId||!file?.id||!file?.sha1||!file?.path||!target?.path||!target?.filename||!target?.parentId||!officialScene?.title||!evidence?.summary)throw new Error("Manifest missing required identity/evidence fields");
if(remote.runId!==runId||remote.file?.id!==file.id||remote.file?.sha1!==file.sha1||remote.file?.parentId!==file.parentId||remote.file?.name!==file.name||remote.file?.sizeBytes!==file.sizeBytes||remote.file?.durationSeconds!==file.durationSeconds||remote.file?.width!==file.width||remote.file?.height!==file.height)throw new Error("Remote snapshot does not match manifest");
if(remote.sourceRoot?.finished!==true||remote.sourceRoot?.idMatches!==1||remote.sourceRoot?.sameSha1Matches!==1||remote.foundFolder?.id!==target.parentId||remote.foundFolder?.hasContinuation!==false||remote.foundFolder?.sameSha1Matches!==0||remote.foundFolder?.targetNameMatches!==0)throw new Error("Remote source/found pagination, duplicate, or collision check failed");
if(target.path!=="My Twitter/found/"+target.filename||/[<>:\\|?*\"]/.test(target.filename))throw new Error("Target name/path is not a valid Windows My Twitter/found path");
if(actions.length!==2||actions[0].op!=="rename"||actions[1].op!=="mv"||actions.some(a=>a.id!==file.id))throw new Error("Expected one rename and one move action for this file");

const stem=path.basename(manifestPath).replace(/-manifest\.json$/,""),base=path.dirname(manifestPath);
const indexPath="reports/drive-index.csv",holdPath="reports/execution-2026-10-05/hold-review-index.csv",proposalPath="reports/execution-2026-10-05/twitter-found-proposals.csv";
const progressPath="EXECUTION_PROGRESS.md",centralPath="reports/execution-2026-10-05/full-run.jsonl",overridesPath="reports/execution-2026-10-05/manual-resolution-overrides.csv";
const preflightPath=path.join(base,stem+"-preflight.json"),rollbackPath=path.join(base,stem+"-rollback-plan.json"),txPath=path.join(base,stem+".jsonl");
if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId)||runId.includes(".."))throw new Error("Unsafe runId");
const backupDir=path.join("runs",runId,"backups");
fs.mkdirSync(backupDir,{recursive:true});
const backups=Object.fromEntries([indexPath,holdPath,proposalPath,overridesPath].map(src=>[src,path.join(backupDir,path.basename(src))]));
for(const p of [indexPath,holdPath,proposalPath,progressPath,centralPath,overridesPath])if(!fs.existsSync(p))throw new Error("Missing local source "+p);
for(const p of [preflightPath,rollbackPath,txPath,...Object.values(backups)])if(fs.existsSync(p))throw new Error("Refusing to overwrite existing output/backup "+p);

const index=parseCsv(fs.readFileSync(indexPath,"utf8")),holds=parseCsv(fs.readFileSync(holdPath,"utf8")),proposals=parseCsv(fs.readFileSync(proposalPath,"utf8")),overrides=parseCsv(fs.readFileSync(overridesPath,"utf8"));
const ir=one(index.rows,r=>r.id===file.id,"index ID"),hr=one(holds.rows,r=>r.review_id===reviewId&&r.file_id===file.id,"hold row"),pr=one(proposals.rows,r=>r.file_id===file.id,"proposal row");
if(ir.parent_id!==file.parentId||ir.name!==file.name||ir.path!==file.path||ir.hash!==file.sha1||Number(ir.size_bytes)!==file.sizeBytes||Number(ir.duration_seconds)!==file.durationSeconds||Number(ir.width)!==file.width||Number(ir.height)!==file.height||hr.current_review_status!=="hold"||hr.current_path!==file.path||pr.status!=="hold"||pr.path!==file.path)throw new Error("Local source state differs from manifest");
const hashRows=index.rows.filter(r=>r.hash===file.sha1);
if(hashRows.length!==1)throw new Error("Same-SHA-1 copies exist; use the duplicate-group resolution workflow");
if(index.rows.some(r=>r.path===target.path||r.name===target.filename))throw new Error("Local target path/name collision");
const found=index.rows.filter(r=>r.path.startsWith("My Twitter/found/")&&r.entry_type==="file").length;
const twitterHolds=holds.rows.filter(r=>r.source_group==="TW"&&r.current_review_status==="hold").length;
const allHolds=holds.rows.filter(r=>r.current_review_status==="hold").length;
if(remote.foundFolder.items!==found)throw new Error("Remote/local found counts differ");
const centralRaw=fs.readFileSync(centralPath,"utf8"),central=parseJsonl(centralRaw,"central"),centralActions=central.filter(e=>e.event==="action-completed").length;
if(central.some(e=>e.runId===runId))throw new Error("This runId is already present in the central log");
const structuredTask=archiveTask(reviewId,file.sha1).task;
if(structuredTask.status!=="hold"||structuredTask.claim&&Date.parse(structuredTask.claim.expires_at)>Date.now())throw new Error("Task must be held and unclaimed before archive prepare");
const backed=[];
for(const [src,dst] of Object.entries(backups)){
 fs.copyFileSync(src,dst,fs.constants.COPYFILE_EXCL);
 if(!fs.readFileSync(src).equals(fs.readFileSync(dst)))throw new Error("Backup mismatch "+dst);
 const bytes=fs.readFileSync(dst);backed.push({source:src,destination:dst,sha256:sha256(bytes),bytes:bytes.length});
}
const preflight={runId,structuredTask:{task_id:structuredTask.task_id??structuredTask.id,revision:structuredTask.revision},preflightStatus:"passed",noCloudWritesPerformed:true,cloudActionsPlanned:2,local:{indexRows:index.rows.length,holdRows:holds.rows.length,proposalRows:proposals.rows.length,overrideRows:overrides.rows.length,foundCount:found,twitterHolds,allHolds,hashMatches:hashRows.map(r=>r.id)},remote,centralSuccessfulActionsBefore:centralActions,centralCheckpoint:{source:centralPath,bytes:Buffer.byteLength(centralRaw),sha256:sha256(Buffer.from(centralRaw)),restoreRule:"truncate only after verifying the saved prefix hash and exclusive lock; do not replace newer events"},progressGenerated:true,backups:backed};
const rollback={runId,actions:[{op:"mv",id:file.id,target:target.parentId,reverseTarget:file.parentId},{op:"rename",id:file.id,from:target.filename,to:file.name}],restoreLocalFrom:Object.values(backups),centralCheckpoint:{source:centralPath,bytes:Buffer.byteLength(centralRaw),sha256:sha256(Buffer.from(centralRaw))},regenerateProgress:true,completed:false,permanentDelete:false};
const now=new Date().toISOString();
const tx=[{timestamp:now,runId,event:"manual-evidence-recorded",reviewId,fileId:file.id,officialSceneUrl:officialScene.sceneUrl??null,cloudWrites:0},{timestamp:now,runId,event:"preflight-completed",reviewId,fileId:file.id,sha1:file.sha1,targetPath:target.path,plannedCloudActions:2,exactSha1Matches:1,cloudWrites:0}].map(x=>JSON.stringify(x)).join("\n")+"\n";
const prepareTransaction=await store.prepare("legacy-archive-preflight",[[preflightPath,JSON.stringify(preflight,null,2)+"\n"],[rollbackPath,JSON.stringify(rollback,null,2)+"\n"],[txPath,tx]],{run_id:runId,task_id:reviewId});
await store.apply(prepareTransaction);
console.log(JSON.stringify({complete:true,runId,reviewId,fileId:file.id,sourcePath:file.path,targetPath:target.path,sourceHashMatches:1,foundBefore:found,twitterHoldsBefore:twitterHolds,allHoldsBefore:allHolds,centralActionsBefore:centralActions,cloudWrites:0,backups:backed},null,2));

function readJson(p){return JSON.parse(fs.readFileSync(p,"utf8"))}
function sha256(b){return crypto.createHash("sha256").update(b).digest("hex").toUpperCase()}
function writeNew(p,s){fs.writeFileSync(p,s,{encoding:"utf8",flag:"wx"})}
function one(rows,p,label){const a=rows.filter(p);if(a.length!==1)throw new Error(label+" count "+a.length);return a[0]}
function parseJsonl(raw,label){return raw.split(/\r?\n/).filter(Boolean).map((s,i)=>{try{return JSON.parse(s)}catch{throw new Error("Invalid "+label+" JSONL line "+(i+1))}})}
function parseCsv(raw){const bom=raw.charCodeAt(0)===0xFEFF,text=bom?raw.slice(1):raw,rows=[];let row=[],v="",q=false;for(let i=0;i<text.length;i++){const c=text[i];if(q){if(c==='"'&&text[i+1]==='"'){v+='"';i++}else if(c==='"')q=false;else v+=c}else if(c==='"')q=true;else if(c===","){row.push(v);v=""}else if(c==="\n"){row.push(v.replace(/\r$/,""));rows.push(row);row=[];v=""}else v+=c}if(q)throw new Error("CSV quote error");if(v!==""||row.length){row.push(v.replace(/\r$/,""));rows.push(row)}const headers=rows.shift();return{headers,rows:rows.filter(r=>r.length>1).map((r,i)=>{if(r.length>headers.length)throw new Error("CSV extra cells at "+(i+2));return Object.fromEntries(headers.map((h,j)=>[h,r[j]??""]))})}}

});
