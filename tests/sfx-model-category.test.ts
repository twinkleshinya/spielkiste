import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {analyzeTemporal,parseEvents} from '../src/sfx/TemporalAnalysis.js';
import {CategorySchema} from '../src/sfx/models.js';

const event=(category:unknown,index=0)=>({id:`event-${index}`,start:Number((.2+index*.3).toFixed(3)),end:Number((.4+index*.3).toFixed(3)),type:`visible_action_${index}`,actor:index===0?'ui':'player',phase:'motion',category,description:`可见动作${index}`,query:`action ${index}`,confidence:.8,evidence:`画面依据${index}`,distance:{range:'unknown',confidence:0,evidence:'缺少距离依据'},importance:'detail'});
const media:any={sampleFrames:async(_video:string,start:number,end:number)=>[{start,end,thumbnail:'synthetic-frame.jpg'}]};

export function testModelCategoryErrorIdentifiesEventAndValue(){
  assert.throws(()=>parseEvents({events:[event('foley'),event('impact',1),event('weapon',2)]},4.7,.2),error=>{
    assert.ok(error instanceof Error);assert.match(error.message,/events\.2\.category/);assert.match(error.message,/weapon/);assert.match(error.message,/foley.*impact.*whoosh.*ambience.*music.*other/);return true;
  });
}

export async function testModelCategoriesRepairOnlyInvalidFields(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-category-repair-'));
  const original={events:['ui','footstep','weapon','debris','cloth','swish','foley'].map(event)};
  const before=structuredClone(original),expected=['other','foley','whoosh','foley','foley','whoosh','foley'];
  let repairs=0,actionCalls=0;
  try{
    const director={analyzeFrames:async(frames:unknown[],prompt:string)=>{
      if(prompt.includes('事件分类格式校正')){
        repairs++;assert.deepEqual(frames,[{start:0,end:4.7,thumbnail:'synthetic-frame.jpg'}],'repair must see the same action window');
        assert.match(prompt,/weapon/);assert.match(prompt,/不.*修改.*时间/);
        return {categoryCorrections:expected.slice(0,6).map((category,eventIndex)=>({eventIndex,category}))};
      }
      if(prompt.includes('先理解完整视频'))return {context:'可见动作',events:[]};
      if(prompt.includes('完整场景')){
        actionCalls++;assert.match(prompt,/category只能是foley\/impact\/whoosh\/ambience\/music\/other/);
        return original;
      }
      return {events:[],replaceEventIds:[]};
    }};
    const result=await analyzeTemporal('fixture.mp4',4.7,root,media,director,{musicEnabled:false});
    assert.equal(actionCalls,1,'category repair cannot re-run the overview or action timing');assert.equal(repairs,1);
    assert.equal(result.events.length,original.events.length,'invalid category cannot silently erase a visible action');
    for(const [index,item]of result.events.entries()){
      assert.equal(item.category,expected[index]);
      for(const field of ['start','end','type','actor','phase','description','query','confidence','evidence','importance'] as const)assert.equal(item[field],before.events[index][field]);
      assert.deepEqual(item.distance,before.events[index].distance);
    }
    assert.deepEqual(original,before,'stored original model response must remain unchanged');
    assert.ok(result.warnings.some(w=>/分类.*校正/.test(w)));
    const files=(await fs.readdir(root)).filter(file=>file.startsWith('analysis-category-repair-'));
    assert.equal(files.length,1,'the original response and classification repair must be auditable');
    const record=JSON.parse(await fs.readFile(path.join(root,files[0]),'utf8'));
    assert.deepEqual(record.original,original);assert.equal(record.status,'repaired');
    assert.equal(CategorySchema.safeParse('ui').success,false,'persisted schemas remain strict');
  }finally{await fs.rm(root,{recursive:true,force:true});}
}

export async function testModelCategoryRepairFailsClosedAndHonorsCancellation(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-category-failure-'));
  try{
    for(const [index,correction]of [
      {categoryCorrections:[]},
      {categoryCorrections:[{eventIndex:0,category:'weapon'}]},
      {categoryCorrections:[{eventIndex:1,category:'foley'}]},
      {categoryCorrections:[{eventIndex:0,category:'foley'},{eventIndex:0,category:'whoosh'}]},
    ].entries()){
      let repairs=0;
      const director={analyzeFrames:async(_frames:unknown[],prompt:string)=>{
        if(prompt.includes('事件分类格式校正')){repairs++;return correction;}
        if(prompt.includes('先理解完整视频'))return {context:'动作',events:[]};
        return {events:[event('weapon')]};
      }};
      await assert.rejects(analyzeTemporal('fixture.mp4',4.7,path.join(root,`failure-${index}`),media,director,{musicEnabled:false}),/分类.*校正/);
      assert.equal(repairs,1,'invalid repair must fail without an unbounded retry or guessed other category');
    }
    const abort=new AbortController();let repairCalls=0;
    await assert.rejects(analyzeTemporal('fixture',4.7,path.join(root,'cancel'),media,{analyzeFrames:async(_frames:unknown[],prompt:string)=>{
      if(prompt.includes('事件分类格式校正')){repairCalls++;return {categoryCorrections:[]};}
      if(prompt.includes('先理解完整视频'))return {context:'动作',events:[]};
      abort.abort(new Error('cancel-category'));return {events:[event('weapon')]};
    }},{musicEnabled:false,signal:abort.signal}),/cancel-category/);
    assert.equal(repairCalls,0,'stopping a task prevents classification retry');
    let transportCalls=0;
    await assert.rejects(analyzeTemporal('fixture',4.7,path.join(root,'network'),media,{analyzeFrames:async()=>{transportCalls++;throw new Error('gateway-offline');}},{musicEnabled:false}),/gateway-offline/);
    assert.equal(transportCalls,1,'transport errors cannot be hidden as a category repair');
  }finally{await fs.rm(root,{recursive:true,force:true});}
}
