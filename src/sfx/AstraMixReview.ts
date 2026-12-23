import {referenceDynamics} from './ReferenceDynamics.js';
import {creativeContext} from './CreativeBrief.js';
import {z} from 'zod';
import {requestPlan} from './AstraSelector.js';
import {palette} from './DirectedIntent.js';
import {independentMix} from './IndependentMix.js';
import {prepareRecovery,TimingAnswerError} from './AdaptiveAnalysis.js';
import {taskCheckpoint,taskSignal} from './TaskControl.js';
import {runFfmpeg} from './FfmpegBinaries.js';
import {round,type SfxRun,type SoundPlacement,type ModelMixPlan} from './models.js';
import {SFX_WORKFLOW} from './WorkflowPolicy.js';

// One 50ms envelope for the entire first pass, independent of the number of cues.
export async function mixEnvelope(file:string){
  const samples=SFX_WORKFLOW.output.sampleRate/20;
  const filter=`asetnsamples=n=${samples}:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-`;
  const {stdout}=await runFfmpeg(['-v','error','-i',file,'-vn','-af',filter,'-f','null','-']);
  const values=Array.from(stdout.matchAll(/Overall\.RMS_level=([^\s]+)/g),m=>/^-inf(?:inity)?$/i.test(m[1])?-100:Math.max(-100,Number(m[1])));
  if(!values.length||!values.every(Number.isFinite))throw new Error('初混电平测量未返回数据');
  return values;
}
const limit=SFX_WORKFLOW.independent.mixReviewLimitDb;
const batchSize=120;
const answer=z.object({moves:z.array(z.tuple([z.number().int(),z.number().finite().min(-limit).max(limit)])).max(batchSize)});
const prompt=`你负责游戏音效的最终混音。按全片动作、相对强弱与实际初混电平，逐层给最终增益修正。没有原音，勿猜测音色。输入每行[编号,秒,时长,匿名角色,动作,材质,重要性,原设计相对最强点dB,已计入的距离dB,该层短时最大RMS,同期总线前半段与后半段最大RMS]。距离和选材微调已执行，勿重复扣减。总线包含本层，重叠时不能当作单层响度。以真正主击为锚，挥动、蓄力、预警、受击清楚但不掩盖命中。注意主击之后仍有独立动作，不能只剩重击。同一次命中按一个听觉重音处理，受击、材质和发力不争第二次重音。起身、翻滚、落地或 UI 只有在独立成为主体且明显被掩盖时才适度补偿。主击后让尾音自然收束，普通衣甲随动、重复拖擦和余响保持克制，留白无需补偿。无须调整就填0。仅返回JSON {"moves":[[编号,相对初混的有符号dB修正]]}，每个指定编号一次，限±${limit} dB。`;

type Meter=Map<string,{rms90Db:number;peakDb:number}>;
export async function reviewAstraMix(run:SfxRun,active:SoundPlacement[],meters:Meter,envelope:number[],ask=requestPlan){
  if(!independentMix(run)||run.audioOutputMode==='music')return;
  const modelMix=run.modelMixPlan;
  const actors=new Map<string|undefined,number>();
  const rows=active.flatMap(p=>{
    const e=run.events.find(e=>e.id===p.eventId),meter=meters.get(p.id);
    if(!p.enabled||p.locked||!e?.direction||e.locked||e.muted||!meter||(!modelMix&&p.scoreLevel?.assetId!==p.assetId))return [];
    if(!actors.has(e.actor))actors.set(e.actor,actors.size);
    const at=Math.floor(p.start*20),end=Math.ceil((p.start+p.duration)*20),mid=Math.floor((at+end)/2);
    const peak=(a:number,b:number)=>Math.round(Math.max(-100,...envelope.slice(a,Math.max(a+1,b))));
    return [{p,e,meter,data:[p.start,p.duration,actors.get(e.actor),e.direction.kind,palette(e),e.importance,e.direction.db,p.perspective?.distanceGainDb??0,round(meter.rms90Db+p.gainDb),[peak(at,mid),peak(mid,end)],...(modelMix?[e.description,e.distance?.range,e.direction?.motif,p.gainDb]:[])]}];
  }).sort((a,b)=>a.p.start-b.p.start);
  if(!rows.length)return;
  const stats={reviewed:0,adjusted:0,pending:rows.length};
  const data=rows.map(({data},i)=>[i,...data]);
  for(let i=0;i<rows.length;i+=batchSize){
    const end=Math.min(i+batchSize,rows.length);
    run.progress=`${run.workflow?.requestedModel || "所选模型"} 根据初混电平复核全片动作强弱 ${i+1}–${end}/${rows.length}`;
    const detail=modelMix?'末尾附意图、景别、预警标识及当前增益。素材已按裁剪、高通、避让和淡化实测，保留运动承接，平衡相邻接触强弱。'+creativeContext(run):'';
    const input=prompt+detail+referenceDynamics(run)+'只处理编号'+i+'至'+(end-1)+'。'+JSON.stringify(modelMix?data:data.slice(Math.max(0,i-8),end+8));
    try{
      let moves:z.infer<typeof answer>['moves']=[];
      for(let attempt=0;;attempt++)try{
        const reply=await ask(input+(attempt?'\n校正：按编号逐个返回，包含无需调整的0值，不可重复或遗漏。':''),run.workflow?.reasoningEffort||'high',taskSignal(),'astra-mix');
        moves=answer.parse(reply).moves;
        if(moves.length!==end-i||new Set(moves.map(([n])=>n)).size!==moves.length||moves.some(([n])=>n<i||n>=end)){
          if(!modelMix){moves=[];break;}
          throw new TimingAnswerError('初混复核编号缺失、重复或越界');
        }
        break;
      }catch(error){
        if(!modelMix)throw error;
        await prepareRecovery(error,attempt,'重试初混复核',text=>{run.progress=text;},taskSignal());
      }
      for(const [n,db] of moves){
        const {p,e,meter}=rows[n];
        const item=modelMix?.placements.find(item=>item.placementId===p.id);
        if(item){
          const gain=round(Math.max(-60,Math.min(12,p.gainDb+db)));
          if(gain!==p.gainDb)stats.adjusted++;
          p.scoreLevel={assetId:p.assetId,correctionDb:round(gain-p.gainDb)};
          p.gainDb=item.gainDb=gain;
          stats.pending--;stats.reviewed++;
          continue;
        }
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
      if(modelMix||error instanceof Error&&error.message.includes('网关未确认'))throw error;
      // A failed review leaves the original measured score intact for this group.
      break;
    }
  }
  if(modelMix&&stats.pending)throw new Error('模型未完成初混复核，尚有 '+stats.pending+' 层未确认');
  if(stats.pending)run.warnings.push(`${run.workflow?.requestedModel || "所选模型"} 初混复核有 ${stats.pending} 层未完成，保留原编排电平，请试听。`);
  return stats;
}



