import type { AudioLibraryIndex, SoundEvent } from './models.js';
import type { SelectionOptions, SelectionReport } from './GeminiAudioSelector.js';
import { eligibleAssets, filterEventCandidates } from './AssetExclusions.js';
import { fitsAssetIntent } from './AssetIntent.js';
import { isMusicAsset } from './AudioLibraryIndexer.js';
import { diverseCandidates } from './CandidateDiversity.js';
import { SFX_WORKFLOW } from './WorkflowPolicy.js';
import { writeJson } from './SfxRunStore.js';
import path from 'node:path';

/** Private libraries use already prepared local rankings and measurements; no remote model or upload clip is needed. */
export async function selectLocalAudio(events:SoundEvent[],index:AudioLibraryIndex,options:SelectionOptions):Promise<SelectionReport>{
  const started=Date.now();options.signal?.throwIfAborted();
  filterEventCandidates(events.filter(e=>!e.locked),index.assets,index);
  const assets=new Map(eligibleAssets(index.assets,index).filter(a=>a.usable).map(a=>[a.id,a]));
  const report:SelectionReport={model:'local-name-acoustics',processing:'local',status:'skipped',analyzedAssets:0,cachedAssets:0,selectedLayers:0,rejectedLayers:0,fallbackLayers:0,pendingAuditionLayers:0,warnings:[],decisions:[],audio:[]};
  let continuousMusic:string|undefined;
  for(const event of events.filter(e=>!e.locked&&(index.audioOutputMode==='sfx'?e.category!=='music':index.audioOutputMode==='music'?e.category==='music':true))){
    options.signal?.throwIfAborted();event.requiresHumanReview=true;
    if(!event.layers?.length)event.layers=[{id:'default',role:event.category==='other'?'texture':event.category,offset:0,query:event.query,candidates:[...event.candidates]}];
    const used=new Set<string>();
    for(const layer of event.layers){
      const pool=diverseCandidates(layer.candidates.flatMap(c=>{
        const asset=assets.get(c.assetId);
        return asset&&fitsAssetIntent(event,layer.role,asset)&&!(event.category!=='music'&&(asset.musicOnly||isMusicAsset(asset)))?[{asset,score:c.score,reason:c.reason}]:[];
      }),event.direction?SFX_WORKFLOW.independent.choices:SFX_WORKFLOW.candidates.alternatives);
      const candidates=pool.map(({asset,score,reason})=>({assetId:asset.id,score,reason}));
      const previous=options.previousPlacements?.find(p=>p.enabled&&p.eventId===event.id&&p.layerId===layer.id&&candidates.some(c=>c.assetId===p.assetId));
      const preferred=event.category==='music'?continuousMusic:previous?.assetId;
      const pick=candidates.find(c=>c.assetId===preferred&&!used.has(c.assetId))||candidates.find(c=>!used.has(c.assetId));
      layer.alternatives=[...new Map([...candidates,...layer.alternatives||[]].filter(c=>assets.has(c.assetId)).map(c=>[c.assetId,c])).values()].slice(0,SFX_WORKFLOW.candidates.alternatives);
      const reason=pick?`本地名称、动作阶段与已有声学测量匹配；${pick.reason}；未向模型发送素材，音色与完整声段待人工试听`:'本地未找到符合动作与生成范围的有效候选，保留缺口';
      layer.candidates=pick?[{...pick,reason},...candidates.filter(c=>c.assetId!==pick.assetId&&!used.has(c.assetId))]:[];
      if(pick){used.add(pick.assetId);report.selectedLayers++;report.pendingAuditionLayers!++;if(event.category==='music')continuousMusic=pick.assetId;}else report.rejectedLayers++;
      report.decisions.push({taskId:`${event.id}:${layer.id}`,eventIds:[event.id],assetId:pick?.assetId||null,basis:'local-name-acoustics',reason});
    }
    event.candidates=event.layers.flatMap(l=>l.candidates).slice(0,8);
    options.progress?.(`本地选材（素材不外发）：${event.start.toFixed(2)} 秒 ${event.type}`);
  }
  if(report.decisions.length){report.status='partial';report.warnings.push('本项目素材禁止外发：本次使用本地名称、动作阶段、项目配方及声学测量选材，未调用模型试听；保留人工试听备选，不能据此宣称音色已通过项目验收。');}
  report.elapsedMs=Date.now()-started;
  await writeJson(path.join(options.outputDir,'selection-report.json'),report);return report;
}
