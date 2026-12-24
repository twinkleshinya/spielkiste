import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exactReferenceCompatibility, applyExactProjectReference } from '../src/sfx/ProjectSoundReference.js';
import type { SfxRun } from '../src/sfx/models.js';

export async function testExactReference(){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'spielkiste-exact-'));
  try{
    const video=path.join(dir,'video.mp4'), audio=path.join(dir,'source.wav'), referencePreview=path.join(dir,'reference.mp4');
    await fs.writeFile(video,Buffer.from('same-video')); await fs.writeFile(audio,Buffer.from('asset')); await fs.writeFile(referencePreview,Buffer.from('preview'));
    const asset={id:'asset',path:audio,relativePath:'asset.wav',fileName:'asset.wav',size:5,mtimeMs:(await fs.stat(audio)).mtimeMs,tags:[],usable:true,duration:1,channels:2,sampleRate:48000};
    const base={version:1,id:'11111111-1111-4111-8111-111111111111',projectId:'22222222-2222-4222-8222-222222222222',name:'reference',createdAt:new Date().toISOString(),revision:0,status:'ready',progress:'ready',videoPath:video,libraryPath:dir,libraryPaths:[dir],duration:1,originalGainDb:-60,originalMuted:true,analysisMode:'auto',warnings:[],scenes:[],assets:[asset],events:[{id:'e',start:0,end:1,type:'impact',description:'hit',query:'hit',category:'impact',confidence:1,source:'vision',candidates:[],requiresHumanReview:true}],placements:[{id:'p',eventId:'e',layerId:'default',assetId:'asset',start:0,duration:1,sourceOffset:0,gainDb:-6,fadeIn:.005,fadeOut:.08,category:'impact',enabled:true}],audioOutputMode:'sfx',musicEnabled:false,aiSelection:true,autoMix:true,workflow:{presetId:'reference-v6',version:'1.5.0',name:'',requestedModel:'gpt-6.3-astra',reasoningEffort:'max',operation:'create',timing:'fresh',selection:'fresh',source:'fresh',referenceRunId:'',config:{},options:{videoSha256:'a1'}}} as unknown as SfxRun;
    const crypto=await import('node:crypto'); base.workflow!.options.videoSha256=crypto.createHash('sha256').update('same-video').digest('hex');
    base.render={video:referencePreview,audio,revision:0};
    const result=await exactReferenceCompatibility({...base},{...base},{model:'gpt-6.3-astra',reasoningEffort:'max',libraryPaths:[dir],audioOutputMode:'sfx',stereoPolicy:'strict'});
    assert.equal(result.ok,true);
    const target={...structuredClone(base),id:'33333333-3333-4333-8333-333333333333',revision:0,render:undefined} as unknown as SfxRun;
    const out=path.join(dir,'out'); await applyExactProjectReference(target,base,out,base.workflow!.options.videoSha256 as string);
    assert.equal(await fs.readFile(path.join(out,'preview.mp4'),'utf8'),'preview'); assert.equal(target.placements[0].gainDb,-6); assert.equal(target.workflow?.options.exactReference,true);
  }finally{await fs.rm(dir,{recursive:true,force:true});}
}
