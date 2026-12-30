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
import {AdaptiveAnalysis,reducedEvidenceFrames} from '../src/sfx/AdaptiveAnalysis.js';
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
    assert.deepEqual(calls.slice(0,3),[24,24,24]);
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
    let wholeFilmCalls=0;
    const wholeFilm=await test(async(images,prompt)=>{
      if(prompt.includes('先理解完整视频'))return {events:[],context:'动作'};
      if(prompt.includes('全片独立声音编排')){
        wholeFilmCalls++;
        assert.match(prompt,/不分段/);
        assert.match(prompt,/全片最终 cues/);
        return {cues:[impact]};
      }
      if(prompt.includes('逐帧复核'))return {visible:true,start:2.9,end:3,evidence:'已落地'};
      return {cues:[]};
    },25);
    assert.equal(wholeFilmCalls,1,'a long film receives one continuous full-film score request');
    assert.equal(wholeFilm.report.windows,1);
    assert.equal(wholeFilm.events.length,1,'full-film score remains intact without boundary duplication');
    const recoveryFrames=Array.from({length:263},(_,index)=>({start:index/30,end:(index+1)/30,thumbnail:'fixture.jpg'}));
    const reduced=reducedEvidenceFrames(recoveryFrames,128);
    assert.equal(reduced.length,128,'transient recovery keeps the whole-film timeline but lowers visual evidence density');
    assert.equal(reduced[0].start,0);
    assert.equal(reduced.at(-1)?.start,recoveryFrames.at(-1)?.start);
    const wholeDir=await fs.mkdtemp(path.join(root,'whole-film-'));
    const adaptive=new AdaptiveAnalysis(wholeDir,()=>{});
    const wholeCalls:Array<{prompt:string;frames:number}> = [];
    const director:FrameDirector={model:ASTRA_MODEL,analyzeFrames:async(images,prompt)=>{
      wholeCalls.push({prompt,frames:images.length});
      assert.match(prompt,/不分段/);
      return {cues:[{id:'whole',at:12.2,end:12.8,actor:'boss',kind:'strike',sound:'全片命中',query:'axe impact',proof:'全片连续证据',db:0,range:'near',outcome:'hit',target:'player'}]};
    }};
    const longFrames=Array.from({length:750},(_,index)=>({start:index/30,end:(index+1)/30,thumbnail:'fixture.jpg'}));
    const results=await directSequence(longFrames,'全片连续动作','用户要求必须保留主击',25,wholeDir,adaptive,director);
    assert.equal(results.length,1,'directSequence returns one whole-film result');
    assert.equal(wholeCalls.length,1,'directSequence makes one model call');
    assert.equal(wholeCalls[0].frames,Math.min(SFX_WORKFLOW.timing.astraFrameBudget,Math.max(24,Math.ceil(25*3))));
    const score=JSON.parse(await fs.readFile(path.join(wholeDir,'analysis-score-full.json'),'utf8'));
    assert.equal(score.mode,'whole-film');
    assert.equal(score.segments,undefined);
    await fs.rm(wholeDir,{recursive:true,force:true});
    const planned=planAstraSequenceSegments(25);
    assert.deepEqual(planned.map(segment=>[segment.coreStart,segment.coreEnd]),[[0,25]],'long films remain one full-film request');
    assert.equal(planned[0].frameStart,0);
    assert.equal(planned[0].frameEnd,25);
    assert.deepEqual(planAstraSequenceSegments(120).map(segment=>[segment.coreStart,segment.coreEnd]),[[0,120]],'there is no product-level duration segmentation');
  }finally{await fs.rm(root,{recursive:true,force:true});}
}








