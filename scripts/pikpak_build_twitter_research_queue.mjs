#!/usr/bin/env node
/** Create a read-only batch queue of held My Twitter items grouped by SHA-1. */
import fs from "node:fs";
import path from "node:path";

const holdsPath="reports/execution-2026-10-05/hold-review-index.csv",propsPath="reports/execution-2026-10-05/twitter-found-proposals.csv",indexPath="reports/drive-index.csv";
const outPath=process.argv[2]??"reports/execution-2026-10-09/twitter-research-queue-current.json";
function fail(s){throw new Error(s)}
function parseCsv(raw){const bom=raw.charCodeAt(0)===0xFEFF,text=bom?raw.slice(1):raw,rows=[];let row=[],v="",q=false;for(let i=0;i<text.length;i++){const c=text[i];if(q){if(c==='"'&&text[i+1]==='"'){v+='"';i++}else if(c==='"')q=false;else v+=c}else if(c==='"')q=true;else if(c===","){row.push(v);v=""}else if(c==="\n"){row.push(v.replace(/\r$/,""));rows.push(row);row=[];v=""}else v+=c}if(q)fail("CSV quote error");if(v!==""||row.length){row.push(v.replace(/\r$/,""));rows.push(row)}const headers=rows.shift();return rows.filter(r=>r.length>1).map((r,i)=>{if(r.length>headers.length)fail("CSV extra cells at "+(i+2));return Object.fromEntries(headers.map((h,j)=>[h,r[j]??""]))})}
const taskDir="state/tasks";
if(!fs.existsSync(taskDir))fail("Structured state not initialized; run workflow migration before building queue");
const tasks=fs.readdirSync(taskDir).filter(n=>n.endsWith(".json")).map(n=>JSON.parse(fs.readFileSync(path.join(taskDir,n),"utf8")));
const taskByReview=new Map(); for(const t of tasks){for(const member of t.members??[]){if(taskByReview.has(member.review_id))fail("Duplicate task member "+member.review_id);taskByReview.set(member.review_id,t)}}
const holds=parseCsv(fs.readFileSync(holdsPath,"utf8")),props=parseCsv(fs.readFileSync(propsPath,"utf8")),index=parseCsv(fs.readFileSync(indexPath,"utf8"));
if(fs.existsSync(outPath))fail("Queue output already exists: "+outPath);
const holdRows=holds.filter(r=>r.source_group==="TW"&&r.current_review_status==="hold");
const propById=new Map();for(const p of props){if(propById.has(p.file_id))fail("Duplicate proposal file ID "+p.file_id);propById.set(p.file_id,p)}
const indexById=new Map();for(const r of index){if(indexById.has(r.id))fail("Duplicate index file ID "+r.id);indexById.set(r.id,r)}
const grouped=new Map();
for(const h of holdRows){
 const ir=indexById.get(h.file_id),p=propById.get(h.file_id);
 if(!ir||!p)fail("Missing joined row for "+h.review_id+"/"+h.file_id);
 if(ir.path!==h.current_path&&ir.path!==h.path)fail("Index/hold path mismatch for "+h.review_id);
 const task=taskByReview.get(h.review_id);
 if(!task)fail("No structured task for "+h.review_id);
 if(task.status==="complete")continue;
 if(!task.next_action)fail("Missing explicit next_action for "+task.task_id);
 const lead=Boolean(p.source_title||p.performers||p.scene);
 const key=ir.hash||"missing:"+h.file_id;let g=grouped.get(key);if(!g){g={sha1:ir.hash||null,files:[]};grouped.set(key,g)}
 g.files.push({reviewId:h.review_id,fileId:h.file_id,path:h.current_path,statusUrl:p.status_url||h.tweet_url,postDateUtc:p.tweet_date_utc_derived||null,durationSeconds:Number(ir.duration_seconds||h.duration_seconds)||null,resolution:ir.width&&ir.height?`${ir.width}x${ir.height}`:null,sourceTitle:p.source_title||null,performers:p.performers||null,studio:p.studio||null,confidence:p.confidence||h.confidence||null,leadStatus:lead?"has_prior_lead":"needs_source_lead",nextAction:task.next_action,evidenceGap:null,blocker:task.blocker??null,resumeCondition:task.resume_condition??null,evidenceRefs:task.evidence_refs??[],revision:task.revision,taskId:task.task_id});
}
function reviewNo(x){const m=String(x).match(/(\d+)$/);return m?Number(m[1]):Number.MAX_SAFE_INTEGER}
const actionRank={source_discovery:0,official_source_followup:1,extract_full_frames:2,manual_visual_comparison:3,await_new_source_key:4,blocked_image_upload:8,blocked_frame_extraction:9,blocked_age_verification:10};
const groups=[...grouped.values()].map(g=>{g.files.sort((a,b)=>reviewNo(a.reviewId)-reviewNo(b.reviewId));return{canonicalResearchId:g.files[0].taskId,sha1:g.sha1,memberCount:g.files.length,duplicateMembers:g.files.slice(1).map(x=>({reviewId:x.reviewId,fileId:x.fileId,path:x.path})),nextAction:g.files[0].nextAction,files:g.files}})
 .sort((a,b)=>(actionRank[a.nextAction]??50)-(actionRank[b.nextAction]??50)||((a.files[0].leadStatus==="has_prior_lead"?0:1)-(b.files[0].leadStatus==="has_prior_lead"?0:1))||reviewNo(a.canonicalResearchId)-reviewNo(b.canonicalResearchId));
const duplicateGroups=groups.filter(g=>g.memberCount>1).length;
const result={generatedAt:new Date().toISOString(),source:{taskDir,holdsPath,propsPath,indexPath,indexRows:index.length,holdRows:holdRows.length},grouping:{uniqueSha1Groups:groups.length,duplicateGroups,duplicateFiles:holdRows.length-groups.length,exactHashGroupsSearchedOnce:true},priorityRule:"Explicit state/tasks next_action; no inference from historical evidence text. Inspect task evidence_refs before acting.",actionCounts:Object.fromEntries([...new Set(groups.map(g=>g.nextAction))].map(k=>[k,groups.filter(g=>g.nextAction===k).length])),groups};
fs.writeFileSync(outPath,JSON.stringify(result,null,2)+"\n",{encoding:"utf8",flag:"wx"});
console.log(JSON.stringify({complete:true,outPath,heldFiles:holdRows.length,uniqueHashGroups:groups.length,duplicateGroups,actionCounts:result.actionCounts,firstTen:groups.slice(0,10).map(g=>({reviewId:g.canonicalResearchId,nextAction:g.nextAction,title:g.files[0].sourceTitle,performers:g.files[0].performers,duplicateCount:g.duplicateMembers.length}))},null,2));
