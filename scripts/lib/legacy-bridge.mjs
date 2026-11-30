import fs from 'node:fs';
import path from 'node:path';
import { WorkflowStore } from './workflow-store.mjs';

export async function withArchiveLock(fn) {
  const store = await new WorkflowStore(process.cwd()).init();
  return store.locked(async () => {
    const project = JSON.parse(fs.readFileSync('state/project.json', 'utf8'));
    if (!['twitter', 'cloud_recovery'].includes(project.phase)) throw new Error('Archive phase gate: project.phase must be twitter or cloud_recovery; current=' + project.phase);
    if (project.phase === 'twitter' && project.twitter_paused === true) throw new Error('Archive phase gate: Twitter is paused');
    await store.recoverUnlocked();
    return fn(store);
  });
}
export function archiveTask(reviewId, sha1) {
  const dir = 'state/tasks';
  const matching = fs.readdirSync(dir).filter(n => n.endsWith('.json')).map(n => ({file:path.join(dir,n), task:JSON.parse(fs.readFileSync(path.join(dir,n),'utf8'))})).filter(({task:t}) => t.task_id === reviewId || t.id === reviewId || (t.members??[]).some(m => m.review_id === reviewId) || (sha1 && String(t.sha1).toUpperCase() === String(sha1).toUpperCase()));
  if (matching.length !== 1) throw new Error('Structured canonical task match count ' + matching.length);
  const {file, task} = matching[0];
  if ((task.members??[]).length > 1) throw new Error('Duplicate SHA group requires the duplicate-group resolution workflow; single-file finalizer cannot complete all members');
  return {file,task};
}
export function completedTaskWrites(reviewId, sha1, runId, evidenceRef, expectedRevision) {
  const {file,task}=archiveTask(reviewId,sha1);
  if (task.claim?.expires_at && Date.parse(task.claim.expires_at) > Date.now()) throw new Error('Task has active research lease; release it before archive finalization');
  if (task.status === 'complete') {
    if (task.completed_run_id !== runId) throw new Error('Task completed by another run');
    return [];
  }
  if(expectedRevision !== undefined && task.revision !== expectedRevision) throw new Error('Task revision changed since preflight');
  if (!Number.isSafeInteger(task.revision)) throw new Error('Invalid task revision');
  const next = {...task,status:'complete',next_action:null,blocker:null,resume_condition:null,revision:task.revision+1,completed_run_id:runId,evidence_refs:[...new Set([...(task.evidence_refs??[]), evidenceRef])]};
  delete next.claim;
  return [[file, JSON.stringify(next,null,2)+'\n']];
}
export function progressSummary(counts) {
  const project = JSON.parse(fs.readFileSync('state/project.json','utf8'));
  return ['# 当前执行摘要（生成文件）','','阶段：'+project.phase,'更新：'+new Date().toISOString(),'', '当前状态：found='+counts.found+'、Twitter hold='+counts.twitterHolds+'、总hold='+counts.allHolds+'、索引'+counts.indexRows+'行、中央成功操作'+counts.centralActions,'','入口：[README](README.md) · [当前状态](state/project.json)','历史记录按条目 evidence_refs 或 archive 索引读取。',''].join('\n');
}
export async function commitLedger(store, runId, writes, metadata={}) {
  const changed = writes.filter(([p,c]) => !fs.existsSync(p) || fs.readFileSync(p,'utf8') !== c).map(([p,c]) => [path.resolve(p),c]);
  if (!changed.length) return;
  const tx = await store.prepare('legacy-ledger-finalize', changed, {run_id:runId,...metadata});
  try { await store.apply(tx); }
  catch(e) { throw new Error('Local transaction '+tx.id+' interrupted; retain journal and use workflow recover before retry. '+e.message); }
}
