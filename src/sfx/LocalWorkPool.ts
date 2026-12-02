type Waiter={resolve:(release:()=>void)=>void;reject:(error:unknown)=>void;signal?:AbortSignal;abort:()=>void};

/** FIFO resource permits with explicit cancellation and no waiting deadline. */
export class LocalWorkPool {
 private active=0;
 private queue:Waiter[]=[];
 constructor(private readonly limit:number){if(!Number.isInteger(limit)||limit<1)throw Error('Local work capacity must be a positive integer');}
 async run<T>(work:()=>Promise<T>,signal?:AbortSignal):Promise<T>{
  const release=await this.acquire(signal);
  try{signal?.throwIfAborted();return await work();}finally{release();}
 }
 private acquire(signal?:AbortSignal):Promise<()=>void>{
  signal?.throwIfAborted();
  if(this.active<this.limit&&!this.queue.length){this.active++;return Promise.resolve(this.permit());}
  return new Promise((resolve,reject)=>{
   const waiter:Waiter={resolve,reject,signal,abort:()=>{const index=this.queue.indexOf(waiter);if(index<0)return;this.queue.splice(index,1);signal?.removeEventListener('abort',waiter.abort);reject(signal?.reason);}};
   this.queue.push(waiter);signal?.addEventListener('abort',waiter.abort,{once:true});
   if(signal?.aborted)waiter.abort();
  });
 }
 private permit(){
  let released=false;
  return ()=>{
   if(released)return;released=true;this.active--;
   while(this.active<this.limit&&this.queue.length){
    const waiter=this.queue.shift()!;waiter.signal?.removeEventListener('abort',waiter.abort);
    if(waiter.signal?.aborted){waiter.reject(waiter.signal.reason);continue;}
    this.active++;waiter.resolve(this.permit());
   }
  };
 }
}

export const localMediaWork=new LocalWorkPool(3);
export const localLibraryScanWork=new LocalWorkPool(2);
