import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import {isAstra} from './WorkflowPolicy.js';
import {runFfmpeg} from './FfmpegBinaries.js';

// The stamped frames carry absolute timestamps. Group them in reading order for Astra.
async function contactSheets(buffers:Buffer[],signal?:AbortSignal){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'spielkiste-frames-'));
  try{
    const files:string[]=[];
    const size=buffers.length>48?36:9;
    for(let start=0;start<buffers.length;start+=size){
      const batch=buffers.slice(start,start+size), cols=size===36?6:batch.length<=4?2:3;
      const file=path.join(dir,`sheet-${start}.jpg`);
      await Promise.all(batch.map((buffer,i)=>fs.writeFile(path.join(dir,`${start+i}.jpg`),buffer)));
      await runFfmpeg(['-v','error','-start_number',String(start),'-i',path.join(dir,'%d.jpg'),'-vf',`scale=${size===36?320:512}:-2,tile=${cols}x${Math.ceil(batch.length/cols)}:nb_frames=${batch.length}`,'-frames:v','1','-q:v','2',file],{cancelSignal:signal});
      files.push(file);
    }
    return await Promise.all(files.map(file=>fs.readFile(file)));
  }finally{await fs.rm(dir,{recursive:true,force:true});}
}
import { Scene } from "./models.js";
import { VideoUnderstandingProvider, VisionEventSchema } from "./SfxVideoAnalyzer.js";
import { z } from "zod";
import { modelJson } from "./ModelUsage.js";
import {modelGatewayError} from './ModelGatewayError.js';
import { DescribedEventsResultSchema, EventTimingResultSchema } from "./EventTiming.js";
import { AiConfigService, readCcSwitchConfigFile, type AiReasoningEffort } from "./SfxAiConfig.js";
import {assertProjectExternalProcessingAllowed,type CreativeBrief} from './CreativeBrief.js';
import {frameEvidence,withOutboundData} from './DataBoundary.js';
import {CONTACT_ANALYSIS_PROMPT} from "./ContactOutcome.js";

export type CcSwitchConfig = { baseUrl: string; model: string; wireApi: "responses" | "chat_completions"; bearer?: string; reasoningEffort?: AiReasoningEffort };

/** Reuses the local CC Switch/Codex OpenAI-compatible gateway without exposing credentials to the browser. */
export class CcSwitchVisionProvider implements VideoUnderstandingProvider {
  readonly kind = "ccswitch" as const;
  constructor(readonly model?: string, readonly reasoningEffort?: AiReasoningEffort,private readonly brief:CreativeBrief={}) {}

  async analyzeFrames(scenes: Scene[], prompt: string, signal?: AbortSignal): Promise<unknown> {
    assertProjectExternalProcessingAllowed(this.brief,'visual');
    signal?.throwIfAborted();
    const config = await readConfig(undefined,this.model,this.reasoningEffort);
    const available = scenes.filter(s => s.thumbnail);
    if (!available.length || available.length > (isAstra(config.model)?600:48)) throw new Error("分析帧数无效，请分段处理。");
    const text = await this.requestFrames(config,available,prompt,signal);
    return JSON.parse(stripJsonFence(text));
  }

  async locateEvent(scenes: Scene[], prompt: string, signal?: AbortSignal): Promise<unknown> {
    assertProjectExternalProcessingAllowed(this.brief,'visual');
    signal?.throwIfAborted();
    const config = await readConfig(undefined, this.model, this.reasoningEffort);
    const available = scenes.filter(s => s.thumbnail);
    if (!available.length || available.length > 48) throw new Error("重新定位需要1–48张带时间的图片。");
    const text = await this.requestFrames(config,available,prompt,signal);
    return EventTimingResultSchema.parse(JSON.parse(stripJsonFence(text)));
  }

  async locateEvents(scenes: Scene[], prompt: string, signal?: AbortSignal): Promise<unknown> {
    assertProjectExternalProcessingAllowed(this.brief,'visual');
    signal?.throwIfAborted();
    const config = await readConfig(undefined, this.model, this.reasoningEffort);
    const available = scenes.filter(s => s.thumbnail);
    if (!available.length || available.length > 48) throw new Error("描述式补声需要1–48张带时间的图片。");
    const text = await this.requestFrames(config,available,prompt,signal);
    return DescribedEventsResultSchema.parse(JSON.parse(stripJsonFence(text)));
  }

  async describe(scenes: Scene[], signal?: AbortSignal): Promise<unknown[]> {
    assertProjectExternalProcessingAllowed(this.brief,'visual');
    const config = await readConfig(undefined,this.model,this.reasoningEffort);
    const available = scenes.filter(scene => scene.thumbnail).slice(0, 48);
    if (!available.length) throw new Error("CC Switch 没有可分析的关键帧");
    const prompt = `你是游戏视频音效分析器。下面是按时间顺序抽取的密集关键帧，每张图片对应一个时间范围：${JSON.stringify(available.map(scene => ({ start: scene.start, end: scene.end })))}。
请识别画面中每一个可见动作和声音事件，给出落在对应时间范围内的时间点。攻击动作与命中结果必须分开判断：preparation/motion只表示攻击者动作，contact只表示首次实际接触。只有看到攻击者与目标接触并且目标出现受击动画、后仰、闪光或伤害反馈时，才填写 contactOutcome="hit"、targetActor、contactEvidence 和 contactTime；命中事件还必须生成一个独立的目标受击事件，actor 使用受击目标，sourceAttackEventId 指向攻击事件。挥空填写 contactOutcome="miss"，不要生成受击事件；遮挡或证据不足填写 "uncertain" 并保留人工复核。地面/墙面/落地接触不等于角色受击。
只返回 JSON：{"events":[{"start":0.0,"end":1.0,"type":"sword_swing","description":"人物挥动长剑","query":"sword swing whoosh","category":"whoosh","confidence":0.8,"contactOutcome":"miss"},{"start":1.2,"end":1.4,"type":"boss_hit_react","actor":"boss","phase":"contact","description":"Boss受到攻击后仰","query":"boss body hit reaction","category":"impact","confidence":0.9,"sourceAttackEventId":"攻击事件ID"}]}。
description 使用中文，query 使用简短英文文件名关键词，category 只能是 foley/impact/whoosh/ambience/other，最多 120 个事件；即使置信度较低但动作可见也要保留，时间精确到 0.01 秒。
${CONTACT_ANALYSIS_PROMPT}`;
    const text = await this.requestFrames(config,available,prompt,signal);
    const parsed = z.object({ events: z.array(VisionEventSchema).max(120) }).parse(JSON.parse(stripJsonFence(text)));
    return parsed.events;
  }

  private async requestFrames(config:CcSwitchConfig,scenes:Scene[],prompt:string,signal?:AbortSignal){
    const buffers=await Promise.all(scenes.map(s=>fs.readFile(s.thumbnail!)));
    const tiled=isAstra(config.model)&&buffers.length>1;
    const media=tiled?await contactSheets(buffers,signal):buffers;
    if(tiled)prompt+=`\n以下为时间顺序拼图，每页最多${buffers.length>48?36:9}帧，${buffers.length>48?6:buffers.length<=4?2:3}列，从左至右、从上到下读取，忽略末尾黑色空格。各帧对应的绝对时间（秒）为 ${JSON.stringify(scenes.map(s=>s.start))}。`;
    const images=media.map(buffer=>`data:image/jpeg;base64,${buffer.toString('base64')}`);
    const labels=scenes.map(s=>s.start),frames=buffers.map((buffer,i)=>frameEvidence(buffer,labels[i]));
    return withOutboundData('visual-frames',()=>config.wireApi==='responses'?this.responses(config,prompt,images,signal,tiled?undefined:labels):this.chatCompletions(config,prompt,images,signal,tiled?undefined:labels),frames);
  }

  private headers(config: CcSwitchConfig): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (config.bearer && config.bearer !== "PROXY_MANAGED") headers.authorization = `Bearer ${config.bearer}`;
    return headers;
  }

  private async responses(config: CcSwitchConfig, prompt: string, images: string[], signal?: AbortSignal, labels?: number[]): Promise<string> {
    const { response, body } = await modelJson(`${config.baseUrl.replace(/\/$/, "")}/responses`, {
      method: "POST", headers: this.headers(config), signal,
      body: JSON.stringify({ model: config.model, reasoning: { effort: config.reasoningEffort || "high" }, input: [{ role: "user", content: [{ type: "input_text", text: prompt }, ...images.flatMap((image_url, i) => labels ? [{ type: "input_text", text: `ABSOLUTE TIME ${labels[i].toFixed(3)} seconds` }, { type: "input_image", image_url }] : [{ type: "input_image", image_url }])] }], temperature: 0.1 })
    }, "video-timing", config.model);
    if (!response.ok) throw modelGatewayError(`${config.model} 画面分析 `,body,response.status);
    return extractText(body);
  }

  private async chatCompletions(config: CcSwitchConfig, prompt: string, images: string[], signal?: AbortSignal, labels?: number[]): Promise<string> {
    const { response, body } = await modelJson(`${config.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST", headers: this.headers(config), signal,
      body: JSON.stringify({ model: config.model, reasoning_effort: config.reasoningEffort || "high", temperature: 0.1, messages: [{ role: "user", content: [{ type: "text", text: prompt }, ...images.flatMap((image_url, i) => labels ? [{ type: "text", text: `ABSOLUTE TIME ${labels[i].toFixed(3)} seconds` }, { type: "image_url", image_url: { url: image_url } }] : [{ type: "image_url", image_url: { url: image_url } }])] }] })
    }, "video-timing", config.model);
    if (!response.ok) throw modelGatewayError(`${config.model} 画面分析 `,body,response.status);
    return extractText(body);
  }
}

export async function readConfig(file?: string, modelOverride?:string, reasoningOverride?: AiReasoningEffort): Promise<CcSwitchConfig> {
  const resolved = file?.trim()
    ? await readCcSwitchConfigFile(path.resolve(file), modelOverride, "env")
    : await new AiConfigService().resolve(modelOverride, reasoningOverride);
  return { baseUrl: resolved.baseUrl, model: resolved.model, wireApi: resolved.wireApi, reasoningEffort: reasoningOverride || resolved.reasoningEffort || "high", bearer: resolved.bearer };
}

function extractText(body: unknown): string {
  if(typeof (body as any)?.output_text==="string" && (body as any).output_text.trim())return (body as any).output_text.trim();
  const texts: string[] = [];
  const visit = (value: unknown, fromContent = false) => {
    if (typeof value === "string") return;
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    if (!value || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    for (const key of ["output_text", "text"]) if (typeof object[key] === "string") texts.push(object[key] as string);
    // `content` can be a string in Chat Completions, or an array of typed parts
    // in Responses. Read it once and avoid traversing the same text twice.
    if (typeof object.content === "string") texts.push(object.content);
    else if (object.content !== undefined) visit(object.content, true);
    for (const key of ["output", "choices", "message", "parts"]) if (object[key] !== undefined) visit(object[key], fromContent);
  };
  visit(body);
  const result = texts.join("\n").trim();
  if (!result) throw new Error("CC Switch 没有返回可解析的视觉分析文本");
  return result;
}

function stripJsonFence(value: string): string {
  return value.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
}
