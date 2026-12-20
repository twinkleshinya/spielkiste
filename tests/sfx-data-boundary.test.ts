import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { StyleProfileSchema, creativeContext } from "../src/sfx/CreativeBrief.js";
import { GeminiAudioSelector } from "../src/sfx/GeminiAudioSelector.js";
import { reviewSourceEdits } from "../src/sfx/GeminiSourceEditor.js";
import { EventSchema, IndexSchema } from "../src/sfx/models.js";
import { fixtureRun } from "./sfx-reaper-export.test.js";
import { CcSwitchAudioProvider } from '../src/sfx/CcSwitchAudioProvider.js';
import { CcSwitchVisionProvider } from '../src/sfx/CcSwitchVisionProvider.js';
import { GeminiVideoProvider } from '../src/sfx/GeminiVideoProvider.js';
import { SfxVideoAnalyzer } from '../src/sfx/SfxVideoAnalyzer.js';
import { SfxService } from '../src/sfx/SfxService.js';
import { createHash } from 'node:crypto';
import { generationFetch } from '../src/sfx/ModelUsage.js';
import { runFfmpeg } from '../src/sfx/FfmpegBinaries.js';
import { AudioLibraryIndexer } from '../src/sfx/AudioLibraryIndexer.js';
import { prepareCandidates } from '../src/sfx/PrepareCandidates.js';
import { prepareDiverseCandidates } from '../src/sfx/CandidatePreparation.js';
import { createPlacements } from '../src/sfx/PlacementEngine.js';
import { SfxRunStore } from '../src/sfx/SfxRunStore.js';
import { SfxRenderer } from '../src/sfx/SfxRenderer.js';
import { MediaTools } from '../src/sfx/MediaTools.js';

export function privateFrameProfile() {
  return StyleProfileSchema.parse({
    version: 1, style: "M71", researchedAt: "2026-12-02", model: "local-review",
    basis: "document-research", summary: "SECRET_INTERNAL_RECIPE",
    references: [{ title: "INTERNAL_DOC", url: "https://example.org/private", excerpt: "SECRET_DOCUMENT_TEXT" }],
    palette: ["SECRET_PALETTE"], avoid: [], actionGuidance: [], searchTerms: ["SECRET_ASSET_CUE"], limitations: "Needs audition",
    projectPolicy: { id: "m71", revision: "test", externalProcessing: "forbidden", audioProcessing: "forbidden",
      visualProcessing: "company-approved", visualInput: "frames-only", requireAudioReview: true,
      rules: [{ scope: "all", requirement: "SECRET_RULE", source: "INTERNAL_DOC" }],
      skills: [{ name: "SECRET_SKILL", branch: "private", cues: ["SECRET_ASSET_CUE"], phases: ["cast"] }] }
  });
}

export function testProjectChannelsAndVisualRedaction() {
  const profile = privateFrameProfile();
  assert.equal((profile.projectPolicy as any).audioProcessing, "forbidden", "audio and visual channels must survive schema validation independently");
  assert.equal((profile.projectPolicy as any).visualInput, "frames-only");
  const prompt = creativeContext({ style: "M71", styleProfile: profile, videoDescription: "人物举手施法", soundRequirements: "只要施法声" });
  assert.ok(prompt.includes("人物举手施法"));
  assert.ok(prompt.includes("只要施法声"));
  for (const secret of ["SECRET_", "INTERNAL_DOC", "example.org/private", '"projectPolicy"']) assert.equal(prompt.includes(secret), false, `private data must stay out of visual prompts: ${secret}`);
  const denied = structuredClone(profile); (denied.projectPolicy as any).visualProcessing = "forbidden";
  assert.throws(() => creativeContext({ styleProfile: denied }), /禁止.*外发/);
}

export async function testPrivateAudioUsesLocalSelectionAndSourceEdits() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sfx-boundary-local-"));
  let externalCalls = 0;
  const forbidden = async (): Promise<any> => { externalCalls++; throw new Error("must not call audio model or prepare upload samples"); };
  try {
    const profile = privateFrameProfile();
    const asset = { id: "a", path: path.join(root, "roar.wav"), relativePath: "roar.wav", fileName: "roar.wav", size: 1, mtimeMs: 1, tags: ["roar"], usable: true, duration: 2, onset: 0, rmsDb: -20, peakDb: -5 };
    const event = EventSchema.parse({ id: "e", start: 1, end: 2, type: "roar", query: "roar", description: "张嘴发声", category: "foley", confidence: .9, source: "vision", requiresHumanReview: false, candidates: [{ assetId: "a", score: 5, reason: "local name match" }] });
    const index = IndexSchema.parse({ version: 1, root, generatedAt: "now", assets: [asset], warnings: [], styleProfile: profile });
    const selector = new GeminiAudioSelector({ model: "forbidden-model", initialize: forbidden, describe: forbidden, choose: forbidden, discover: forbidden }, { sample: forbidden });
    const report = await selector.select([event], index, { outputDir: root, cacheDir: root });
    assert.equal(report.model, "local-name-acoustics");
    assert.equal(report.selectedLayers, 1);
    assert.equal(report.analyzedAssets, 0, "local measurement must not be reported as a Gemini audition");
    assert.equal(event.layers?.[0].candidates[0].assetId, "a");
    assert.equal(event.requiresHumanReview, true, "local names and acoustic measurements cannot certify project timbre");
    const run = fixtureRun(root); run.styleProfile = profile;
    const edited = await reviewSourceEdits(run, { model: "forbidden-model", editSources: forbidden }, { sample: forbidden }, root);
    assert.equal(edited.model, "local-bounded");
    assert.ok(edited.decisions.length);
    assert.ok(edited.decisions.every(d => d.basis === "local-bounded"));
    assert.ok(run.placements.filter(p => edited.decisions.some(d => d.placementId === p.id)).every(p => p.fadeIn > 0 && p.fadeOut > 0));
    assert.equal(externalCalls, 0, "private selection and source edits never initialize or invoke a remote audio model");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

export async function testPrivateProvidersAndFullVideoFailClosed(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-boundary-provider-'));
  const previousFetch=globalThis.fetch;let requests=0;
  globalThis.fetch=(async()=>{requests++;throw Error('network must not be reached');}) as typeof fetch;
  try{
    const brief={styleProfile:privateFrameProfile()};
    const audio=new (CcSwitchAudioProvider as any)(undefined,undefined,brief);
    await assert.rejects(()=>audio.describe([{assetId:'private',data:'PRIVATE_AUDIO_BYTES',format:'wav',segments:[{start:0,end:1}]}]),/禁止.*外发/);
    await assert.rejects(()=>audio.discover([],[{assetId:'private',fileName:'SECRET.wav',relativePath:'SECRET/PATH.wav'}]),/禁止.*外发/);
    await assert.rejects(()=>audio.choose([{creativeBrief:brief,taskId:'private'}]),/禁止.*外发/);
    await assert.rejects(()=>audio.editSources([],[]),/禁止.*外发/);
    await assert.rejects(()=>new (GeminiVideoProvider as any)(brief).describeVideo('private-video.mp4',[]),/禁止.*外发/);
    let fullVideoCalls=0;
    const media:any={inspect:async()=>({duration:1,hasAudio:true}),scenes:async()=>[],thumbnail:async()=>path.join(root,'frame.jpg')};
    const provider:any={kind:'gemini',describeVideo:async()=>{fullVideoCalls++;return [];},describe:async()=>[]};
    await assert.rejects(()=>new SfxVideoAnalyzer(media,provider).analyze('private.mp4',root,brief),/禁止.*外发/);
    assert.equal(fullVideoCalls,0,'analyzer blocks the full-video interface before entering the adapter');
    assert.equal(requests,0,'private data must be rejected before opening a network request');
  }finally{globalThis.fetch=previousFetch;await fs.rm(root,{recursive:true,force:true});}
}

export async function testPrivateServiceSelectsLocallyAndKeepsStyleLocal(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-boundary-service-'));
  let audioFactories=0,styleRequests=0;
  try{
    const profile=privateFrameProfile();
    await fs.mkdir(path.join(root,'style-profiles','project-styles'),{recursive:true});
    await fs.writeFile(path.join(root,'style-profiles','project-styles','m71.json'),JSON.stringify(profile));
    const service=new SfxService(root,()=>{audioFactories++;throw Error('audio selector must not be constructed');});
    (service.styles as any).synthesize=async()=>{styleRequests++;throw Error('private style must not be synthesized remotely');};
    const direction=await service.checkStyleDirection({style:'M71'},{model:'test'});
    assert.equal(direction.styleProfile?.projectPolicy?.id,'m71');
    const run=fixtureRun(root);run.styleProfile=profile;run.selectionScope='selective';
    run.assets=run.assets.map(a=>({...a,rmsDb:-20,peakDb:-5,onset:0,acoustics:{version:1 as const,fingerprint:a.id,sampledStart:0,sampledDuration:1,energyEnd:1,activeDuration:1,centroid:700,bands:[1,0,0],envelope:[1,.5],label:'measured locally'}}));
    run.events=[EventSchema.parse({...run.events[0],candidates:[{assetId:'boss-roar',score:5,reason:'local'}],layers:[{id:'main',role:'foley',query:'roar',offset:0,candidates:[{assetId:'boss-roar',score:5,reason:'local'}]}]})];
    await (service as any).selectAudio(run);
    assert.equal(run.selectionReport?.model,'local-name-acoustics');
    assert.equal(run.selectionReport?.scope,'full');
    assert.ok(run.events[0].layers?.[0].candidates.length);
    assert.equal(audioFactories,0);assert.equal(styleRequests,0);
  }finally{await fs.rm(root,{recursive:true,force:true});}
}

export async function testPrivateUnifiedBoundaryAndReport(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-boundary-report-'));
  const modulePath='../src/sfx/DataBoundary.js';const dataBoundary:any=await import(modulePath);
  const previousFetch=globalThis.fetch;const received:any[]=[];
  globalThis.fetch=(async(url:any,init:any)=>{received.push({url:String(url),body:JSON.parse(init.body)});return new Response(JSON.stringify({model:'gemini-test',choices:[{message:{content:'{"events":[]}'}}]}),{status:200,headers:{'content-type':'application/json'}});}) as typeof fetch;
  const envKeys=['SFX_CCSWITCH_BASE_URL','SFX_CCSWITCH_BEARER','SFX_CCSWITCH_MODEL','SFX_CCSWITCH_WIRE_API','SFX_AI_CONFIG_PATH'];
  const before=new Map(envKeys.map(key=>[key,process.env[key]]));
  try{
    process.env.SFX_CCSWITCH_BASE_URL='http://127.0.0.1:9876/v1';process.env.SFX_CCSWITCH_BEARER='SECRET_TEST_AUTH';process.env.SFX_CCSWITCH_MODEL='gemini-test';process.env.SFX_CCSWITCH_WIRE_API='chat_completions';process.env.SFX_AI_CONFIG_PATH=path.join(root,'none.json');
    const frame=path.join(root,'frame.jpg'),bytes=Buffer.from('synthetic-frame-bytes');await fs.writeFile(frame,bytes);
    await dataBoundary.withProjectDataBoundary({id:'test-run',styleProfile:privateFrameProfile()},root,'test',async()=>{
      const vision=new (CcSwitchVisionProvider as any)('gemini-test','high',{styleProfile:privateFrameProfile()});
      await vision.analyzeFrames([{start:1.25,end:1.5,thumbnail:frame}],creativeContext({styleProfile:privateFrameProfile(),videoDescription:'人物举手'}));
      await assert.rejects(()=>generationFetch('http://127.0.0.1:9876/audio',{method:'POST',body:JSON.stringify({messages:[{content:[{type:'input_audio',input_audio:{data:'SECRET_AUDIO',format:'wav'}}]}]})}),/禁止.*外发/);
      await assert.rejects(()=>generationFetch('http://127.0.0.1:9876/untyped',{method:'POST',body:JSON.stringify({catalogue:[{fileName:'SECRET.wav',relativePath:'private/library'}]})}),/禁止.*外发/);
      await assert.rejects(()=>generationFetch('http://127.0.0.1:9876/upload',{method:'POST',body:Buffer.from('PRIVATE_VIDEO') as any}),/禁止.*外发/);
    });
    assert.equal(received.length,1,'only the authorized visual frame request may leave the process');
    assert.equal(JSON.stringify(received).includes('SECRET_'),false);
    const text=await fs.readFile(path.join(root,'data-boundary-report.json'),'utf8'),report=JSON.parse(text);
    assert.equal(report.requests.length,1);assert.equal(report.blocked.length,3);
    assert.equal(report.audioMaterialsSent,false);assert.equal(report.fullVideoUploaded,false);assert.equal(report.libraryMetadataSent,false);
    assert.equal(report.requests[0].frames[0].time,1.25);
    assert.equal(report.requests[0].frames[0].sha256,createHash('sha256').update(bytes).digest('hex'));
    for(const secret of ['SECRET_TEST_AUTH','SECRET_AUDIO','PRIVATE_VIDEO','synthetic-frame-bytes'])assert.equal(text.includes(secret),false,'audit report must contain evidence without storing payloads or secrets');
    await dataBoundary.withProjectDataBoundary({id:'second-run',styleProfile:privateFrameProfile()},root,'repeat',async()=>{});
    assert.equal((await fs.readdir(path.join(root,'data-boundary-history'))).length,2,'each operation keeps its own audit history');
  }finally{
    globalThis.fetch=previousFetch;for(const [key,value]of before)if(value===undefined)delete process.env[key];else process.env[key]=value;
    await fs.rm(root,{recursive:true,force:true});
  }
}

export async function testPrivateSupplementAndReselectStayLocal(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-private-edit-'));
  const previousFetch=globalThis.fetch;let network=0,audioFactories=0,renders=0;
  globalThis.fetch=(async()=>{network++;throw Error('test must not use network');}) as typeof fetch;
  try{
    const video=path.join(root,'synthetic.mp4'),audio=path.join(root,'impact.wav');
    await runFfmpeg(['-v','error','-y','-f','lavfi','-i','color=c=blue:s=160x90:r=24:d=3','-c:v','libx264','-pix_fmt','yuv420p',video],{});
    await runFfmpeg(['-v','error','-y','-f','lavfi','-i','sine=frequency=150:duration=0.5','-c:a','pcm_s16le',audio],{});
    const stats=await fs.stat(audio);
    const assets=(await new AudioLibraryIndexer().indexDirectory(root)).assets.filter(a=>a.path===audio);
    Object.assign(assets[0],{duration:.5,onset:0,rmsDb:-20,peakDb:-5,size:stats.size,acoustics:{version:1,fingerprint:'synthetic',sampledStart:0,sampledDuration:.5,energyEnd:.5,activeDuration:.5,centroid:150,bands:[1,0,0],envelope:[1,.5],label:'synthetic measured audio'}});
    const timing={locateEvents:async()=>({events:[{start:1,end:1.2,type:'impact',description:'物体落地',query:'impact',category:'impact',phase:'contact',confidence:.9,evidence:'synthetic test timing'}]}),locateEvent:async()=>({start:1,end:1.2,confidence:.9,evidence:'synthetic test timing',timingPrecision:.033})};
    const media:any={sampleFrames:async(_file:string,start:number,end:number)=>[{start,end,thumbnail:'synthetic-frame.jpg'}]};
    const renderer={renderPreview:async(run:any,outputDir:string)=>{renders++;await fs.mkdir(outputDir,{recursive:true});const preview=path.join(outputDir,'preview.mp4'),wav=path.join(outputDir,'preview.wav');await fs.copyFile(video,preview);await fs.copyFile(audio,wav);return {video:preview,audio:wav,revision:run.revision};}};
    const service=new SfxService(path.join(root,'output'),()=>{audioFactories++;throw Error('private edit must not construct audio model');},()=>timing,()=>media,()=>renderer);
    const source=await service.store.createRun({videoPath:video,libraryPath:root,workflowPreset:'custom',audioOutputMode:'sfx',aiSelection:true,autoMix:true,originalGainDb:-60});
    source.workflow!.requestedModel='legacy-fixture';
    Object.assign(source,{status:'ready',duration:3,styleProfile:privateFrameProfile(),scenes:[{start:0,end:3}],assets,events:[EventSchema.parse({id:'original',start:.1,end:.4,type:'impact',description:'物体触地',query:'impact',category:'impact',phase:'contact',confidence:.9,source:'vision',requiresHumanReview:true,candidates:[{assetId:assets[0].id,score:5,reason:'local'}]})]});
    source.placements=createPlacements(source.events,source.assets,source.duration,source);assert.ok(source.placements.length);
    await service.store.save(source);
    const added=await service.addDescribedEvent(source.id,{revision:source.revision,description:'物体再次落地的撞击声'});
    const supplemented=await service.waitForIdle(added.runId);
    assert.equal(supplemented.status,'ready',supplemented.error);
    assert.equal(supplemented.events.length,2);
    assert.equal(supplemented.selectionReport?.processing,'local');
    assert.ok(supplemented.placements.length>source.placements.length);
    assert.deepEqual(supplemented.placements.find(p=>p.id===source.placements[0].id),source.placements[0],'supplement preserves parent material and edit');
    const selected=await service.reselect(supplemented.id,{revision:supplemented.revision,autoRender:true});
    const reselected=await service.waitForIdle(selected.runId);
    assert.equal(reselected.status,'ready',reselected.error);
    assert.equal(reselected.selectionReport?.processing,'local');assert.equal(reselected.sourceReview?.model,'local-bounded');
    for(const id of [supplemented.id,reselected.id]){
      const report=JSON.parse(await fs.readFile(path.join(service.store.directory(id),'data-boundary-report.json'),'utf8'));
      assert.equal(report.audioMaterialsSent,false);assert.equal(report.libraryMetadataSent,false);assert.equal(report.fullVideoUploaded,false);
    }
    assert.equal(renders,1);assert.equal(audioFactories,0);assert.equal(network,0);
    assert.ok(reselected.render?.video);assert.equal((await new MediaTools().inspect(reselected.render!.video)).hasAudio,true);
    assert.doesNotMatch(reselected.progress,/Gemini.*选材/,'local selection must not claim Gemini auditioned materials');
  }finally{globalThis.fetch=previousFetch;await fs.rm(root,{recursive:true,force:true});}
}

export async function testPrivateLocalPreviewRendersWithoutNetwork(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-private-render-'));
  const previousFetch=globalThis.fetch;let requests=0;
  globalThis.fetch=(async()=>{requests++;throw Error('local media must not use network');}) as typeof fetch;
  try{
    const video=path.join(root,'video.mp4'),audio=path.join(root,'impact.wav');
    await runFfmpeg(['-v','error','-y','-f','lavfi','-i','color=c=blue:s=160x90:r=24:d=2','-c:v','libx264','-pix_fmt','yuv420p',video],{});
    await runFfmpeg(['-v','error','-y','-f','lavfi','-i','sine=frequency=150:duration=0.7','-c:a','pcm_s16le',audio],{});
    const store=new SfxRunStore(path.join(root,'runs'));
    const run=await store.createRun({videoPath:video,libraryPath:root,analysisMode:'scene',workflowPreset:'custom',name:'private synthetic media',autoMix:true,audioOutputMode:'sfx'});
    run.workflow!.requestedModel='legacy-fixture';
    run.duration=2;run.styleProfile=privateFrameProfile();run.status='ready';run.originalMuted=true;
    const modulePath='../src/sfx/DataBoundary.js';const dataBoundary:any=await import(modulePath);
    await dataBoundary.withProjectDataBoundary(run,store.directory(run.id),'local-test',async()=>{
      const index=await new AudioLibraryIndexer().indexDirectory(root);index.styleProfile=run.styleProfile;index.audioOutputMode='sfx';run.assets=index.assets;
      const asset=run.assets.find(a=>a.fileName==='impact.wav')!;
      run.events=[EventSchema.parse({id:'impact',start:.5,end:.7,type:'impact',phase:'contact',actor:'player',query:'impact',description:'合成素材测试',category:'impact',confidence:.9,source:'manual',candidates:[{assetId:asset.id,score:5,reason:'local'}],layers:[{id:'main',role:'impact',offset:0,query:'impact',candidates:[{assetId:asset.id,score:5,reason:'local'}]}],requiresHumanReview:true})];
      await prepareCandidates(run.events,index);await prepareDiverseCandidates(run.events,index,store.directory(run.id));
      const forbidden=async():Promise<any>=>{throw Error('private material cannot reach audio model');};
      run.selectionReport=await new GeminiAudioSelector({model:'forbidden',initialize:forbidden,describe:forbidden,choose:forbidden},{sample:forbidden}).select(run.events,index,{outputDir:store.directory(run.id),cacheDir:root});
      run.placements=createPlacements(run.events,run.assets,run.duration,run);
      assert.equal(run.placements.length,1);
      await reviewSourceEdits(run,{model:'forbidden',editSources:forbidden},{sample:forbidden},store.directory(run.id));
      run.render=await new SfxRenderer().renderPreview(run,store.directory(run.id));
      await store.save(run);
    });
    const result=await new MediaTools().inspect(run.render!.video);
    assert.ok(result.hasAudio);assert.ok(Math.abs(result.duration-2)<.1);
    const {stderr}=await runFfmpeg(['-hide_banner','-i',run.render!.audio,'-af','volumedetect','-f','null','-'],{});
    const level=Number(/max_volume:\s*([-\d.]+)/.exec(stderr)?.[1]);assert.ok(Number.isFinite(level)&&level>-65,'preview must contain audible non-silent material');
    const report=JSON.parse(await fs.readFile(path.join(store.directory(run.id),'data-boundary-report.json'),'utf8'));
    assert.equal(report.requests.length,0);assert.equal(report.audioMaterialsSent,false);assert.equal(report.fullVideoUploaded,false);
    assert.equal((await store.readRun(run.id)).selectionReport?.processing,'local');assert.equal(requests,0);
  }finally{globalThis.fetch=previousFetch;await fs.rm(root,{recursive:true,force:true});}
}
