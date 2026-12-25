import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {applyAccents,archiveFile,buildScore,deliverWorkflow,meterManifest,measureScore,usesScore,quantizeScore} from '../src/sfx/AudioWorkflow.js';
import {SfxRunStore} from '../src/sfx/SfxRunStore.js';
import {SfxRenderer} from '../src/sfx/SfxRenderer.js';
import {runFfmpeg} from '../src/sfx/FfmpegBinaries.js';
import {createPlacements} from '../src/sfx/PlacementEngine.js';
import {referencePalette,applyProjectReference} from '../src/sfx/ProjectSoundReference.js';
import {EventSchema} from '../src/sfx/models.js';

export async function testAstraEngineering(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'spielkiste-score-'));
  const videoPath=path.join(root,'test.mp4');
  const store=new SfxRunStore(path.join(root,'runs'));
  try{
    const make=(source:string,args:string[],file:string)=>runFfmpeg(['-loglevel','error','-f','lavfi','-i',source,...args,file]);
    await make('color=c=navy:s=256x144:r=30:d=1.5',['-c:v','libx264'],videoPath);
    const run=await store.createRun({videoPath,libraryPath:root,workflowPreset:'custom',analysisMode:'scene',aiSelection:false,autoMix:true,name:'重音测试',audioOutputMode:'sfx'});
    if (run.workflow) run.workflow.requestedModel='legacy-fixture';
    assert.equal(usesScore(run),false,'old runs must not migrate on open');
    run.workflow!.options.audioWorkflow='1.0.0';
    run.duration=1.5;
    const folder=store.directory(run.id);
    for(const [id,channels,rate] of [['mono',1,44100],['dual',2,48000],['stereo',2,48000]] as const){
      const fileName='impact_'+id+'.wav',file=path.join(root,fileName);
      const source=id==='stereo'?'aevalsrc=0.35*sin(2*PI*277*t)|0.2*sin(2*PI*593*t):s=48000:d=0.6':'sine=f=444:d=0.6';
      await make(source,['-af','adelay=180:all=1','-ac',String(channels),'-ar',String(rate),'-c:a','pcm_s24le'],file);
      const {size,mtimeMs}=await fs.stat(file);
      run.assets.push({id,path:file,relativePath:fileName,fileName,size,mtimeMs,channels,sampleRate:rate,duration:.78,tags:['impact'],usable:true});
    }
    const measured=await meterManifest(run,run.assets,folder);
    assert.deepEqual([...measured.invalid],[],'preview analysis accepts readable non-native source formats');
    assert.equal(run.assets[2].acoustics?.attackTime,.18,'the measured attack excludes the leading silence');
    assert.equal((await meterManifest(run,[run.assets[2]],folder)).cached,1);
    const candidates=run.assets.map(a=>({assetId:a.id,score:1,reason:'impact'}));
    const e=EventSchema.parse({id:'land',actor:'boss',type:'land',description:'落地',query:'body impact',start:.497,end:.76,
      confidence:1,source:'vision',category:'impact',direction:{kind:'land',db:-4},requiresHumanReview:true,candidates,
      layers:[{id:'body',role:'impact',query:'body impact',offset:0,candidates}]});
    run.events=[e];
    quantizeScore(run.events,{duration:1.5,frames:45,fps:30,videoSha256:''});
    e.layers![0].candidates=candidates.slice(0,2);
    const strict=await measureScore(run,run.events,folder,new Map([[JSON.stringify([e.id,'body']),[candidates[2]]]]));
    assert.deepEqual(e.layers![0].candidates.map(c=>c.assetId),['mono','dual'],'preview accepts readable source formats and does not require native 48 kHz stereo');
    // A library file may be a reel of several hits. The automatic cut must
    // keep the decay in a continuous take, but not play another isolated hit.
    assert.equal([...strict.valid.values()][0].length,685);
    const file=path.join(root,'two-hits.wav');
    await make('aevalsrc=0.35*sin(2*PI*277*t)|0.2*sin(2*PI*593*t):s=48000:d=0.8',
      ['-af',"volume='if(between(t,0.21,0.46),0,1)':eval=frame",'-c:a','pcm_s24le'],file);
    run.assets.push({id:'pair',path:file,relativePath:'two-hits.wav',fileName:'two-hits.wav',size:(await fs.stat(file)).size,mtimeMs:1,
      channels:2,sampleRate:48000,duration:.8,tags:['impact'],usable:true});
    const pair=structuredClone(e);
    pair.layers![0].candidates=[{assetId:'pair',score:1,reason:'impact'}];
    const first=await measureScore(run,[pair],folder);
    const isolated=[...first.valid.values()][0];
    assert.ok(isolated.nextAttackRemoved && isolated.length>300 && isolated.length<=500);
    pair.description='连续两次击打';
    assert.equal([...(await measureScore(run,[pair],folder)).valid.values()][0].length,800);
    const render=async(data:typeof strict)=>{
      run.placements=createPlacements(run.events,run.assets,run.duration,run);
      applyAccents(run,data);
      const p=run.placements[0];assert.equal(p.accent?.frame,15);
      assert.equal(Math.round((p.start+p.accent!.lead/1000)*1000),500);
      assert.equal(Math.round((p.sourceOffset+p.accent!.lead/1000)*1000),180);
      run.events=[e,{...e,id:'muted',muted:true}];
      run.placements.push({...p,id:'muted',eventId:'muted',gainDb:0});
      run.render=await new SfxRenderer().renderPreview(run,folder,{preserveSavedMix:true});
      run.status='ready';
      run.render.delivery=await deliverWorkflow(root,run);
      assert.equal(run.render.delivery.cues,1);
      assert.ok(run.render.delivery.nullRmsDb! < -100);
      await store.save(run);
      const saved=await store.readRun(run.id);
      const zip=archiveFile(root,saved);
      assert.ok((await fs.stat(zip)).size>0);
      const manifest=JSON.parse(await fs.readFile(path.join(path.dirname(zip),'delivery/output-manifest.json'),'utf8'));
      assert.equal(manifest.rows[0].sync,180);assert.equal(manifest.rows[0].pos+manifest.rows[0].lead,500);
      assert.ok(!JSON.stringify(manifest).includes(root.replaceAll('\\','\\\\')));
      assert.throws(()=>archiveFile(root,{...saved,revision:1}));
      assert.throws(()=>archiveFile(root,{...saved,id:'other'}));
      run.events=[e];run.placements=run.placements.filter(p=>p.eventId===e.id);
    };
    await render(strict);
    assert.equal(run.render?.delivery?.converted,1,'delivery converts the selected non-native source; preview had no user conversion option');
    const ref=structuredClone(run),current=structuredClone(run);
    current.workflow!.requestedModel='gpt-6.3-astra';
    current.workflow!.options.videoSha256=ref.workflow!.options.videoSha256='a'.repeat(64);
    ref.placements[0].assetId=ref.assets[2].id='previous-id';
    assert.equal(referencePalette(current,ref)[0].asset.id,'stereo','a reference resolves paths in the current library, not old ids');
    assert.equal(referencePalette({...current,excludedKeywords:['impact_stereo']},ref).length,0);
    assert.equal(referencePalette({...current,excludedLibraryPaths:[root]},ref).length,0);
    assert.throws(()=>referencePalette(current,{...ref,revision:1}),/更新预览/);
    current.selectionReport={model:'gpt-6.3-astra',processing:'gateway',analyzedAssets:0,cachedAssets:0,selectedLayers:0,rejectedLayers:1,fallbackLayers:0,status:'partial',audio:[],warnings:[],decisions:[{taskId:'land:body',eventIds:['land'],assetId:null,reason:'gap',basis:'model-rejected'}]};
    const start=current.events[0].start;
    await applyProjectReference(current,ref,folder,undefined,async input=>{
      assert.ok(!input.includes(root)&&!input.includes('previous-id')&&input.includes('impact_stereo.wav'));
      return {changes:[[0,0,-2,'材质一致']],reason:'按本次画面'};
    });
    assert.equal(current.events[0].layers![0].astraMix?.assetId,'stereo');assert.equal(current.events[0].start,start);
    assert.equal(current.selectionReport.rejectedLayers,0);
    assert.ok(Array.isArray(current.workflow!.options.referenceEnvelope),JSON.stringify([ref.audioOutputMode,ref.originalMuted,ref.render?.audio,ref.duration,current.warnings]));
    assert.equal((current.workflow!.options.referenceEnvelope as number[]).length,30,'same-source effect preview gives a 50ms mix reference');
    ref.workflow!.options.videoSha256='b'.repeat(64);
    await applyProjectReference(current,ref,folder,undefined,async prompt=>{assert.match(prompt,/画面不同/);return {changes:[],reason:'画面不同'};});
    assert.equal(current.workflow!.options.referenceEnvelope,undefined,'different video cannot inherit absolute mix levels');
    // Continuous ambience is a valid REAPER loop; one-shot action loops remain rejected.
    const ambienceEvent={...e,id:'wind',type:'ambience',category:'ambience' as const,direction:undefined,description:'环境风',query:'wind'};
    run.events=[ambienceEvent];
    const originalPlacement=run.placements[0];
    run.placements=[{...run.placements[0],id:'wind-placement',eventId:'wind',role:'ambience',category:'ambience',loop:true}];
    const ambienceScore=buildScore(run,{frames:45,fps:30,duration:1.5,videoSha256:''},run.placements);
    assert.equal(ambienceScore.score.cues[0].role,'ambience');
    run.placements[0].duration=1.2;
    run.placements[0].start=.1;
    delete run.placements[0].accent;
    run.render=await new SfxRenderer().renderPreview(run,folder,{preserveSavedMix:true});
    const looped=await deliverWorkflow(root,run);
    assert.ok(looped.nullRmsDb! < -100,'a looping bed must reconstruct the preview past the first cycle');
    run.events=[e];
    run.placements=[{...originalPlacement,id:'action-placement',eventId:'land',role:'impact',category:'impact',loop:true}];
    assert.throws(()=>buildScore(run,{frames:45,fps:30,duration:1.5,videoSha256:''},run.placements),/动作音效不能循环/);
    run.placements[0].loop=false;
    const changedAsset=run.assets.find(asset=>asset.id===run.placements[0].assetId)!;
    await fs.appendFile(changedAsset.path,'changed');
    await assert.rejects(deliverWorkflow(root,run),/文件内容发生变化/);
    const refreshed=await fs.stat(changedAsset.path); changedAsset.size=refreshed.size; changedAsset.mtimeMs=refreshed.mtimeMs;
    e.layers![0].candidates=candidates.slice(0,1);
    await render(await measureScore(run,[e],folder));
    assert.equal((run.render?.delivery as {converted?:number}|undefined)?.converted,1,'Reaper/delivery export converts non-native sources, while preview analysis accepted them');
  }finally{await fs.rm(root,{recursive:true,force:true});}
}






