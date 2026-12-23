import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {promises as fs} from 'node:fs';
import {parseWholeFilm} from '../src/sfx/WholeFilm.js';
import {selectAstra} from '../src/sfx/AstraSelector.js';
import {createPlacements} from '../src/sfx/PlacementEngine.js';
import {modelDuckFilter} from '../src/sfx/AstraMixExecution.js';
import type {ModelMixPlan,AudioLibraryIndex} from '../src/sfx/models.js';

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
    index.assets[1].usable=false;
    assert.throws(()=>createPlacements([event],index.assets,2,{modelAuthority:'astra'}),/失效/);
    const plan={placements:[{placementId:'hit',enabled:true,start:.9,duration:1}],ducks:[{sourcePlacementId:'hit',targetPlacementIds:['bed'],syncSeconds:1,attackSeconds:.05,holdSeconds:.1,releaseSeconds:.08,floor:.5}]} as ModelMixPlan;
    assert.equal(modelDuckFilter('bed',1.3,.2,plan),'','a long impact tail cannot suppress later motions');
    assert.match(modelDuckFilter('bed',.9,.4,plan),/volume/);
    assert.equal(modelDuckFilter('bed',.9,.4,plan,[]),'','muted sources cannot duck audible layers');
  }finally{await fs.rm(temp,{recursive:true,force:true});}
}
