import {AsyncLocalStorage} from 'node:async_hooks';

const context=new AsyncLocalStorage<TaskControl>();
export class TaskCancelledError extends Error {constructor(){super('本次任务已终止，原版本保持不变');}}
/** Cooperative pause at a safe boundary; cancellation aborts current model/media I/O. */
export class TaskControl {
 readonly controller=new AbortController();
 paused=false;waiting=false;
 private requests=new Map<symbol,{started:number;retry:boolean}>();
 trackRequest(retry:boolean){
  const key=Symbol();this.requests.set(key,{started:Date.now(),retry});
  return ()=>this.requests.delete(key);
 }
 requestProgress(){
  const oldest=this.requests.values().next().value;
  if(!oldest||this.paused||this.controller.signal.aborted)return '';
  const seconds=Math.max(0,Math.floor((Date.now()-oldest.started)/1000));
  return ` · ${oldest.retry?'网关重试中':'等待模型返回'} ${Math.floor(seconds/60)}分${seconds%60}秒${this.requests.size>1?`（${this.requests.size} 个请求）`:''}`;
 }
 private pauseGate?:Promise<void>;
 private wake?:()=>void;
 private stateWrite=Promise.resolve();
 private resuming?:Promise<void>;
 constructor(private onState:(state:'pausing'|'paused'|'running'|'cancelled')=>Promise<void>){}
 private saveState(state:'pausing'|'paused'|'running'|'cancelled'){
  // A resume may arrive while the pause checkpoint is still writing run.json.
  const write=this.stateWrite.then(()=>this.onState(state));
  this.stateWrite=write.catch(()=>{});return write;
 }
 async pause(){this.controller.signal.throwIfAborted();if(this.paused)return;this.paused=true;await this.saveState('pausing');}
 async resume(){
  this.controller.signal.throwIfAborted();if(this.resuming)return this.resuming;if(!this.paused)return;
  const resume=this.saveState('running').then(()=>{this.controller.signal.throwIfAborted();this.paused=false;this.wake?.();});
  this.resuming=resume;
  try{await resume;}finally{if(this.resuming===resume)this.resuming=undefined;}
 }
 async terminate(){this.paused=false;this.controller.abort(new TaskCancelledError());this.wake?.();}
 async checkpoint(){
  this.controller.signal.throwIfAborted();
  while(this.paused){
   if(this.resuming){await this.resuming;this.controller.signal.throwIfAborted();continue;}
   // Install the waiter before yielding to disk I/O, so resume cannot be lost.
   if(!this.pauseGate){
    const wake=new Promise<void>(resolve=>{this.wake=resolve;});this.waiting=true;
    this.pauseGate=this.saveState('paused').then(()=>wake).finally(()=>{
     this.waiting=false;this.wake=undefined;this.pauseGate=undefined;
    });
   }
   await this.pauseGate;this.controller.signal.throwIfAborted();
  }
 }
 run<T>(work:()=>Promise<T>){return context.run(this,work);}
}
export async function taskCheckpoint(){await context.getStore()?.checkpoint();}
export function taskSignal(signal?:AbortSignal){const current=context.getStore()?.controller.signal;return current&&signal?AbortSignal.any([signal,current]):current||signal;}
export function trackModelRequest(retry:boolean){return context.getStore()?.trackRequest(retry);}
