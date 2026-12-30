import {createHash} from 'node:crypto';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {z} from 'zod';
import {GatewayFailure} from './ModelGatewayError.js';
import {ModelAnswerError} from './ModelAnswer.js';
import {taskCheckpoint,taskSignal} from './TaskControl.js';
import {writeJson} from './SfxRunStore.js';
import {round,type Scene} from './models.js';

/** Keep original stamped images (including the last one), never renumber a time slice. */
export function spreadFrames(frames:Scene[],limit:number){
  if(frames.length<=limit)return frames;
  return Array.from({length:limit},(_,i)=>frames[Math.round(i*(frames.length-1)/(limit-1))]);
}
export type Span={start:number;end:number};
export function reducedEvidenceFrames(frames:Scene[],maxRecoveryFrames=96){
  if(frames.length<=maxRecoveryFrames)return frames;
  const count=Math.max(48,Math.min(maxRecoveryFrames,Math.ceil(frames.length*.55)));
  return spreadFrames(frames,count);
}
export class TimingAnswerError extends Error {}
export function recovery(error:unknown):{reason:string;wait:number}|undefined{
  if(error instanceof GatewayFailure){
    if(error.status===401||error.status===403)return;
    if(error.status===413||error.code==='context_length_exceeded')return {reason:'画面请求过大',wait:error.retryAfterMs??0};
    if([502,503,504,408].includes(error.status)||error.status===429&&error.retryAfterMs!==undefined){
      if((error.retryAfterMs??0)>2_147_000_000)return;
      return {reason:`网关暂不可用 HTTP ${error.status}`,wait:Math.max(error.retryAfterMs??0,3000)};
    }
    return;
  }
  if(error instanceof ModelAnswerError||error instanceof TimingAnswerError||error instanceof z.ZodError||error instanceof Error&&error.message.startsWith('模型事件格式无效'))return {reason:'模型返回不完整或时间无效',wait:0};
  if(error instanceof Error&&error.cause)return recovery(error.cause);
  if(error instanceof Error&&['ECONNRESET','ETIMEDOUT','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT'].includes((error as NodeJS.ErrnoException).code||''))return {reason:'连接中断',wait:3000};
}

/** Only a failed unit is replanned. Caller owns the retry count, never a job deadline. */
export async function prepareRecovery(error:unknown,attempt:number,step:string,progress:(text:string)=>void,signal?:AbortSignal){
  const abort=taskSignal(signal);
  abort?.throwIfAborted();
  const action=recovery(error);
  if(!action||attempt>=2)throw error;
  const wait=action.wait?Math.max(action.wait,3000*3**attempt):0;
  progress(`${action.reason}，${wait?`等待 ${Math.ceil(wait/1000)} 秒后`:''}${step}`);
  if(wait)await delay(wait,undefined,{signal:abort});
  await taskCheckpoint();abort?.throwIfAborted();
}

export class AdaptiveAnalysis {
  readonly steps:Array<{stage:string;frames:number;start:number;last:number;attempt:number;status:string}>=[];
  constructor(private dir:string,private progress:(text:string)=>void,private signal?:AbortSignal,private resumeDir?:string){}
  reused=0;
  async previousPlan(){
    if(!this.resumeDir)return [];
    try{
      const text=await fs.readFile(path.join(this.resumeDir,'analysis-strategy.json'),'utf8');
      return z.array(z.object({stage:z.string(),frames:z.number().int().positive(),status:z.string()})).parse(JSON.parse(text));
    }catch{return [];}
  }
  // Only explicitly resumed jobs may read another run's answers. The caller
  // validates the answer against the current schema before it is persisted.
  async verified<T>(images:Scene[],prompt:string,ask:()=>Promise<unknown>,validate:(raw:unknown)=>T){
    const hash=createHash('sha256').update(prompt);
    for(const image of images){
      hash.update(JSON.stringify([image.start,image.end]));
      if(image.thumbnail&&path.isAbsolute(image.thumbnail))hash.update(await fs.readFile(image.thumbnail));
    }
    const file=path.join('analysis-checkpoints',hash.digest('hex')+'.json');
    let raw:unknown;
    if(this.resumeDir){
      try{raw=JSON.parse(await fs.readFile(path.join(this.resumeDir,file),'utf8'));validate(raw);}
      catch{raw=undefined;}
      if(raw!==undefined){this.reused++;this.progress('AI 已读取本机上次完成的画面判断');}
    }
    this.signal?.throwIfAborted();
    if(raw===undefined)raw=await ask();
    this.signal?.throwIfAborted();
    const result=validate(raw);
    await writeJson(path.join(this.dir,file),raw);
    return result;
  }
  get adjustments(){return this.steps.filter(s=>s.status==='调整').length;}
  async run<T>(stage:string,frames:Scene[],work:(images:Scene[],attempt:number)=>Promise<T>,options:{split?:(attempt:number)=>Promise<T>;preserveDensity?:boolean;maxRecoveryFrames?:number}={},attempt=0,networkRetries=0):Promise<T>{
    await taskCheckpoint();this.signal?.throwIfAborted();
    if(!frames.length)throw new Error(`${stage}未取得有效画面`);
    const step={stage,frames:frames.length,start:frames[0].start,last:frames.at(-1)!.start,attempt,status:'分析中'};
    this.steps.push(step);
    const save=()=>writeJson(path.join(this.dir,'analysis-strategy.json'),this.steps);
    await save();
    this.progress(`AI ${stage}（${frames.length} 帧${networkRetries?`，重试 ${networkRetries}/2`:attempt?`，调整 ${attempt}/2`:''}）`);
    let result:T;
    try{
      result=await work(frames,attempt);
      this.signal?.throwIfAborted();
    }catch(error){
      step.status='失败';await save();
      const split=options.split&&frames.length>8&&(!(error instanceof GatewayFailure)||error.status===413||error.code==='context_length_exceeded'||frames.length>48)?options.split:undefined;
      const transient=error instanceof GatewayFailure&&[408,429,502,503,504].includes(error.status);
      const budget=transient&&!split?networkRetries:attempt;
      // Keep the first retry identical so a transient gateway hiccup does not
      // change the model's evidence. If it fails again, reduce only the number
      // of visual evidence frames while keeping the complete absolute timeline.
      // This is transport recovery, never semantic time segmentation.
      const degrade=Boolean(options.preserveDensity&&transient&&!split&&networkRetries>=1&&frames.length>(options.maxRecoveryFrames??96));
      const next=degrade
        ? reducedEvidenceFrames(frames,options.maxRecoveryFrames??96)
        : options.preserveDensity||options.split&&!split
          ? frames
          : spreadFrames(frames,Math.max(2,Math.ceil(frames.length/2)));
      const end=frames.at(-1)!.start.toFixed(3);
      const label=split
        ? `拆分${stage}，分别核对`
        : degrade
          ? `整片视觉证据降采样重试${stage}（${next.length} 帧，仍覆盖 0–${end} 秒）`
          : `${next===frames?'重试':'重新组织'}${stage}（${next.length} 帧）`;
      await prepareRecovery(error,budget,label,m=>this.progress(`AI ${m}`),this.signal);
      step.status='调整';await save();
      if(split)return split(attempt+1);
      return this.run(stage,next,work,options,transient?attempt:attempt+1,transient?networkRetries+1:networkRetries);
    }
    step.status='完成';await save();return result;
  }
}
