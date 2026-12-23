import {analyzeWholeFilm} from './WholeFilm.js';
import {isAstra} from './WorkflowPolicy.js';
import {compareStrikes} from './SequenceComparison.js';
import {strikeQuestion,strikeView,applyStrike,readStrike} from './StrikeReview.js';
import {refineWarnings} from './WarningTiming.js';
import {directSequence,auditSequence,linkDirectedReactions} from './AstraDirector.js';
import {AdaptiveAnalysis,recovery,spreadFrames,TimingAnswerError,type Span} from './AdaptiveAnalysis.js';
import {extractDescriptionConstraints,reviewDescriptionWindow} from './DescriptionConstraints.js';
import {creativeContext,type CreativeBrief} from "./CreativeBrief.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CategorySchema, ContactFields, DistanceSchema, EventSchema, ImportanceSchema, Scene, SoundEvent, round } from "./models.js";
import { MediaSource } from "./MediaTools.js";
import { writeJson } from "./SfxRunStore.js";
import { isModelDriven, SFX_WORKFLOW } from "./WorkflowPolicy.js";
import { trustedDistance } from "./MixPerspective.js";
import { CONTACT_ANALYSIS_PROMPT, hitTime, isAttackEvent, isTargetReactionEvent, normalizeContactEvents } from "./ContactOutcome.js";
import { SOUND_FOCUS_PROMPT, consolidateIncidentalDebris, applyDirectorFocus } from './SoundFocus.js';
import { MODEL_SOUND_DESIGN_CONTRACT } from './ModelSoundDesign.js';

export interface FrameDirector {
  readonly supportsWholeFilmVoices?: boolean;
  readonly model?:string;
  analyzeFrames(scenes: Scene[], prompt: string, signal?: AbortSignal): Promise<unknown>;
}
export interface AnalysisOptions extends CreativeBrief { resumeDir?:string; signal?: AbortSignal; progress?: (message: string) => void; musicEnabled?: boolean }
export function visibleObjects(input:unknown,duration:number){
  if(!Array.isArray(input))return [];
  const entry=z.object({actor:z.string().max(100),side:z.string().max(80),object:z.string().max(100),shape:z.string().max(200),at:z.number().min(0).max(duration)});
  return input.slice(0,20).flatMap(value=>{
    if(!value||typeof value!=='object')return [];
    const times=Array.isArray(value.at)?value.at:[value.at];
    return [...new Set(times)].flatMap(at=>{
      const item=entry.safeParse({...value,at});return item.success?[item.data]:[];
    }).slice(0,4);
  });
}
export function temporalWindows(duration: number) {
  const windows: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < duration; start += SFX_WORKFLOW.timing.hopSeconds) {
    windows.push({ start: round(start), end: round(Math.min(duration, start + SFX_WORKFLOW.timing.windowSeconds)) });
    if (start + SFX_WORKFLOW.timing.windowSeconds >= duration) break;
  }
  return windows;
}

export function actionReviewWindows(duration: number) {
  const windows: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < duration; start += SFX_WORKFLOW.timing.reviewHopSeconds) {
    windows.push({ start: round(start), end: round(Math.min(duration, start + SFX_WORKFLOW.timing.reviewSeconds)) });
    if (start + SFX_WORKFLOW.timing.reviewSeconds >= duration) break;
  }
  return windows;
}

function canonicalAction(type:string) {
  return type.toLowerCase().replace(/^(?:player|boss)_/, "").replace(/_sustain$/, "").replace(/^(?:foot_?step|step)$/, "footstep");
}

export function canReplaceReviewedEvent(original:Pick<SoundEvent,'type'|'actor'>,replacement:Pick<SoundEvent,'type'|'actor'>) {
  return original.actor===replacement.actor && canonicalAction(original.type)===canonicalAction(replacement.type);
}

/**
 * A distant boss contact is the perceptual anchor of the action.  The visual
 * audit often reports a generic recovery/step immediately after that contact;
 * keep the primary hit and retain later, independently timed actions, but do
 * not turn the close recovery cluster into extra foreground noise without
 * separate evidence.
 */
export function pruneUnsupportedBossAftermath(events: SoundEvent[]): SoundEvent[] {
  const slams = events.filter(event =>
    event.actor === "boss" && event.type === "ground_slam" &&
    event.phase === "contact" && event.category === "impact"
  );
  if (!slams.length) return events;
  return events.filter(event => {
    if (event.actor !== "boss" || event.importance === "key" || event.source === 'manual' || event.locked || event.descriptionRequirementIds?.length) return true;
    const slam = slams.find(candidate => event.start >= candidate.end - .02 && event.start <= candidate.end + .45);
    if (!slam) return true;
    if (event.phase === "aftermath" && event.importance === "detail") return false;
    if (event.phase === "contact" && canonicalAction(event.type) === "footstep" && event.importance === "detail") return false;
    return true;
  });
}

export function mergeWindowEvents(windows: SoundEvent[][]): SoundEvent[] {
  const result: SoundEvent[] = [];
  const aliases = new Map<string, string>();
  for (const window of windows) {
    const matched = new Set<SoundEvent>(), additions: SoundEvent[] = [];
    for (const event of [...window].sort((a, b) => a.start - b.start)) {
    const duplicate = result.filter(e => {
      if (matched.has(e)) return false;
      if ((e.actor || "") !== (event.actor || "") || canonicalAction(e.type) !== canonicalAction(event.type) || e.phase !== event.phase || e.category !== event.category && e.phase !== "contact") return false;
      const overlap = Math.max(0, Math.min(e.end, event.end) - Math.max(e.start, event.start));
      const contact = e.category === "impact" || e.phase === "contact";
      return Math.abs(e.start - event.start) <= (contact ? .2 : .32) && overlap > 0
        || !contact && overlap / Math.min(e.end - e.start, event.end - event.start) > .7;
    }).sort((a, b) => Math.abs(a.start - event.start) - Math.abs(b.start - event.start))[0];
    if (!duplicate) additions.push(event);
    else {
      aliases.set(event.id, duplicate.id);
      matched.add(duplicate);
      const end = Math.max(duplicate.end, event.end);
      const oldDistance=duplicate.distance,oldImportance=duplicate.importance;
      const requirements=[...new Set([...(duplicate.descriptionRequirementIds||[]),...(event.descriptionRequirementIds||[])])];
      if (event.confidence > duplicate.confidence) Object.assign(duplicate, event, { id: duplicate.id });
      // Spatial confidence is independent of contact timing confidence; timing-only updates retain it.
      const spatial=[oldDistance,event.distance].filter((d):d is NonNullable<typeof d>=>Boolean(trustedDistance(d))).sort((a,b)=>b.confidence-a.confidence)[0];
      duplicate.distance=spatial||duplicate.distance||oldDistance;
      duplicate.importance=duplicate.importance||oldImportance||event.importance;
      duplicate.end = round(end);
      if(requirements.length)duplicate.descriptionRequirementIds=requirements;
    }
    }
    result.push(...additions);
  }
  for (const event of result) if (event.sourceAttackEventId) {
    const seen = new Set<string>();
    while (aliases.has(event.sourceAttackEventId) && !seen.has(event.sourceAttackEventId)) {
      seen.add(event.sourceAttackEventId);
      event.sourceAttackEventId = aliases.get(event.sourceAttackEventId)!;
    }
  }
  return result.sort((a, b) => a.start - b.start);
}

/**
 * Astra returns the semantic event list.  When several model review windows
 * repeat an event, collapse only the immutable event id; never merge timings,
 * phases, descriptions or importance with local heuristics.
 */
export function preserveModelEvents(windows: SoundEvent[][]): SoundEvent[] {
  const byId = new Map<string, SoundEvent>();
  for (const window of windows) {
    for (const event of window) byId.set(event.id, event);
  }
  return [...byId.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

const spatialShape = `"distance":{"range":"near/mid/far/unknown","confidence":0.8,"evidence":"声源远近的可见依据，不能确定时写unknown"},"importance":"key/support/detail"`;
const categoryContract = `category只能是${CategorySchema.options.join('/')}，必须逐字选取一个小写值；foley用于脚步、布料、身体与材质细节，impact用于真实接触/撞击，whoosh用于挥动/破空，ambience用于环境底床，music用于配乐，other用于UI反馈、发声及其他声音。动作/声源名称写入type、actor、description、query，不能把ui、footstep、weapon、debris、cloth、swish当作category；同一武器动作按实际声音阶段判断，不能一律算撞击。`;
const eventShape = `{"id":"本次返回内唯一编号","start":0.0,"end":1.0,"type":"sword_hit","actor":"player","phase":"contact","description":"中文具体描述","query":"brief English filename keywords","category":"impact","confidence":0.8,"evidence":"可见画面证据，不需要推理过程","contactOutcome":"hit","targetActor":"boss","contactEvidence":"首次接触与目标受击反馈证据","contactTime":0.0,${spatialShape}}`;
const baseGuardrails = `每张图顶端及图片前文本都是整片 ABSOLUTE TIME，禁止相对窗口计时。只报实际可见事件，不预测窗口外的命中。持续姿势是持续事件，不是连续新攻击；没有明显身体动作的静止待机不生成前景拟音，但如果胸口/腹部有清晰起伏、呼吸或喘息可见，头发/衣物有持续动作，或待机本身是当前画面主体，必须记录为呼吸/身体细节事件，并按key/support/detail分层。抬臂、下摆、调整姿态等尚未接触地面的动作优先考虑轻微身体/布料/空气运动；没有明确材质证据时，铠甲、金属、链条、碰撞、叮当类素材只能作为低权重点缀，不能压住高权重动作；如果画面明确看到铠甲摩擦、金属接触或链条运动，则允许使用相应素材并记录可见证据。分清玩家与Boss、起手与接触、红色预警与伤害；接触取首次碰撞/闪光/破土/落地帧，不能用起手帧替代。橙色命中光不等于火焰爆炸。UI只报真实切换/反馈，不为静态HUD、伤害数字或镜头切换凭空发声；新增伤害数字配合受击反应或血条变化可以支持延迟技能命中的证据，需写明可见依据。没有可见命中证据就不报命中。逐项核对有声音意义的关键动作，优先包括蓄力档位、跳跃、挥刀、咆哮、捶胸、主要落地、地刺和受击；碎石只在有独立声音意义时克制保留。query匹配文件名，简短而准确，不堆无关词；cast用于施法，charge用于蓄力，swish用于挥动，impact用于实际接触。准备/抬手/收势不能匹配impact；contact表示真实接触。多次捶胸、挥击逐次分开记录，type用chest_pound/sword_swing/sword_hit/land/ground_slam等稳定名称；同一动作的跨窗type一致。category和phase只能取列举值中的一个。
每条事件额外输出distance和importance。distance相对摄像机及画面玩家的听觉视点，只分near近景、mid中景、far远景、unknown不确定，附独立confidence和简短可见evidence；结合地面纵深、角色与玩家间距、遮挡及运动判断，不以Boss身体巨大或单帧占屏大小代替距离，更不能编造米数。按这次声音实际发声位置判断：远处怪物的吼叫/捶胸在怪物处，飞到玩家身边的石块命中/地刺破土按近处落点，不继承攻击者距离。发声位置显著变化时按真实动作阶段划分，不能把同一声反复复制；UI/配乐/环境底床记unknown，不继承Boss距离。importance按当前动作的游戏可读性选key关键预警/咆哮/蓄力/主要释放/重击与命中、support普通主体、detail细碎脚步/碎屑/衣物/尾部装饰；真实重要的落地可为key，不能把每条接触或每个Boss动作都标key。普通走路/奔跑脚步按detail，近景仅表示较近而不代表必须响亮；除非用户明确要求脚步作为叙事或玩法重点，不让普通脚步与捶地、主要命中、吼叫和预警同级。`;

const guardrails = `${baseGuardrails}
${SOUND_FOCUS_PROMPT}`;

export function parseEvents(value: unknown, duration: number, precision: number): SoundEvent[] {
  const items = z.object({ events: z.array(z.unknown()).max(160) }).passthrough().parse(value).events;
  const ids = new Map(items.flatMap(item => typeof (item as any)?.id === "string" ? [[(item as any).id as string, randomUUID()] as const] : []));
  return items.flatMap((item,eventIndex) => {
    const raw = item as Record<string, unknown>;
    const start = round(Math.max(0, Number(raw.start))), end = round(Math.min(duration, Number(raw.end)));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
    const parsed = EventSchema.safeParse({ ...raw, id: typeof raw.id === "string" ? ids.get(raw.id) : randomUUID(), sourceAttackEventId: typeof raw.sourceAttackEventId === "string" ? ids.get(raw.sourceAttackEventId) || raw.sourceAttackEventId : undefined, start, end, source: "vision", candidates: [], requiresHumanReview: true, timingPrecision: precision });
    if (!parsed.success) throw new Error(`模型事件格式无效：${parsed.error.issues.map(issue => {
      const field = `events.${eventIndex}.${issue.path.join('.')}`;
      return issue.path[0] === 'category' ? `${field}=${JSON.stringify(raw.category)?.slice(0, 100) ?? '缺失'}；允许值：${CategorySchema.options.join('/')}` : field;
    }).join('；')}`);
    return [parsed.data];
  });
}

/** Uses the same workflow for every video; no video-specific cue times or asset IDs. */
export async function analyzeTemporal(video: string, duration: number, outputDir: string, media: MediaSource, director: FrameDirector, options: AnalysisOptions = {}) {
  let brief=creativeContext(options);
  const originalDirector=director;
  const modelContract = isModelDriven(originalDirector.model) ? `\n${MODEL_SOUND_DESIGN_CONTRACT}` : '';
  const signal = options.signal, progress = (message:string) => options.progress?.(message.replace(/^AI /, `${director.model || "AI"} `));
  if (!media.sampleFrames) throw new Error("当前媒体工具不支持密集时间帧");
  const warnings: string[] = [];
  let categoryRepairs=0;
  director={model:originalDirector.model,analyzeFrames:async(scenes,prompt,signal)=>{
    const original=await originalDirector.analyzeFrames(scenes,prompt+modelContract+'\n'+categoryContract+'\n'+CONTACT_ANALYSIS_PROMPT+brief,signal);
    signal?.throwIfAborted();
    const envelope=z.object({events:z.array(z.unknown()).max(160)}).passthrough().safeParse(original);
    if(!envelope.success)return original;
    const invalid=envelope.data.events.flatMap((item,eventIndex)=>item&&typeof item==='object'&&!Array.isArray(item)&&!CategorySchema.safeParse((item as any).category).success?[{...item,eventIndex}]:[]);
    if(!invalid.length)return original;
    // Ask AI to classify only the invalid fields. It cannot change timings,
    // discard valid events, or replace contact evidence through this response.
    const file=path.join(outputDir,`analysis-category-repair-${++categoryRepairs}.json`);
    const record:{status:string;original:unknown;invalidEventIndices:number[];response?:unknown;error?:string}={status:'pending',original,invalidEventIndices:invalid.map(item=>item.eventIndex)};
    await writeJson(file,record);
    progress(`AI 事件分类格式校正：${invalid.length} 个分类（保留动作与时间）`);
    try{
      signal?.throwIfAborted();
      record.response=await originalDirector.analyzeFrames(scenes,modelContract+`事件分类格式校正。已有画面分析中的以下category不符合工具格式。${categoryContract}
只根据同一组画面及已有事件的声音意图校正category，不得修改原动作、时间、角色、阶段、主次、距离或命中证据，不重做点位分析，不新增或删除事件。UI反馈用other并保留type与actor；脚步/衣物细节通常foley，武器挥动通常whoosh，只有真实接触才impact，施法/发声等可用other，环境/音乐必须保留其对应类别。不要为通过校验把所有内容归other。
只返回JSON {"categoryCorrections":[{"eventIndex":0,"category":"foley"}]}。每个待校正eventIndex必须有且只有一条，不返回其他字段或原events。
待校正事件JSON：${JSON.stringify(invalid)}${brief}`,signal);
      signal?.throwIfAborted();
      const corrections=z.object({categoryCorrections:z.array(z.object({eventIndex:z.number().int().nonnegative().max(159),category:CategorySchema}).strict()).max(160)}).strict().parse(record.response).categoryCorrections;
      const expected=new Set(record.invalidEventIndices),mapped=new Map(corrections.map(item=>[item.eventIndex,item.category]));
      if(corrections.length!==expected.size||mapped.size!==expected.size||corrections.some(item=>!expected.has(item.eventIndex)))throw new Error('遗漏、重复或引用了未请求的事件');
      record.status='repaired';await writeJson(file,record);
      warnings.push(`AI 事件分类格式校正：已校正 ${invalid.length} 个分类，原动作、时间、角色、主次与证据保持不变。`);
      return {...envelope.data,events:envelope.data.events.map((item,index)=>mapped.has(index)?{...(item as Record<string,unknown>),category:mapped.get(index)}:item)};
    }catch(error){
      record.status='failed';record.error=error instanceof z.ZodError?'返回字段未通过分类校验':String(error instanceof Error?error.message:error).slice(0,500);await writeJson(file,record);
      signal?.throwIfAborted();
      throw new Error(`模型事件分类格式校正失败：${record.error}；原动作记录已保留，可点击继续重试。`,{cause:error});
    }
  }};
  let focusedWindows=0;
  signal?.throwIfAborted();
  const adaptive=isModelDriven(director.model)?new AdaptiveAnalysis(outputDir,progress,signal,options.resumeDir):undefined;
  const dense=adaptive&&duration<=SFX_WORKFLOW.timing.astraWholeSeconds;
  const fps=dense?SFX_WORKFLOW.timing.contactFps:adaptive?SFX_WORKFLOW.timing.reviewFps:SFX_WORKFLOW.timing.fps;
  progress(`AI 1/4：抽取带绝对时间的密集动作帧（${fps} FPS）`);
  const frames = await media.sampleFrames(video, 0, duration, fps, path.join(outputDir, "frames", "dense"), signal, adaptive?512:SFX_WORKFLOW.timing.frameWidth);
  if (!frames.length) throw new Error("未能抽取有效画面");
  if (adaptive && dense && isAstra(originalDirector.model) && options.audioOutputMode==='sfx' && originalDirector.supportsWholeFilmVoices && frames.length<=SFX_WORKFLOW.timing.astraWholeSeconds*fps) {
    return analyzeWholeFilm(frames,duration,outputDir,originalDirector,options,adaptive);
  }
  // Astra remains the semantic authority for every output mode, including music-only runs.
  // The output-mode filter is applied after the model score; it must not switch back to legacy local analysis.
  const independent=Boolean(adaptive);
  let overviewFrames = adaptive?spreadFrames(frames,independent?Math.min(SFX_WORKFLOW.timing.astraWholeFrames,Math.max(1,Math.ceil(duration*3))):SFX_WORKFLOW.timing.astraOverviewFrames):frames.filter((_, i) => i % Math.max(1, Math.ceil(frames.length / 36)) === 0);
  if (overviewFrames.at(-1) !== frames.at(-1)) overviewFrames.push(frames.at(-1)!);
  progress(options.musicEnabled === false? "AI 1/4：理解完整视频、角色和声音事件" : "AI 1/4：理解完整视频、角色和背景音乐结构");
  const priorOverview=(await adaptive?.previousPlan())?.find(s=>s.stage==='1/4 全片理解'&&s.status==='完成');
  if(priorOverview)overviewFrames=spreadFrames(overviewFrames,Math.max(2,priorOverview.frames));
  const extract=(images:Scene[])=>extractDescriptionConstraints(originalDirector,images,options,signal);
  const hasExplicitDescription=Boolean(options.videoDescription?.trim() || options.soundRequirements?.trim());
  // Empty description fields mean normal analysis. Do not spend an extra model
  // request extracting constraints that the user did not provide.
  const descriptionConstraints=hasExplicitDescription
    ? adaptive ? await adaptive.run('描述要求提取',overviewFrames,extract) : await extract(overviewFrames)
    : undefined;
  if(descriptionConstraints){brief=creativeContext({...options,descriptionConstraints});progress("已解析描述要求，画面分析后将逐项核对");}
   const overviewPrompt = (span:Span={start:0,end:duration}) => `你是游戏视频声音导演。先理解完整视频，再只做全片结构提纲，不做逐点配音。当前画面范围 [${span.start},${span.end})，请用最短中文概括角色、场景、持物、材质、动作顺序和强弱变化，context最多120个中文字符。不要逐帧解释，不要列具体动作事件，不要输出证据长文；后续动作点位会由独立窗口和接触复核完成。只返回一个完整JSON对象：{"context":"简短提纲","focusRegions":[],"objects":[],"events":[]}。focusRegions最多2个，objects只写可见角色/持物；events只允许环境或背景音乐结构。后续视觉阶段都必须以 distance（声源远近及依据）和 importance（key/support/detail）作为事件证据的一部分。${options.musicEnabled !== false ? "若画面支持音乐，只给连续的enter/build/climax/release/exit区间，最多4段；不能为每次攻击切歌。" : "不要输出音乐事件。"}`;
   const checked=async(images:Scene[],prompt:string,span:Span,precision:number)=>{
     return adaptive!.verified(images,SFX_WORKFLOW.version+brief+prompt,()=>director.analyzeFrames(images,prompt,signal),raw=>{
       const items=z.object({events:z.array(z.record(z.string(),z.unknown())).max(160)}).parse(raw).events;
       const events=parseEvents(raw,duration,precision);
       if(items.length!==events.length||events.some(e=>e.start<span.start-.001||e.start>=span.end||e.contactTime!==undefined&&(e.contactTime<span.start-.001||e.contactTime>=span.end)))throw new TimingAnswerError("模型点位超出当前画面时间范围");
       return {raw,events};
     });
   };
   const overviewRaw=async(images:Scene[],prompt:string)=>adaptive!.verified(images,SFX_WORKFLOW.version+brief+prompt,()=>director.analyzeFrames(images,prompt,signal),raw=>raw);
   const fullSpan={start:0,end:duration};
   let overview:unknown;
    if(adaptive && overviewFrames.length>12){
     const midpoint=round(duration/2);
     const parts=[
       {start:0,end:midpoint,images:spreadFrames(overviewFrames.filter(f=>f.start<midpoint+.25),2)},
       {start:midpoint,end:duration,images:spreadFrames(overviewFrames.filter(f=>f.start>=midpoint-.25),2)}
     ];
     const results:unknown[]=[];
     for(const part of parts){
       results.push(await adaptive.run(`1/4 全片理解 ${part.start}–${part.end} 秒`,part.images,images=>overviewRaw(images,overviewPrompt(part))));
     }
     const contexts=results.map(value=>typeof (value as any)?.context==="string"?(value as any).context:"").filter(Boolean);
     const regions=results.flatMap(value=>Array.isArray((value as any)?.focusRegions)?(value as any).focusRegions:[]).slice(0,2);
     const events=results.flatMap(value=>Array.isArray((value as any)?.events)?(value as any).events:[]);
     const objects=results.flatMap(value=>Array.isArray((value as any)?.objects)?(value as any).objects:[]);
     overview={context:contexts.join("\n"),focusRegions:regions,events,objects};
     overviewFrames=parts.flatMap(part=>part.images);
     await writeJson(path.join(outputDir,"analysis-overview-parts.json"),{parts:parts.map(({start,end,images})=>({start,end,frames:images.length})),results});
   }else if(adaptive){
      overview=await adaptive.run("1/4 全片理解",overviewFrames,images=>overviewRaw(images,overviewPrompt()));
    }else overview=await director.analyzeFrames(overviewFrames,overviewPrompt(),signal);
    await writeJson(path.join(outputDir,"analysis-overview.json"),overview);
   const overviewItems=Array.isArray((overview as any)?.events)?(overview as any).events:[];
   const initial=overviewItems.flatMap((item:unknown)=>{
     if(!item||typeof item!=="object")return [];
     const raw=item as Record<string,unknown>,start=Number(raw.start),end=Number(raw.end);
     if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)return [];
     const category=raw.category==="ambience"||raw.category==="music"?raw.category:undefined;
     if(!category)return [];
     const safe={...raw,id:typeof raw.id==="string"?raw.id:randomUUID(),start:Math.max(0,Math.min(duration,start)),end:Math.min(duration,Math.max(start+0.001,end)),type:typeof raw.type==="string"?raw.type:category==="music"?"music_cue":"ambience",description:typeof raw.description==="string"?raw.description:"",query:typeof raw.query==="string"?raw.query:"",category,confidence:typeof raw.confidence==="number"?raw.confidence:.5,source:"vision",candidates:[],requiresHumanReview:true};
     const parsed=EventSchema.safeParse(safe);
     return parsed.success?[parsed.data]:[];
   });
   let overviewEvents:SoundEvent[] = initial.filter((e:SoundEvent) => e.category === "ambience" || options.musicEnabled !== false && e.category === "music");
   // In Astra mode the model owns score timing.  The local workflow may sort
   // for deterministic rendering, but must not clamp, merge or retime cues.
   if (!adaptive) {
     // Music intervals express a single continuous score, not stacked songs.
     let musicEnd = 0;
     overviewEvents = overviewEvents.sort((a:SoundEvent, b:SoundEvent) => a.start - b.start).filter(e => {
       if (e.category !== "music") return true;
       e.start = round(Math.max(e.start, musicEnd));
       if (e.end <= e.start) return false;
       musicEnd = e.end; return true;
     });
   } else overviewEvents = overviewEvents.sort((a, b) => a.start - b.start || a.end - b.end);
  const context = typeof (overview as any)?.context === "string" ? (overview as any).context.slice(0, 2000) : "";
  const regionSchema=z.object({actor:z.string().max(100),x:z.number().min(0).max(1),y:z.number().min(0).max(1),width:z.number().min(.05).max(1),height:z.number().min(.05).max(1),reason:z.string().max(1000).optional()});
  const regions=(Array.isArray((overview as any)?.focusRegions)?(overview as any).focusRegions:[]).slice(0,2).flatMap((value:unknown)=>{const r=regionSchema.safeParse(value);return r.success&&r.data.x+r.data.width<=1.001&&r.data.y+r.data.height<=1.001?[r.data]:[];});
  const windows = adaptive?[]:temporalWindows(duration);
  const inventory=visibleObjects((overview as any)?.objects,duration);
  // Let the score use the scene narrative. Save per-object frame references for independent comparison.
  const outline=context;
  const proposed:SoundEvent[][]=independent?await directSequence(frames,outline,brief,duration,outputDir,adaptive!,originalDirector,signal):[];
  const completedWindows=proposed.length;
  // Bounded concurrency keeps the local gateway responsive and covers the entire clip.
  for (let i = 0; i < windows.length; i += 2) {
    const results = await Promise.allSettled(windows.slice(i, i + 2).map(async (window, j) => {
      signal?.throwIfAborted(); progress(`AI 2/4：动作分段 ${i + j + 1}/${windows.length}（${window.start}–${window.end} 秒）`);
      const selected = frames.filter(f => f.start >= window.start - .001 && f.start < window.end);
      const result = await director.analyzeFrames(selected, `完整场景：${context}\n只分析窗口 ${window.start}–${window.end} 秒中的实际动作。${guardrails}\n返回JSON {"events":[${eventShape}]}。本轮不含环境和音乐；先逐个角色检查头口发声动作、预警、蓄力、攻击与接触，再检查普通移动和脚步，不能用大量脚步替代关键动作。吼叫需有张嘴、胸颈用力等动态证据；仅单帧露齿不能证明吼叫。最多60个事件，描述中文，仅保留独立且必要的动作与UI反馈。允许留白，连续动作尽量组织成完整的声音弧线，区分格挡、闪避、砸空、真实命中和反击。不要按粒子、文字、重心变化逐次发声。`, signal);
      await writeJson(path.join(outputDir, `analysis-window-${i + j + 1}.json`), { ...window, result });
      return parseEvents(result, duration, .2).filter(e => e.category !== "music" && e.category !== "ambience" && e.start >= window.start - .2 && e.start < window.end);
    }));
    for (const result of results) { if (result.status === "rejected") throw result.reason; proposed.push(result.value); }
  }
  let actions = adaptive ? preserveModelEvents(proposed) : mergeWindowEvents(proposed);
  if(independent){
    try{actions=await auditSequence(actions,frames,duration,brief,outputDir,adaptive!,originalDirector,signal);}
    catch(error){
      signal?.throwIfAborted();
      if(!recovery(error)||!actions.length)throw error;
      warnings.push('动作查漏部分失败，保留独立编排并继续密集接触复核，预警、材质与落地需人工确认。');
    }
    if (!adaptive) {
      actions=linkDirectedReactions(actions);
      try{await refineWarnings(actions,frames,outputDir,signal);}
      catch(error){signal?.throwIfAborted();warnings.push('亮线首帧复核失败，保留模型提示时间供核对。');}
    }
  }
  // Re-read distant faces and weapon gestures at their native detail instead of
  // relying on one compressed whole-frame view for all subsequent passes.
  if(media.sampleRegionFrames)for(const [regionIndex,region]of regions.entries())for(const [i,window]of windows.entries()){
    signal?.throwIfAborted();progress(`AI 角色局部动作查漏：${region.actor} · ${i+1}/${windows.length}`);
    try{
      const selected=await media.sampleRegionFrames(video,window.start,window.end,SFX_WORKFLOW.timing.fps,path.join(outputDir,'frames',`focus-${regionIndex+1}-${i+1}`),region,signal);
      const existing=actions.filter(e=>e.start<window.end&&e.end>window.start).map(({start,end,type,actor,description})=>({start,end,type,actor,description}));
      const result=await director.analyzeFrames(selected,`角色局部动作查漏。这是原画面区域 ${JSON.stringify(region)} 的放大图，角色标识${region.actor}，场景${context}，时间${window.start}–${window.end}。现有清单${JSON.stringify(existing)}。${guardrails} 重点复核头口张合、胸颈用力、预警、蓄力、手臂武器轨迹和真实接触，逐张对照，只补遗漏动作；静态张嘴或露齿不是连续吼叫证据。局部图不能推断画外命中，距离沿用原全景判断，不因放大改成近景。JSON {"events":[${eventShape}]}，不含环境音乐，最多25条。`,signal);
      await writeJson(path.join(outputDir,`analysis-focus-${regionIndex+1}-${i+1}.json`),{region,...window,result});
      focusedWindows++;
      const additions=parseEvents(result,duration,.2).filter(e=>!["music","ambience"].includes(e.category)&&e.start>=window.start&&e.start<window.end);
      actions=adaptive ? preserveModelEvents([actions, additions]) : mergeWindowEvents([actions, additions]);
    }catch(error){signal?.throwIfAborted();warnings.push(`角色局部复查失败，保留全景点位待复核：${String(error instanceof Error?error.message:error).slice(0,180)}`);}
  }
  // Revisit each section with the current list visible to find omitted secondary actions.
  for (let i = 0; i < windows.length; i += 2) {
    const results = await Promise.allSettled(windows.slice(i, i + 2).map(async (window, j) => {
      signal?.throwIfAborted(); progress(`AI 2/4：动作覆盖查漏 ${i + j + 1}/${windows.length}`);
      const existing = actions.filter(e => e.start < window.end && e.end > window.start).map(e => ({ start: e.start, end: e.end, type: e.type, actor: e.actor, phase: e.phase, description: e.description }));
      const selected = frames.filter(f => f.start >= window.start - .001 && f.start < window.end);
      const result = await director.analyzeFrames(selected, `动作覆盖查漏。场景：${context}。窗口 ${window.start}–${window.end}。现有清单：${JSON.stringify(existing)}。${guardrails}\n逐张对照，只返回清单遗漏的真实动作：尤其头口与胸颈的发声动作、预警与蓄力、落地后再次挥刀/命中、Boss抬臂/砸下、捶胸连续接触、UI收起。不要把“收势/站立/恢复”等泛称覆盖的区间当作没有其他动作。禁止重复已有事件，未遗漏则空数组。返回 {"events":[${eventShape}]}，不含音乐环境，最多25条。`, signal);
      await writeJson(path.join(outputDir, `analysis-audit-${i + j + 1}.json`), { ...window, result });
      return parseEvents(result, duration, .2).filter(e => !["music", "ambience"].includes(e.category) && e.start >= window.start - .2 && e.start < window.end);
    }));
    for (const result of results) { if (result.status === "rejected") { signal?.throwIfAborted(); warnings.push("动作查漏部分失败，保留首次分析结果待复核"); } else actions = adaptive ? preserveModelEvents([actions, result.value]) : mergeWindowEvents([actions, result.value]); }
  }
  const reviewWindows = adaptive?[]:actionReviewWindows(duration);
  // Short, sharper sequences avoid treating a whole recovery pose as one action.
  for (let i = 0; i < reviewWindows.length; i += 2) {
    const results = await Promise.allSettled(reviewWindows.slice(i, i + 2).map(async (window, j) => {
      signal?.throwIfAborted(); progress(`AI 2/4：短窗动作复查 ${i + j + 1}/${reviewWindows.length}（${window.start}–${window.end} 秒）`);
      const existing = actions.filter(e => e.start < window.end && e.end > window.start).map(e => ({ id: e.id, start: e.start, end: e.end, type: e.type, actor: e.actor, phase: e.phase, category: e.category, description: e.description }));
      const selected = await media.sampleFrames!(video, window.start, window.end, SFX_WORKFLOW.timing.reviewFps, path.join(outputDir, "frames", `action-review-${i + j + 1}`), signal, 768);
      const result = await director.analyzeFrames(selected, `短窗动作复查。场景：${context}。只审核 ${window.start}–${window.end} 秒。现有清单：${JSON.stringify(existing)}。${guardrails}\n这组画面更清晰且每秒12帧，逐帧检查武器轨迹、双方身体、地面、技能光效和变化的UI。站起/收势/待机的泛称不能代替实际再次挥刀；持续捶胸要逐次标出首次接触；一次砸地不能被不同说法重复计数，脚落地和拳砸地按真实身体部位区分。\n只返回漏项或纠正项，没问题不要复述。JSON {"replaceEventIds":["被纠正或重复的原事件id"],"events":[${eventShape}]}。只有证据明确且你提供了更准确替代动作时才删除原事件；局部复查不得删除跨越此窗口的整个持续事件，环境和音乐不变，最多35个动作。`, signal);
      const parsed = z.object({ replaceEventIds: z.array(z.string()).max(60).default([]) }).passthrough().parse(result);
      const events = parseEvents(result, duration, 1 / 12).filter(e => !["music", "ambience"].includes(e.category) && e.start >= window.start - .083 && e.start < window.end);
      // A replacement must concern the same actor and overlapping visible action.
      // Unrelated additions are not permission to delete every event in the window.
      const vocal=(e:Pick<SoundEvent,'type'|'description'>)=>/roar|grunt|growl|vocal|吼叫|咆哮|叫声/i.test(`${e.type} ${e.description}`);
      const replacements = parsed.replaceEventIds.filter(id => existing.some(e => e.id === id && e.start >= window.start && e.end <= window.end && events.some(next => canReplaceReviewedEvent(e,next) && next.start < e.end && next.end > e.start && vocal(next)===vocal(e))));
      await writeJson(path.join(outputDir, `analysis-action-review-${i + j + 1}.json`), { ...window, result, appliedReplacements: replacements });
      return { events, replacements };
    }));
    for (const result of results) {
      if (result.status === "rejected") { signal?.throwIfAborted(); warnings.push("部分短窗复查失败，保留现有清单待复核"); }
      else actions = adaptive
        ? preserveModelEvents([actions.filter(e => !result.value.replacements.includes(e.id)), result.value.events])
        : mergeWindowEvents([actions.filter(e => !result.value.replacements.includes(e.id)), result.value.events]);
    }
  }
  const strikes=actions.filter(e=>e.direction?.kind==='strike');
  const anchors=strikes.map(e=>e.start);
  const contacts = actions.filter(e => !adaptive||(!isTargetReactionEvent(e)&&e.direction?.kind!=='swing'&&e.importance!=='detail'&&options.audioOutputMode!=='music')).filter(e => e.category === "impact" || e.phase === "contact" || e.contactOutcome !== undefined
    || isAttackEvent(e) && !["preparation", "sustain"].includes(e.phase || ""));
  let refinedContacts = 0;
  const parallel=adaptive?1:2;
  for (let i = 0; i < contacts.length; i += parallel) {
    const results = await Promise.allSettled(contacts.slice(i, i + parallel).map(async (event, j) => {
      signal?.throwIfAborted(); progress(`AI 3/4：接触点复核 ${i + j + 1}/${contacts.length}（约 ${event.start} 秒）`);
      if(independent&&event.direction?.kind==='strike'){
        const index=strikes.indexOf(event),anchor=anchors[index];
        const previous=anchors.slice(0,index).filter((_,k)=>strikes[k].actor===event.actor).at(-1)??-1;
        const next=anchors.find((_,k)=>k>index&&strikes[k].actor===event.actor)??duration;
        const lo=previous<0?0:(previous+anchor)/2,hi=next===duration?duration:(anchor+next)/2;
        const start=Math.max(0,anchor-.85),end=Math.min(duration,anchor+1.15);
        const images=strikeView(await media.sampleFrames!(video,start,end,SFX_WORKFLOW.timing.contactFps,path.join(outputDir,'frames',`contact-${i+1}`),signal,768),anchor);
        const actor=event.actor!;
        const trace=await adaptive!.run(`3/4 逐击核对发力物体与受击 ${index+1}/${strikes.length}`,images,async batch=>{
          const question=strikeQuestion(actor,anchor,batch);
          return adaptive!.verified(batch,SFX_WORKFLOW.version+brief+question,()=>originalDirector.analyzeFrames(batch,modelContract+question,signal),raw=>readStrike(raw,batch,actor,anchor,lo,hi));
        },{preserveDensity:true});
        await writeJson(path.join(outputDir,`analysis-contact-${i+1}.json`),{eventId:event.id,originalStart:anchor,originalQuery:event.query,times:images.map(f=>f.start),review:trace});
        applyStrike(actions,event,trace,images,duration,previous,next);
        if(!trace.identified||trace.confidence<.7)warnings.push(`${event.start} 秒发力物体或接触依据不清晰，请复核。`);
        if(trace.outcome==='hit'||trace.outcome==='environment')refinedContacts++;
        return;
      }
      const attackOutcome = isAttackEvent(event) && event.phase !== "contact";
      const nextReaction=adaptive&&attackOutcome&&event.contactOutcome==='uncertain'?actions.find(e=>isTargetReactionEvent(e)&&e.actor===event.targetActor&&e.start>=event.end-.1&&e.start<=event.end+.3):undefined;
      const contactAnchor = hitTime(event) ?? nextReaction?.start ?? (attackOutcome ? (event.start + event.end) / 2 : event.start);
      const start = Math.max(0, contactAnchor - .5), end = Math.min(duration, contactAnchor + .55);
      // Target outcome needs both sides of the contact, not an attacker-only crop.
      const region=attackOutcome || event.contactOutcome !== undefined ? undefined : regions.find((r:z.infer<typeof regionSchema>)=>r.actor===event.actor);
      const contactDir=path.join(outputDir,"frames",`contact-${i+j+1}`);
      const closeFrames = region&&media.sampleRegionFrames
        ? await media.sampleRegionFrames(video,start,end,SFX_WORKFLOW.timing.contactFps,contactDir,region,signal)
        : await media.sampleFrames!(video,start,end,SFX_WORKFLOW.timing.contactFps,contactDir,signal,1024);
      const checkContact=async(images:Scene[],individual=false)=>{
      const prompt = (individual?'相邻帧独立核对。逐张看完整图片左上角的绝对时间，比较接触部位和前后间隙，以首次出现的接触而非已经弹离或停止的帧为准。':'')+`逐帧复核这一条接触事件：首次触地闪光与回弹帧要区分。${JSON.stringify({ id: event.id, start: event.start, end:event.end,type: event.type, description: event.description, actor: event.actor,distance:event.distance,importance:event.importance,contactOutcome:event.contactOutcome,targetActor:event.targetActor,contactTime:event.contactTime })}。${guardrails}\n${region?'这是角色局部放大图，距离仍沿用原全景判断。':''}${adaptive?"区别预警亮线、武器实际挥动与随后命中。不凭预警亮线认定已经出手。若跨段命中，请以当前画面的首次真实接触为准。":""}逐张比较最后一张悬空帧与第一张实际接触帧，在evidence写明两张时间和接触部位。阴影重叠、拳头接近地面、身体最低点或随后压实都不能替代首次接触；无法看到接触时明确visible=false，不沿用原时间猜测。\n返回JSON {"visible":true,"start":0.0,"end":0.0,"confidence":0.8,"evidence":"中文说明最后悬空与首次实际接触/地面破裂/命中闪光证据",${spatialShape}}。攻击结果另返回contactOutcome=hit/miss/uncertain，命中时返回targetActor与targetDistance，contactTime取start；环境接触不填这些角色命中字段。没有看到接触时visible=false；明确挥空写miss，遮挡无法判断写uncertain。不要替换成另一角色的动作。start/end整片绝对时间，精确按画面标签，end>start。`;
      const ask=()=>director.analyzeFrames(images,prompt,signal);
      const validate=(result:unknown)=>{
      const review = z.object({ visible: z.boolean(), start: z.number().finite().optional(), end: z.number().finite().optional(), confidence: z.number().min(0).max(1).optional(), evidence: z.string().max(2000),distance:DistanceSchema.optional(),importance:ImportanceSchema.optional(), ...ContactFields }).parse(result);
      if (review.visible&&(review.start===undefined||review.start<start||review.start>=end||review.end===undefined||review.end<=review.start))throw new TimingAnswerError("接触点复核返回了窗口外时间");
      return review;
      };
      return adaptive?adaptive.verified(images,SFX_WORKFLOW.version+brief+prompt.replace(event.id,'current'),ask,validate):validate(await ask());
      };
      let review=adaptive?await adaptive.run(`3/4 接触点复核 ${i+1}/${contacts.length}`,closeFrames,frames=>checkContact(frames),{preserveDensity:true}):await checkContact(closeFrames);
      // Resolve small disagreements on contact timing with individually labelled images, never a fixed time shift.
      const initial=review;
      if(adaptive&&review.visible&&review.start!==undefined&&!attackOutcome&&Math.abs(review.start-contactAnchor)>.012&&Math.abs(review.start-contactAnchor)<.115){
        const middle=(review.start+contactAnchor)/2;
        const adjacent=closeFrames.filter(f=>Math.abs(f.start-middle)<.143).slice(0,9);
        if(adjacent.length>=4){
          try{
            const precise=await checkContact(adjacent,true);
            if(precise.visible&&adjacent.some(f=>Math.abs(f.start-(precise.start??-1))<.002))review=precise;
          }catch(error){
            signal?.throwIfAborted();
            if(!recovery(error))throw error;
            warnings.push('相邻帧补充判断未完成，已保留密集画面确认的 '+initial.start+' 秒接触点。');
          }
        }
      }
      await writeJson(path.join(outputDir, `analysis-contact-${i + j + 1}.json`), { eventId: event.id, originalStart: event.start, initial, review });
      if (!review.visible) { event.confidence = Math.min(event.confidence, .35); event.evidence = `密集帧未确认接触：${review.evidence}`; if (event.contactOutcome !== undefined || isAttackEvent(event)) { event.contactOutcome = review.contactOutcome === "miss" ? "miss" : "uncertain"; event.contactEvidence = review.evidence; } return; }
      if (review.start === undefined || review.end === undefined) throw new TimingAnswerError("接触点复核缺少时间");
      const motion = ["motion", "preparation", "sustain"].includes(event.phase || "") && !isTargetReactionEvent(event);
      if(adaptive&&motion&&review.start>=event.start&&review.start>event.end)event.end=round(Math.min(duration,review.start+.001));
      if (!motion) { event.start = round(review.start); event.end = round(Math.min(duration, Math.max(review.end, event.start + .05))); }
      if (event.contactOutcome !== undefined || review.contactOutcome !== undefined || event.contactTime !== undefined) {
        event.contactTime = round(review.start);
        event.contactOutcome = review.contactOutcome || event.contactOutcome;
        event.targetActor = review.targetActor || event.targetActor;
        event.contactEvidence = review.contactEvidence || review.evidence;
        if (review.targetDistance) event.targetDistance = review.targetDistance;
      }
      event.confidence = Math.min(event.confidence, review.confidence ?? event.confidence); event.evidence = review.evidence; event.timingPrecision = 1 / 30;
      if(review.distance)event.distance=review.distance;
      if(review.importance)event.importance=review.importance;
      refinedContacts++;
    }));
    for (const result of results) if (result.status === "rejected") {
      signal?.throwIfAborted(); if(adaptive&&!recovery(result.reason))throw result.reason; warnings.push(`局部接触复核失败，保留初次点位待复核：${String(result.reason instanceof Error ? result.reason.message : result.reason).slice(0, 200)}`);
    }
  }
  if(independent)await compareStrikes(actions,{frames,inventory,regions,media,video,duration,outputDir,adaptive:adaptive!,director:originalDirector,warnings,signal});
  signal?.throwIfAborted(); progress(options.musicEnabled === false
    ? "AI 4/4：合并跨段事件与画面证据"
    : "AI 4/4：合并跨段事件、整理音乐点位与画面证据");
  const modelAuthoritative = isModelDriven(director.model);
  let events = modelAuthoritative ? preserveModelEvents([overviewEvents, actions]) : normalizeContactEvents(mergeWindowEvents([overviewEvents, actions]), duration);
  let descriptionReview:import('./CreativeBrief.js').DescriptionReview|undefined;
  if(descriptionConstraints){
    const reviewed:SoundEvent[][]=[],missing:Array<{requirementId:string;reason:string}>=[];
    for(let start=0;start<duration;start+=6){
      const end=Math.min(duration,start+6);
      progress(`AI 描述逐项复核：${start}–${end} 秒`);
      const selected=frames.filter(f=>f.start>=Math.max(0,start-.2)&&f.start<Math.min(duration,end+.2));
      const checkBrief=(images:Scene[])=>reviewDescriptionWindow(director,images,events.filter(e=>e.start>=start&&e.start<end),descriptionConstraints,duration,start,end,eventShape,signal);
      const result=adaptive?await adaptive.run(`描述复核 ${start}–${end} 秒`,spreadFrames(selected,45),checkBrief):await checkBrief(selected);
      if(result.repairCount)warnings.push(`描述逐项复核 ${start}–${end} 秒：首次返回未通过校验，已重新审核该窗口并通过；未放宽描述范围。`);
      reviewed.push(result.events);missing.push(...result.missing);
    }
    events=modelAuthoritative ? preserveModelEvents(reviewed) : normalizeContactEvents(mergeWindowEvents(reviewed), duration, { synthesize: false });
    descriptionReview={constraints:descriptionConstraints,requirements:descriptionConstraints.requirements.filter(r=>r.requiresSound).map(r=>{
      const matches=events.filter(e=>e.descriptionRequirementIds?.includes(r.id));
      return {...r,eventIds:matches.map(e=>e.id),status:matches.length?'located' as const:'not-visible' as const,reason:matches.length?'AI 已按画面定位':missing.filter(m=>m.requirementId===r.id).map(m=>m.reason).join('；')||'未确认对应画面动作，请检查说明或补充定位'};
    })};
    for(const r of descriptionReview.requirements)if(r.status!=='located')warnings.push(`描述要求未覆盖：${r.text}（${r.reason}）`);
    await writeJson(path.join(outputDir,'description-review.json'),descriptionReview);
  }
  const beforeAuthority = events;
  const authorityReport = { modelAuthoritative, localSemanticEdits: false, note: modelAuthoritative ? `${director.model || "所选模型"} 返回的事件清单原样保留；本地只做 schema、时间、关联和输出模式校验。` : "旧流程保留本地规则兼容。" };
  // Every supported gateway model is the semantic director. Do not prune,
  // merge, focus, or consolidate its event list locally. This keeps Gemini and
  // Astra behavior aligned; local rules remain only for legacy/manual mode.
  const directorFocus = modelAuthoritative ? { events, merged: 0, omitted: [], combined: [] } : applyDirectorFocus(events);
  if (!modelAuthoritative) events = directorFocus.events;
  const focus = modelAuthoritative ? { events, consolidated: 0 } : consolidateIncidentalDebris(events);
  if (!modelAuthoritative) events = focus.events;
  if (!modelAuthoritative && focus.consolidated > 0) warnings.push(`已将 ${focus.consolidated} 个同一碎石/碎屑段落合并为克制的细节段，避免细碎声音抢占关键动作。`);
  if(modelAuthoritative&&contacts.length>refinedContacts)warnings.push(`关键接触有 ${contacts.length-refinedContacts} 项未能通过密集帧确认，需人工核对时间与命中结果。`);
  if (!descriptionConstraints && options.musicEnabled !== false && !events.some(e => e.category === "music")) warnings.push("模型未给出可靠的音乐结构，音乐点位留空，可在时间线添加。");
  const report = { descriptionReview, authority: authorityReport, workflow: modelAuthoritative?`${director.model || "model"}-independent-v3` : "d-director-sparse-key-points-overview-window-focus-audit-v1", model: director.model || process.env.SFX_CCSWITCH_MODEL || SFX_WORKFLOW.model, windows: modelAuthoritative?completedWindows||1:windows.length, refinedContacts, timingNote: modelAuthoritative?`${director.model || "模型"} 全片分析：${overviewFrames.length} 帧全片理解${completedWindows?`，${completedWindows} 段独立声音编排`:""}，自动调整 ${adaptive?.adjustments || 0} 次，复用 ${adaptive?.reused || 0} 项已核对判断，关键接触按最高每秒 30 帧复核，确认 ${refinedContacts}/${contacts.length} 个。`:`D版规则：识别阶段保持全片覆盖，生成阶段先保留预警、蓄力、释放、真实命中、受击和发声动作，再把同一连续动作的低价值细节合并并限制密度；完成${focusedWindows}个角色局部复查、${reviewWindows.length}个12 FPS短窗查漏纠错，接触点与攻击命中结果用30 FPS模型复核；画面采样精度不等于判断准确率，仍需试听复核。` };
  await writeJson(path.join(outputDir, "analysis-review.json"), { ...report, context, warnings, events, ...(directorFocus.merged || directorFocus.omitted.length || focus.consolidated ? { beforeFocus: beforeAuthority, combined: directorFocus.combined, omitted:directorFocus.omitted } : {}) });
  return { events, scenes: overviewFrames, warnings, report };
}


















