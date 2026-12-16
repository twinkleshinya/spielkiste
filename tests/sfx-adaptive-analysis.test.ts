import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {analyzeTemporal,type FrameDirector} from '../src/sfx/TemporalAnalysis.js';
import {modelGatewayError} from '../src/sfx/ModelGatewayError.js';
import {ASTRA_MODEL} from '../src/sfx/WorkflowPolicy.js';
import {parseModelObject} from '../src/sfx/ModelAnswer.js';
import {TaskControl} from '../src/sfx/TaskControl.js';

export async function testAdaptiveAnalysis(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'adaptive-timing-'));
  const media={inspect:async()=>({duration:3,hasAudio:false}),scenes:async()=>[],thumbnail:async()=>'',
    sampleFrames:async(_:string,start:number,end:number,fps:number)=>Array.from({length:Math.ceil((end-start)*fps)},(_,i)=>({start:start+i/fps,end:Math.min(end,start+(i+1)/fps),thumbnail:'fixture.jpg'}))};
  const test=(analyzeFrames:FrameDirector['analyzeFrames'],duration=3,signal?:AbortSignal)=>analyzeTemporal('fixture',duration,root,media,{model:ASTRA_MODEL,analyzeFrames},{musicEnabled:false,audioOutputMode:'sfx',signal});
  const impact={type:'ground_slam',actor:'boss',category:'impact',phase:'contact',importance:'key',start:2.86,end:3,confidence:.9,description:'落地',query:'slam'};
  try{
    const calls:number[]=[];
    const recovered=await test(async(images,prompt)=>{
      calls.push(images.length);
      if(calls.length===1)throw modelGatewayError('测试',{error:{code:'upstream_overloaded'}},503);
      if(prompt.includes('先理解完整视频'))return {events:[],context:'动作'};
      if(prompt.includes('逐帧复核'))return {visible:true,start:2.9,end:3,evidence:'接触'};
      return {events:[impact]};
    });
    assert.deepEqual(calls.slice(0,3),[90,18,36]);
    assert.equal(recovered.events[0].start,2.9);assert.equal(recovered.report.refinedContacts,1);
    assert.equal(recovered.report.model,ASTRA_MODEL);
    let startCalls=0,broken=false;
    const split=await test(async(images,prompt)=>{
      if(prompt.includes('先理解完整视频'))return {events:[]};
      if(prompt.includes('逐帧复核'))return {visible:true,start:2.9,end:3,evidence:'已落地'};
      if(images[0].start===0)startCalls++;
      if(images[0].start>2&&!broken){broken=true;return {events:[{...impact,start:.2,end:.4}]};}
      return {events:images[0].start<2.86?[impact]:[]};
    },10);
    assert.equal(startCalls,1);assert.ok(broken);assert.equal(split.report.windows,5);
    assert.equal(split.events.length,1,'overlapping observations must not add impacts');
    let callsMade=0;
    await assert.rejects(test(async()=>{callsMade++;return parseModelObject('partial');}),/JSON/);
    assert.equal(callsMade,3);
    for(const error of [modelGatewayError('测试',{},401),new Error('网关未确认所请求的模型'),new Error('禁止视频画面外发')]){
      let count=0;await assert.rejects(test(async()=>{count++;throw error;}),e=>e===error);assert.equal(count,1);
    }
    const control=new TaskControl(async()=>{});let attempts=0;
    await assert.rejects(control.run(()=>test(async()=>{attempts++;setTimeout(()=>void control.terminate(),20);throw modelGatewayError('等待',{},503,new Headers({'retry-after':'60'}));})),/abort|终止/i);
    assert.equal(attempts,1);
    const empty=await test(async()=>({events:[]}));assert.equal(empty.events.length,0);
    assert.equal(empty.report.refinedContacts,0);
  }finally{await fs.rm(root,{recursive:true,force:true});}
}
