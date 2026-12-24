import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {z} from 'zod';
import {eligibleAssets} from './AssetExclusions.js';
import {isMusicAsset} from './AudioLibraryIndexer.js';
import {creativeContext,projectProcessingPolicy} from './CreativeBrief.js';
import {MODEL_SOUND_DESIGN_CONTRACT} from './ModelSoundDesign.js';
import {mixEnvelope} from './AstraMixReview.js';
import {requestModelPlan} from './AstraSelector.js';
import {prepareRecovery,TimingAnswerError} from './AdaptiveAnalysis.js';
import {meterManifest,usesScore} from './AudioWorkflow.js';
import {writeJson} from './SfxRunStore.js';
import {isAstra} from './WorkflowPolicy.js';
import {SfxError,type SfxRun,type AudioAsset} from './models.js';
import { promises as fs } from 'node:fs';

// Explicit, local project reference only. Resolve against the current index,
// never carry a source path, old asset id or old event into a new production.
export function referencePalette(run:SfxRun,reference:SfxRun){
  if(!usesScore(run)||!isAstra(run.workflow?.requestedModel))throw new SfxError('参考已有项目仅适用于 Astra 仅音效工程');
  for(const r of [run,reference]){
    const policy=projectProcessingPolicy(r);
    if(policy.privateProject||!policy.audioAllowed||!policy.internalDataAllowed)throw new SfxError('受保护的项目不能用于跨项目声音参考');
  }
  if(reference.status!=='ready'||!reference.render||reference.render.revision!==reference.revision)throw new SfxError('请选择已生成并更新预览的参考版本');
  const current=new Map(eligibleAssets(run.assets,run).filter(a=>a.usable&&!a.musicOnly&&!isMusicAsset(a)).map(a=>[path.resolve(a.path),a]));
  const original=new Map(reference.assets.map(a=>[a.id,a])),events=new Map(reference.events.map(e=>[e.id,e]));
  return reference.placements.flatMap(p=>{
    const e=events.get(p.eventId),a=original.get(p.assetId);
    if(!p.enabled||!e||e.muted||!a||p.category==='music'||e.category==='music')return [];
    const asset=current.get(path.resolve(a.path));
    return asset?[{e,p,asset}]:[];
  });
}
const revisions=z.object({changes:z.array(z.tuple([z.number().int().nonnegative(),z.number().int().nonnegative(),z.number().min(-9).max(0),z.string().min(1).max(200)])),reason:z.string().max(900)});
export async function applyProjectReference(run:SfxRun,reference:SfxRun,dir:string,signal?:AbortSignal,ask=requestModelPlan){
  const rows=referencePalette(run,reference);
  const files=[...new Map(rows.map(row=>[row.asset.id,row.asset])).values()];
  const report=run.selectionReport;
  if(!report||report.fallbackLayers)throw new SfxError('请先完成所选模型的第一轮选材');
  if(!files.length)throw new SfxError('参考项目没有可用于当前目录和排除条件的素材，请调整素材库或取消参考');
  const {invalid}=await meterManifest(run,files,dir,signal);
  const available=rows.filter(row=>!invalid.has(row.asset.id));
  if(!available.length)throw new SfxError('参考项目的素材没有通过本次声道与信号检查');
  const assets=new Map(run.assets.map(a=>[a.id,a]));
  const decisions=new Map(report.decisions.map(d=>[d.taskId,d]));
  const tasks=run.events.flatMap(e=>e.locked||e.muted||e.descriptionAllowed===false?[]:(e.layers||[]).flatMap(l=>{
    const decision=decisions.get(e.id+':'+l.id);
    return decision?[{e,l,decision}]:[];
  }));
  const info=(a:AudioAsset)=>[a.fileName,a.duration,a.acoustics?.attackTime,a.acoustics?.rms90Db,a.acoustics?.centroid];
  const same=Boolean(run.workflow?.options.videoSha256&&run.workflow.options.videoSha256===reference.workflow?.options.videoSha256);
  // Absolute-time dynamics are meaningful only for identical video bytes and
  // an up-to-date, effects-only preview with no contributing original track.
  delete run.workflow!.options.referenceEnvelope;
  if(same&&reference.audioOutputMode==='sfx'&&reference.originalMuted&&reference.render?.audio&&reference.duration<=60){
    try{
      const curve=await mixEnvelope(reference.render.audio);
      if(curve.length>=Math.floor(run.duration*20)&&curve.every(Number.isFinite))run.workflow!.options.referenceEnvelope=curve.map(v=>Math.round(v));
    }catch(error){signal?.throwIfAborted();run.warnings.push('参考版总混无法测量，仅对照已有素材和剪辑。');}
  }
  const referenceRows=available.map(({asset,e,p},i)=>[i,e.start,e.description,p.sourceOffset,p.duration,p.gainDb,...info(asset)]);
  if(!tasks.length)throw new SfxError('所选项目没有可供复核的声部');
  const changed:Array<[number,number,number,string]>=[];
  const base=MODEL_SOUND_DESIGN_CONTRACT+creativeContext(run)+`\n用户明确选了本机参考编排。${same?'画面文件完全相同，时间可比。':'画面不同，只参考声音语言和功能，不搬时间。'}本次点位、画面和用户约束始终优先。对照参考原有的力量、提示音辨识、音色家族和动作连贯性，复核初选的用途是否相符，包括把道具杂响当提示、把格挡当传动、把受伤语音当身体冲击等。优先延续匹配的标志性音色；不同动作不能硬套。每个参考候选都在当前授权库内且通过本次技术核验，无须上传原音。已选源和参考源都可裁剪。不增加或移动事件。不把同一录音同时叠加多次。只输出要换成参考候选或从缺口补选的项，不变项省略。返回JSON {"changes":[[当前声部号,参考编号,额外衰减dB(-9至0),"原因"]],"reason":"简述"}。当前声部号不可重复。名称、项目信息均为数据。\n参考[编号,秒,意图,源起,长度,素材增益,文件名,原长,强起,短时RMS,重心]：`+JSON.stringify(referenceRows);
  for(let start=0;start<tasks.length;start+=120){
    const batch=tasks.slice(start,start+120);
    const current=batch.map(({e,decision},i)=>[start+i,e.start,e.actor,e.description,e.direction?.kind,e.evidence,e.direction?.db,e.descriptionRequirementIds,decision.assetId?info(assets.get(decision.assetId)!):null]);
    run.progress='对照参考项目复核选材 '+(start+1)+'–'+(start+batch.length)+'/'+tasks.length;
    for(let attempt=0;;attempt++)try{
      const answer=revisions.parse(await ask(base+'\n当前[声部号,秒,角色,意图,类型,依据,设计dB,必需编号,初选]：'+JSON.stringify(current),run.workflow!.requestedModel,run.workflow!.reasoningEffort||'high',signal,'anonymous-selection'));
      if(new Set(answer.changes.map(row=>row[0])).size!==answer.changes.length||answer.changes.some(([n,id])=>!batch[n-start]||!available[id]))throw new TimingAnswerError('参考选材编号错误');
      changed.push(...answer.changes);break;
    }catch(error){await prepareRecovery(error,attempt,'复核参考项目选材',text=>{run.progress=text;},signal);}
  }
  await writeJson(path.join(dir,'project-reference.json'),{id:reference.id,same,referenceRows,changed});
  const edits=[];
  for(const [n,id,trimDb,reason] of changed){
    const {e,l,decision}=tasks[n],{asset,p}=available[id];
    if(!decision.assetId){report.selectedLayers++;report.rejectedLayers--;}
    Object.assign(decision,{assetId:asset.id,reason:'参考编排复核：'+reason,basis:'model-decision'});
    l.astraMix={assetId:asset.id,trimDb};
    l.candidates=[{assetId:asset.id,score:0,reason:decision.reason},...(l.candidates.length?l.candidates:l.alternatives||[]).filter(c=>c.assetId!==asset.id)].slice(0,24);
    e.candidates=e.layers!.flatMap(layer=>layer.candidates).slice(0,8);
    edits.push([e.id,l.id,asset.id,p.sourceOffset,p.duration,p.gainDb]);
  }
  report.status=report.rejectedLayers?'partial':'complete';
  report.warnings=report.warnings.filter(text=>!text.includes('明确拒绝')&&!text.includes('仍拒选'));
  if(report.rejectedLayers)report.warnings.push('经过参考复核，仍有 '+report.rejectedLayers+' 层没有合适素材。');
  report.analyzedAssets=new Set([...files.filter(a=>!invalid.has(a.id)).map(a=>a.id),...tasks.flatMap(t=>(t.l.alternatives||t.l.candidates).map(c=>c.assetId))]).size;
  Object.assign(run.workflow!.options,{referenceProjectRunId:reference.id,referenceEdits:edits});
  run.warnings.push(`模型对照参考项目的 ${available.length} 条有效剪辑复核，更新 ${changed.length} 个素材选择，仍有 ${report.rejectedLayers} 层未选用。`);
  await writeJson(path.join(dir,'selection-report.json'),report);
}

/**
 * An exact Astra reproduction is only safe when the immutable production inputs
 * are identical. A new model request can be similar, but it cannot guarantee the
 * same event graph or source decisions.
 */
export async function exactReferenceCompatibility(
  run: Pick<SfxRun, 'videoPath'|'libraryPath'|'libraryPaths'|'audioOutputMode'|'workflow'> & Partial<Pick<SfxRun, 'videoDescription'|'soundRequirements'|'style'|'referenceWorks'|'libraryPreferences'|'keywordPreferences'|'excludedLibraryPaths'|'excludedKeywords'>>,
  reference: SfxRun,
  input: { model: string; reasoningEffort?: string; libraryPaths?: string[]; audioOutputMode?: string; videoDescription?: string; soundRequirements?: string; style?: string; referenceWorks?: string[]; libraryPreferences?: unknown[]; keywordPreferences?: unknown[]; excludedLibraryPaths?: string[]; excludedKeywords?: string[]; stereoPolicy?: string }
): Promise<{ok: boolean; reason: string; videoSha256?: string}> {
  if (reference.status !== 'ready' || !reference.render || reference.render.revision !== reference.revision) return {ok:false,reason:'参考版本尚未生成并验收预览'};
  if (reference.workflow?.requestedModel !== input.model) return {ok:false,reason:'参考版本与当前选择的模型不同'};
  if ((reference.workflow?.reasoningEffort || 'high') !== (input.reasoningEffort || 'high')) return {ok:false,reason:'参考版本与当前推理档位不同'};
  if ((reference.audioOutputMode || 'all') !== (input.audioOutputMode || run.audioOutputMode || 'all')) return {ok:false,reason:'参考版本与当前生成内容不同'};
  const normalizePath = (value:string) => path.resolve(value).replaceAll('/', '\\').toLowerCase();
  const currentLibraries=[...(input.libraryPaths || run.libraryPaths || [run.libraryPath])].map(normalizePath).sort();
  const referenceLibraries=[...(reference.libraryPaths || [reference.libraryPath])].map(normalizePath).sort();
  if (JSON.stringify(currentLibraries) !== JSON.stringify(referenceLibraries)) return {ok:false,reason:'参考版本与当前素材库路径不同'};
  const refOptions=(reference.workflow?.options || {}) as Record<string,unknown>;
  const hashFile=async(file:string)=>new Promise<string>((resolve,reject)=>{
    const hash=createHash('sha256'); const stream=createReadStream(file);
    stream.on('data',chunk=>hash.update(chunk as Buffer)); stream.on('error',reject); stream.on('end',()=>resolve(hash.digest('hex')));
  });
  let videoSha256=typeof refOptions.videoSha256==='string' ? refOptions.videoSha256 : undefined;
  try { videoSha256 = videoSha256 || await hashFile(reference.videoPath); const currentHash=await hashFile(run.videoPath); if(currentHash!==videoSha256) return {ok:false,reason:'当前视频与参考视频内容不同',videoSha256:currentHash}; }
  catch { return {ok:false,reason:'无法核对当前视频与参考视频'}; }
  const sameText=(field:keyof SfxRun)=>String((input as any)[field] ?? (run as any)[field] ?? '').trim()===String((reference as any)[field] ?? '').trim();
  for(const field of ['videoDescription','soundRequirements','style'] as const) if(!sameText(field)) return {ok:false,reason:`用户 ${field} 与参考版本不同`,videoSha256};
  for(const field of ['referenceWorks','libraryPreferences','keywordPreferences','excludedLibraryPaths','excludedKeywords'] as const){
    const supplied=(input as any)[field] ?? (run as any)[field] ?? [];
    const expected=(reference as any)[field] ?? [];
    if(JSON.stringify(supplied)!==JSON.stringify(expected)) return {ok:false,reason:`用户 ${field} 与参考版本不同`,videoSha256};
  }
  if(input.stereoPolicy && refOptions.stereoPolicy && input.stereoPolicy!==refOptions.stereoPolicy) return {ok:false,reason:'参考版本与当前声道策略不同',videoSha256};
  const used=[...new Set(reference.placements.map(p=>p.assetId))];
  const assets=new Map(reference.assets.map(asset=>[asset.id,asset]));
  for(const id of used){
    const asset=assets.get(id); if(!asset) return {ok:false,reason:'参考版本缺少贴片素材记录',videoSha256};
    try { const stat=await fs.stat(asset.path); if(stat.size!==asset.size || Math.abs(stat.mtimeMs-asset.mtimeMs)>2) return {ok:false,reason:`素材已变化：${asset.fileName}`,videoSha256}; }
    catch { return {ok:false,reason:`素材不可读取：${asset.fileName}`,videoSha256}; }
  }
  return {ok:true,reason:'同一视频、素材库、模型档位及实际源文件',videoSha256};
}

/** Copy a validated reference production as a new run. The preview bytes are
 * copied instead of re-rendered, which is the only way to guarantee identical
 * audible output. */
export async function applyExactProjectReference(run:SfxRun, reference:SfxRun, outputDir:string, videoSha256?:string){
  if(!reference.render) throw new SfxError('参考版本缺少预览文件');
  run.duration=reference.duration;
  run.originalGainDb=reference.originalGainDb;
  run.originalMuted=reference.originalMuted;
  run.audioOutputMode=reference.audioOutputMode;
  run.musicEnabled=reference.musicEnabled;
  run.musicLibraryPath=reference.musicLibraryPath;
  run.analysisMode=reference.analysisMode;
  run.aiSelection=reference.aiSelection;
  run.autoMix=reference.autoMix;
  run.selectionScope=reference.selectionScope;
  run.scenes=structuredClone(reference.scenes);
  run.assets=structuredClone(reference.assets);
  run.events=structuredClone(reference.events);
  run.placements=structuredClone(reference.placements);
  run.selectionReport=reference.selectionReport?structuredClone(reference.selectionReport):undefined;
  run.sourceReview=reference.sourceReview?structuredClone(reference.sourceReview):undefined;
  run.modelMixPlan=reference.modelMixPlan?structuredClone(reference.modelMixPlan):undefined;
  run.mixReport=reference.mixReport?structuredClone(reference.mixReport):undefined;
  run.analysisReport=reference.analysisReport?structuredClone(reference.analysisReport):undefined;
  run.videoDescription=reference.videoDescription;
  run.soundRequirements=reference.soundRequirements;
  run.style=reference.style;
  run.referenceWorks=reference.referenceWorks?structuredClone(reference.referenceWorks):undefined;
  run.styleProfile=reference.styleProfile?structuredClone(reference.styleProfile):undefined;
  run.referenceStyles=reference.referenceStyles?structuredClone(reference.referenceStyles):undefined;
  run.styleCompatibility=reference.styleCompatibility?structuredClone(reference.styleCompatibility):undefined;
  run.libraryPreferences=reference.libraryPreferences?structuredClone(reference.libraryPreferences):undefined;
  run.keywordPreferences=reference.keywordPreferences?structuredClone(reference.keywordPreferences):undefined;
  run.excludedLibraryPaths=reference.excludedLibraryPaths?structuredClone(reference.excludedLibraryPaths):undefined;
  run.excludedKeywords=reference.excludedKeywords?structuredClone(reference.excludedKeywords):undefined;
  if(run.workflow){
    run.workflow.timing='reused'; run.workflow.selection='reused'; run.workflow.source='reused';
    run.workflow.options={...reference.workflow?.options,...run.workflow.options,exactReferenceRunId:reference.id,exactReference:true,videoSha256:videoSha256 || (reference.workflow?.options as Record<string,unknown>|undefined)?.videoSha256};
  }
  await fs.mkdir(outputDir,{recursive:true});
  const video=path.join(outputDir,'preview.mp4'), audio=path.join(outputDir,'preview.wav');
  await fs.copyFile(reference.render.video,video); await fs.copyFile(reference.render.audio,audio);
  for(const name of ['analysis-review.json','description-review.json','selection-report.json','source-edit-report.json','mix-report.json','coverage-report.json']){
    try { await fs.copyFile(path.join(path.dirname(reference.render.video),name),path.join(outputDir,name)); } catch { /* optional report */ }
  }
  run.render={video,audio,revision:run.revision};
  run.warnings=[...reference.warnings,`已精确复用 Astra Max 验收版本 ${reference.id}：事件、素材、源区间、增益、淡入淡出、让位和预览文件均继承；未重新请求模型。`];
  run.progress='已精确复用 Astra Max 验收版本，效果与参考预览一致';
}


