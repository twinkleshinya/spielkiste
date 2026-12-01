import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {StyleResearcher} from '../src/sfx/StyleResearch.js';
import {creativeContext,StyleProfileSchema} from '../src/sfx/CreativeBrief.js';
import {GeminiAudioSelector} from '../src/sfx/GeminiAudioSelector.js';
import {EventSchema,IndexSchema} from '../src/sfx/models.js';
import {editorHarness} from './sfx-edit-preview-ui.test.js';
import {fixtureRun} from './sfx-reaper-export.test.js';
import {SfxService} from '../src/sfx/SfxService.js';
import {reviewSourceEdits} from '../src/sfx/GeminiSourceEditor.js';

export async function testPrivateProjectBlocksExternalProcessing(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-private-block-'));
  const profile=StyleProfileSchema.parse({version:1,style:'Private',researchedAt:'now',model:'local',basis:'document-research',summary:'Confidential',references:[{title:'Internal',url:'https://example.org',excerpt:'Confidential'}],palette:[],avoid:[],actionGuidance:[],searchTerms:[],limitations:'Local only',projectPolicy:{id:'private',revision:'1',requireAudioReview:true,rules:[{scope:'all',requirement:'private',source:'Internal'}]}});
  let calls=0;const forbidden=async()=>{calls++;throw Error('external processing attempted');};
  try{
    assert.throws(()=>creativeContext({styleProfile:profile}),/禁止.*外发/,'legacy private profiles must fail closed');
    const researcher=new StyleResearcher(root,undefined,forbidden);
    await assert.rejects(()=>researcher.checkCompatibility({styleProfile:profile},'fake'),/禁止.*外发/);
    const selector=new GeminiAudioSelector({model:'fake',initialize:forbidden,describe:forbidden,choose:forbidden},{sample:forbidden});
    const index=IndexSchema.parse({version:1,root,generatedAt:'now',warnings:[],assets:[],styleProfile:profile});
    await assert.rejects(()=>selector.select([],index,{outputDir:root,cacheDir:root}),/禁止.*外发/);
    const run=fixtureRun(root);run.styleProfile=profile;
    await assert.rejects(()=>reviewSourceEdits(run,{model:'fake',editSources:forbidden},{sample:forbidden},root),/禁止.*外发/);
    await fs.mkdir(path.join(root,'style-profiles','project-styles'),{recursive:true});
    await fs.writeFile(path.join(root,'style-profiles','project-styles','private.json'),JSON.stringify(profile));
    const service=new SfxService(root);
    await assert.rejects(()=>service.checkStyleDirection({style:'Private'},{model:'fake'}),/禁止.*外发/);
    assert.equal(calls,0,'no model initialization, sample preparation, synthesis or requests');
  }finally{await fs.rm(root,{recursive:true,force:true});}
}

export async function testPrivateProjectStyleCannotBecomeGenericResearch(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-private-style-'));let calls=0;
  const profile={version:1,style:'Private Project Test',researchedAt:'2026-12-01',model:'reviewed',basis:'document-research',summary:'Project-specific sound',references:[{title:'Project manual',url:'https://example.org/manual',excerpt:'Scoped requirements'}],palette:['restrained'],avoid:[],actionGuidance:['Use scene evidence'],searchTerms:['cast'],limitations:'Audition sampled',projectPolicy:{id:'private-test',revision:'1',requireAudioReview:true,externalProcessing:"company-approved",rules:[{scope:'ambient music',requirement:'No aggressive stingers',source:'Project manual'}]}};
  try{
    await fs.mkdir(path.join(root,'project-styles'));await fs.writeFile(path.join(root,'project-styles','private-test.json'),JSON.stringify(profile));
    const researcher=new StyleResearcher(root,async()=>{calls++;throw Error('must not use public research');});
    assert.ok((await researcher.list()).some(p=>p.style===profile.style),'private installed styles are discoverable');
    const resolved=await researcher.research(profile.style,'gemini-test','high',undefined,true);
    assert.deepEqual((resolved as any).projectPolicy,profile.projectPolicy,'refresh must preserve curated project policy');assert.equal(calls,0);
    assert.ok(creativeContext({styleProfile:StyleProfileSchema.parse(profile)}).includes('No aggressive stingers'),'policy reaches visual analysis');
    assert.ok(creativeContext({styleProfile:StyleProfileSchema.parse(profile)}).includes('projectPolicy'));
  }finally{await fs.rm(root,{recursive:true,force:true});}
}

export async function testPrivateProjectStyleUiAndReviewScope(){
  const ui=await editorHarness();
  ui.$('sound-style').children=[{value:'修仙'},{value:'custom'}];
  ui.context.fetch=async()=>({ok:true,json:async()=>({profiles:[{style:'Private Project',projectPolicy:{id:'private'}},{style:'Public cache'}]})});
  await ui.exec('loadProjectStyles()');await ui.exec('loadProjectStyles()');
  assert.deepEqual(ui.$('sound-style').children.map((o:any)=>o.value),['修仙','Private Project','custom']);
  ui.exec(`run.style='Private Project';loadProjectInputs(run);`);
  assert.equal(ui.$('sound-style').value,'Private Project','loading an installed project must preserve its selectable style');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-project-scope-'));
  try{
    const profile=StyleProfileSchema.parse({version:1,style:'Private',researchedAt:'now',model:'reviewed',basis:'document-research',summary:'Private style',references:[{title:'Manual',url:'https://example.org',excerpt:'Rule'}],palette:[],avoid:[],actionGuidance:[],searchTerms:[],limitations:'Sampled',projectPolicy:{id:'private',revision:'1',requireAudioReview:true,externalProcessing:"company-approved",rules:[{scope:'town',requirement:'restrained',source:'Manual'}]}});
    const run=fixtureRun(root);run.styleProfile=profile;run.selectionScope='selective';run.assets=[];run.events=[EventSchema.parse({id:'detail',start:0,end:1,type:'cloth',query:'cloth',description:'布料',category:'foley',source:'vision',confidence:.99,requiresHumanReview:false,candidates:[]}),EventSchema.parse({id:'locked',start:1,end:2,type:'cloth',query:'cloth',description:'锁定',category:'foley',source:'vision',confidence:.99,requiresHumanReview:false,candidates:[],locked:true})];
    let reviewed:string[]=[];
    const service=new SfxService(root,()=>({select:async(events:any[],index:any)=>{reviewed=events.map(e=>e.id);assert.deepEqual(index.styleProfile.projectPolicy,profile.projectPolicy);return {model:'fake',status:'partial',analyzedAssets:0,cachedAssets:0,selectedLayers:0,rejectedLayers:0,fallbackLayers:0,warnings:[],decisions:[],audio:[]};}} as any));
    await (service as any).selectAudio(run);
    assert.deepEqual(reviewed,['detail'],'every unlocked event requires review, including ordinary details');assert.equal(run.selectionReport!.scope,'full');assert.equal(run.selectionReport!.ruleRetainedLayers,0);
  }finally{await fs.rm(root,{recursive:true,force:true});}
}

export async function testProjectStyleRequiresSuccessfulAudition(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-style-audition-'));
  const profile=StyleProfileSchema.parse({version:1,style:'Private',researchedAt:'2026-12-01',model:'reviewed',basis:'document-research',summary:'Scoped sound',references:[{title:'Manual',url:'https://example.org',excerpt:'Rule'}],palette:[],avoid:[],actionGuidance:[],searchTerms:[],limitations:'Sampled',projectPolicy:{id:'private',revision:'1',requireAudioReview:true,externalProcessing:"company-approved",rules:[{scope:'ambient music',requirement:'No aggressive stingers',source:'Manual'}]}});
  try{
    for(const result of ['missing','reject','unconfirmed','confirmed']){
      const event=EventSchema.parse({id:'e',start:0,end:1,type:'impact',query:'impact',description:'接触',category:'impact',source:'vision',confidence:.9,requiresHumanReview:false,candidates:[{assetId:'a',score:5,reason:'name'}]});
      const index=IndexSchema.parse({version:1,root,generatedAt:'now',warnings:[],styleProfile:profile,assets:[{id:'a',path:path.join(root,'a.wav'),relativePath:'a.wav',fileName:'impact.wav',size:1,mtimeMs:1,tags:[],usable:true,duration:2}]});
      let received:any;
      const selector=new GeminiAudioSelector({model:'test',describe:async()=>({assets:[{assetId:'a',summary:'single hit',tags:['hit'],energy:.5,hasMusic:false,hasSpeech:false}]}),choose:async tasks=>{received=tasks;return {choices:result==='missing'?[]:tasks.map(t=>({taskId:t.taskId,assetId:result==='reject'?null:'a',reason:'decision',confidence:.9,meetsProjectStyle:result==='confirmed'}))};}},{sample:async()=>({assetId:'a',data:'test',format:'wav',segments:[{start:0,end:1}]})});
      await selector.select([event],index,{outputDir:root,cacheDir:path.join(root,result),previousPlacements:[{eventId:'e',assetId:'a',enabled:true} as any]});
      assert.deepEqual(received[0].creativeBrief.styleProfile.projectPolicy,profile.projectPolicy);
      assert.equal(Boolean(event.layers?.some(l=>l.candidates.length)),result==='confirmed',`project style must not bypass audition: ${result}`);
      if(result!=='confirmed')assert.ok(event.layers?.some(l=>l.alternatives?.length),'manual alternatives remain available');
    }
  }finally{await fs.rm(root,{recursive:true,force:true});}
}
