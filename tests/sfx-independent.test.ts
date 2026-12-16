import {lineOnset} from '../src/sfx/WarningTiming.js';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {directedEvents,linkDirectedReactions} from '../src/sfx/AstraDirector.js';
import {normalizeContactEvents} from '../src/sfx/ContactOutcome.js';
import {createPlacements} from '../src/sfx/PlacementEngine.js';
import {planAutoMix} from '../src/sfx/AutoMix.js';
import {selectAstra} from '../src/sfx/AstraSelector.js';
import {planEventCandidates} from '../src/sfx/CandidatePlanner.js';
import type {AudioAsset,AudioLibraryIndex} from '../src/sfx/models.js';

export async function testIndependentScore(){
  const temp=await mkdtemp(path.join(os.tmpdir(),'astra-score-'));
  try{
    const pixels=Buffer.alloc(144*144*7);
    for(let i=0;i<7;i++)pixels.fill(255,i*144*144+144*26+30,i*144*144+144*26+48);
    assert.equal(lineOnset(pixels,false),undefined,'static HUD');
    pixels.fill(0);
    for(const i of [3,4])pixels.fill(255,i*144*144+144*76+30,i*144*144+144*76+90);
    assert.equal(lineOnset(pixels,false),3);
    assert.equal(lineOnset(pixels,true),undefined);
    const cue=(at:number,kind:string,query:string,db:number)=>({at,end:at+.25,kind,actor:'boss',query,sound:query,range:'near',proof:'visual',db});
    const score=directedEvents({cues:[{...cue(.4,'warning','ui warning',-10),motif:'private_tag'},
      {...cue(1,'strike','shield impact',-4),outcome:'hit',target:'player'},
      {...cue(1.03,'receive','flesh blunt hit',-8),actor:'player'},
      {...cue(1.6,'warning','ui warning',-10),motif:'private_tag'},
      {...cue(2,'strike','shield impact',0),outcome:'hit',target:'player'},
      cue(2.4,'land','bodyfall land',-13)]},0,3,3,.033);
    const events=normalizeContactEvents(linkDirectedReactions(score),3);
    assert.equal(events.filter(e=>e.direction?.kind==='receive').length,2);
    assert.equal(events[2].start,1);
    const assets:AudioAsset[]=['shield_impact_crunch','shield_impact_thud','bodyfall_land','bodyfall_sword_whoosh','ui_warning_ping','ui_warning_alert','flesh_blunt_hit','body_hit_flesh'].map((fileName,i)=>({id:String(i),path:'private_folder/'+fileName,relativePath:fileName,fileName,usable:true,mtimeMs:0,size:22,tags:[],duration:.5,rmsDb:-22,peakDb:-9,onset:0,acoustics:{version:1,fingerprint:String(i),sampledStart:0,sampledDuration:.5,activeDuration:.5,energyEnd:.43,centroid:400+i*500,bands:[1],envelope:[1],label:'',attackTime:.06,rms90Db:-18}}));
    const index:AudioLibraryIndex={root:'private_folder',assets,warnings:[],version:1,generatedAt:'',audioOutputMode:'sfx'};
    for(const event of events)planEventCandidates(event,index);
    assert.equal(events.at(-1)!.candidates[0].assetId,'2');
    assert.ok(!events.at(-1)!.candidates.some(c=>c.assetId==='3'));
    const report=await selectAstra(events,index,{outputDir:temp,cacheDir:temp,progress:()=>{}},'high',async prompt=>{
      assert.doesNotMatch(prompt,/private_folder|private_tag|shield_impact_crunch/);
      return {picks:events.map((_,task)=>({task,pick:task===3?1:0,trimDb:0}))};
    });
    assert.equal(report.fallbackLayers,0);
    const placements=createPlacements(events,assets,3);
    assert.equal(placements.length,events.length);
    assert.equal(placements[0].assetId,placements[3].assetId);
    assert.notEqual(placements[1].assetId,placements[4].assetId);
    assert.equal(placements[1].start,.94);
    const mixed=planAutoMix({events,placements,assets,duration:3}).placements;
    assert.ok(mixed[4].gainDb>mixed[1].gainDb);
    assert.ok(mixed[1].gainDb>mixed[2].gainDb);
    const miss=structuredClone(score);miss[1].contactOutcome='miss';
    assert.ok(!normalizeContactEvents(linkDirectedReactions(miss),3).some(e=>e.direction?.kind==='receive'&&e.start<1.5));
  }finally{await rm(temp,{recursive:true,force:true});}
}
