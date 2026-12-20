import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {SfxService} from '../src/sfx/SfxService.js';
import {taskCheckpoint,taskSignal} from '../src/sfx/TaskControl.js';
import {runFfmpeg} from '../src/sfx/FfmpegBinaries.js';
import {SfxRenderer} from '../src/sfx/SfxRenderer.js';

const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>resolve=done);return {promise,resolve};};
async function eventually(check:()=>boolean,message:string){for(let n=0;n<150&&!check();n++)await new Promise(done=>setTimeout(done,5));assert.ok(check(),message);}

export async function testThreeProjectsGenerateConcurrently(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-three-projects-')),service=new SfxService(root);
 const gates=Array.from({length:6},deferred),started:number[]=[],finished:number[]=[];
 const runs=await Promise.all(gates.map((_,n)=>service.store.createRun({name:`并发项目${n+1}`,videoPath:`video-${n}.mp4`,libraryPath:root})));
 let active=0,peak=0;
 try{
  for(const [n,run]of runs.entries())(service as any).launch(run,async()=>{
   active++;peak=Math.max(peak,active);started.push(n);
   try{await gates[n].promise;run.status='ready';await service.store.save(run);finished.push(n);}finally{active--;}
  });
  await eventually(()=>started.length>=3,'the first three projects must all start before any finishes');
  assert.deepEqual(started,[0,1,2]);assert.equal(peak,3);
  const first=await service.status(runs[0].id) as any,queued=await service.status(runs[3].id) as any;
  assert.deepEqual(first.generation,{limit:3,active:3,queued:3});
  assert.equal(queued.queued,true);assert.equal(queued.queue.position,1);assert.equal(queued.queue.activeTasks.length,3);
  assert.equal((await service.status(runs[5].id) as any).queue.position,3);
  gates[1].resolve();await service.waitForIdle(runs[1].id);
  await eventually(()=>started.length===4,'one completion must admit exactly one queued project');
  assert.deepEqual(started,[0,1,2,3]);
  gates[0].resolve();gates[2].resolve();
  await Promise.all([service.waitForIdle(runs[0].id),service.waitForIdle(runs[2].id)]);
  await eventually(()=>started.length===6,'simultaneous completion must drain the queue without duplicate starts');
  assert.deepEqual(started,[0,1,2,3,4,5]);assert.equal(peak,3);
  for(const gate of gates)gate.resolve();
  const results=await Promise.all(runs.map(run=>service.waitForIdle(run.id)));
  assert.ok(results.every(run=>run.status==='ready'));assert.equal(new Set(finished).size,6);
  assert.deepEqual((await service.status(runs[0].id) as any).generation,{limit:3,active:0,queued:0});
  assert.deepEqual(results.map(run=>run.videoPath),runs.map(run=>run.videoPath));
 }finally{for(const gate of gates)gate.resolve();await Promise.all(runs.map(run=>service.waitForIdle(run.id)));await fs.rm(root,{recursive:true,force:true});}
}

export async function testConcurrentTaskControlsStayIndependent(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-three-controls-')),service=new SfxService(root);
 const gates=Array.from({length:5},deferred),started=new Set<number>(),signals=new Map<number,AbortSignal>();
 const runs=await Promise.all(gates.map((_,n)=>service.store.createRun({name:`独立项目${n}`,videoPath:`v${n}.mp4`,libraryPath:root})));
 try{
  for(const [n,run]of runs.entries())(service as any).launch(run,async()=>{
   const signal=taskSignal()!;signals.set(n,signal);started.add(n);
   await new Promise<void>((resolve,reject)=>{const abort=()=>reject(signal.reason);signal.addEventListener('abort',abort,{once:true});gates[n].promise.then(()=>{signal.removeEventListener('abort',abort);resolve();});});
   await taskCheckpoint();if(n===2)throw Error('only this project fails');run.status='ready';await service.store.save(run);
  });
  await eventually(()=>started.size===3,'three independent controls must be running');
  assert.equal(new Set(signals.values()).size,3,'projects must have distinct cancellation signals');
  await service.controlTask(runs[0].id,'pause');gates[0].resolve();
  for(let n=0;n<150&&(await service.status(runs[0].id)).status!=='paused';n++)await new Promise(done=>setTimeout(done,5));
  assert.equal((await service.status(runs[0].id)).status,'paused');
  await service.controlTask(runs[1].id,'terminate');
  assert.equal((await service.waitForIdle(runs[1].id)).status,'cancelled');
  await eventually(()=>started.has(3),'cancelling one active project must admit the next queued one');
  assert.equal(signals.get(0)!.aborted,false);assert.equal(signals.get(2)!.aborted,false);
  gates[2].resolve();assert.equal((await service.waitForIdle(runs[2].id)).status,'failed');
  await eventually(()=>started.has(4),'a failed project must also free its slot');
  await service.controlTask(runs[0].id,'resume');
  for(const gate of gates)gate.resolve();
  const results=await Promise.all(runs.map(run=>service.waitForIdle(run.id)));
  assert.deepEqual(results.map(run=>run.status),['ready','cancelled','failed','ready','ready']);
 }finally{for(const gate of gates)gate.resolve();for(const run of runs)if((service as any).controls.get(run.id)?.paused)await service.controlTask(run.id,'resume');await Promise.all(runs.map(run=>service.waitForIdle(run.id)));await fs.rm(root,{recursive:true,force:true});}
}

export async function testFfmpegLimitsDecoderEncoderAndFilterThreads(){
 const binaries:any=await import('../src/sfx/FfmpegBinaries.js');
 assert.equal(typeof binaries.boundedFfmpegArgs,'function','media invocations must bound thread use for three concurrent projects');
 const args=['-y','-i','video.mp4','-ss','1','-i','audio.wav','-c:v','libx264','preview.mp4'];
 const result:string[]=binaries.boundedFfmpegArgs(args);
 assert.deepEqual(args,['-y','-i','video.mp4','-ss','1','-i','audio.wav','-c:v','libx264','preview.mp4'],'caller args remain unchanged');
 assert.equal(result.filter(arg=>arg==='-threads').length,3,'limit both inputs and the output');
 for(const index of result.flatMap((arg,n)=>arg==='-i'?[n]:[]))assert.deepEqual(result.slice(index-2,index),['-threads','2']);
 assert.ok(result.lastIndexOf('-threads')>result.lastIndexOf('-i'));
 assert.deepEqual(result.slice(result.indexOf('-filter_threads'),result.indexOf('-filter_threads')+2),['-filter_threads','2']);
 assert.deepEqual(result.slice(result.indexOf('-filter_complex_threads'),result.indexOf('-filter_complex_threads')+2),['-filter_complex_threads','2']);
 assert.equal(result.at(-1),'preview.mp4');
 const explicit=binaries.boundedFfmpegArgs(['-threads','4','-filter_threads','1','-i','input.wav','output.wav']);
 assert.equal(explicit.filter((arg:string)=>arg==='-threads').length,1);assert.equal(explicit.filter((arg:string)=>arg==='-filter_threads').length,1);
 assert.deepEqual(binaries.boundedFfmpegArgs(['-version']),['-version']);
 assert.deepEqual(binaries.ffmpegInvocation(['__ffprobe__','-v','error','a.wav']).args,['-v','error','a.wav']);
 assert.deepEqual(binaries.ffmpegInvocation(args).args,result,'actual media launcher must apply the policy');
}

export async function testLocalWorkPoolFifoCancellationAndFailure(){
 const {LocalWorkPool}=await import('../src/sfx/'+'LocalWorkPool.js');
 const pool=new LocalWorkPool(2),gates=Array.from({length:5},deferred),started:number[]=[],abort=new AbortController();
 let active=0,peak=0;
 const jobs=gates.map((gate,n)=>pool.run(async()=>{started.push(n);active++;peak=Math.max(peak,active);try{await gate.promise;if(n===0)throw Error('local processing failure');return n;}finally{active--; }},n===2?abort.signal:undefined));
 const settled=Promise.allSettled(jobs);
 try{
  await eventually(()=>started.length===2,'local work must fill only its available slots');
  abort.abort(Error('cancel queued media'));gates[0].resolve();
  await eventually(()=>started.length===3,'failed work must admit the next noncancelled item');
  assert.deepEqual(started,[0,1,3]);gates[1].resolve();
  await eventually(()=>started.length===4,'the remaining job must start in FIFO order');
  assert.deepEqual(started,[0,1,3,4]);assert.equal(peak,2);
  for(const gate of gates)gate.resolve();
  const results=await settled;assert.deepEqual(results.map(result=>result.status),['rejected','fulfilled','rejected','fulfilled','fulfilled']);
  assert.equal(await pool.run(async()=>42),42,'all permits return after completion, failure and cancellation');
  await assert.rejects(()=>pool.run(async()=>{throw Error('cancelled work must never execute');},abort.signal),/cancel queued media/);
 }finally{for(const gate of gates)gate.resolve();await settled;}
}

export async function testThreeConcurrentProjectsRenderPlayablePreviews(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-three-real-previews-')),service=new SfxService(path.join(root,'output'));
 try{
  const video=path.join(root,'silent.mp4'),audio=path.join(root,'action.wav');
  await runFfmpeg(['-v','error','-y','-f','lavfi','-i','color=c=blue:s=160x90:r=24:d=2','-c:v','libx264','-pix_fmt','yuv420p',video]);
  await runFfmpeg(['-v','error','-y','-f','lavfi','-i','sine=frequency=330:duration=1',audio]);
  const runs=await Promise.all([0,1,2].map(n=>service.store.createRun({name:`真实并发${n}`,videoPath:video,libraryPath:root,workflowPreset:"custom",analysisMode:"scene",aiSelection:false,autoMix:false})));
  for (const run of runs) run.workflow!.requestedModel = "legacy-fixture";
  const barrier=deferred();let entered=0;
  for(const [n,run]of runs.entries()){
   const start=.2+n*.25;
   Object.assign(run,{duration:2,originalMuted:true,autoMix:false,status:'rendering',assets:[{id:'tone',path:audio,fileName:'action.wav',relativePath:'action.wav',size:1,mtimeMs:1,tags:[],usable:true,duration:1,onset:0,rmsDb:-21,peakDb:-18}],events:[{id:'event',start,end:start+.6,type:'impact',description:'本地测试声音',query:'impact',category:'impact',confidence:1,source:'manual',requiresHumanReview:false,candidates:[]}],placements:[{id:'placement',eventId:'event',assetId:'tone',start,duration:.6,sourceOffset:0,gainDb:-8,fadeIn:.01,fadeOut:.04,category:'impact',enabled:true}]});
   (service as any).launch(run,async()=>{entered++;if(entered===3)barrier.resolve();await barrier.promise;run.render=await new SfxRenderer().renderPreview(run,service.store.directory(run.id),{preserveSavedMix:true});run.status='ready';await service.store.save(run);});
  }
  try{await eventually(()=>entered===3,'all three real renders must start before any render completes');}finally{barrier.resolve();}
  const results=await Promise.all(runs.map(run=>service.waitForIdle(run.id)));
  for(const run of results){
   assert.equal(run.status,'ready',run.error);
   const {stdout}=await runFfmpeg(['__ffprobe__','-v','error','-show_streams','-show_format','-of','json',run.render!.video]);
   const meta=JSON.parse(stdout);assert.ok(meta.streams.some((stream:any)=>stream.codec_type==='audio'));assert.ok(meta.streams.some((stream:any)=>stream.codec_type==='video'));assert.ok(Math.abs(Number(meta.format.duration)-2)<.15);
   const during=await runFfmpeg(['-hide_banner','-i',run.render!.audio,'-af',`atrim=start=${run.placements[0].start+.08}:end=${run.placements[0].start+.4},volumedetect`,'-f','null','-']);
   assert.doesNotMatch(during.stderr,/max_volume: -inf/,'each project must contain its own audible placement');
   const before=await runFfmpeg(['-hide_banner','-i',run.render!.audio,'-af',`atrim=start=0:end=${run.placements[0].start-.05},volumedetect`,'-f','null','-']);
   assert.match(before.stderr,/max_volume: -91| -inf/,'concurrent rendering must preserve the project placement time');
  }
  assert.equal(new Set(results.map(run=>run.render!.video)).size,3,'projects never overwrite each other previews');
 }finally{await fs.rm(root,{recursive:true,force:true});}
}

export async function testConcurrentProjectVersionRegistrationKeepsHistory(){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-concurrent-history-')),service=new SfxService(root);
 try{
  const projectId=crypto.randomUUID();
  const runs=await Promise.all([0,1,2].map(n=>service.store.createRun({projectId,name:`版本${n}`,videoPath:'same.mp4',libraryPath:root})));
  for(const [n,run]of runs.entries()){run.status='ready';run.createdAt=`2026-12-02T10:00:0${n}.000Z`;await service.store.save(run);}
  const write=(service.projects as any).writeProjectFiles.bind(service.projects);
  (service.projects as any).writeProjectFiles=async(project:any,version:any)=>{if(version.runId===runs[0].id)await new Promise(done=>setTimeout(done,40));return write(project,version);};
  const saves=await Promise.allSettled(runs.map(run=>service.projects.registerRun(run)));
  assert.ok(saves.every(result=>result.status==='fulfilled'),`concurrent version saves must not race: ${saves.filter(result=>result.status==='rejected').map(result=>result.reason).join('; ')}`);
  const project=await service.projects.project(projectId),versions=await service.projects.listVersions(projectId);
  assert.equal(project.versionCount,3,'concurrent saves must count all versions');
  assert.equal(project.currentRunId,runs[2].id,'latest version stays current regardless of concurrent completion');
  assert.equal(versions.length,3);assert.equal(project.git,'local-only');
 }finally{await fs.rm(root,{recursive:true,force:true});}
}
