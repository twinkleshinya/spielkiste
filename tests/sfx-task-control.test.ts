import {listenForTest} from './sfx-test-listener.js';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {creativeContext} from '../src/sfx/CreativeBrief.js';
import {SfxService} from '../src/sfx/SfxService.js';
import {usagePhase,modelJson} from '../src/sfx/ModelUsage.js';
import {editorHarness} from './sfx-edit-preview-ui.test.js';
import {handleSfxRequest} from '../src/ui/sfx-routes.js';
import {modelGatewayError} from '../src/sfx/ModelGatewayError.js';
import {taskCheckpoint,TaskControl} from '../src/sfx/TaskControl.js';
import {runFfmpeg} from '../src/sfx/FfmpegBinaries.js';

export function testCreativeContextNeverSerializesProject(){
 const context=creativeContext({style:'暗黑奇幻',soundRequirements:'吼叫点加风声',assets:[{path:'private-library.wav',data:'x'.repeat(1000000)}],events:[{secret:'private-event'}],workflow:{private:'private-workflow'},signal:{},progress:()=>{}} as any);
 assert.ok(context.length<10000,'creative context contains only explicit brief fields, never a whole project/library');
 assert.doesNotMatch(context,/private-library|private-event|private-workflow/);
 assert.match(context,/吼叫点加风声/);
 const message=modelGatewayError('Gemini',{error:{code:'context_length_exceeded',message:'Bearer secret-fixture'}},400).message;
 assert.match(message,/上下文容量/);assert.doesNotMatch(message,/secret-fixture/);
 assert.match(modelGatewayError('Gemini',{},401).message,/授权/);
}
export async function testTaskResumeWaitsForPauseSave(){
 let entered!:()=>void,release!:()=>void;
 const saving=new Promise<void>(resolve=>{entered=resolve;}),saved=new Promise<void>(resolve=>{release=resolve;});
 let savingPause=false,overlappingWrites=false,completed=false;
 const control=new TaskControl(async state=>{
  if(state==='paused'){savingPause=true;entered();await saved;savingPause=false;}
  if(state==='running'&&savingPause)overlappingWrites=true;
 });
 await control.pause();
 const work=control.run(async()=>{await Promise.all([taskCheckpoint(),taskCheckpoint()]);completed=true;});
 await saving;
 const resume=control.resume();
 try{
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(overlappingWrites,false,'resume must wait for the paused-state save before saving the running state');
  assert.equal(completed,false,'work cannot resume before its paused-state save completes');
 }finally{release();await resume;await work;}
 assert.equal(completed,true);
}
export async function testTaskResumeBeforeCheckpointKeepsRunningState(){
 let entered!:()=>void,release!:()=>void;
 const entering=new Promise<void>(resolve=>{entered=resolve;}),saved=new Promise<void>(resolve=>{release=resolve;});
 const states:string[]=[];
 const control=new TaskControl(async state=>{
  states.push(state);
  if(state==='pausing'){entered();await saved;}
 });
 const pause=control.pause();await entering;
 const resume=control.resume(),checkpoint=control.checkpoint();
 release();await pause;await resume;await checkpoint;
 assert.equal(states.at(-1),'running','a checkpoint reached during resume cannot save a stale paused state after running');
 assert.equal(control.paused,false);
}
export async function testTaskPauseResumeAndTerminate(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-controls-'));const service=new SfxService(root);
 let finishFirst!:()=>void,entered!:()=>void,second=0;
 const first=new Promise<void>(r=>finishFirst=r),started=new Promise<void>(r=>entered=r);
 const run=await service.store.createRun({videoPath:'v.mp4',libraryPath:root});
 try{
  (service as any).launch(run,async()=>{await usagePhase('first',async()=>{entered();await first;});await usagePhase('second',async()=>{second++;});run.status='ready';await service.store.save(run);});
  await started;
  assert.equal(typeof (service as any).controlTask,'function','service exposes real task controls');
  await (service as any).controlTask(run.id,'pause');finishFirst();
  for(let n=0;n<100&&String((await service.status(run.id)).status)!=='paused';n++)await new Promise(r=>setTimeout(r,5));
  assert.equal((await service.status(run.id)).status,'paused');assert.equal(second,0,'no subsequent phase starts while stopped');
  assert.equal((await service.store.readRun(run.id)).status,'paused','pause is saved to disk');
  await (service as any).controlTask(run.id,'resume');
  assert.equal((await service.waitForIdle(run.id)).status,'ready');assert.equal(second,1);
  const finalizing=await service.store.createRun({videoPath:'v.mp4',libraryPath:root});
  let finalStarted!:()=>void,finishFinal!:()=>void;
  const finalStep=new Promise<void>(r=>finishFinal=r),atFinal=new Promise<void>(r=>finalStarted=r);
  (service as any).launch(finalizing,async()=>{finalizing.status='ready';finalizing.progress='保存版本';finalStarted();await finalStep;await taskCheckpoint();await service.store.save(finalizing);});
  await atFinal;await service.controlTask(finalizing.id,'pause');finishFinal();
  for(let n=0;n<100&&(await service.status(finalizing.id)).status!=='paused';n++)await new Promise(r=>setTimeout(r,5));
  await service.controlTask(finalizing.id,'resume');assert.equal((await service.waitForIdle(finalizing.id)).status,'ready','pause during final save must restore ready state');
  const mediaControl=new TaskControl(async()=>{});
  const media=mediaControl.run(()=>runFfmpeg(['-v','error','-re','-f','lavfi','-i','sine=frequency=110','-f','null','-']));
  const rejected=assert.rejects(media);
  await new Promise(r=>setTimeout(r,150));await mediaControl.terminate();await rejected;
  const cancel=await service.store.createRun({videoPath:'v.mp4',libraryPath:root});let requestStarted!:()=>void;
  const request=new Promise<void>(r=>requestStarted=r);const original=globalThis.fetch;
  globalThis.fetch=async(_url,init)=>{requestStarted();return await new Promise<Response>((_resolve,reject)=>{init?.signal?.addEventListener('abort',()=>reject(init.signal?.reason),{once:true});});};
  try{
   (service as any).launch(cancel,async()=>{await modelJson('http://fixture.test',{},'video-timing','gemini-test');cancel.status='ready';});
   await request;await (service as any).controlTask(cancel.id,'terminate');
   assert.equal((await service.waitForIdle(cancel.id)).status,'cancelled','termination aborts in-flight request and never reports ready');
   assert.equal((await service.store.readRun(run.id)).status,'ready','other projects stay untouched');
   await assert.rejects((service as any).controlTask(cancel.id,'resume'),/终止/);
  }finally{globalThis.fetch=original;}
 }finally{finishFirst();await service.waitForIdle(run.id);await fs.rm(root,{recursive:true,force:true});}
}
export async function testTaskControlUi(){
 const ui=await editorHarness();
 assert.equal(typeof ui.$('pause-task').onclick,'function','pause handler exists');
 assert.equal(typeof ui.$('resume-task').onclick,'function');assert.equal(typeof ui.$('terminate-task').onclick,'function');
 const calls:Array<{url:string;body:any}>=[];
 let finishStatus!:(value:any)=>void;
 const resumed=new Promise(resolve=>{finishStatus=resolve;});
 ui.context.fetch=async(url:string,options?:any)=>{
  const body=options?.body?JSON.parse(options.body):undefined;calls.push({url,body});
  let data:any={};
  if(url.endsWith('/control'))data={runId:'task-fixture',status:body.action==='terminate'?'cancelled':body.action==='pause'?'paused':'analyzing'};
  if(url.endsWith('/status'))data=await resumed;
  return {ok:true,json:async()=>data};
 };
 ui.exec('renderTaskControls("task-fixture",{status:"analyzing"})');
 await ui.$('pause-task').onclick();assert.equal(calls.at(-1)?.body.action,'pause');
 assert.equal(ui.$('resume-task').hidden,false);
 const pending=ui.$('resume-task').onclick();
 for(let n=0;n<30&&!calls.some(c=>c.url.endsWith('/status'));n++)await new Promise(r=>setTimeout(r,5));
 assert.equal(ui.$('terminate-task').disabled,false,'resume must release controls while polling');
 await ui.$('terminate-task').onclick();assert.equal(calls.at(-1)?.body.action,'terminate');
 finishStatus({status:'cancelled'});await pending;
 ui.exec('resetToNewProject()');assert.equal(ui.$('task-controls').hidden,true);
 await testTaskControlApi();
}

async function fillOtherGenerationSlots(service:SfxService,root:string,gate:Promise<void>){
 const runs=await Promise.all([1,2].map(n=>service.store.createRun({name:`并行占位${n}`,videoPath:`companion-${n}.mp4`,libraryPath:root})));
 await Promise.all(runs.map(run=>new Promise<void>(entered=>{(service as any).launch(run,async()=>{entered();await gate;run.status='ready';await service.store.save(run);});})));
 return runs;
}

export async function testGenerationQueueWaitsAndKeepsProjectsIndependent(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-generation-queue-')),service=new SfxService(root);
 let release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
 const first=await service.store.createRun({videoPath:'first.mp4',libraryPath:root});
 const second=await service.store.createRun({videoPath:'second.mp4',libraryPath:root});
 const cancelled=await service.store.createRun({videoPath:'cancelled.mp4',libraryPath:root});
 let secondStarted=false,cancelledStarted=false,settled=false,companions:Awaited<ReturnType<typeof fillOtherGenerationSlots>>=[];
 try{
  (service as any).launch(first,async()=>{entered();await gate;first.status='ready';await service.store.save(first);});
  await started;
  companions=await fillOtherGenerationSlots(service,root,gate);
  (service as any).launch(second,async()=>{secondStarted=true;second.status='ready';await service.store.save(second);});
  const waiting=service.waitForIdle(second.id).then(run=>{settled=true;return run;});
  await new Promise(r=>setTimeout(r,40));
  assert.equal(secondStarted,false,'fourth project waits while all three generation slots are occupied');
  assert.equal(settled,false,'waiting for a queued task must wait for its eventual completion');
  assert.match((await service.status(second.id)).progress,/等待/);
  (service as any).launch(cancelled,async()=>{cancelledStarted=true;});
  const cancelledWaiting=service.waitForIdle(cancelled.id);
  await service.controlTask(cancelled.id,'terminate');
  assert.equal((await cancelledWaiting).status,'cancelled','terminating a queued task releases its waiter');
  release();
  assert.equal((await waiting).status,'ready');assert.equal(secondStarted,true);
  assert.equal((await service.waitForIdle(first.id)).videoPath,first.videoPath);
  assert.equal((await service.store.readRun(second.id)).videoPath,second.videoPath);
  assert.equal(cancelledStarted,false,'cancelled queue entries never begin');
 }finally{release();await service.waitForIdle(first.id);await service.waitForIdle(second.id);await Promise.all(companions.map(run=>service.waitForIdle(run.id)));await fs.rm(root,{recursive:true,force:true});}
}

export async function testGenerationQueueExplainsTheBlockingProject(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-queue-status-')),service=new SfxService(root);
 let release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
 const first=await service.store.createRun({name:'掀地板',videoPath:'first.mp4',libraryPath:root});
 const second=await service.store.createRun({name:'拳套三连',videoPath:'second.mp4',libraryPath:root});
 const third=await service.store.createRun({name:'拳套护体',videoPath:'third.mp4',libraryPath:root});
 let companions:Awaited<ReturnType<typeof fillOtherGenerationSlots>>=[];
 try{
  (service as any).launch(first,async()=>{first.progress='Gemini 接触点复核 2/17';entered();await gate;first.status='ready';await service.store.save(first);});
  await started;
  companions=await fillOtherGenerationSlots(service,root,gate);
  (service as any).launch(second,async()=>{second.status='ready';await service.store.save(second);});
  (service as any).launch(third,async()=>{third.status='ready';await service.store.save(third);});
  const status=await service.status(second.id) as any;
  assert.match(status.progress,/掀地板/,'queued work must name the project actually using the generation slot');
  assert.match(status.progress,/接触点复核 2\/17/,'queue progress must reflect the blocking task current stage');
  assert.equal(status.queue.position,1);assert.equal(status.queue.total,2);
  assert.equal(status.queue.activeTasks[0].runId,first.id);
  first.progress='Gemini 接触点复核 3/17';
  assert.match((await service.status(third.id)).progress,/3\/17/,'polling must expose live blocker progress');
  assert.equal((await service.status(third.id) as any).queue.position,2);
  const ui=await editorHarness();ui.exec(`renderTaskControls(${JSON.stringify(second.id)},${JSON.stringify(status)})`);
  assert.match(ui.$('task-control-note').textContent,/掀地板/);
  assert.equal(ui.$('pause-task').hidden,true,'queued tasks are waiting, not running work that can be paused');
  release();await service.waitForIdle(first.id);await service.waitForIdle(second.id);await service.waitForIdle(third.id);
  assert.equal((await service.status(second.id) as any).queue,undefined,'completed work must not retain stale blocker metadata');
 }finally{release();await service.waitForIdle(first.id);await service.waitForIdle(second.id);await service.waitForIdle(third.id);await Promise.all(companions.map(run=>service.waitForIdle(run.id)));await fs.rm(root,{recursive:true,force:true});}
}

export async function testInterruptedQueueDoesNotKeepWaitingAfterRestart(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-queue-restart-'));
 try{
  const service=new SfxService(root),run=await service.store.createRun({videoPath:'v.mp4',libraryPath:root});
  run.status='paused';run.progress='等待其他生成任务完成，完成后会自动开始';
  run.taskControl={state:'paused',stage:run.progress,operation:'analyze-and-render',updatedAt:new Date().toISOString()};
  await service.store.save(run);
  const restarted=new SfxService(root),status=await restarted.status(run.id);
  assert.equal(status.queued,false);assert.equal(status.canResume,true);
  assert.match(status.progress,/中断.*继续/,'a lost in-memory queue must offer recovery instead of waiting for nonexistent work');
  assert.match((await restarted.readRun(run.id)).progress,/中断.*继续/);
  assert.match((await restarted.store.readRun(run.id)).progress,/中断.*继续/,'opening interrupted work persists its recoverable state');
 }finally{await fs.rm(root,{recursive:true,force:true});}
}

export async function testFailedGenerationReleasesItsQueueSlot(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-queue-failure-')),service=new SfxService(root);
 let release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
 const first=await service.store.createRun({videoPath:'first.mp4',libraryPath:root}),second=await service.store.createRun({videoPath:'second.mp4',libraryPath:root});
 let companions:Awaited<ReturnType<typeof fillOtherGenerationSlots>>=[];
 try{
  (service as any).launch(first,async()=>{entered();await gate;throw new Error('描述复核引用了未知点位');});await started;
  companions=await fillOtherGenerationSlots(service,root,gate);
  (service as any).launch(second,async()=>{second.status='ready';await service.store.save(second);});
  assert.equal((await service.status(second.id)).queued,true);
  release();assert.equal((await service.waitForIdle(first.id)).status,'failed');
  assert.equal((await service.waitForIdle(second.id)).status,'ready','a failed model review must release the generation slot');
  assert.equal((await service.status(second.id)).queued,false);
 }finally{release();await service.waitForIdle(first.id);await service.waitForIdle(second.id);await Promise.all(companions.map(run=>service.waitForIdle(run.id)));await fs.rm(root,{recursive:true,force:true});}
}

export async function testFailedTaskCanReconfigureAllInputs(){
 const ui=await editorHarness();
 ui.exec('run.status="failed";run.libraryPaths=[run.libraryPath,"D:/SoundLibrary/Extra"];renderTaskControls(run.id,run);');
 assert.equal(ui.$('reconfigure-task').hidden,false);
 await ui.$('reconfigure-task').onclick();
 assert.equal(ui.$('new-project-setup').hidden,false);
 ui.$('library-path').value='D:/SoundLibrary/New';ui.$('audio-output-mode').value='sfx';
 ui.$('sound-requirements').value='只要吼叫';
 await ui.$('analyze').onclick();
 const request=ui.calls.find(call=>call.url==='/api/sfx/runs');
 assert.ok(request);assert.equal(request.body.parentRunId,ui.context.fixture.id,'retry must link to the failed version');
 assert.equal(request.body.reusePreserved,false);
 assert.equal(request.body.audioOutputMode,'sfx');assert.equal(request.body.soundRequirements,'只要吼叫');
 assert.equal(request.body.libraryPath,'D:/SoundLibrary/New');
 assert.ok(request.body.libraryPaths.includes('D:/SoundLibrary/Extra'),'additional libraries survive failed-run reconfiguration');
 ui.exec('reconfigureFailedRun=true;resetToNewProject()');
 assert.equal(ui.exec('reconfigureFailedRun'),false,'new project must leave failed-run reconfiguration mode');
}

async function testTaskControlApi(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-control-api-')),service=new SfxService(root);
 const server=http.createServer((req,res)=>{void handleSfxRequest(req,res,new URL(req.url!,`http://${req.headers.host}`),service);});
 await listenForTest(server);
 const base=`http://127.0.0.1:${(server.address() as any).port}`;
 const run=await service.store.createRun({videoPath:'v.mp4',libraryPath:root});
 let entered!:()=>void,release!:()=>void;
 const started=new Promise<void>(r=>entered=r),step=new Promise<void>(r=>release=r);
 (service as any).launch(run,async()=>{await usagePhase('fixture-step',async()=>{entered();await step;});run.status='ready';});
 const post=(action:string)=>fetch(`${base}/api/sfx/runs/${run.id}/control`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action})});
 try{
  await started;
  assert.equal((await post('invalid')).status,400);
  assert.equal((await post('pause')).status,202);release();
  for(let n=0;n<100&&(await service.status(run.id)).status!=='paused';n++)await new Promise(r=>setTimeout(r,5));
  assert.equal((await service.status(run.id)).status,'paused');
  assert.equal((await post('resume')).status,202);await service.waitForIdle(run.id);
  const failed=await service.store.createRun({videoPath:'v.mp4',libraryPath:root});
  failed.status='failed';failed.parentRunId=run.id;failed.workflow!.options.description='在吼叫时加入风声';failed.workflow!.operation='augment';await service.store.save(failed);
  let retried:any;
  service.addDescribedEvent=async(id,body)=>{retried={id,body};return {runId:'retry-child'};};
  assert.equal((await service.controlTask(failed.id,'resume')).runId,'retry-child');
  assert.equal(retried.id,run.id);assert.equal(retried.body.description,'在吼叫时加入风声');
 }finally{release();await service.waitForIdle(run.id);await new Promise<void>(r=>server.close(()=>r()));await fs.rm(root,{recursive:true,force:true});}
}
