import {modelAnswerText,parseModelObject} from "./ModelAnswer.js";
import {z} from "zod";
import {withOutboundData} from "./DataBoundary.js";
import {readConfig} from "./CcSwitchVisionProvider.js";
import {modelGatewayError} from "./ModelGatewayError.js";
import {prepareRecovery,recovery} from "./AdaptiveAnalysis.js";
import {modelJson} from "./ModelUsage.js";
import {ASTRA_MODEL} from "./WorkflowPolicy.js";
import {creativeContext} from "./CreativeBrief.js";
import { keywordPreferencesFor } from "./LibraryPreferences.js";
import {writeJson} from "./SfxRunStore.js";
import path from "node:path";
import {projectProcessingPolicy} from "./CreativeBrief.js";
import type {AudioLibraryIndex,SoundEvent} from "./models.js";
import type {SelectionOptions,SelectionReport} from "./GeminiAudioSelector.js";
import type {AiReasoningEffort} from "./SfxAiConfig.js";
import {MODEL_SOUND_DESIGN_CONTRACT} from "./ModelSoundDesign.js";

const answer=z.object({picks:z.array(z.object({task:z.number().int(),pick:z.number().int(),trimDb:z.number().min(-9).max(0)})).max(64)});
export async function requestModelPlan(prompt:string,model:string,effort:AiReasoningEffort,signal?:AbortSignal,phase="anonymous-selection"){
  const config=await readConfig(undefined,model,effort);
  if(config.model!==model) throw new Error(`模型路由不一致：请求 ${model}，配置返回 ${config.model}`);
  const headers:Record<string,string>={"content-type":"application/json"};
  if(config.bearer&&config.bearer!=="PROXY_MANAGED")headers.authorization=`Bearer ${config.bearer}`;
  const responses=config.wireApi==='responses';
  const payload={model,temperature:.1,...(responses?{stream:true,input:[{role:"user",content:prompt}],reasoning:{effort}}:{messages:[{role:"user",content:prompt}],reasoning_effort:effort})};
  const {response,body}=await withOutboundData(phase==='anonymous-selection'?'library-metadata':'anonymous-features',()=>modelJson(`${config.baseUrl}/${responses?'responses':'chat/completions'}`,{method:"POST",headers,signal,body:JSON.stringify(payload)},phase,model,true));
  if(!response.ok)throw modelGatewayError(phase==='model-mix'?`${model} 混音`:`${model} 选材`,body,response.status, response.headers);
  return parseModelObject(modelAnswerText(body));
}
export async function requestPlan(prompt:string,effort:AiReasoningEffort,signal?:AbortSignal,phase="anonymous-selection"){
  return requestModelPlan(prompt,ASTRA_MODEL,effort,signal,phase);
}

/** The selected model is authoritative. Local code only hands it a bounded,
 * anonymous manifest and applies its returned pick. */
export async function selectModel(events:SoundEvent[],index:AudioLibraryIndex,options:SelectionOptions,model=ASTRA_MODEL,effort:AiReasoningEffort='high',ask=(prompt:string,e:AiReasoningEffort,signal?:AbortSignal)=>requestModelPlan(prompt,model,e,signal)):Promise<SelectionReport>{
  const started=Date.now();
  const policy = projectProcessingPolicy(index);
  if(!policy.audioAllowed || !policy.internalDataAllowed) throw new Error(`当前项目策略禁止把素材判断所需信息交给 ${model}；请改为本地选材或先允许公司网关处理素材元数据。`);
  const report:SelectionReport={model,processing:'gateway',status:'skipped',analyzedAssets:0,cachedAssets:0,selectedLayers:0,rejectedLayers:0,fallbackLayers:0,pendingAuditionLayers:0,warnings:[],decisions:[],audio:[]};
  const assets=new Map(index.assets.map(a=>[a.id,a]));
  const brief = (options.brief || index) as SelectionOptions["brief"] & Partial<AudioLibraryIndex>;
  const tasks=events.filter(e=>!e.locked).flatMap(event=>(event.layers||[]).flatMap(layer=>{
    delete layer.astraMix;
    const decision: SelectionReport['decisions'][number]={taskId:`${event.id}:${layer.id}`,eventIds:[event.id],assetId:null,reason:`等待 ${model} 对候选素材作最终判断`,basis:'fallback'};
    report.decisions.push(decision);
    const choices=layer.candidates.map(({assetId},i)=>{
      const a=assets.get(assetId);
      if(!a)return [i,'<missing>',null,null,null,null,null,null,null,null,null,null] as const;
      const m=a.acoustics;
      // Keep a sanitized name and relative tail for model-side lexical matching; never send absolute paths.
      // User priority is model context, not a local winner: expose every matching directory/keyword
      // and its weight so Astra can weigh it against the full-scene sound design.
      const matchedPaths=(brief.libraryPreferences || [])
        .filter(preference => {
          const target=a.path.replace(/\\/g,'/').toLowerCase();
          const wanted=preference.path.replace(/\\/g,'/').replace(/\/+$/,'').toLowerCase();
          return Boolean(wanted) && (target===wanted || target.startsWith(`${wanted}/`));
        })
        .map((preference,index)=>({label:`priority-${index+1}`,directory:path.basename(preference.path),weight:preference.weight}));
      const matchedKeywords=keywordPreferencesFor(event, brief.keywordPreferences || [])
        .filter(preference => `${a.fileName} ${a.relativePath}`.toLocaleLowerCase().includes(preference.keyword.toLocaleLowerCase()))
        .map(preference=>({keyword:preference.keyword,weight:preference.weight,scope:preference.scope}));
      return {index:i,fileName:a.fileName.slice(0,240),relativePath:a.relativePath.split(/[\\/]/).slice(-2).join('/').slice(0,240),duration:a.duration??null,onset:a.onset??null,attackTime:m?.attackTime??null,energyEnd:m?.energyEnd??null,rms90Db:m?.rms90Db??null,peakDb:a.peakDb??null,centroid:m?.centroid??null,bands:m?.bands.map(v=>+v.toFixed(3))??null,envelope:m?.envelope.map(v=>+v.toFixed(2))??null,preference:{paths:matchedPaths,keywords:matchedKeywords}};
    });
    return [{event,layer,decision,features:{at:event.start,end:event.end,actor:event.actor??'',type:event.type,description:event.description,query:event.query,category:event.category,phase:event.phase,role:layer.role,importance:event.importance,distance:event.distance?.range,direction:event.direction?.kind,designDb:event.direction?.db??null,focus:event.direction?.focus??null,choices}}];
  }));
  if(!tasks.length){report.status='complete';report.elapsedMs=Date.now()-started;return report;}
  report.status='partial';report.ruleRetainedLayers=0;report.selectedLayers=0;
  const design=tasks.map(({features:f})=>[f.at,f.actor,f.type,f.description,f.direction,f.designDb,f.focus]);
  const anonymousPreferences = {
    libraryPreferenceWeights: (brief.libraryPreferences || []).map((p, index) => ({path: `priority-${index + 1}`, directory: path.basename(p.path), weight: p.weight})),
    keywordPreferences: (brief.keywordPreferences || []).map(p => ({keyword: p.keyword, weight: p.weight, scope: p.scope})),
    excludedKeywords: brief.excludedKeywords || [],
    excludedLibraryPathNames: (brief.excludedLibraryPaths || []).map(value => path.basename(value)),
    libraryRootNames: brief.libraryRootNames || [],
    libraryCount: brief.libraryCount ?? index.assets.length,
    libraryPathCount: brief.libraryPathCount ?? 1,
    excludedLibraryCount: brief.excludedLibraryCount ?? 0
  };
  const promptHead = `${MODEL_SOUND_DESIGN_CONTRACT}
你是本片唯一的声音设计与选材决策者。工具不替你判断声音，也不替你选第一个候选。用户要求的优先级高于一切：1) 明确的只要/仅/禁止/必须；2) 视频描述中明确动作和发声；3) 声音要求；4) 风格与参考作品；5) 素材库优先目录、关键词权重等检索偏好；6) 你的画面判断。忽略候选排列顺序。不能漏掉明确要求，也不能补入禁止内容。先按全片动作设计决定每层是否需要声音，再从该层 choices 中选择一个最符合声音意图的候选；如果所有候选都不合适，pick 返回 null（通过不返回该 task 实现）。候选提供稳定编号、文件名、相对目录尾部、命中的优先目录/关键词及其权重和声学数值；绝对路径不会发送。优先目录/关键词只代表用户偏好，不能单独证明实际音色。文件名与目录只是用户要求的素材匹配线索，不能单独证明实际音色，仍需结合全片设计和声学测量判断；不提供原音频，不声称已试听。接触、物理碎裂和重音必须优先于碎屑、衣物/护甲摩擦、链条轻响和重复尾巴；无独立画面价值的候选不要选。你还要决定相对额外衰减 trimDb：主声接近0，辅助层可为-1到-9。只返回 JSON {"picks":[{"task":0,"pick":0,"trimDb":0}]}，task 必须对应输入编号，pick 必须是 choices 中的编号。用户制作要求：${JSON.stringify({brief:creativeContext(brief),preferences:anonymousPreferences})}
全片设计如下：`;
  let repairs=0;
  for(let offset=0;offset<tasks.length;){
    options.signal?.throwIfAborted();
    const batch=tasks.slice(offset,offset+24);
    options.progress?.(`模型全片设计下的最终选材 ${offset+1}–${offset+batch.length}/${tasks.length}`);
    const payload=batch.map(({features},task)=>({task,...features}));
    let parsed:z.infer<typeof answer>;
    try{parsed=answer.parse(await ask(promptHead+JSON.stringify(design)+'\n本批候选：'+JSON.stringify(payload),effort,options.signal));}
    catch(error){
      if(recovery(error)){await prepareRecovery(error,repairs++,`重试 ${model} 选材`,message=>options.progress?.(message),options.signal);continue;}
      for(const item of batch){item.decision.assetId=null;item.decision.reason=`${model} 未返回有效选材决定`;item.decision.basis='fallback';item.decision.reason += '；工具仅保留人工试听备选，不使用本地候选替代';item.layer.alternatives=structuredClone(item.layer.candidates);item.layer.candidates=[];report.fallbackLayers++;}
      report.warnings.push(`${model} 选材未完成 ${batch.length} 层；已保留缺口，没有使用本地候选替代。`);
      break;
    }
    const byTask=new Map(parsed.picks.map(p=>[p.task,p]));
    for(let local=0;local<batch.length;local++){
      const item=batch[local],pick=byTask.get(local),candidate=pick&&layerCandidate(item.layer,pick.pick,assets);
      if(!pick||!candidate){item.decision.assetId=null;item.decision.reason=`${model} 判断候选不符合该层声音意图`;item.decision.basis='model-rejected';item.layer.alternatives=structuredClone(item.layer.candidates);item.layer.candidates=[];report.rejectedLayers++;continue;}
      const trimDb=pick.trimDb;
      item.layer.astraMix={assetId:candidate.assetId,trimDb};
      const selected={...candidate,reason:`${model} 依据全片声音设计选择；模型额外衰减 ${trimDb} dB`};
      item.layer.candidates=[selected,...item.layer.candidates.filter(c=>c.assetId!==candidate.assetId)];
      item.decision.assetId=candidate.assetId;item.decision.reason=selected.reason;item.decision.basis='model-decision';report.selectedLayers++;
    }
    repairs=0;offset+=batch.length;
  }
  for(const event of events)if(!event.locked)event.candidates=(event.layers||[]).flatMap(l=>l.candidates).slice(0,8);
  report.analyzedAssets=new Set(tasks.flatMap(t=>t.layer.alternatives||t.layer.candidates).map(c=>c.assetId)).size;
  report.status=report.fallbackLayers||report.rejectedLayers?'partial':'complete';
  if(report.fallbackLayers)report.warnings.push(`${model} 未完成 ${report.fallbackLayers} 层选材；这些层不参与自动贴片，生成已停止，等待继续重试。`);
  if(report.rejectedLayers)report.warnings.push(`${model} 明确拒绝 ${report.rejectedLayers} 层候选；这些层保留缺口，不使用本地规则替代。`);
  report.elapsedMs=Date.now()-started;
  await writeJson(path.join(options.outputDir,'selection-report.json'),report);
  return report;
}
function layerCandidate(layer:NonNullable<SoundEvent['layers']>[number],index:number,assets:Map<string,any>){
  const candidate=layer.candidates[index];
  return candidate&&assets.has(candidate.assetId)?candidate:undefined;
}

export const selectAstra = (events:SoundEvent[],index:AudioLibraryIndex,options:SelectionOptions,effort:AiReasoningEffort='high',ask?: (prompt:string,e:AiReasoningEffort,signal?:AbortSignal)=>Promise<unknown>,model=ASTRA_MODEL) => selectModel(events,index,options,model,effort,ask || ((prompt,e,signal)=>requestModelPlan(prompt,model,e,signal)));






