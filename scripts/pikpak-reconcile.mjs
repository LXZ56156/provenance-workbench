#!/usr/bin/env node
import path from 'node:path';
import crypto from 'node:crypto';
import {WorkflowStore,parseCsv} from './lib/workflow-store.mjs';
import {reconcileInventory,serializeIndexRows} from './lib/pikpak-reconcile.mjs';
const hash=text=>crypto.createHash('sha256').update(text).digest('hex');
const json=value=>JSON.stringify(value,null,2)+'\n';
async function main(){
  const args=process.argv.slice(2),options={apply:false};
  for(let i=0;i<args.length;i++){
    if(args[i]==='--help'){console.log('node scripts/pikpak-reconcile.mjs --scan runs/<run>/<scan> [--root-path CLOUD_PATH] [--apply]');return;}
    if(args[i]==='--apply'){options.apply=true;continue;}
    if(!['--scan','--root-path'].includes(args[i])||!args[i+1]||args[i+1].startsWith('--'))throw Error('INVALID_OPTIONS');
    options[args[i].slice(2)]=args[++i];
  }
  if(!options.scan)throw Error('MISSING_SCAN');
  const store=await new WorkflowStore(process.cwd()).init();
  const scanDir=await store.safe(options.scan);
  if(path.relative(store.root,scanDir).split(path.sep)[0]!=='runs')throw Error('SCAN_MUST_BE_UNDER_RUNS');
  await store.locked(async()=>{
    await store.recoverUnlocked();
    const startedMs=Date.now(),before=await store.bytes(store.paths.drive_index);
    if(before===null)throw Error('INDEX_MISSING');
    const result=await reconcileInventory({scanDir,existingRows:parseCsv(before),rootPath:options['root-path']});
    const proposalPath=path.join(scanDir,'reconciliation.json');
    const record={...result.summary,index_before_sha256:hash(before),applied:false,changes:result.changes,no_longer_listed:result.no_longer_listed};
    await store.atomic(proposalPath,json(record));
    if(options.apply){
      if(!result.summary.complete)throw Error('INCOMPLETE_SCAN_CANNOT_APPLY');
      const columns=before.replace(/^\uFEFF/,'').split(/\r?\n/,1)[0].split(',');
      const next=serializeIndexRows(result.nextRows,columns);
      const projectFile=await store.safe('state/project.json'),project=await store.read(projectFile);
      const recordRef=path.relative(store.root,proposalPath).split(path.sep).join('/');
      const scanRef=path.relative(store.root,scanDir).split(path.sep).join('/');
      const liveReadback={...result.summary,index_after_sha256:hash(next),reconciliation_ref:recordRef,cloud_writes:0,applied:true};
      if(!result.summary.root_id&&!result.summary.root_path){
        project.organization_intake.latest_cli_recursive_readback=liveReadback;
      } else if(result.summary.root_path==='My Twitter') {
        project.my_twitter.latest_live_inventory_readback={...project.my_twitter.latest_live_inventory_readback,...liveReadback,scan_ref:scanRef,cloud_backend:'official_cli',read_at_utc:result.summary.updated_at_utc};
      }
      project.workflow_optimization.cli_last_reconciliation={scan_ref:scanRef,cloud_backend:'official_cli',updated_at_utc:new Date().toISOString()};
      record.applied=true;record.index_after_sha256=hash(next);record.elapsed_ms=Date.now()-startedMs;
      const txn=await store.prepare('cli_inventory_reconcile',[[store.paths.drive_index,next],[projectFile,json(project)],[proposalPath,json(record)]],{scan_ref:path.relative(store.root,scanDir),index_before_sha256:hash(before)});
      await store.apply(txn);
      if(hash(await store.bytes(store.paths.drive_index))!==record.index_after_sha256)throw Error('INDEX_READBACK_MISMATCH');
    }
    console.log(json({...result.summary,applied:record.applied,elapsed_ms:Date.now()-startedMs,reconciliation_ref:path.relative(store.root,proposalPath)}));
  });
}
main().catch(error=>{console.error(json({error:/^[A-Z_]+$/.test(error.message)?error.message:'RECONCILE_FAILED'}));process.exitCode=1;});
