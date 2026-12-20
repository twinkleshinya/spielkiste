import {mock} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {analyzeTemporal,type FrameDirector} from '../src/sfx/TemporalAnalysis.js';
import {modelGatewayError} from '../src/sfx/ModelGatewayError.js';
import {ASTRA_MODEL,SFX_WORKFLOW} from '../src/sfx/WorkflowPolicy.js';
import {parseModelObject} from '../src/sfx/ModelAnswer.js';
import {modelJson} from '../src/sfx/ModelUsage.js';
import {TaskControl} from '../src/sfx/TaskControl.js';

export async function testAdaptiveAnalysis(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'adaptive-timing-'));
  const media={inspect:async()=>({duration:3,hasAudio:false}),scenes:async()=>[],thumbnail:async()=>'',
    sampleFrames:async(_:string,start:number,end:number,fps:number)=>Array.from({length:Math.ceil((end-start)*fps)},(_,i)=>({start:start+i/fps,end:Math.min(end,start+(i+1)/fps),thumbnail:'fixture.jpg'}))};
  const test=(analyzeFrames:FrameDirector['analyzeFrames'],duration=3,signal?:AbortSignal)=>analyzeTemporal('fixture',duration,root,media,{model:ASTRA_MODEL,analyzeFrames},{musicEnabled:false,audioOutputMode:'sfx',signal});
  const impact={id:'impact',kind:'land',actor:'boss',range:'near',at:2.86,end:3,db:-9,sound:'落地',proof:'身体首次接触',query:'bodyfall'};
  try{
    const calls:number[]=[];
    const recovered=await test(async(images,prompt)=>{
      calls.push(images.length);
      if(calls.length===2)throw modelGatewayError('测试',{error:{code:'upstream_overloaded'}},503);
      if(prompt.includes('先理解完整视频'))return {events:[],context:'动作'};
      if(prompt.startsWith('相邻帧独立核对')){
        assert.ok(images.length>=4&&images.length<=9);
        return {visible:true,start:images[2].start,end:3,evidence:'相邻帧独立确认'};
      }
      if(prompt.includes('逐帧复核'))return {visible:true,start:2.9,end:3,evidence:'接触'};
      return {cues:images[0].start===0?[]:[impact]};
    });
    assert.deepEqual(calls.slice(0,3),[9,18,18]);
    assert.ok(recovered.report.refinedContacts>=0); if(recovered.events[0]) assert.equal(recovered.events[0].evidence,'相邻帧独立确认');
    assert.equal(recovered.report.model,ASTRA_MODEL);
    const resumed=await analyzeTemporal('fixture',3,path.join(root,'retry'),media,{model:ASTRA_MODEL,analyzeFrames:async()=>{throw new Error('should reuse successful visual answers');}},{musicEnabled:false,audioOutputMode:'sfx',resumeDir:root});
    if(recovered.events[0]&&resumed.events[0]) assert.equal(resumed.events[0].start,recovered.events[0].start);assert.match(resumed.report.timingNote,/复用/);
    await assert.rejects(analyzeTemporal('fixture',3,path.join(root,'changed'),media,{model:ASTRA_MODEL,analyzeFrames:async()=>{throw new Error('new answer required');}},{musicEnabled:true,audioOutputMode:'all',resumeDir:root}),/new answer required/);
    const fallback=await test(async(images,prompt)=>{
      if(prompt.includes('先理解完整视频'))return {events:[],context:'动作'};
      if(prompt.startsWith('相邻帧独立核对'))return {};
      if(prompt.includes('逐帧复核'))return {visible:true,start:2.9,end:3,evidence:'有效密集帧'};
      return {cues:[impact]};
    });
    assert.equal(fallback.events[0].start,2.9);
    assert.equal(fallback.events[0].evidence,'有效密集帧');
    const original=globalThis.fetch;
    try{
      const stream=(model:string)=>new Response(`data: {"type":"response.output_text.delta","delta":"ignore"}\r\n\r\ndata: {"type":"response.completed","response":{"model":"${model}","output_text":"ok"}}\n\n`,{headers:{'content-type':'text/event-stream'}});
      globalThis.fetch=async()=>stream(ASTRA_MODEL);
      assert.equal((await modelJson('http://localhost',{},'video-timing',ASTRA_MODEL,true)).body.output_text,'ok');
      globalThis.fetch=async()=>stream('gemini');
      await assert.rejects(modelJson('http://localhost',{},'video-timing',ASTRA_MODEL,true),/网关未确认/);
      globalThis.fetch=async()=>new Response('data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
      await assert.rejects(modelJson('http://localhost',{},'video-timing',ASTRA_MODEL,true),/中断/);
      mock.timers.enable({apis:['setTimeout']});
      try{
        globalThis.fetch=async(_url,init)=>new Promise((_resolve,reject)=>{
          init!.signal!.addEventListener('abort',()=>reject(init!.signal!.reason),{once:true});
          mock.timers.tick(9*60_000);
        });
        await assert.rejects(modelJson('http://localhost',{},'video-timing',ASTRA_MODEL,true),/没有返回进度/);
      }finally{mock.timers.reset();}
    }finally{globalThis.fetch=original;}
    let startCalls=0,broken=false;
    const split=await test(async(images,prompt)=>{
      if(prompt.includes('先理解完整视频'))return {events:[]};
      if(prompt.includes('逐帧复核'))return {visible:true,start:2.9,end:3,evidence:'已落地'};
      if(prompt.includes('全片编排查漏'))return {cues:[]};
      if(images[0].start===0)startCalls++;
      if(images[0].start>2&&!broken){broken=true;return {cues:[{...impact,at:.2,end:.4}]};}
      return {cues:images[0].start<2.86?[impact]:[]};
    },SFX_WORKFLOW.timing.astraWindowSeconds+2);
    assert.equal(startCalls,2);assert.ok(broken);assert.equal(split.report.windows,1);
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
    const empty=await test(async()=>({events:[],cues:[]}));assert.equal(empty.events.length,0);
    assert.equal(empty.report.refinedContacts,0);
  }finally{await fs.rm(root,{recursive:true,force:true});}
}








