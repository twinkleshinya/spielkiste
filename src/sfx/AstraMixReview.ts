import {z} from 'zod';
import {requestPlan} from './AstraSelector.js';
import {palette} from './DirectedIntent.js';
import {independentMix} from './IndependentMix.js';
import {taskCheckpoint,taskSignal} from './TaskControl.js';
import {runFfmpeg} from './FfmpegBinaries.js';
import {round,type SfxRun,type SoundPlacement,type ModelMixPlan,ModelMixPlanSchema} from './models.js';
import {SFX_WORKFLOW} from './WorkflowPolicy.js';

// One 50ms envelope for the entire first pass, independent of the number of cues.
export async function mixEnvelope(file:string){
  const samples=SFX_WORKFLOW.output.sampleRate/20;
  const filter=`asetnsamples=n=${samples}:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-`;
  const {stdout}=await runFfmpeg(['-v','error','-i',file,'-vn','-af',filter,'-f','null','-']);
  const values=Array.from(stdout.matchAll(/Overall\.RMS_level=([^\s]+)/g),m=>Math.max(-100,Number(m[1])));
  if(!values.length)throw new Error('初混电平测量未返回数据');
  return values;
}
const limit=SFX_WORKFLOW.independent.mixReviewLimitDb;
const answer=z.object({moves:z.array(z.tuple([z.number().int(),z.number().finite().min(-limit).max(limit)])).max(64)});
const prompt=`你负责游戏音效的最终混音。按全片动作、相对强弱与实际初混电平，逐层给最终增益修正。没有原音，勿猜测音色。输入每行[编号,秒,时长,匿名角色,动作,材质,重要性,原设计相对最强点dB,已计入的距离dB,该层短时最大RMS,同期总线前半段与后半段最大RMS]。距离和选材微调已执行，勿重复扣减。总线包含本层，重叠时不能当作单层响度。以真正主击为锚，挥动、蓄力、预警、受击清楚但不掩盖命中。注意主击之后仍有独立动作，不能只剩重击。同一次命中按一个听觉重音处理，受击、材质和发力不争第二次重音。起身、翻滚、落地或 UI 只有在独立成为主体且明显被掩盖时才适度补偿。主击后让尾音自然收束，普通衣甲随动、重复拖擦和余响保持克制，留白无需补偿。无须调整就填0。仅返回JSON {"moves":[[编号,相对初混的有符号dB修正]]}，每个指定编号一次，限±${limit} dB。`;

type Meter=Map<string,{rms90Db:number;peakDb:number}>;
export async function reviewAstraMix(run:SfxRun,active:SoundPlacement[],meters:Meter,envelope:number[],ask=requestPlan){
  if(!independentMix(run)||run.audioOutputMode==='music')return;
  const actors=new Map<string|undefined,number>();
  const rows=active.flatMap(p=>{
    const e=run.events.find(e=>e.id===p.eventId),meter=meters.get(p.id);
    if(!p.enabled||p.locked||!e?.direction||e.locked||e.muted||!meter||p.scoreLevel?.assetId!==p.assetId)return [];
    if(!actors.has(e.actor))actors.set(e.actor,actors.size);
    const at=Math.floor(p.start*20),end=Math.ceil((p.start+p.duration)*20),mid=Math.floor((at+end)/2);
    const peak=(a:number,b:number)=>Math.round(Math.max(-100,...envelope.slice(a,Math.max(a+1,b))));
    return [{p,e,meter,data:[p.start,p.duration,actors.get(e.actor),e.direction.kind,palette(e),e.importance,e.direction.db,p.perspective?.distanceGainDb??0,round(meter.rms90Db+p.gainDb),[peak(at,mid),peak(mid,end)]]}];
  }).sort((a,b)=>a.p.start-b.p.start);
  if(!rows.length)return;
  const stats={reviewed:0,adjusted:0,pending:rows.length};
  const data=rows.map(({data},i)=>[i,...data]);
  for(let i=0;i<rows.length;i+=64){
    const end=Math.min(i+64,rows.length);
    run.progress=`Astra 根据初混电平复核全片动作强弱 ${i+1}–${end}/${rows.length}`;
    const input=`${prompt} 只处理编号${i}至${end-1}。${JSON.stringify(data.slice(Math.max(0,i-8),end+8))}`;
    try{
      const {moves}=answer.parse(await ask(input,run.workflow?.reasoningEffort||'high',taskSignal(),'astra-mix'));
      if(moves.length!==end-i||new Set(moves.map(([n])=>n)).size!==moves.length||moves.some(([n])=>n<i||n>=end))continue;
      for(const [n,db] of moves){
        const {p,e,meter}=rows[n];
        const cap=e.direction!.kind==='warning'?SFX_WORKFLOW.independent.warningBoostDb:12;
        const adjustment=['receive','land','recover'].includes(e.direction!.kind) && e.direction!.focus!=='lead' ? Math.min(2,db) : db;
        const gain=round(Math.max(-60,Math.min(p.gainDb+adjustment,Math.max(p.gainDb,Math.min(cap,-2-meter.peakDb+(p.perspective?.distanceGainDb??0))))));
        p.scoreLevel!.correctionDb=round(gain-p.gainDb);
        if(gain!==p.gainDb)stats.adjusted++;
        p.gainDb=gain;
        stats.pending--;stats.reviewed++;
      }
    }catch(error){
      await taskCheckpoint();
      if(error instanceof Error&&error.message.includes('网关未确认'))throw error;
      // A failed review leaves the original measured score intact for this group.
      break;
    }
  }
  if(stats.pending)run.warnings.push(`Astra 初混复核有 ${stats.pending} 层未完成，保留原编排电平，请试听。`);
  return stats;
}



/** Ask Astra for the complete mix plan. Local code only validates IDs and ranges. */
export async function planAstraMix(run:SfxRun, ask=requestPlan):Promise<ModelMixPlan> {
  const events=new Map(run.events.map(e=>[e.id,e]));
  const assets=new Map(run.assets.map(a=>[a.id,a]));
  const rows=run.placements.filter(p=>p.enabled&&!p.locked&&!events.get(p.eventId)?.locked).map(p=>{
    const e=events.get(p.eventId),a=assets.get(p.assetId);
    if(!e||!a)throw new Error('混音方案引用了不存在的事件或素材');
    return {placementId:p.id,eventId:p.eventId,start:p.start,duration:p.duration,sourceOffset:p.sourceOffset,assetId:p.assetId,assetName:a.fileName,category:p.category,role:p.role,actor:e.actor,type:e.type,description:e.description,phase:e.phase,importance:e.importance,distance:e.distance?.range,direction:e.direction?.kind,designDb:e.direction?.db??null,currentGainDb:p.gainDb,assetRmsDb:a.acoustics?.rms90Db??a.rmsDb??null,assetPeakDb:a.peakDb??null};
  });
  const prompt=`你是整片视频的最终声音混音导演。工具不替你判断主次、距离、响度、淡入淡出、高通或duck关系。先依据全片事件顺序、动作语义、距离、重要性和实际素材电平设计完整混音，再逐条返回最终执行方案。所有输入placementId必须在placements中出现且只出现一次，不得新增或删除贴片；enabled=false只用于明确没有听觉价值的贴片。关键攻击、命中、预警、蓄力、关键发声和主体动作要清楚；脚步、衣甲、碎屑、收势和细节只能在有画面意义时保留，不能盖住高权重声音。不要重新分析点位，不要修改时间和素材，不加混响，不变速，不变调。gainDb是最终增益，fadeIn/fadeOut为秒且不能超过该贴片duration，highPassHz为0表示不加高通。ducks中sourcePlacementId是主声，targetPlacementIds是要让位的贴片；仅填写真实需要让位的关系。只返回JSON：{"placements":[{"placementId":"...","enabled":true,"gainDb":-6,"fadeIn":0.005,"fadeOut":0.08,"highPassHz":35,"reason":"..."}],"ducks":[{"sourcePlacementId":"...","targetPlacementIds":["..."],"floor":0.5,"attackSeconds":0.08,"holdSeconds":0.12,"releaseSeconds":0.5,"reason":"..."}],"targetLufs":-20,"truePeakDb":-1.5,"reason":"..."}
完整贴片数据：${JSON.stringify(rows)}`;
  const raw=await ask(prompt,run.workflow?.reasoningEffort||'high',taskSignal(),'astra-mix');
  const parsed=ModelMixPlanSchema.parse(raw);
  const ids=new Set(rows.map(r=>r.placementId));
  if(parsed.placements.length!==ids.size||new Set(parsed.placements.map(p=>p.placementId)).size!==parsed.placements.length||parsed.placements.some(p=>!ids.has(p.placementId)))throw new Error('Astra 混音方案未覆盖全部可编辑贴片');
  const byId=new Map(parsed.placements.map(p=>[p.placementId,p]));
  for(const row of rows){const p=byId.get(row.placementId)!;if(p.fadeIn+p.fadeOut>row.duration+.001)throw new Error('Astra 淡入淡出超过贴片时长：'+row.placementId);}
  for(const duck of parsed.ducks){if(!ids.has(duck.sourcePlacementId)||duck.targetPlacementIds.some(id=>!ids.has(id)))throw new Error('Astra duck 引用了未知贴片');}
  return {...parsed,model:run.workflow?.requestedModel||'gpt-6.3-astra',status:'complete'};
}
