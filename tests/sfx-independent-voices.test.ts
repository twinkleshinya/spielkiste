import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {promises as fs} from 'node:fs';
import {parseWholeFilm} from '../src/sfx/WholeFilm.js';
import {selectAstra} from '../src/sfx/AstraSelector.js';
import {createPlacements} from '../src/sfx/PlacementEngine.js';
import {modelSearch} from '../src/sfx/CandidatePlanner.js';
import {modelDuckFilter,requestModelMixPlan} from '../src/sfx/AstraMixExecution.js';
import type {SfxRun,ModelMixPlan,AudioLibraryIndex} from '../src/sfx/models.js';

export async function testIndependentVoices(){
  const score={cues:[{actor:'boss',at:1,end:1.4,kind:'strike',outcome:'hit',target:'player',db:0,range:'near',sound:'盾面撞击',query:'shield slam',proof:'沿面接触后身体向后弹出',voices:[
    {at:.8,end:1.15,kind:'swing',sound:'破风',query:'shield rush',db:-8},
    {at:1.033,end:1.5,actor:'player',kind:'receive',sound:'受力',query:'body blow',db:-6}]}]};
  const {events}=parseWholeFilm(score,2,false);
  assert.deepEqual(events.map(e=>e.start),[.8,1,1.033]);
  assert.equal(events[2].sourceAttackEventId,events[1].id);
  assert.throws(()=>parseWholeFilm({...score,constraints:{requirements:[],exclusive:true,restrictions:[],conflicts:[]}},2,true),/超出用户/);
  const index:AudioLibraryIndex={version:1,root:'private',assets:['a','b'].map(id=>({id,fileName:id+'.wav',path:'private/'+id+'.wav',relativePath:id+'.wav',tags:[],size:1,mtimeMs:0,usable:true,duration:1})),warnings:[],generatedAt:''};
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-layers-'));
  try{
    const event=events[1];event.layers=[{id:'main',query:'shield slam',offset:0,role:'impact',candidates:index.assets.map(a=>({assetId:a.id,reason:'model',score:0}))}];
    let calls=0;
    const report=await selectAstra([event],index,{outputDir:temp,cacheDir:temp},'max',async()=>({picks:++calls===1?[]:[{task:0,pick:1,trimDb:0}]}));
    assert.equal(calls,2,'an omitted reply is not a decision to mute');
    assert.equal(report.decisions[0].assetId,'b');
    const measured=index.assets.map(a=>({...a,channels:2,sampleRate:48000,acoustics:{version:1 as const,fingerprint:'f',sampledStart:0,sampledDuration:1,rms90Db:-19,energyEnd:.9,activeDuration:.8,centroid:100,bands:[],envelope:[],label:'ok'}}));
    let supplied='';
    await selectAstra([event],{...index,assets:measured},{outputDir:temp,cacheDir:temp,strictStereoVerified:true},'max',async input=>{supplied=input;return {picks:[{task:0,pick:0}]};});
    assert.match(supplied,/原生 48000 Hz 双声道/);assert.match(supplied,/沿面接触后身体向后弹出/);
    const options={outputDir:path.join(temp,'resume'),cacheDir:temp,strictStereoVerified:true,resumeDir:temp};
    let asked=0;
    const decide=async()=>{asked++;return {picks:[{task:0,pick:0}]};};
    const saved=await selectAstra([event],{...index,assets:measured},options,'max',decide);
    assert.equal(saved.selectedLayers,1);assert.equal(asked,0,'explicit resume reuses the validated result of identical candidates');
    const changed=structuredClone(measured);changed[0].acoustics.fingerprint='different';
    await selectAstra([event],{...index,assets:changed},options,'max',decide);
    await selectAstra([event],{...index,assets:measured},{...options,resumeDir:undefined},'max',decide);
    assert.equal(asked,2,'changed recordings and fresh analyses must never reuse old decisions');
    const names=[...Array.from({length:120},(_,n)=>'heavy_chain_block_'+n+'.wav'),'chain_rattle.wav','heavy_release.wav'];
    const query:SfxRun['events'][number]={...event,query:'heavy chain',layers:[]};modelSearch({...index,assets:names.map(id=>({...index.assets[0],id,fileName:id,relativePath:id}))})(query);
    for(const term of names.slice(-2))assert.ok(query.candidates.slice(0,24).find(c=>c.assetId===term),'numbered variations cannot displace distinct recordings');
    const routed:SfxRun['events'][number]={...event,query:'signal flash | bright metal',layers:[],candidates:[]};
    const dual=['signal_flash_short.wav','signal_flash_long.wav',...Array.from({length:90},(_,i)=>'bright_metal_plate'+i+'.wav'),'signal_flash_bright_metal.wav'];
    const search=modelSearch({...index,assets:dual.map(id=>({...index.assets[0],id,fileName:id,relativePath:id}))});
    search(routed,6);
    const visible=routed.candidates.map(c=>c.assetId);
    assert.equal(visible.length,6);assert.equal(new Set(visible).size,6);
    assert.ok(visible.some(id=>id.startsWith('bright_metal'))&&visible.includes(dual[0])&&visible.includes(dual[1]),'specific functional names and material alternatives reach the same measured window');
    assert.ok(routed.candidates.every(c=>c.score===0),'discovery never chooses a winner');
    const crowded=[...Array.from({length:150},(_,i)=>'flashcut'+i+'.wav'),'fx_gate_flash.wav','bright_metal_pole.wav'];
    const direct:SfxRun['events'][number]={...event,query:'flash | bright metal',layers:[],candidates:[]};
    modelSearch({...index,assets:crowded.map(id=>({...index.assets[0],id,fileName:id,relativePath:id}))})(direct);
    const sample=direct.candidates.slice(0,24).map(c=>c.assetId);
    assert.ok(sample.includes('fx_gate_flash.wav')&&sample.some(s=>s.startsWith('flashcut'))&&sample.includes('bright_metal_pole.wav'));
    const run={workflow:{requestedModel:'gpt-6.3-astra',reasoningEffort:'max'},duration:2,events,assets:measured,placements:[{id:'one',eventId:events[0].id,assetId:'a'},{id:'two',eventId:events[1].id,assetId:'b'}]} as unknown as SfxRun;
    let mixCalls=0;
    const mixed=await requestModelMixPlan(run,undefined,undefined,async prompt=>{
      if(++mixCalls===1)return {edits:[[0,100,70,400,-6,40,true,false,'swing'],[1,900,10,500,-1,30,true,false,'bad range']],ducks:[[1,[0],.5,40,90,120]],reason:'all'};
      assert.ok(prompt.includes('edits 仅返回编号 [1]'));
      return {edits:[[1,100,50,600,-1,30,true,false,'hit']],ducks:[],reason:'corrected'};
    });
    assert.deepEqual(mixed?.placements.map(p=>[p.start,p.sourceOffset,p.duration,p.gainDb]),[[.73,.03,.4,-6],[.95,.05,.6,-1]]);
    assert.equal(mixed?.ducks[0].syncSeconds,1);
    // Invalidate the selected file, never switch silently to the runner-up.
    index.assets.find(a=>a.id===event.layers![0].astraMix!.assetId)!.usable=false;
    assert.throws(()=>createPlacements([event],index.assets,2,{modelAuthority:'astra'}),/失效/);
    const plan={placements:[{placementId:'hit',enabled:true,start:.9,duration:1}],ducks:[{sourcePlacementId:'hit',targetPlacementIds:['bed'],syncSeconds:1,attackSeconds:.05,holdSeconds:.1,releaseSeconds:.08,floor:.5}]} as ModelMixPlan;
    assert.equal(modelDuckFilter('bed',1.3,.2,plan),'','a long impact tail cannot suppress later motions');
    assert.match(modelDuckFilter('bed',.9,.4,plan),/volume/);
    assert.equal(modelDuckFilter('bed',.9,.4,plan,[]),'','muted sources cannot duck audible layers');
  }finally{await fs.rm(temp,{recursive:true,force:true});}
}
