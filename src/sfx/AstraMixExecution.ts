import { isAstra, isModelDriven, ASTRA_MODEL } from './WorkflowPolicy.js';
import { requestModelPlan } from './AstraSelector.js';
import { taskSignal } from './TaskControl.js';
import { z } from 'zod';
import {prepareRecovery,TimingAnswerError} from './AdaptiveAnalysis.js';
import { creativeContext } from './CreativeBrief.js';
import {MODEL_SOUND_DESIGN_CONTRACT,TOOL_EXECUTION_CONTRACT} from './ModelSoundDesign.js';
import {referenceDynamics} from './ReferenceDynamics.js';
import {directedFades} from './ClipEdit.js';
import { ModelMixPlanSchema, round, type ModelMixPlan, type SfxRun } from './models.js';
import type { AiReasoningEffort } from './SfxAiConfig.js';

/**
 * The selected model is the only authority for source ranges and mix decisions. This module
 * validates and applies that answer; it never invents a gain, crop, layer or
 * duck relationship.
 */
const executionPlacement = ModelMixPlanSchema.shape.placements.element.extend({
  start: z.number().finite().nonnegative(),
  sourceOffset: z.number().finite().nonnegative(),
  duration: z.number().finite().positive(),
  loop: z.boolean().optional()
});
const executionPlan = ModelMixPlanSchema.extend({
  placements: z.array(executionPlacement).min(1).max(1000)
}).superRefine((value, ctx) => {
  const ids = new Set(value.placements.map(item => item.placementId));
  if (ids.size !== value.placements.length) ctx.addIssue({ code: 'custom', message: '混音方案包含重复贴片编号' });
});

const millis=(t:number)=>Math.round(t*1000);
const compactPlan=z.object({
  // The model chooses the audible sync inside the file and its lead-in. The
  // host translates these coordinates into exact, frame-aligned edit ranges.
  edits:z.array(z.tuple([z.number().int(),z.number().int().nonnegative(),z.number().int().nonnegative(),z.number().int().min(10),z.number().min(-60).max(12),z.number().min(0).max(20000),z.boolean(),z.boolean(),z.string().min(1).max(200)])),
  ducks:z.array(z.tuple([z.number().int(),z.array(z.number().int()).min(1),z.number().min(0).max(1),z.number().int().min(0).max(2000),z.number().int().min(0).max(5000),z.number().int().min(0).max(5000)])),
  reason:z.string().max(1200)
});
const planPrompt=`${MODEL_SOUND_DESIGN_CONTRACT}
${TOOL_EXECUTION_CONTRACT}
上游已经完成画面与声道核验。当前只负责在已选源内裁剪、对齐与混音；没有原始音频，不因没有试听或因素材较长而忽略已确认的动作。统一混音。对照全片每个声部的文件名与实测数据，先判断主次、距离、每一击的相对表现和承接，避免各批单独归一化。保持运动、惯性、发力和受击清晰，控制末端滑行、衣甲和脚步，只禁用重复噪点和明显错配。不能禁用用户明确要求的声部。高通按音色保留重击低频，0为关闭。不另加混响、变调或变速。相同预警保持相同音色、源区间、短起音与释放。增益是加在原素材上的分贝，不是目标响度！结合90ms最大RMS、峰值、设计相对dB、选材微调和远近自行决定，主击短时RMS可参考-15dBFS，确保清晰过渡和各次接触有层次。距离与微调只算一次。需要避让时按接触点给出短窗，不要压掉整个运动和自然尾音。
时间一律整数毫秒。输入每行[编号,画面同步点T,预期结束,意图,角色,动作,距离,设计dB,选材微调dB,提示标识,必需,文件名,文件长度D,起音,首次强起音,能量尾端,90ms最大RMS,峰值,16格相对包络,采样窗口长度,可选参考剪辑[源起秒,时长秒,旧素材增益dB]]。如有参考，沿用适合该动作的声体与层级，参考剪辑时间单位仅此字段为秒，先换算毫秒，按当前画面重音独立确定起止。结合起音、首次强起音和包络选素材内部真正要对画的重音 S，保留合适前沿 L（0≤L≤min(T,S)），贴片从画面 T-L 和素材 S-L 开始。长度 N 含前沿和释放；N>L，N≤片长-T+L；非循环时 N≤D-S+L。保留自然尾音，不要带出下一独立动作。仅音乐或环境且文件确实适合循环才可循环。所有编号必须且只能处理一次。每项 edits 格式 [编号,S,L,N,增益dB(-60至12),高通Hz,是否启用boolean,是否循环boolean,简短依据]，ducks 格式 [前景编号,[避让编号],保留比例0到1,提前ms,保持ms,释放ms]。只返回 JSON {"edits":[],"ducks":[],"reason":"全片动态关系"}。`;

export async function requestModelMixPlan(run: SfxRun, signal?: AbortSignal, preservePlacementIds?: ReadonlySet<string>, ask=requestModelPlan): Promise<ModelMixPlan | undefined> {
  const preserved = preservePlacementIds || new Set<string>();
  const executable = run.placements.filter(p => !p.locked && !preserved.has(p.id));
  if (!isModelDriven(run.workflow?.requestedModel) || !executable.length) return undefined;
  const effort = (run.workflow?.reasoningEffort || 'high') as AiReasoningEffort;
  const model = run.workflow?.requestedModel || ASTRA_MODEL;
  const events=new Map(run.events.map(e=>[e.id,e])),assets=new Map(run.assets.map(a=>[a.id,a]));
  const reference=z.array(z.tuple([z.string(),z.string(),z.string(),z.number(),z.number(),z.number()])).safeParse(run.workflow?.options?.referenceEdits);
  const sources=executable.map((p,i)=>{
    const e=events.get(p.eventId),a=assets.get(p.assetId);
    if(!e||!a?.duration)throw new Error('缺少混音所需的事件或素材时长：'+p.id);
    const layer=e.layers?.find(l=>l.id===p.layerId),m=a.acoustics;
    const at=millis(e.start+(layer?.offset||0)),max=Math.floor(a.duration*1000+1e-6);
    const row=[i,at,millis(e.end),e.description,e.actor,e.direction?.kind||e.type,e.distance?.range,e.direction?.db,layer?.astraMix?.trimDb,e.direction?.motif,!!e.descriptionRequirementIds?.length,a.fileName,max,millis(a.onset||0),m?.attackTime==null?null:millis(m.attackTime),m?millis(m.energyEnd):null,m?.rms90Db??a.rmsDb,a.peakDb,m?.envelope.map(v=>Math.round(v*100)),m?millis(m.sampledDuration):null];
    const hint=reference.success&&reference.data.find(([event,layer,asset])=>event===p.eventId&&layer===p.layerId&&asset===p.assetId);
    if(hint)row.push(hint.slice(3) as number[]);
    return {p,e,at,max,row};
  });
  const track=(id:number)=>{if(!sources[id])throw new TimingAnswerError('编号不存在 '+id);return sources[id];};
  const full=sources.map(s=>s.row),batchSize=120;
  const placements:ModelMixPlan['placements']=[],ducks:ModelMixPlan['ducks']=[],reasons:string[]=[];
  const duration=millis(run.duration);
  const fixed=run.placements.filter(p=>p.locked||preserved.has(p.id)).map(p=>[millis(p.start),millis(p.duration),events.get(p.eventId)?.description,p.gainDb]);
  for(let offset=0;offset<sources.length;offset+=batchSize){
    const end=Math.min(offset+batchSize,sources.length);
    const prompt=planPrompt+creativeContext(run)+referenceDynamics(run)+'\n片长ms '+duration+'；锁定参考[起点,长度,意图,dB]：'+JSON.stringify(fixed)+'\n全片：'+JSON.stringify(full)+'\n仅为编号 '+offset+' 至 '+(end-1)+' 返回 edits 和由其触发的 ducks。';
    let feedback='';
    const accepted=new Map<number,ModelMixPlan['placements'][number]>();
    let savedWindows:ModelMixPlan['ducks']|undefined;
    for(let attempt=0;;attempt++){
      signal?.throwIfAborted();
      try{
        const result=compactPlan.parse(await ask(prompt+feedback, model,effort,signal||taskSignal(),'model-mix'));
        const byId=new Map<number,typeof result.edits>();
        for(const row of result.edits){
          const id=row[0];
          if(id<offset||id>=end)throw new TimingAnswerError('编号超出本批范围 '+id);
          byId.set(id,[...(byId.get(id)||[]),row]);
        }
        const issues:string[]=[];
        for(let id=offset;id<end;id++){
          if(accepted.has(id))continue;
          const rows=byId.get(id);
          if(rows?.length!==1){issues.push(id+' 缺失或重复');continue;}
          const [,sync,lead,n,gainDb,highPassHz,enabled,loop,reason]=rows[0];
          const {p,e,at,max}=track(id);
          if(lead>sync || lead>at || lead>=n || n>duration-at+lead || sync>=max || (!loop&&n>max-sync+lead)){
            issues.push(id+' 越界 T='+at+' D='+max+' S='+sync+' L='+lead+' N='+n+' 此 S,L 下 N 最大 '+Math.min(duration-at+lead,loop?Infinity:max-sync+lead));continue;
          }
          if(loop&&!['ambience','music'].includes(p.category)){issues.push(id+' 动作不能循环');continue;}
          if(!enabled&&e.descriptionRequirementIds?.length){issues.push(id+' 必须启用');continue;}
          accepted.set(id,{placementId:p.id,start:(at-lead)/1000,sourceOffset:(sync-lead)/1000,duration:n/1000,loop,enabled,gainDb,highPassHz,reason,...directedFades(e.direction?.kind,n/1000,lead/1000,!loop&&n<max-sync+lead)});
        }
        if(!savedWindows)savedWindows=result.ducks.map(([id,targets,floor,attack,hold,release])=>{
          if(id<offset||id>=end||targets.includes(id))throw new TimingAnswerError('避让编号无效 '+id);
          return {sourcePlacementId:track(id).p.id,syncSeconds:track(id).at/1000,targetPlacementIds:targets.map(n=>track(n).p.id),floor,attackSeconds:attack/1000,holdSeconds:hold/1000,releaseSeconds:release/1000,reason:'按全片模型指定的同步点短时让位'};
        });
        if(issues.length)throw new TimingAnswerError(issues.join('；'));
        for(let id=offset;id<end;id++)placements.push(accepted.get(id)!);
        ducks.push(...savedWindows);reasons.push(result.reason);break;
      }catch(error){
        const missing=sources.slice(offset,end).flatMap((_,i)=>accepted.has(offset+i)?[]:[offset+i]);
        feedback='\n本次为校正，不得修改已通过的决策。edits 仅返回编号 '+JSON.stringify(missing)+(savedWindows?'；原避让关系已保留，ducks 返回空数组。':'；ducks 重新提供本批完整避让关系。')+'核对：'+(error instanceof TimingAnswerError?error.message:'核对格式、布尔值、毫秒整数及编号');
        await prepareRecovery(error,attempt,'重新核对混音及源区间',text=>{run.progress=text;},signal);
      }
    }
  }
  const retained=run.modelMixPlan?.placements.filter(p=>preserved.has(p.placementId))||[];
  const earlier=run.modelMixPlan?.ducks.filter(d=>preserved.has(d.sourcePlacementId))||[];
  return {...executionPlan.parse({placements:[...retained,...placements],ducks:[...earlier,...ducks],reason:reasons.join('；').slice(0,4000)}),model,status:'complete'};
}

export const requestAstraMixPlan = requestModelMixPlan;

export function buildAstraExecutionPlan(run: SfxRun): ModelMixPlan {
  if (!run.modelMixPlan) throw new Error(`${run.workflow?.requestedModel || '所选模型'} 尚未返回混音方案`);
  return run.modelMixPlan;
}

export function applyAstraExecutionPlan(run: SfxRun, plan: ModelMixPlan, preservePlacementIds?: ReadonlySet<string>, options: { preserveSource?: boolean } = {}) {
  const preserved = preservePlacementIds || new Set<string>();
  if (!isModelDriven(run.workflow?.requestedModel) || plan.model !== run.workflow?.requestedModel) throw new Error('混音执行方案与当前选择的模型不一致');
  const events = new Map(run.events.map(event => [event.id, event]));
  const assets = new Map(run.assets.map(asset => [asset.id, asset]));
  const rows = new Map(plan.placements.map(item => [item.placementId, item]));
  for (const p of run.placements) {
    if (p.locked || events.get(p.eventId)?.locked || preserved.has(p.id)) continue;
    const item = rows.get(p.id);
    const asset = assets.get(p.assetId);
    if (!item || !asset) throw new Error(`${run.workflow?.requestedModel || '所选模型'} 混音方案缺少贴片或素材：${p.id}`);
    const loop = item.loop === true;
    const start = item.start, sourceOffset = item.sourceOffset, duration = item.duration;
    if (start === undefined || sourceOffset === undefined || duration === undefined) throw new Error(`${run.workflow?.requestedModel || '所选模型'} 混音方案缺少源区间：${p.id}`);
    if (start + duration > run.duration + 0.001) throw new Error(`${run.workflow?.requestedModel || '所选模型'} 贴片超出视频时长：${p.id}`);
    if (!loop && asset.duration !== undefined && sourceOffset + duration > asset.duration + 0.001) throw new Error(`${run.workflow?.requestedModel || '所选模型'} 源区间超出素材时长：${p.id}`);
    if (loop && !['ambience','music'].includes(p.category))throw new Error('动作贴片不能循环：'+p.id);
    const e=events.get(p.eventId);
    const lead=Math.max(0,(e?.start??start)+(e?.layers?.find(l=>l.id===p.layerId)?.offset||0)-start);
    Object.assign(p, {
      // The model owns semantic timing, source range, level and enable state.
      // Edge fades remain a fixed Spielkiste execution rule so every render has
      // the same click-free boundary treatment regardless of model output.
      ...(options.preserveSource ? {} : {
        start: round(start), sourceOffset: round(sourceOffset), duration: round(duration), loop,
        ...directedFades(e?.direction?.kind,duration,lead, !loop && asset.duration !== undefined && sourceOffset + duration < asset.duration - .001)
      }),
      enabled: item.enabled,
      gainDb: round(item.gainDb)
    });
  }
  return run;
}

export function modelDuckFilter(placementId: string, placementStart: number, placementDuration: number, plan: ModelMixPlan,active?:SfxRun['placements']) {
  const windows = plan.ducks.flatMap(duck => duck.targetPlacementIds.includes(placementId) ? [{
    start: duck.sourcePlacementId, sync:duck.syncSeconds,
    floor: duck.floor,
    attack: duck.attackSeconds,
    hold: duck.holdSeconds,
    release: duck.releaseSeconds
  }] : []);
  if (!windows.length) return '';
  const source = new Map(plan.placements.map(p => [p.placementId, p]));
  const ramps = windows.flatMap(item => {
    const sourcePlacement = source.get(item.start);
    const actual=active?.find(p=>p.id===item.start);
    if (!sourcePlacement || (active ? !actual?.enabled : !sourcePlacement.enabled)) return [];
    const full = item.sync===undefined ? (actual?.start??sourcePlacement.start) : item.sync+(actual&&sourcePlacement.start!==undefined?actual.start-sourcePlacement.start:0);
    if (full === undefined) return [];
    const start = Math.max(0, full - item.attack);
    const hold = Math.min(full + (item.sync===undefined?Math.max(0, actual?.duration??sourcePlacement.duration??0):0) + item.hold, placementStart + placementDuration + 10);
    const end = hold + item.release;
    if (start >= placementStart + placementDuration || end <= placementStart) return [];
    const [a, f, h, e] = [start, full, hold, end].map(v => round(v - placementStart));
    return [`if(lt(t,${a}),1,if(lt(t,${f}),1-(1-${item.floor})*(t-(${a}))/${Math.max(.001, f-a)},if(lte(t,${h}),${item.floor},if(lt(t,${e}),${item.floor}+(1-${item.floor})*(t-(${h}))/${Math.max(.001,e-h)},1))))`];
  });
  return ramps.length ? `volume='${ramps.reduce((a,b) => `min(${a},${b})`)}':eval=frame` : '';
}



