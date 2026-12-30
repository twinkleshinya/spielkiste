import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import {parseModelObject, modelAnswerText} from "./ModelAnswer.js";
import {isAstra} from './WorkflowPolicy.js';
import {runFfmpeg} from './FfmpegBinaries.js';

// The stamped frames carry absolute timestamps. Group them in reading order for Astra.
type ContactSheet = { buffer: Buffer; labels: number[]; startIndex: number };
type PageLabels = number[] | number[][];
async function contactSheets(buffers:Buffer[],labels:number[],signal?:AbortSignal,detail=false):Promise<ContactSheet[]>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'spielkiste-frames-'));
  try{
    const pages:ContactSheet[]=[];
    const dense=!detail&&buffers.length>48;
    const size=detail?9:dense?24:16;
    for(let start=0;start<buffers.length;start+=size){
      const batch=buffers.slice(start,start+size), cols=detail?3:dense?6:buffers.length<=4?2:4;
      const file=path.join(dir,`sheet-${start}.jpg`);
      await Promise.all(batch.map((buffer,i)=>fs.writeFile(path.join(dir,`${start+i}.jpg`),buffer)));
      await runFfmpeg(['-v','error','-start_number',String(start),'-i',path.join(dir,'%d.jpg'),'-vf',`scale=${detail?544:dense?288:384}:${detail?576:dense?320:384}:force_original_aspect_ratio=decrease:force_divisible_by=2,tile=${cols}x${Math.ceil(batch.length/cols)}:nb_frames=${batch.length}`,'-frames:v','1','-q:v',dense?'6':'3',file],{cancelSignal:signal});
      pages.push({buffer:await fs.readFile(file),labels:labels.slice(start,start+batch.length),startIndex:start});
    }
    return pages;
  }finally{await fs.rm(dir,{recursive:true,force:true});}
}
function labelsForPage(labels:PageLabels|undefined,index:number):number[]{
  if(!labels)return [];
  const value=(labels as Array<number|number[]>)[index];
  return Array.isArray(value)?value:[Number(value)];
}
function responsesImageParts(images:string[],labels:PageLabels|undefined){
  return images.flatMap((image_url,i)=>{
    const times=labelsForPage(labels,i);
    return times.length
      ? [{type:'input_text',text:`PAGE ${i+1} ABSOLUTE TIMES ${times.map(time=>time.toFixed(3)).join(', ')}`},{type:'input_image',image_url}]
      : [{type:'input_image',image_url}];
  });
}
function chatImageParts(images:string[],labels:PageLabels|undefined){
  return images.flatMap((image_url,i)=>{
    const times=labelsForPage(labels,i);
    return times.length
      ? [{type:'text',text:`PAGE ${i+1} ABSOLUTE TIMES ${times.map(time=>time.toFixed(3)).join(', ')}`},{type:'image_url',image_url:{url:image_url}}]
      : [{type:'image_url',image_url:{url:image_url}}];
  });
}
import { Scene } from "./models.js";
import { VideoUnderstandingProvider, VisionEventSchema } from "./SfxVideoAnalyzer.js";
import { z } from "zod";
import { astraCompletionTokens, modelJson } from "./ModelUsage.js";
import {modelGatewayError} from './ModelGatewayError.js';
import { DescribedEventsResultSchema, EventTimingResultSchema } from "./EventTiming.js";
import { AiConfigService, readCcSwitchConfigFile, type AiReasoningEffort } from "./SfxAiConfig.js";
import {assertProjectExternalProcessingAllowed,creativeContext,type CreativeBrief} from './CreativeBrief.js';
import {frameEvidence,withOutboundData} from './DataBoundary.js';
import {CONTACT_ANALYSIS_PROMPT} from "./ContactOutcome.js";

export type CcSwitchConfig = { baseUrl: string; model: string; wireApi: "responses" | "chat_completions"; bearer?: string; reasoningEffort?: AiReasoningEffort };

/** Reuses the local CC Switch/Codex OpenAI-compatible gateway without exposing credentials to the browser. */
export class CcSwitchVisionProvider implements VideoUnderstandingProvider {
  readonly supportsWholeFilmVoices=true;
  readonly kind = "ccswitch" as const;
  constructor(readonly model?: string, readonly reasoningEffort?: AiReasoningEffort,private readonly brief:CreativeBrief={}) {}

  async analyzeFrames(scenes: Scene[], prompt: string, signal?: AbortSignal): Promise<unknown> {
    assertProjectExternalProcessingAllowed(this.brief,'visual');
    signal?.throwIfAborted();
    const config = await readConfig(undefined,this.model,this.reasoningEffort);
    const available = scenes.filter(s => s.thumbnail);
    if (!available.length || available.length > (isAstra(config.model)?600:48)) throw new Error("分析帧数无效，请分段处理。");
    if (this.model && config.model !== this.model) throw new Error(`模型路由不一致：请求 ${this.model}，实际配置 ${config.model}`);
    const text = await this.requestFrames(config,available,prompt,signal,isAstra(config.model));
    return parseModelObject(text);
  }

  async locateEvent(scenes: Scene[], prompt: string, signal?: AbortSignal): Promise<unknown> {
    assertProjectExternalProcessingAllowed(this.brief,'visual');
    signal?.throwIfAborted();
    const config = await readConfig(undefined, this.model, this.reasoningEffort);
    const available = scenes.filter(s => s.thumbnail);
    if (!available.length || available.length > 48) throw new Error("重新定位需要1–48张带时间的图片。");
    if (this.model && config.model !== this.model) throw new Error(`模型路由不一致：请求 ${this.model}，实际配置 ${config.model}`);
    const text = await this.requestFrames(config,available,`${prompt}\n当前选择模型：${config.model}。\n用户制作简报（必须遵从）：${creativeContext(this.brief)}`,signal);
    return EventTimingResultSchema.parse(parseModelObject(text));
  }

  async locateEvents(scenes: Scene[], prompt: string, signal?: AbortSignal): Promise<unknown> {
    assertProjectExternalProcessingAllowed(this.brief,'visual');
    signal?.throwIfAborted();
    const config = await readConfig(undefined, this.model, this.reasoningEffort);
    const available = scenes.filter(s => s.thumbnail);
    if (!available.length || available.length > 48) throw new Error("描述式补声需要1–48张带时间的图片。");
    if (this.model && config.model !== this.model) throw new Error(`模型路由不一致：请求 ${this.model}，实际配置 ${config.model}`);
    const text = await this.requestFrames(config,available,`${prompt}\n当前选择模型：${config.model}。\n用户制作简报（必须遵从）：${creativeContext(this.brief)}`,signal);
    return DescribedEventsResultSchema.parse(parseModelObject(text));
  }

  async describe(scenes: Scene[], signal?: AbortSignal): Promise<unknown[]> {
    assertProjectExternalProcessingAllowed(this.brief,'visual');
    const config = await readConfig(undefined,this.model,this.reasoningEffort);
    const available = scenes.filter(scene => scene.thumbnail).slice(0, 48);
    if (!available.length) throw new Error("CC Switch 没有可分析的关键帧");
    const prompt = `你是游戏视频音效分析器。当前选择模型为 ${config.model}，它是本片唯一的画面与事件判断者。下面是按时间顺序抽取的密集关键帧，每张图片对应一个时间范围：${JSON.stringify(available.map(scene => ({ start: scene.start, end: scene.end })))}。
请识别画面中每一个可见动作和声音事件，给出落在对应时间范围内的时间点。攻击动作与命中结果必须分开判断：preparation/motion只表示攻击者动作，contact只表示首次实际接触。只有看到攻击者与目标接触并且目标出现受击动画、后仰、闪光或伤害反馈时，才填写 contactOutcome="hit"、targetActor、contactEvidence 和 contactTime；命中事件还必须生成一个独立的目标受击事件，actor 使用受击目标，sourceAttackEventId 指向攻击事件。挥空填写 contactOutcome="miss"，不要生成受击事件；遮挡或证据不足填写 "uncertain" 并保留人工复核。地面/墙面/落地接触不等于角色受击。
只返回 JSON：{"events":[{"start":0.0,"end":1.0,"type":"sword_swing","description":"人物挥动长剑","query":"sword swing whoosh","category":"whoosh","confidence":0.8,"contactOutcome":"miss"},{"start":1.2,"end":1.4,"type":"boss_hit_react","actor":"boss","phase":"contact","description":"Boss受到攻击后仰","query":"boss body hit reaction","category":"impact","confidence":0.9,"sourceAttackEventId":"攻击事件ID"}]}。
description 使用中文，query 使用简短英文文件名关键词，category 只能是 foley/impact/whoosh/ambience/other，最多 120 个事件；即使置信度较低但动作可见也要保留，时间精确到 0.01 秒。
${CONTACT_ANALYSIS_PROMPT}\n用户制作简报（必须遵从）：${creativeContext(this.brief)}`;
    if (this.model && config.model !== this.model) throw new Error(`模型路由不一致：请求 ${this.model}，实际配置 ${config.model}`);
    const text = await this.requestFrames(config,available,prompt,signal);
    const parsed = z.object({ events: z.array(VisionEventSchema).max(120) }).parse(parseModelObject(text));
    return parsed.events;
  }

  private async requestFrames(config:CcSwitchConfig,scenes:Scene[],prompt:string,signal?:AbortSignal,adaptive=false){
    const buffers=await Promise.all(scenes.map(s=>fs.readFile(s.thumbnail!)));
    const individual=prompt.startsWith('相邻帧独立核对')&&buffers.length<=9;
    const tiled=isAstra(config.model)&&buffers.length>4&&!individual;
    const detail=tiled&&(prompt.startsWith('独立逐击复核')||prompt.startsWith('逐帧复核这一条接触事件'));
    const labels=scenes.map(s=>s.start);
    const pages=tiled
      ? await contactSheets(buffers,labels,signal,detail)
      : buffers.map((buffer,i)=>({buffer,labels:[labels[i]],startIndex:i}));
    const pageLabels:PageLabels|undefined=tiled?pages.map(page=>page.labels):labels;
    if(tiled)prompt+=`\n以下为按时间顺序排列的${pages.length}页拼图。每页图像前会标注 PAGE 编号及该页从左至右、从上到下的绝对时间列表；一页内的时间列表与网格帧一一对应，不能把不同页面的帧混用。先理解全片，再按这些绝对时间输出点位。`;
    if(isAstra(config.model))prompt+='\n最终答案只能包含一个完整 JSON 对象。不要输出进度、前言、Markdown 或额外解释。证据字段简短，按要求的结构返回。';
    const images=pages.map(page=>`data:image/jpeg;base64,${page.buffer.toString('base64')}`);
    const frames=buffers.map((buffer,i)=>frameEvidence(buffer,labels[i]));
    // Streaming is the default for Astra because it keeps long full-film requests`r`n    // alive at the gateway; set SFX_ASTRA_STREAM=0 only for a gateway without`r`n    // reliable Responses SSE. The adaptive retry controller owns retries, so`r`n    // the same request is not submitted twice at this layer.
    const streamAstra = process.env.SFX_ASTRA_STREAM !== "0";
    return withOutboundData('visual-frames',()=>config.wireApi==='responses'
      ?this.responses(config,prompt,images,signal,pageLabels,adaptive&&streamAstra,adaptive)
      :this.chatCompletions(config,prompt,images,signal,pageLabels,adaptive&&streamAstra,adaptive),frames);
  }

  private headers(config: CcSwitchConfig): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (config.bearer && config.bearer !== "PROXY_MANAGED") headers.authorization = `Bearer ${config.bearer}`;
    return headers;
  }

  private async responses(config: CcSwitchConfig, prompt: string, images: string[], signal?: AbortSignal, labels?: PageLabels, stream=false, retryManaged=false): Promise<string> {
    const { response, body } = await modelJson(`${config.baseUrl.replace(/\/$/, "")}/responses`, {
      method: "POST", headers: this.headers(config), signal,
      body: JSON.stringify({ model: config.model, ...(stream?{stream:true}:{}), ...(isAstra(config.model)?{max_completion_tokens:astraCompletionTokens(prompt)}:{}), reasoning: { effort: config.reasoningEffort || "high" }, input: [{ role: "user", content: [{ type: "input_text", text: prompt }, ...responsesImageParts(images,labels)] }], temperature: 0.1 })
    }, "video-timing", config.model, retryManaged);
    if (!response.ok) throw modelGatewayError(`${config.model} 画面分析 `,body,response.status,response.headers);
    return modelAnswerText(body);
  }

  private async chatCompletions(config: CcSwitchConfig, prompt: string, images: string[], signal?: AbortSignal, labels?: PageLabels, stream=false, retryManaged=false): Promise<string> {
    const { response, body } = await modelJson(`${config.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST", headers: this.headers(config), signal,
      body: JSON.stringify({ model: config.model, ...(stream ? { stream: true } : {}), ...(isAstra(config.model)?{max_completion_tokens:astraCompletionTokens(prompt)}:{}), reasoning_effort: config.reasoningEffort || "high", temperature: 0.1, messages: [{ role: "user", content: [{ type: "text", text: prompt }, ...chatImageParts(images,labels)] }] })
    }, "video-timing", config.model, retryManaged);
    if (!response.ok) throw modelGatewayError(`${config.model} 画面分析 `,body,response.status,response.headers);
    return modelAnswerText(body);
  }
}

export async function readConfig(file?: string, modelOverride?:string, reasoningOverride?: AiReasoningEffort): Promise<CcSwitchConfig> {
  const resolved = file?.trim()
    ? await readCcSwitchConfigFile(path.resolve(file), modelOverride, "env")
    : await new AiConfigService().resolve(modelOverride, reasoningOverride);
  return { baseUrl: resolved.baseUrl, model: resolved.model, wireApi: resolved.wireApi, reasoningEffort: reasoningOverride || resolved.reasoningEffort || "high", bearer: resolved.bearer };
}







