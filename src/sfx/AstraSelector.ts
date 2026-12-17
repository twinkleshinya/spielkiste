import {palette,nameLabels} from './DirectedIntent.js';
import {modelAnswerText,parseModelObject} from "./ModelAnswer.js";
import path from 'node:path';
import {z} from 'zod';
import {withOutboundData} from './DataBoundary.js';
import {readConfig} from './CcSwitchVisionProvider.js';
import {modelGatewayError} from './ModelGatewayError.js';
import {prepareRecovery,recovery} from './AdaptiveAnalysis.js';
import {modelJson} from './ModelUsage.js';
import {ASTRA_MODEL} from './WorkflowPolicy.js';
import {selectLocalAudio} from './LocalAudioSelector.js';
import {writeJson} from './SfxRunStore.js';
import {projectProcessingPolicy} from './CreativeBrief.js';
import type {AudioLibraryIndex,SoundEvent} from './models.js';
import type {SelectionOptions} from './GeminiAudioSelector.js';
import type {AiReasoningEffort} from './SfxAiConfig.js';

const answer=z.object({picks:z.array(z.object({task:z.number().int(),pick:z.number().int(),trimDb:z.number().min(-9).max(0)})).max(24)});
export async function requestPlan(prompt:string,effort:AiReasoningEffort,signal?:AbortSignal,phase="anonymous-selection"){
  const config=await readConfig(undefined,ASTRA_MODEL,effort);
  const headers:Record<string,string>={'content-type':'application/json'};
  if(config.bearer && config.bearer!=='PROXY_MANAGED') headers.authorization=`Bearer ${config.bearer}`;
  const responses=config.wireApi==='responses';
  const payload={model:ASTRA_MODEL,temperature:.1,...(responses?{stream:true,input:[{role:'user',content:prompt}],reasoning:{effort}}:{messages:[{role:'user',content:prompt}],reasoning_effort:effort})};
  const {response,body}=await withOutboundData('anonymous-features',()=>modelJson(`${config.baseUrl}/${responses?'responses':'chat/completions'}`,{method:'POST',headers,signal,body:JSON.stringify(payload)},phase,ASTRA_MODEL,true));
  if(!response.ok)throw modelGatewayError(phase==="astra-mix"?"Astra 混音":"Astra 选材",body,response.status,response.headers);
  return parseModelObject(modelAnswerText(body));
}

/** Only send a closed set of sound roles, timings and numerical measurements. */
export async function selectAstra(events:SoundEvent[],index:AudioLibraryIndex,options:SelectionOptions,effort:AiReasoningEffort='high',ask=requestPlan){
  const start=Date.now();
  const report=await selectLocalAudio(events,index,options);
  if(projectProcessingPolicy(index).privateProject) return report;
  const assets=new Map(index.assets.map(a=>[a.id,a]));
  const motifs=new Map<string,number>(),numbers=new Map<string,number>();
  const code=(map:Map<string,number>,key:string)=>{if(!map.has(key))map.set(key,map.size);return map.get(key)!;};
  const compact=(v?:number)=>v==null?null:Math.round(v*1000)/1000;
  const spectrum=(v:number[])=>[v.slice(0,2),v.slice(2,5),v.slice(5,8),v.slice(8)].map(b=>Math.round(100*b.reduce((a,c)=>a+c,0)));
  const pulse=(v:number[])=>v.flatMap((a,i)=>i%2?[]:[Math.round(100*Math.max(a,v[i+1]??0))]);
  const tasks=events.filter(e=>!e.locked).flatMap(event=>(event.layers||[]).flatMap(layer=>{
    delete layer.astraMix;
    const decision=report.decisions.find(d=>d.taskId===`${event.id}:${layer.id}`);
    if(!decision?.assetId||event.category==='music')return [];
    const intent=['charge','warning','telegraph','roar','dodge','block','parry','slam','swing','attack','hit','breath','footstep','cast','release','ui'].filter(term=>event.type.toLowerCase().includes(term));
    const choices=layer.candidates.map(({assetId},i)=>{
      const a=assets.get(assetId)!, m=a.acoustics;
      const window=options.measurements?.get(JSON.stringify([event.id,layer.id,assetId]));
      return [i,nameLabels(a.fileName),compact(a.duration),compact(a.onset),compact(m?.attackTime),compact(m?.energyEnd),compact(m?.rms90Db),a.peakDb,m?.centroid,m&&spectrum(m.bands),m&&pulse(m.envelope),!!a.pitchSweep,code(numbers,m?.fingerprint||a.id),...(window?[window.sync,compact(window.stereoDelta),compact(window.peak)]:[])];
    });
    return [{event,layer,decision,features:{intent,...(event.direction?{kind:event.direction.kind,focus:event.direction.focus,material:palette(event),db:event.direction.db,
      motif:event.direction.kind==='warning'?code(motifs,`${event.actor}:${event.direction.motif||'warning'}`):undefined}:{}),role:layer.role,at:event.start,end:event.end,priority:event.importance,distance:event.distance?.range,choices}}];
  }));
  if(!tasks.length)return report;
  report.warnings=[];report.model=ASTRA_MODEL;report.processing='gateway';
  report.ruleRetainedLayers=report.selectedLayers-tasks.length;
  report.selectedLayers=0;
  const motifsUsed=new Map<string,string>();
  const recent=new Map<string,number>();
  const overview=tasks.map(({features:f})=>[f.at,f.kind||f.role,f.material,f.db,f.motif]);
  for(let i=0,limit=24,attempt=0;i<tasks.length;){
    options.signal?.throwIfAborted();
    const batch=tasks.slice(i,i+limit);
    options.progress?.(`Astra 根据名称标签、声学特征和全片设计选材 ${i+1}–${i+batch.length}/${tasks.length}`);
    const prompt=`为游戏视频选择关键声音，按动作弧线安排动态。每项候选已按本机语义匹配排序，数组依次是编号、从文件名提取的通用声音标签、时长秒、起音秒、强起秒、有效末尾秒、90ms RMS、峰值、频谱重心、低/中低/中/高频占比、包络、是否滑音、同录音匿名序号，若有最后三项则为实测重音毫秒、左右声道差异、剪辑峰值。先按候选标签和动作材质、阶段、轻重配套，再比较声学表现。同一连段的轻重受击选同系列不同力度；预警优先单一、短亮且不滑音，重复提示必须保持同一录音。同一动作只需一个清楚的起音，单次接触避开有多次分离强峰的连击或碎响录音。持续拖擦或摩擦优先有效时长能覆盖该段、能量连贯的录音，勿用连续短撞击拼接。focus=lead 的标志性材质保留清晰变化，support/detail 不另造重音，优先在下一次主动作前让出尾部空间。按全片独立声音设计方案选材。kind为声音层用途，material为意图，db为已安排的相对最强声的响度，勿重复扣减。相同motif统一提示音，同角色仅方向不同的同类提示音优先用同一录音；对比前后力度与频段，攻击主体和受击互补，落地与收势克制。连续命中、不同材质与强弱尽量选不同录音，终击最有重量。按特征判断，未提供原音。优先清晰主击、格挡、闪避和反击，持续蓄力连贯，细节退后。距离另由本机处理。每个task选其choices中的一个编号pick。trimDb为相对本地目标的额外衰减，主击0，次要0到-9。只返回JSON {"picks":[{"task":0,"pick":0,"trimDb":0}]}。\n`+(tasks.length>batch.length?'全片设计[秒,用途,材质,强弱,提示组]'+JSON.stringify(overview)+'\n':'')+JSON.stringify(batch.map(({features},task)=>({task,...features})));
    let result;
    try{result=answer.safeParse(await ask(prompt,effort,options.signal));}
    catch(error){
      if(attempt>=2&&options.measurements)throw error;
      if(attempt>=2&&recovery(error)){
        options.signal?.throwIfAborted();
        for(const {decision} of tasks.slice(i)){decision.basis='fallback';report.fallbackLayers++;}
        report.warnings.push(`Astra 选材请求暂时未完成，后 ${tasks.length-i} 层沿用本地筛选，需试听。`);
        break;
      }
      limit=Math.max(1,Math.ceil(batch.length/2));
      await prepareRecovery(error,attempt++,`按每组 ${limit} 项继续 Astra 选材`,message=>options.progress?.(message),options.signal);
      continue;
    }
    i+=batch.length;attempt=0;
    options.signal?.throwIfAborted();
    const picks=result.success?result.data.picks:[];
    batch.forEach(({event,layer,decision,features},task)=>{
      const matches=picks.filter(p=>p.task===task);
      const pick=matches[0];
      let candidate=matches.length===1?layer.candidates[pick.pick]:undefined;
      if(!candidate){report.fallbackLayers++;decision.basis='fallback';return;}
      let note='';
      const direction=event.direction;
      if(direction){
        const key=(id:string)=>assets.get(id)?.acoustics?.fingerprint||id;
        if(features.motif!==undefined){
          const prior=motifsUsed.get(String(features.motif));
          const same=layer.candidates.find(c=>c.assetId===prior);
          if(same&&candidate!==same){candidate=same;note='本地沿用同组预警音色。';}
          motifsUsed.set(String(features.motif),candidate.assetId);
        }else if(!options.measurements&&['strike','receive','land'].includes(direction.kind)){
          const used=(id:string)=>event.start-(recent.get(key(id))??-Infinity)<6;
          const best=layer.candidates[0].score;
          const alternative=layer.candidates.find(c=>!used(c.assetId)&&c.score>=best*.78);
          if(used(candidate.assetId)&&alternative){candidate=alternative;note='本地改用同级候选，避免连续重复。';}
          recent.set(key(candidate.assetId),event.start);
        }
      }
      layer.astraMix={assetId:candidate.assetId,trimDb:pick.trimDb};
      const reason=`Astra 按名称标签与匿名声学特征选材，额外增益 ${pick.trimDb} dB。${note}${candidate.reason}`;
      layer.candidates=[{...candidate,reason},...layer.candidates.filter(c=>c.assetId!==candidate!.assetId)];
      Object.assign(decision,{assetId:candidate.assetId,reason,basis:'anonymous-features'});
      report.selectedLayers++;
    });
  }
  for(const event of events)if(!event.locked&&event.layers?.length)event.candidates=event.layers.flatMap(l=>l.candidates).slice(0,8);
  report.status=report.fallbackLayers||report.rejectedLayers?'partial':'complete';
  if(report.fallbackLayers)report.warnings.push(`有 ${report.fallbackLayers} 层未获得有效的 Astra 选材结果，已保留本地候选供试听。`);
  report.elapsedMs=Date.now()-start;
  await writeJson(path.join(options.outputDir,'selection-report.json'),report);
  return report;
}
