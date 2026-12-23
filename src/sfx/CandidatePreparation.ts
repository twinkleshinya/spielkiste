import { projectRecipeSearchAdjustment } from "./ProjectStyleRecipe.js";
import type { AudioAsset, AudioLibraryIndex, CandidateSchema, SoundEvent } from "./models.js";
import type { z } from "zod";
import { AudioLibraryIndexer } from "./AudioLibraryIndexer.js";
import {inspectAudioCandidate} from './PrepareCandidates.js';
import { AudioCandidateClips } from "./AudioCandidateClips.js";
import { diverseCandidates } from "./CandidateDiversity.js";
import {relatedNames} from "./DirectedIntent.js";
import { assetNameAdvice, fitsAssetIntent } from "./AssetIntent.js";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { SFX_WORKFLOW } from "./WorkflowPolicy.js";
import {eligibleAssets,filterEventCandidates} from "./AssetExclusions.js";

type Candidate = z.infer<typeof CandidateSchema>;
const clips = new AudioCandidateClips();
/** Failed or duplicate recordings must not consume the valid shortlist budget. */
export async function measureDiverseShortlist<T extends {asset:AudioAsset;score:number;reason:string}>(source:T[],outputDir:string,signal?:AbortSignal,limit:number=SFX_WORKFLOW.candidates.measuredFamilies) {
  const attempted=new Set<string>();
  let pool=diverseCandidates(source.filter(r=>r.asset.usable),limit);
  while(pool.some(r=>!attempted.has(r.asset.id))) {
    signal?.throwIfAborted();
    const batch=pool.filter(r=>!attempted.has(r.asset.id)).slice(0,3);
    batch.forEach(r=>attempted.add(r.asset.id));
    const measured=await Promise.allSettled(batch.map(r=>measureShortlist(r.asset,outputDir,signal)));
    for(const result of measured)if(result.status==="rejected")signal?.throwIfAborted();
    pool=diverseCandidates(source.filter(r=>r.asset.usable),limit);
  }
  return pool;
}
export async function measureShortlist(asset: AudioAsset, outputDir: string, signal?: AbortSignal) {
  if (!asset.usable) return;
  if (asset.acoustics) return;
  if(!await inspectAudioCandidate(asset,signal))return;
  const file=path.resolve(outputDir,"..","..","candidate-acoustic-cache",createHash("sha256").update(JSON.stringify([3,asset.path,asset.size,asset.mtimeMs])).digest("hex")+".json");
  try {
    const data=JSON.parse(await fs.readFile(file,"utf8"));
    if(data?.acoustics?.version===1){asset.acoustics=data.acoustics;asset.pitchSweep=data.pitchSweep;return;}
    if(data?.version===1&&!/ui_|_ui|界面/i.test(asset.fileName)){asset.acoustics=data;return;}
  } catch { /* first measurement */ }
  const copy=structuredClone(asset);
  try { await clips.sample(copy,false,outputDir,signal); } catch(error) {
    signal?.throwIfAborted();
    // A failed local excerpt decode is a warning, not a semantic exclusion.
    // Keep the asset eligible for the model manifest; final render/hydration
    // will report an actually unreadable selected file.
    asset.usable = true;
    asset.warning = copy.warning || "候选片段暂时无法完成声学测量，保留给模型判断";
    throw error;
  }
  Object.assign(asset,copy);
  if(asset.acoustics) { await fs.mkdir(path.dirname(file),{recursive:true}); await fs.writeFile(file,JSON.stringify({acoustics:asset.acoustics,pitchSweep:asset.pitchSweep})); }
}

/** Inspect only distinct shortlist families, keeping an explicit current pick first. */
export async function prepareDiverseCandidates(events: SoundEvent[], index: AudioLibraryIndex, outputDir: string, signal?: AbortSignal, progress?: (text:string)=>void, reserve?:Map<string,Candidate[]>) {
  filterEventCandidates(events.filter(e=>!e.locked),index.assets,index);
  const assets=new Map(eligibleAssets(index.assets,index).map(a=>[a.id,a]));
  const indexer=new AudioLibraryIndexer();
  for(const event of events.filter(e=>!e.locked)) {
    for(const layer of event.layers||[]) {
      const seen=new Set<string>();
      const source: {asset:AudioAsset;score:number;reason:string}[]=[];
      const append=(c:Candidate)=>{const a=assets.get(c.assetId);if(a?.usable&&!seen.has(a.id)){seen.add(a.id);source.push({asset:a,score:c.score,reason:c.reason});}};
      const independent=!!event.direction&&!event.locked;
      if(!independent)layer.candidates.forEach(append);
      const query=layer.query||event.query;
      const exact=indexer.search(index,event.category==="music"?`music ${query}`:query,independent?SFX_WORKFLOW.independent.searchLimit:SFX_WORKFLOW.candidates.searchLimit,event);
      const related=independent?relatedNames(event):undefined;
      const expanded=related?indexer.search({...index,assets:index.assets.filter(a=>related(a.fileName))},({receive:'hit flesh body',warning:'ui ping select warning',land:'bodyfall land',recover:'getup foley end',prepare:'raise swish ready'} as Record<string,string>)[event.direction!.kind]||query,64,event):[];
      const ranked=[...exact,...expanded].filter(r=>!independent||fitsAssetIntent(event,layer.role,r.asset)).map(r=>{const advice=assetNameAdvice(event,layer.role,r.asset);return {...r,score:Math.max(.001,r.score+advice.score),reason:r.reason};}).sort((a,b)=>b.score-a.score);
      ranked.forEach(r=>append({assetId:r.asset.id,score:r.score,reason:r.reason}));
      if(independent)layer.candidates.forEach(append);
      const pool=(await measureDiverseShortlist(source,outputDir,signal,independent?SFX_WORKFLOW.independent.measuredFamilies:undefined)).map(r=>{const adj=projectRecipeSearchAdjustment(r.asset,index,event,layer.role);const extra=adj.reasons.filter(msg=>!r.reason.includes(msg));return {...r,score:Math.max(.001,r.score+adj.bonus-adj.penalty),reason:extra.length?`${extra.join("、")}；${r.reason}`:r.reason};}).sort((a,b)=>b.score-a.score);
      layer.candidates=diverseCandidates(pool.filter(r=>r.asset.usable),independent?SFX_WORKFLOW.independent.choices:SFX_WORKFLOW.candidates.alternatives).map(r=>({assetId:r.asset.id,score:r.score,reason:r.reason}));
      if(reserve){
        const used=new Set(layer.candidates.map(c=>c.assetId));
        reserve.set(JSON.stringify([event.id,layer.id]),source.filter(r=>r.asset.usable&&!used.has(r.asset.id)).map(r=>({assetId:r.asset.id,score:r.score,reason:r.reason})));
      }
    }
    event.candidates=(event.layers||[]).flatMap(l=>l.candidates).slice(0,8);
    progress?.(`比较备选音色与衰减：${event.start.toFixed(2)} 秒 ${event.type}`);
  }
}
