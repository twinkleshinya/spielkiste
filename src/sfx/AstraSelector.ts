import {promises as fs} from 'node:fs';
import {createHash} from 'node:crypto';
import {modelAnswerText,parseModelObject,ModelAnswerError} from "./ModelAnswer.js";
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

const answer=z.object({picks:z.array(z.object({task:z.number().int(),pick:z.number().int().nonnegative().nullable(),trimDb:z.number().min(-9).max(0).default(0),retryQuery:z.string().trim().max(160).optional(),reason:z.string().max(160).optional()})).max(64)});
export async function requestModelPlan(prompt:string,model:string,effort:AiReasoningEffort,signal?:AbortSignal,phase="anonymous-selection"){
  const config=await readConfig(undefined,model,effort);
  if(config.model!==model) throw new Error(`模型路由不一致：请求 ${model}，配置返回 ${config.model}`);
  const headers:Record<string,string>={"content-type":"application/json"};
  if(config.bearer&&config.bearer!=="PROXY_MANAGED")headers.authorization=`Bearer ${config.bearer}`;
  const responses=config.wireApi==='responses';
  const payload={model,temperature:.1,...(responses?{stream:true,input:[{role:"user",content:prompt}],reasoning:{effort}}:{...(model===ASTRA_MODEL && process.env.SFX_ASTRA_STREAM!=="0"?{stream:true}:{}),messages:[{role:"user",content:prompt}],reasoning_effort:effort})};
  const {response,body}=await withOutboundData((phase==='anonymous-selection'||phase==='model-mix')?'library-metadata':'anonymous-features',()=>modelJson(`${config.baseUrl}/${responses?'responses':'chat/completions'}`,{method:"POST",headers,signal,body:JSON.stringify(payload)},phase,model,true));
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
  const motifs=new Map<string,number>();
  const motifFor=(event:SoundEvent)=>{
    if(!event.direction?.motif)return undefined;
    if(!motifs.has(event.direction.motif))motifs.set(event.direction.motif,motifs.size+1);
    return 'motif-'+motifs.get(event.direction.motif);
  };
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
      const matchedPaths=(brief.libraryPreferences || []).flatMap((p,n)=>{
        const file=a.path.replaceAll('\\','/').toLowerCase();
        const root=p.path.replaceAll('\\','/').toLowerCase().replace(/\/+$/,'');
        return file.startsWith(root+'/')?['priority-'+(n+1)]:[];
      });
      const keywords=keywordPreferencesFor(event,brief.keywordPreferences).filter(k=>a.relativePath.toLowerCase().includes(k.keyword.toLowerCase())).map(k=>k.keyword);
      return [i,a.relativePath.split(/[\\/]/).slice(-2).join('/').slice(-240),a.duration===undefined?null:Math.floor(a.duration*1000),m?.attackTime===undefined?null:Math.round(m.attackTime*1000),m?.energyEnd===undefined?null:Math.round(m.energyEnd*1000),m?.rms90Db===undefined?null:Math.round(m.rms90Db),a.peakDb===undefined?null:Math.round(a.peakDb),m?.centroid??null,...matchedPaths,...keywords];
    });
    return [{event,layer,decision,features:{at:event.start,end:event.end,actor:event.actor??'',type:event.type,description:event.description,visualProof:event.evidence,query:layer.query,motif:motifFor(event),required:event.descriptionRequirementIds||[],category:event.category,phase:event.phase,role:layer.role,importance:event.importance,distance:event.distance?.range,direction:event.direction?.kind,designDb:event.direction?.db??null,focus:event.direction?.focus??null,choices}}];
  }));
  if(!tasks.length){report.status='complete';report.elapsedMs=Date.now()-started;return report;}
  report.status='partial';report.ruleRetainedLayers=0;report.selectedLayers=0;
  const design=options.fullScore?.map(e=>[e.start,e.actor,e.description,e.direction?.kind,e.direction?.db,motifFor(e),e.layers?.map(l=>l.astraMix&&assets.get(l.astraMix.assetId)?.fileName)]) ?? tasks.map(({features:f})=>[f.at,f.actor,f.type,f.description,f.direction,f.designDb,f.focus]);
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
  const technicalProof=options.strictStereoVerified&&tasks.every(t=>t.layer.candidates.every(c=>{
    const a=assets.get(c.assetId);return a?.channels===2&&a.sampleRate===48000&&a.acoustics&&a.usable;
  }))?'技术核验已完成：本批所有候选均经本机逐文件解码实测，为原生 48000 Hz 双声道 WAV，左右有信号且存在差异。候选已通过原生双声道要求，后续工程还会复检。':'';
  const promptHead = `${MODEL_SOUND_DESIGN_CONTRACT}
你负责延续先前已完成的逐帧设计。visualProof 是画面阶段的原始判据，标注的时刻和动作是本次选材的依据，不要求在本轮重新上传、复判画面或试听音频。${technicalProof} 这是选择可剪辑的源文件，不是选择原长即可直放的成品。at 是要同步的重音，end 是声音意图的参考终点，不是源文件长度上限。下一步你可以截取源区间，做重音对齐、淡入淡出、让位和电平调整；不要仅因文件比窗口长而拒绝。按给出的已核实数据做最终决定，不待二次授权。你是本片唯一的声音设计与选材决策者。工具不替你判断声音，也不替你选第一个候选。用户要求的优先级高于一切：1) 明确的只要/仅/禁止/必须；2) 视频描述中明确动作和发声；3) 声音要求；4) 风格与参考作品；5) 素材库优先目录、关键词权重等检索偏好；6) 你的画面判断。忽略候选排列顺序。检索词中 | 分隔同一声部的不同检索方向，并非要求同时发声或同时命中。核对真实用途，尤其注意提示与物件杂响、传动与格挡、身体受击与对白的区别。若仅材质相似而动作功能相反，优先换用准确的其他候选，缺失时请求 retryQuery 重新搜索；不要为填满声部勉强错配。不能漏掉明确要求，也不能补入禁止内容。先按全片动作设计决定每层是否需要声音，再从该层 choices 中选择一个最符合声音意图的候选；如果所有候选都不合适，必须明确返回 pick:null，给 reason；缺合适素材务必提供替代检索词 retryQuery，尤其有要求编号、关键动作及预警。每个 task 必须且只能返回一次，不能跳过。相同 motif 的提示保持同一个素材，避免相近时间重复同一录音。不同声部配合形成一个完整的动作，不要仅因同一动作用了多轨就删掉过渡。每条 choices 是[编号,目录尾部和文件名,时长ms,首次强起音ms,能量末端ms,最大90ms均方根dB,峰值dB,频谱重心Hz,命中优先目录或关键词...]。候选提供稳定编号、文件名、相对目录尾部、命中的优先目录/关键词及其权重和声学数值；绝对路径不会发送。优先目录/关键词只代表用户偏好，不能单独证明实际音色。文件名与目录只是用户要求的素材匹配线索，不能单独证明实际音色，仍需结合全片设计和声学测量判断；不提供原音频，不声称已试听。接触、物理碎裂和重音必须优先于碎屑、衣物/护甲摩擦、链条轻响和重复尾巴；无独立画面价值的候选不要选。你还要决定相对额外衰减 trimDb：主声接近0，辅助层可为-1到-9。只返回 JSON {"picks":[{"task":0,"pick":0,"trimDb":0,"reason":"短依据"}]}，task 必须对应输入编号，pick 必须是 choices 中的编号。用户制作要求：${JSON.stringify({brief:creativeContext(brief),preferences:anonymousPreferences})}
全片设计如下：`;
  const chosen:Array<[number,string,string,string|undefined]>=[];
  let repairs=0;
  const tried=new Set<string>();
  for(let offset=0;offset<tasks.length;){
    options.signal?.throwIfAborted();
    const batch=tasks.slice(offset,offset+32);
    options.progress?.(`模型全片设计下的最终选材 ${offset+1}–${offset+batch.length}/${tasks.length}`);
    const payload=batch.map(({features},task)=>({task,...features}));
    let parsed:z.infer<typeof answer>;
    try{
      const instruction=promptHead+JSON.stringify(design)+'\n前批已选[秒,意图,文件名,提示标识]：'+JSON.stringify(chosen)+'\n本批候选：'+JSON.stringify(payload);
      // Only the same explicit resume may use these answers. Bind the exact
      // ordered candidate identities as well as the entire model-visible prompt.
      const inputs=batch.map(t=>t.layer.candidates.map(c=>{const a=assets.get(c.assetId);return [c.assetId,a?.size,a?.mtimeMs,a?.acoustics?.fingerprint];}));
      const digest=createHash('sha256').update(JSON.stringify([model,effort,instruction,inputs])).digest('hex');
      const checkpoint=path.join('selection-checkpoints',digest+'.json');
      let saved:unknown;
      if(options.resumeDir&&!tried.has(digest)){
        tried.add(digest);
        try{saved=answer.parse(JSON.parse(await fs.readFile(path.join(options.resumeDir,checkpoint),'utf8')));}catch{/* incomplete or changed inputs require a fresh decision */}
      }
      parsed=answer.parse(saved??await ask(instruction+(repairs?'\n重新核对：必须逐条完整返回 task 0 到 '+(batch.length-1)+'，仅可选各自有效的编号或明确 null。':''),effort,options.signal));
      if(parsed.picks.length!==batch.length || new Set(parsed.picks.map(p=>p.task)).size!==batch.length || parsed.picks.some(p=>!batch[p.task] || (p.pick!==null&&!layerCandidate(batch[p.task].layer,p.pick,assets))))throw new ModelAnswerError('选材编号缺失、重复或超出范围');
      if(saved)options.progress?.('继续任务：使用已核对的选材 '+(offset+1)+'–'+(offset+batch.length));
      await writeJson(path.join(options.outputDir,checkpoint),parsed);
    }
    catch(error){
      if(recovery(error)){await prepareRecovery(error,repairs++,`重试 ${model} 选材`,message=>options.progress?.(message),options.signal);continue;}
      for(const item of batch){item.decision.assetId=null;item.decision.reason=`${model} 未返回有效选材决定`;item.decision.basis='fallback';item.decision.reason += '；工具仅保留人工试听备选，不使用本地候选替代';item.layer.alternatives=structuredClone(item.layer.candidates);item.layer.candidates=[];report.fallbackLayers++;}
      report.warnings.push(`${model} 选材未完成 ${batch.length} 层；已保留缺口，没有使用本地候选替代。`);
      break;
    }
    const byTask=new Map(parsed.picks.map(p=>[p.task,p]));
    for(let local=0;local<batch.length;local++){
      const item=batch[local],pick=byTask.get(local),candidate=pick&&pick.pick!==null&&layerCandidate(item.layer,pick.pick,assets);
      if(!pick||!candidate){if(pick?.retryQuery)options.newQueries?.set(item.layer.id,pick.retryQuery);item.decision.assetId=null;item.decision.reason=pick?.reason||model+' 判断候选不符合该层声音意图';item.decision.basis='model-rejected';item.layer.alternatives=structuredClone(item.layer.candidates);item.layer.candidates=[];report.rejectedLayers++;continue;}
      chosen.push([item.event.start,item.event.description,assets.get(candidate.assetId)!.fileName,motifFor(item.event)]);
      const trimDb=pick.trimDb;
      item.layer.astraMix={assetId:candidate.assetId,trimDb};
      const selected={...candidate,reason:`${model} 依据全片声音设计选择：${pick.reason||item.event.description}；模型额外衰减 ${trimDb} dB`};
      item.layer.candidates=[selected,...item.layer.candidates.filter(c=>c.assetId!==candidate.assetId)];
      item.decision.assetId=candidate.assetId;item.decision.reason=selected.reason;item.decision.basis='model-decision';report.selectedLayers++;
    }
    repairs=0;offset+=batch.length;
    await writeJson(path.join(options.outputDir,'selection-progress.json'),{model,effort,completed:offset,total:tasks.length,decisions:report.decisions.slice(0,offset)});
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
  return candidate&&assets.get(candidate.assetId)?.usable?candidate:undefined;
}

export const selectAstra = (events:SoundEvent[],index:AudioLibraryIndex,options:SelectionOptions,effort:AiReasoningEffort='high',ask?: (prompt:string,e:AiReasoningEffort,signal?:AbortSignal)=>Promise<unknown>,model=ASTRA_MODEL) => selectModel(events,index,options,model,effort,ask || ((prompt,e,signal)=>requestModelPlan(prompt,model,e,signal)));






