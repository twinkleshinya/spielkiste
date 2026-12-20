import {reviewAstraMix} from '../src/sfx/AstraMixReview.js';
import {duckFilter} from '../src/sfx/AutoMix.js';
import type {SfxRun} from '../src/sfx/models.js';
import {reconcileObject,verifiedLanding,needsSourceCheck,landingMotion} from '../src/sfx/SequenceComparison.js';
import {applyStrike,readStrike,strikeView} from '../src/sfx/StrikeReview.js';
import {lineOnset} from '../src/sfx/WarningTiming.js';
import {balanceContacts} from '../src/sfx/IndependentMix.js';
import {intentRanker,nameLabels} from '../src/sfx/DirectedIntent.js';
import {visibleObjects} from '../src/sfx/TemporalAnalysis.js';
import {isStaticIdleEvent} from '../src/sfx/AssetIntent.js';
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
    const obj={actor:'player',side:'left',object:'cloth',shape:'red'};
    assert.deepEqual(visibleObjects([{...obj,at:[0,1,1,3.1]},null,{...obj,at:2}],3).map(x=>x.at),[0,1,2]);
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
    const images=strikeView(Array.from({length:60},(_,i)=>({start:1+i/30,end:1+(i+1)/30})),2);
    const contact=images.findIndex(f=>f.start===2);
    const answer={active:'斧刃',passive:'盾在后方',path:'红刃横扫',identified:true,
      outcome:'hit',target:'player',confidence:.91,before:contact-1,contact,feedback:'目标后仰',
      impactQuery:'axe impact',impactSound:'斧刃命中',receiveQuery:'flesh slash',receiveSound:'斩击受击',
      motion:{frame:contact-2,kind:'swing',query:'axe whoosh',sound:'横扫'},landing:{air:contact+3,ground:contact+10,proof:'身体落地'}};
    const read=(raw:unknown)=>readStrike(raw,images,'boss',2,1.5,2.8);
    assert.throws(()=>read({...answer,contact:999}));
    assert.throws(()=>read({...answer,target:'boss'}));
    assert.equal(read({...answer,landing:{...answer.landing,air:contact-2}}).landing,null);
    const traceScore=linkDirectedReactions(directedEvents({cues:[{...cue(1,'strike','shield impact',-4),target:'player',outcome:'hit'},
      cue(1.8,'rush','shield rush',-7),{...cue(1.96,'strike','shield impact',0),target:'player',outcome:'hit'},
      {...cue(1.96,'receive','flesh blunt',-7),actor:'player'}]},0,3,3,.08));
    applyStrike(traceScore,traceScore[2],read(answer),images,3,1,3);
    const result=normalizeContactEvents(traceScore,3);
    assert.equal(result[0].query,'shield impact');
    assert.deepEqual(result.filter(e=>e.start>1.5).map(e=>[e.direction?.kind,e.query,e.direction?.db]),[
      ['swing','axe whoosh',-7],['strike','axe impact',0],['receive','flesh slash',-7],['land','bodyfall ground impact',-14]]);
    assert.equal(result.find(e=>e.query==='flesh slash')?.start,2);
    const check={index:0,confident:true,kind:'rush' as const,object:'盾面',other:'长柄在身后',action:'盾面前冲',proof:'盾面向前',motionQuery:'shield rush',impactQuery:'shield impact',receiveQuery:'flesh blunt hit'};
    const hit=result.find(e=>e.query==='axe impact')!;
    assert.equal(reconcileObject(result,hit,{...check,confident:false}),false);
    assert.equal(hit.query,'axe impact');
    assert.ok(reconcileObject(result,hit,check));
    assert.deepEqual(result.filter(e=>e.start>1.5).map(e=>e.query),['shield rush','shield impact','flesh blunt hit','bodyfall ground impact']);
    assert.equal(verifiedLanding(images,{index:0,air:2,ground:3.5,proof:'越界'}),undefined);
    assert.equal(verifiedLanding(images,{index:0,air:2,ground:images[contact+5].start,proof:'落地'}),images[contact+5].start);
    assert.equal(reconcileObject(result,hit,{...check,action:'玩家向上挥动长剑'}),false);
    assert.ok(needsSourceCheck(hit,{...check,object:'落雷',impactQuery:'lightning impact'}));
    assert.ok(!needsSourceCheck(hit,check));
    assert.ok(needsSourceCheck(hit,{...check,object:'长剑',impactQuery:'sword impact'},['战斧','圆盾']));
    assert.ok(needsSourceCheck(hit,{...check,object:'长剑',impactQuery:'sword impact'},['长剑','圆盾']),'even two known objects can be swapped between actions');
    assert.ok(!needsSourceCheck(hit,check,['长剑','圆盾']));
    const sample=images.slice(8,18);
    const rgb=Buffer.alloc(144*100*3*10);
    const expected=sample[5].start;
    assert.equal(landingMotion(rgb,sample,expected),undefined);
    for(const [frame,y] of [20,22,25,27,31,38,38,37,36,35].entries()){
      for(let j=0;j<11;j++)for(let k=0;k<18;k++)rgb[((frame*100+y+j)*144+40+k)*3]=150;
    }
    assert.equal(landingMotion(rgb,sample,sample[7].start),expected);
    const uncertain=linkDirectedReactions(directedEvents({cues:[cue(1,'strike','metal impact',0),{...cue(1,'receive','flesh hit',-6),actor:'player'}]},0,3,3,.08));
    assert.equal(uncertain[0].contactOutcome,'uncertain');
    assert.equal(normalizeContactEvents(uncertain,3).length,1);
    const events=normalizeContactEvents(linkDirectedReactions(score),3);
    assert.equal(events.filter(e=>e.direction?.kind==='receive').length,2);
    assert.equal(events[2].start,1);
    const assets:AudioAsset[]=['shield_impact_crunch','shield_impact_thud','bodyfall_land','bodyfall_sword_whoosh','ui_warning_ping','ui_warning_alert','flesh_blunt_hit','body_hit_flesh'].map((fileName,i)=>({id:String(i),path:'private_folder/'+fileName,relativePath:fileName,fileName,usable:true,mtimeMs:0,size:22,tags:[],duration:.5,rmsDb:-22,peakDb:-9,onset:0,acoustics:{version:1,fingerprint:String(i),sampledStart:0,sampledDuration:.5,activeDuration:.5,energyEnd:.43,centroid:400+i*500,bands:[1],envelope:[1],label:'',attackTime:.06,rms90Db:-18}}));
    const index:AudioLibraryIndex={root:'private_folder',assets,warnings:[],version:1,generatedAt:'',audioOutputMode:'sfx'};
    for(const event of events)planEventCandidates(event,index);
    assert.equal(events.at(-1)!.candidates[0].assetId,'2');
    assert.ok(!events.at(-1)!.candidates.some(c=>c.assetId==='3'));
    const report=await selectAstra(events,index,{outputDir:temp,cacheDir:temp,progress:()=>{}},'max',async (prompt,effort)=>{
      assert.equal(effort,'max');
      assert.doesNotMatch(prompt,/private_folder|private_tag/);
      return {picks:events.map((_,task)=>({task,pick:task===3?1:0,trimDb:0}))};
    });
    assert.equal(report.fallbackLayers,0);
    const rest={...events[1],type:'recovery',phase:'aftermath',query:'settle',description:'放下并回到待机位置'};
    assert.equal(isStaticIdleEvent(rest),false);
    assert.equal(isStaticIdleEvent({...rest,description:'回到待机位置后静止'}),true);
    const rank=intentRanker(events[1])!;
    assert.ok(rank('shieldcharge_impact_a.wav')>rank('empireswordshield_sword_impact_l.wav'));
    assert.ok(!nameLabels('empireswordshield_sword_impact_l.wav').includes('shield'));
    const contactDb=(at:number,targetDb:number,afterDb:number,actor='boss' as const)=>({actor,at,targetDb,beforeDb:afterDb,afterDb,adjustmentDb:0,id:String(at)});
    const testContacts=[contactDb(1,-3,-14),contactDb(2,0,-15),contactDb(6,-6,-5)];
    assert.deepEqual(balanceContacts(testContacts).map(c=>[c.at,c.adjustmentDb]),[[1,-4]]);
    assert.deepEqual(balanceContacts([contactDb(1,0,-14),contactDb(2,-3,-17)]),[]);
    const padded=structuredClone(assets);
    for(const a of padded){a.acoustics!.attackTime=.38;a.duration=1;}
    const trimmed=createPlacements(events,padded,3);
    assert.equal(trimmed[2].sourceOffset,.26);
    assert.equal(trimmed[2].start,.88);
    const placements=createPlacements(events,assets,3);
    assert.ok(placements[0].duration<=.403);
    const quiet=planAutoMix({events,placements,assets,duration:3},{measuredClips:new Map([[placements[0].id,{rms90Db:-50,peakDb:-37}]])});
    assert.ok(quiet.placements[0].gainDb>12&&quiet.placements[0].gainDb<=30);
    assert.equal(placements.length,events.length);
    assert.notEqual(placements[0].assetId,placements[3].assetId,"the selected model may choose a different warning recording per its returned pick");
    assert.equal(placements[1].assetId,placements[4].assetId,"model output is allowed to reuse the same recording across matching layers");
    assert.equal(placements[1].start,.94);
    const mixed=planAutoMix({events,placements,assets,duration:3}).placements;
    assert.ok(mixed[4].gainDb>mixed[1].gainDb);
    assert.ok(mixed[1].gainDb>mixed[2].gainDb);
    // A foreground armour drag must not be reduced again by detail ducking or crowd count.
    const drag={...events[1],id:'drag',type:'foley',actor:'private_actor',category:'foley' as const,phase:'motion',description:'重甲持续拖擦 private_tag',query:'armor scrape',importance:'key' as const,direction:{kind:'foley' as const,db:-5},layers:[]};
    const metal={...assets[0],id:'metal',fileName:'metal_armor_scrape.wav'};
    const clip={...placements[1],id:'drag',eventId:drag.id,assetId:metal.id,category:'foley' as const,role:'foley' as const};
    const meters=new Map([[clip.id,{rms90Db:-18,peakDb:-9}]]);
    const mix=planAutoMix({events:[...events,drag],placements:[...placements,clip],assets:[...assets,metal],duration:3},{measuredClips:meters,preserveSourceEdits:true});
    const scored=mix.placements.at(-1)!;
    assert.equal(scored.gainDb,-2+(scored.perspective?.distanceGainDb??0));
    assert.equal(duckFilter(scored,mix.ducks),'');
    const rustle={...drag,importance:'support' as const,description:'护甲轻响',direction:{kind:'foley' as const,db:-5}};
    const ambientMix=planAutoMix({events:[...events,rustle],placements:[...placements,clip],assets:[...assets,metal],duration:3},{measuredClips:meters,preserveSourceEdits:true});
    const background=ambientMix.placements.at(-1)!;
    assert.ok(background.gainDb<=scored.gainDb-8,'测量后的随动拟音也要让位');
    assert.ok(duckFilter(background,ambientMix.ducks),'普通随动不能绕过主击避让');
    assert.equal(background.scoreLevel,undefined,'后续模型复核不能把普通细节推回前景');
    const job={events:[drag],autoMix:true,workflow:{requestedModel:'gpt-6.3-astra',reasoningEffort:'max'},warnings:[]} as unknown as SfxRun;
    const initial=scored.gainDb;
    const review=await reviewAstraMix(job,[scored,{...scored,locked:true},{...scored,enabled:false}],meters,[-25],async (message,effort)=>{
      assert.equal(effort,'max');
      assert.doesNotMatch(message,/private_actor|private_tag|metal_armor_scrape/);
      return {moves:[[0,4]]};
    });
    assert.deepEqual(review,{reviewed:1,adjusted:1,pending:0});
    assert.equal(scored.gainDb,initial+4);
    const invalid=await reviewAstraMix(job,[scored],meters,[-25],async()=>({moves:[[0,3],[0,4]]}));
    assert.equal(invalid?.pending,1);assert.equal(scored.gainDb,initial+4);
    const privateJob={...job,styleProfile:{projectPolicy:{audioProcessing:'forbidden'}}} as unknown as SfxRun;
    let sent=false;
    assert.equal(await reviewAstraMix(privateJob,[scored],meters,[-25],async()=>{sent=true;return {moves:[]};}),undefined);
    assert.equal(sent,false);
    const miss=structuredClone(score);miss[1].contactOutcome='miss';
    assert.ok(!normalizeContactEvents(linkDirectedReactions(miss),3).some(e=>e.direction?.kind==='receive'&&e.start<1.5));
  }finally{await rm(temp,{recursive:true,force:true});}
}
