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
import {AdaptiveAnalysis} from '../src/sfx/AdaptiveAnalysis.js';
import {directSequence,planAstraSequenceSegments} from '../src/sfx/AstraDirector.js';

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
      const caller=new AbortController();
      globalThis.fetch=async(_url,init)=>new Promise((_resolve,reject)=>{
        init!.signal!.addEventListener('abort',()=>reject(init!.signal!.reason),{once:true});
        setImmediate(()=>caller.abort(new Error('用户主动停止')));
      });
      await assert.rejects(modelJson('http://localhost',{signal:caller.signal},'video-timing',ASTRA_MODEL,true),/用户主动停止/);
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

    const planned=planAstraSequenceSegments(25);
    assert.deepEqual(planned.map(segment=>[segment.coreStart,segment.coreEnd]),[[0,12],[12,24],[24,25]],'long films use contiguous core ranges');
    assert.equal(planned[1].frameStart,11.62,'middle segments retain the configured lead overlap');
    assert.equal(planned[1].frameEnd,24.38,'middle segments retain the configured release overlap');
    assert.deepEqual(planAstraSequenceSegments(20).map(segment=>[segment.coreStart,segment.coreEnd]),[[0,20]],'short films remain one full-film request');
    const segmentedDir=await fs.mkdtemp(path.join(root,'segmented-'));
    const adaptive=new AdaptiveAnalysis(segmentedDir,()=>{});
    const segmentCalls:Array<{start:number;end:number;prompt:string;frames:number}>=[];
    const segmentDirector:FrameDirector={model:ASTRA_MODEL,analyzeFrames:async(images,prompt)=>{
      const match=prompt.match(/核心输出范围 \[(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)\)/);
      assert.ok(match,'segmented prompt must include absolute core range');
      const start=Number(match![1]),end=Number(match![2]);
      segmentCalls.push({start,end,prompt,frames:images.length});
      if(start===0)return {cues:[{id:'carry',at:11.8,end:12.2,actor:'boss',kind:'swing',sound:'连续挥动',query:'axe whoosh',proof:'边界前后动作连续',db:-5,range:'mid'}]};
      if(start===12){assert.match(prompt,/carry/,'next segment must receive boundary event ids');return {cues:[
        {id:'carry',at:11.8,end:12.5,actor:'boss',kind:'swing',sound:'连续挥动',query:'axe whoosh',proof:'边界动作延续',db:-5,range:'mid'},
        {id:'second',at:13.2,end:13.6,actor:'boss',kind:'strike',sound:'命中',query:'axe impact',proof:'明确接触',db:0,range:'near',outcome:'hit',target:'player'}
      ]};}
      assert.match(prompt,/second|连续挥动/);
      return {cues:[{id:'third',at:24.2,end:24.8,actor:'boss',kind:'land',sound:'落地',query:'bodyfall impact',proof:'身体接触地面',db:-10,range:'far'}]};
    }};
    const longFrames=Array.from({length:300},(_,index)=>({start:index/12,end:(index+1)/12,thumbnail:'fixture.jpg'}));
    const segmentResults=await directSequence(longFrames,'全片连续动作','用户要求必须保留主击',25,segmentedDir,adaptive,segmentDirector);
    assert.equal(segmentResults.length,3,'long films create one model-owned score per core segment');
    assert.equal(segmentCalls.length,3);
    assert.deepEqual(segmentCalls.map(call=>[call.start,call.end]),[[0,12],[12,24],[24,25]]);
    assert.equal(segmentResults[0][0].id,'carry');
    assert.equal(segmentResults[1][0].id,'carry','the model can carry the same event id across a boundary');
    assert.equal(JSON.parse(await fs.readFile(path.join(segmentedDir,'analysis-score-full.json'),'utf8')).segments.length,3);
    await fs.rm(segmentedDir,{recursive:true,force:true});
  }finally{await fs.rm(root,{recursive:true,force:true});}
}








