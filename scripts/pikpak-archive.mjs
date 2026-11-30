#!/usr/bin/env node
import fs from 'node:fs/promises';
import {WorkflowStore} from './lib/workflow-store.mjs';
import {normalizeArchiveManifest,archiveActions,executeArchive} from './lib/pikpak-archive.mjs';
async function main(){
  const args=process.argv.slice(2),options={apply:false};
  for(let i=0;i<args.length;i++){
    if(args[i]==='--help'){console.log('node scripts/pikpak-archive.mjs --manifest runs/<run>/manifest.json [--apply]\nDefault: structural plan only. --apply: current cloud preflight, phase/lease gates, intent and readback.');return;}
    if(args[i]==='--apply'){options.apply=true;continue;}
    if(args[i]!=='--manifest'||!args[i+1])throw Error('INVALID_OPTIONS');options.manifest=args[++i];
  }
  if(!options.manifest)throw Error('MISSING_MANIFEST');
  const store=await new WorkflowStore(process.cwd()).init();
  const manifest=normalizeArchiveManifest(JSON.parse(await fs.readFile(await store.safe(options.manifest),'utf8')));
  if(options.apply){console.log(JSON.stringify(await executeArchive(store,manifest,{coordinator:true}),null,2));return;}
  const actions=archiveActions(manifest);
  console.log(JSON.stringify({structural_plan_only:true,current_cloud_preflight_performed:false,task_id:manifest.task_id,actions,root_move_unsupported:actions.some(a=>a.kind==='move'&&a.after.parent_id==='')},null,2));
}
main().catch(error=>{console.error(JSON.stringify({error:/^[A-Z_]+$/.test(error.message)?error.message:'ARCHIVE_FAILED'}));process.exitCode=1;});
