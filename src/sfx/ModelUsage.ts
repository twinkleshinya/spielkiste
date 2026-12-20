import {setTimeout as delay} from "node:timers/promises";
import { Agent } from "undici";
import { checkReportedEffort, ReasoningEffortSchema, reportedEffort, type AiReasoningEffort } from "./ReasoningEffort.js";
import { assertModelRoute, isAstra } from "./WorkflowPolicy.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { writeJson } from "./SfxRunStore.js";
import {taskCheckpoint,taskSignal,trackModelRequest} from './TaskControl.js';
import {ModelAnswerError} from './ModelAnswer.js';
import {gatewayErrorInfo,modelGatewayError} from './ModelGatewayError.js';
import {enforceDataBoundary} from './DataBoundary.js';

type RequestUsage = { phase: string; requestedModel: string; reasoningEffort?: AiReasoningEffort; returnedReasoningEffort: string | null; returnedModel?: string; requestId?: string; startedAt: string; elapsedMs: number; status: number | null; inputTokens: number | null; outputTokens: number | null; cachedInputTokens: number | null;requestBytes?:number;errorCode?:string };
type JobUsage = { version: number; runId: string; operation: string; startedAt: string; elapsedMs: number; success: boolean; phases: { phase: string; elapsedMs: number }[]; requests: RequestUsage[] };
const context = new AsyncLocalStorage<JobUsage>();
const count = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

// Scoped to generation HTTP calls. Do not change the app's global dispatcher.
// Zero disables header/body waiting limits; caller cancellation still applies.
const generationDispatcher = new Agent({headersTimeout: 0, bodyTimeout: 0});
export async function generationFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  await taskCheckpoint();
  enforceDataBoundary(url,init);
  return fetch(url, {...init, signal:taskSignal(init.signal||undefined), dispatcher: generationDispatcher} as RequestInit);
}

/** Only usage counters, request identifiers and timings are persisted. */
export async function modelJson(url: string, init: RequestInit, phase: string, model: string, adaptive = false): Promise<{ response: Response; body: any }> {
  // A slow failure has already occupied the gateway for minutes. Never impose a
  // deadline on a running generation, and retry only quick transient failures.
  const started=Date.now();
  for(let attempt=0;;attempt++){
    await taskCheckpoint();
    const finish=trackModelRequest(attempt>0);
    const result=await modelAttempt(url,init,phase,model,adaptive).finally(finish);
    if(adaptive||!isAstra(model)||attempt>=1||Date.now()-started>=30_000||result.response.headers.has("retry-after")||![502,503,504].includes(result.response.status))return result;
    if(gatewayErrorInfo(result.body,result.response.status).code==='upstream_overloaded')return result;
    await delay(1500,undefined,{signal:taskSignal(init.signal||undefined)});
  }
}
/**
 * Read either Responses SSE or OpenAI Chat Completions SSE.
 * Astra can use the chat-completions wire format through the local CC Switch
 * gateway. That endpoint streams choices[].delta.content, while Responses
 * streams response.completed. Normalize both formats to one response shape.
 */
async function readReply(response:Response,activity:()=>void){
  if(!response.ok||!response.headers.get('content-type')?.includes('text/event-stream'))return response.json().catch(()=>undefined);
  if(!response.body)throw new ModelAnswerError('网关返回空数据流');
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let buffer='';
  let chatModel:string|undefined;
  let chatId:string|undefined;
  let chatCreated:number|undefined;
  let chatText='';
  let chatUsage:any;
  let chatStream=false;
  const partText=(value:any):string=>typeof value==='string'?value:Array.isArray(value)?value.map(partText).join(''):typeof value?.text==='string'?value.text:'';
  try{
    for(;;){
      const {done,value}=await reader.read();
      buffer+=decoder.decode(value,{stream:!done})+(done?'\n\n':'');
      const parts=buffer.split(/\r?\n\r?\n/);buffer=parts.pop()!;
      for(const part of parts){
        const text=part.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
        if(!text||text==='[DONE]')continue;
        let event;try{event=JSON.parse(text);}catch{throw new ModelAnswerError('网关返回不完整的事件');}
        if(event.type!=='ping')activity();
        if(Array.isArray(event.choices)){
          chatStream=true;
          chatId ||= typeof event.id==='string'?event.id:undefined;
          chatModel ||= typeof event.model==='string'?event.model:undefined;
          chatCreated ||= typeof event.created==='number'?event.created:undefined;
          if(event.usage)chatUsage=event.usage;
          for(const choice of event.choices){
            const delta=choice?.delta;
            if(delta?.content!==undefined)chatText+=partText(delta.content);
          }
          continue;
        }
        if(event.type==='response.completed'&&event.response)return event.response;
        if(event.type==='response.failed'||event.type==='error'){
          const error=event.response?.error??event.error??event;
          const status=/overload|server_error|unavailable/i.test(String(error.code))?503:400;
          throw modelGatewayError('模型流式分析',{error},status,response.headers);
        }
        if(event.type==='response.incomplete')throw new ModelAnswerError('模型回复被截断');
      }
      if(done){
        if(chatStream)return {id:chatId,model:chatModel,created:chatCreated,choices:[{index:0,message:{role:'assistant',content:chatText},finish_reason:'stop'}],usage:chatUsage};
        throw new ModelAnswerError('模型连接在返回完整结果前中断');
      }
    }
  }finally{await reader.cancel().catch(()=>undefined);}
}async function modelAttempt(url:string,init:RequestInit,phase:string,model:string,adaptive:boolean){
  const started = Date.now();
  const entry: RequestUsage = { phase, requestedModel: model, returnedReasoningEffort: null, startedAt: new Date(started).toISOString(), elapsedMs: 0, status: null, inputTokens: null, outputTokens: null, cachedInputTokens: null };
  try {
    if(typeof init.body==='string')entry.requestBytes=Buffer.byteLength(init.body);
    const request = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const effort = ReasoningEffortSchema.safeParse(request?.reasoning?.effort ?? request?.reasoning_effort);
    if (effort.success) entry.reasoningEffort = effort.data;
  } catch { /* Usage recording must never prevent a model request. */ }
  try {
    // A silent connection can stay established after an upstream failure. Only
    // restart that exchange. Progress events reset the inactivity interval.
    const idle=new AbortController();
    const timer=adaptive?setTimeout(()=>idle.abort(new ModelAnswerError('模型连接长时间没有返回进度')),8*60_000):undefined;
    let response:Response,body:any;
    try{
      response=await generationFetch(url,adaptive?{...init,signal:init.signal?AbortSignal.any([init.signal,idle.signal]):idle.signal}:init);
      entry.status=response.status;
      timer?.refresh();
      body=await readReply(response,()=>timer?.refresh());
      idle.signal.throwIfAborted();
    }catch(error){
      taskSignal(init.signal||undefined)?.throwIfAborted();
      if(idle.signal.aborted){entry.errorCode='upstream_idle';throw idle.signal.reason;}
      throw error;
    }finally{clearTimeout(timer);}
    if(!response.ok)entry.errorCode=gatewayErrorInfo(body,response.status).code;
    entry.requestId = response.headers.get("x-request-id") || response.headers.get("request-id") || (typeof body?.id === "string" ? body.id : undefined);
    if (typeof body?.model === "string") entry.returnedModel = body.model;
    if (response.ok && entry.returnedModel) assertModelRoute(model, entry.returnedModel, "网关返回");
    if (response.ok && !entry.returnedModel) throw new Error(`网关未返回所请求的 ${model} 型号，已停止本次请求`);
    if (response.ok) entry.returnedReasoningEffort = reportedEffort(body);
    const usage = body?.usage || body?.usageMetadata;
    entry.inputTokens = count(usage?.input_tokens ?? usage?.prompt_tokens ?? usage?.promptTokenCount);
    entry.outputTokens = count(usage?.output_tokens ?? usage?.completion_tokens ?? usage?.candidatesTokenCount);
    entry.cachedInputTokens = count(usage?.input_tokens_details?.cached_tokens ?? usage?.prompt_tokens_details?.cached_tokens ?? usage?.cachedContentTokenCount);
    if (entry.reasoningEffort) checkReportedEffort(entry.reasoningEffort, entry.returnedReasoningEffort);
    await taskCheckpoint();
    return { response, body };
  } finally { entry.elapsedMs = Date.now() - started; context.getStore()?.requests.push(entry); }
}

export async function usagePhase<T>(phase: string, work: () => Promise<T>): Promise<T> {
  await taskCheckpoint();
  const started = Date.now();
  try { const result=await work();await taskCheckpoint();return result; }
  finally { context.getStore()?.phases.push({ phase, elapsedMs: Date.now() - started }); }
}

export async function withModelUsage(runId: string, outputDir: string, operation: string, work: () => Promise<void>) {
  const started = Date.now();
  const report: JobUsage = { version: 1, runId, operation, startedAt: new Date(started).toISOString(), elapsedMs: 0, success: false, phases: [], requests: [] };
  await context.run(report, async () => {
    try { await work(); report.success = true; }
    finally {
      report.elapsedMs = Date.now() - started;
      const known = report.requests.filter(r => r.inputTokens !== null && r.outputTokens !== null);
      const summary = { ...report, completedAt: new Date().toISOString(), totals: {
        requests: report.requests.length, requestsWithUsage: known.length, requestsMissingUsage: report.requests.length - known.length,
        inputTokens: known.reduce((sum, r) => sum + r.inputTokens!, 0), outputTokens: known.reduce((sum, r) => sum + r.outputTokens!, 0),
        cachedInputTokens: report.requests.reduce((sum, r) => sum + (r.cachedInputTokens ?? 0), 0)
      }, note: "reasoningEffort 为请求档位，returnedReasoningEffort 为网关回报，null 表示未回报。Token来自本任务API响应；未返回usage的请求明确标缺失，不估算为零。缓存token包含在输入token口径中；不代表公司账单。复用点位及音频缓存不会重复计入旧请求。" };
      await writeJson(path.join(outputDir, "usage-history", `${report.startedAt.replace(/[:.]/g, "-")}-${randomUUID()}.json`), summary);
      await writeJson(path.join(outputDir, "usage-report.json"), summary);
    }
  });
}

