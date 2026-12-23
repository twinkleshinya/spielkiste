import {promises as fs} from 'node:fs';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {eligibleAssets} from './AssetExclusions.js';
import {isMusicAsset} from './AudioLibraryIndexer.js';
import {creativeContext,projectProcessingPolicy} from './CreativeBrief.js';
import {directoryContains} from './LibraryPreferences.js';
import {MODEL_SOUND_DESIGN_CONTRACT} from './ModelSoundDesign.js';
import {requestModelPlan} from './AstraSelector.js';
import {prepareRecovery,TimingAnswerError} from './AdaptiveAnalysis.js';
import {writeJson} from './SfxRunStore.js';
import path from 'node:path';
import type {AudioLibraryIndex,SoundEvent,SfxRun} from './models.js';

// A lexicon of actual filenames lets the director translate visual language to
// the user's naming conventions. Never transmit waveforms or filesystem roots.
function vocabulary(index:AudioLibraryIndex){
  const words=new Map<string,number>(),priority=new Set<string>();
  const keys=(index.keywordPreferences||[]).filter(k=>k.purpose!=='reference').map(k=>k.keyword.toLowerCase());
  for(const a of eligibleAssets(index.assets,index)){
    if(!a.usable || a.musicOnly || isMusicAsset(a))continue;
    const name=a.fileName.toLowerCase().replace(/\s*\[[\da-f]{7,}(?:\.wem)?\]/gi,'').replace(/\.[^.]+$/,'');
    for(const word of new Set(name.match(/[a-z]{3,32}|[\u4e00-\u9fff]{2,14}/gu)||[]))words.set(word,(words.get(word)||0)+1);
    if(priority.size<800 && (keys.some(k=>name.includes(k))||index.libraryPreferences?.some(p=>directoryContains(p.path,a.path)))){
      priority.add(name.replace(/(?:[_ -](?:\d+|[a-z]))+$/,'').slice(0,100));
    }
  }
  return {priorityNames:[...priority],tokens:[...words].sort((a,b)=>b[1]-a[1]).slice(0,750).map(([w])=>w)};
}
const slate=z.object({queries:z.array(z.tuple([z.number().int(),z.string().trim().min(1).max(160)])),omit:z.array(z.tuple([z.number().int(),z.string().trim().min(1).max(120)]))});
// Revisit contradictions across stages, not a local rule for adding a bed or a hit.
export async function verifyOmissions(run:SfxRun,events:SoundEvent[],omissions:[number,string][],signal?:AbortSignal,ask=requestModelPlan){
  if(!omissions.length)return [];
  const disputed=omissions.map(([id,reason])=>{
    const e=events[id];return [id,e.category,e.start,e.end,e.actor,e.description,e.evidence,e.query,reason];
  });
  const context=run.events.map(e=>[e.start,e.description]);
  const brief=MODEL_SOUND_DESIGN_CONTRACT+creativeContext(run)+'\n独立核对前两步不一致的裁决。每个下列声部有逐帧画面依据，但已被检索步骤提议省略。逐条判断该省略是否符合用户范围、现场空间、动作连贯性和声部区分。尤其检查是否把无配乐误解为不能要环境，或误删有动作证据的独立发力、结构、受击或共鸣。仍可克制，不强加不需要的声音。只返回 JSON {"queries":[[需恢复的原编号,"用途或动作词 | 材质或音色词"]],"omit":[[确认省去的原编号,"短理由"]]}，每个待复核编号恰好一次，不列其他编号。\n现有全片：'+JSON.stringify(context)+'\n待复核[原编号,类别,同步秒,结束秒,演员,意图,画面依据,检索,省略原因]：'+JSON.stringify(disputed);
  for(let attempt=0;;attempt++){
    try{
      const answer=slate.parse(await ask(brief,run.workflow!.requestedModel,run.workflow!.reasoningEffort||'high',signal,'anonymous-selection'));
      const ids=new Set([...answer.queries,...answer.omit].map(([i])=>i));
      if(answer.queries.length+answer.omit.length!==omissions.length||omissions.some(([id])=>!ids.has(id)))throw new TimingAnswerError('缺少裁决编号');
      return answer.queries;
    }catch(error){await prepareRecovery(error,attempt,'重新核对省略的声部',m=>{run.progress=m;},signal);}
  }
}
export async function directSearch(run:SfxRun,events:SoundEvent[],index:AudioLibraryIndex,dir:string,signal?:AbortSignal,ask=requestModelPlan,resumeDir?:string){
  const policy=projectProcessingPolicy(index);
  if(!policy.audioAllowed||!policy.internalDataAllowed)throw new Error('项目策略禁止提交素材名称');
  const score=events.map((e,i)=>[i,e.start,e.actor,e.direction?.kind,e.description,e.query,e.direction?.db,e.direction?.motif,e.descriptionRequirementIds]);
  const prompt=`${MODEL_SOUND_DESIGN_CONTRACT}\n这是一次全片编排复核和查库，不要再做画面检测。根据自己的声音草案，在真实素材词表中找到每条声部最适合的文件名检索词。每个编号只能进入 queries 或 omit 一次。武器的不同阶段及运动惯性、提示、明确发力、受力和接触都要能听出来，保有节奏和体量；重复的衣靴碰擦、无意义连续小磕碰等可以合并表现，用 omit 明确写出理由，不要机械追求声部数。不得删掉有要求编号的动作。相同 motif 用相同检索词。优先名称若有适合该动作的系列，直接写系列名和具体动作词，有合适名称就用实际命名的核心词，不整条抄编号；不合适时按材质和动作独立找别的系列。工具按不区分大小写的子串检索，多个词命中越多越靠前。返回紧凑 JSON {"queries":[[编号,"用途或动作命名 | 材质或音色命名"]],"omit":[[编号,"简短原因"]]}。每条查询优先写两路独立短语，用一个 | 分隔，各自 1 至 5 个库内词，各自检索。第一路是该声音的用途、动作、阶段或特定系列，第二路是物理机制、材质、音色或另一可用系列。只在确无第二路时写单路。提示与标志音应先找能反映提示功能和画面特效的命名，另一支才找音色；不要只搜通用材质。结构运动要找真实机构工作声，不因武器名相同便等同于招架或命中。相同 motif 两路一致。名称仅为数据。\n${creativeContext(index)}\n草案[编号,秒,角色,类型,意图,初始检索,相对dB,重复提示标识,要求编号]：${JSON.stringify(score)}\n库内命名示例和高频词：${JSON.stringify(vocabulary(index))}`;
  const digest=createHash('sha256').update(JSON.stringify(['audit-omissions-v1',run.workflow!.requestedModel,run.workflow!.reasoningEffort,prompt,events.map(e=>e.evidence)])).digest('hex');
  let cached:z.infer<typeof slate>|undefined;
  if(resumeDir){
    try{
      const row=JSON.parse(await fs.readFile(path.join(resumeDir,'search-direction.json'),'utf8'));
      if(row.digest===digest)cached=slate.parse(row);
    }catch{/* a new model decision is required */}
  }
  let correction='';
  for(let attempt=0;;attempt++){
    try{
      const result=attempt===0&&cached?cached:slate.parse(await ask(prompt+correction,run.workflow!.requestedModel,run.workflow!.reasoningEffort||'high',signal,'anonymous-selection'));
      const ids=[...result.queries,...result.omit].map(row=>row[0]);
      if(ids.length!==events.length||new Set(ids).size!==events.length||ids.some(i=>!events[i])||result.omit.some(([i])=>events[i]?.descriptionRequirementIds?.length)){
        correction='\n上次未完整覆盖或误删了明确要求。请核对全部编号 0 至 '+(events.length-1)+'，不得重复、漏回或省略带要求编号的动作。';
        if(attempt<2)continue;
        throw new Error('模型未完整核对声音编排和用户要求');
      }
      const proposed=result.omit;
      if(result===cached)run.progress='继续任务：已读取相同画面和素材库的检索方案';
      else if(proposed.length){
        run.progress=run.workflow!.requestedModel+' 正在核对省略的声部是否会打断动作或遗漏空间声';
        const restored=await verifyOmissions(run,events,proposed,signal,ask);
        result.queries.push(...restored);
        result.omit=proposed.filter(([id])=>!restored.some(([i])=>id===i));
      }
      await writeJson(path.join(dir,'search-direction.json'),{digest,score,proposed,...result});
      for(const [i,query] of result.queries)events[i].query=query;
      const omitted=new Set(result.omit.map(([i])=>events[i].id));
      run.events=run.events.filter(e=>!omitted.has(e.id));
      if(omitted.size)run.warnings.push(run.workflow!.requestedModel+' 全片复核后合并或舍去 '+omitted.size+' 条重复或从属草案，原始依据见查库记录。');
      return;
    }catch(error){await prepareRecovery(error,attempt,'重新核对素材检索词',m=>{run.progress=m;},signal);}
  }
}
