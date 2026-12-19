import {promises as fs} from "node:fs";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {AssetSchema,type AudioLibraryIndex,SfxError} from "./models.js";
import {AudioLibraryIndexer} from "./AudioLibraryIndexer.js";
import {preferenceKey,preferencePath} from "./LibraryPreferences.js";
import {eligibleAssets} from "./AssetExclusions.js";

type Options={checkChanges?:boolean;refresh?:boolean;signal?:AbortSignal;progress?:(count:number)=>void;waiting?:(minutes:number)=>void};
type Scan=(directory:string,previous?:AudioLibraryIndex,progress?:(count:number)=>void,signal?:AbortSignal)=>Promise<AudioLibraryIndex>;
type Pending={promise:Promise<void>;controller:AbortController;listeners:Set<(count:number)=>void>;waitingListeners:Set<(minutes:number)=>void>;users:number};

/** Raw, local-only directory snapshots. Project weights, styles and exclusions never enter this cache. */
export class AudioLibraryCache {
  private pending=new Map<string,Pending>();
  constructor(public root:string,private scan:Scan=(...args)=>new AudioLibraryIndexer().indexDirectory(...args)){}
  private file(directory:string){return path.join(this.root,createHash("sha256").update(preferenceKey(directory)).digest("hex")+".json");}
  // Save directory timestamps including empty subdirectories. Validate each branch
  // before generation; a new file deep in a tree need not touch its root.
  private async directories(root:string,signal?:AbortSignal){
    const queue=[root], snapshot:Record<string,number>=Object.create(null);
    for(let n=0;n<queue.length;){
      signal?.throwIfAborted();
      const batch=queue.slice(n,n+32);n+=batch.length;
      await Promise.all(batch.map(async directory=>{
        try{
          snapshot[directory]=(await fs.stat(directory)).mtimeMs;
          for(const item of await fs.readdir(directory,{withFileTypes:true}))
            if(item.isDirectory()&&!item.isSymbolicLink()&&path.resolve(directory,item.name)!==path.resolve(this.root))queue.push(path.join(directory,item.name));
        }catch{snapshot[directory]=-1;}
      }));
    }
    return snapshot;
  }
  private async changed(root:string,signal?:AbortSignal){
    try{
      const previous=JSON.parse(await fs.readFile(this.file(root)+'.dirs','utf8')) as Record<string,number>;
      if(!Object.hasOwn(previous,root))return true;
      const entries=Object.entries(previous);
      for(let n=0;n<entries.length;n+=32){
        signal?.throwIfAborted();
        const changes=await Promise.all(entries.slice(n,n+32).map(async ([dir,stamp])=>{ try { return (await fs.stat(dir)).mtimeMs!==stamp; } catch { return true; } }));
        if(changes.some(Boolean))return true;
      }
      return false;
    }catch{signal?.throwIfAborted();return true;}
  }
  private async read(directory:string):Promise<AudioLibraryIndex|undefined>{
    const legacy=path.join(this.root,createHash("sha256").update(directory).digest("hex")+".json");
    for(const file of new Set([this.file(directory),legacy])){
      try {
        const raw=JSON.parse(await fs.readFile(file,"utf8"));
        if(raw.version!==1||typeof raw.root!=="string"||preferenceKey(raw.root)!==preferenceKey(directory)||!Number.isFinite(Date.parse(raw.generatedAt))||!Array.isArray(raw.assets)||!Array.isArray(raw.warnings)||raw.warnings.some((w:unknown)=>typeof w!=="string"))continue;
        // Validate records without constructing a second full-library Zod clone.
        for(const asset of raw.assets)AssetSchema.parse(asset);
        // Adopt earlier raw-path cache names without copying a huge JSON file.
        // Subsequent path spelling/case variants can then use the canonical key.
        if(file!==this.file(directory))await fs.link(file,this.file(directory)).catch(()=>{});
        return {version:1,root:raw.root,generatedAt:raw.generatedAt,warnings:raw.warnings,assets:eligibleAssets(raw.assets)};
      }catch{/* missing or invalid snapshot: scan again */}
    }
  }
  async get(value:string,options:Options={}):Promise<{index:AudioLibraryIndex;source:"cache"|"scan"}>{
    options.signal?.throwIfAborted();
    const directory=preferencePath(value),key=preferenceKey(directory);
    try{if(!(await fs.stat(directory)).isDirectory())throw new Error();}catch{throw new SfxError(`素材库目录不存在或无法访问：${directory}`);}
    options.signal?.throwIfAborted();
    let job=this.pending.get(key);
    if(!job){
      const previous=await this.read(directory);options.signal?.throwIfAborted();
      job=this.pending.get(key);
      const stale=!job&&!options.refresh&&previous&&options.checkChanges&&await this.changed(directory,options.signal);
      job=this.pending.get(key);
      if(!job&&!options.refresh&&!stale&&previous)return {index:previous,source:"cache"};
      if(!job){
        const controller=new AbortController();
        job={promise:Promise.resolve(),controller,listeners:new Set(),waitingListeners:new Set(),users:0};
        const current=job;
        current.promise=(async()=>{
          // Large/network libraries have no scan deadline. Inactivity is only
          // advisory: enumerating one huge directory may produce no files yet.
          let lastProgress=Date.now();
          const timer=setInterval(()=>{
            const minutes=Math.floor((Date.now()-lastProgress)/60000);
            if(minutes>=10)for(const listener of current.waitingListeners)listener(minutes);
          },60000);
          timer.unref();
          const temporary=this.file(directory)+"."+randomUUID()+".tmp";
          try{
            const snapshot=options.checkChanges||options.refresh?await this.directories(directory,controller.signal):undefined;
            const index=await this.scan(directory,previous,count=>{lastProgress=Date.now();for(const listener of current.listeners)listener(count);},controller.signal);
            controller.signal.throwIfAborted();
            const raw={version:1,root:index.root,generatedAt:index.generatedAt,assets:index.assets,warnings:index.warnings,files:index.assets.length};
            await fs.mkdir(this.root,{recursive:true});await fs.writeFile(temporary,JSON.stringify(raw));
            controller.signal.throwIfAborted();await fs.rename(temporary,this.file(directory));
            if(snapshot)await fs.writeFile(this.file(directory)+'.dirs',JSON.stringify(snapshot));
          }finally{clearInterval(timer);await fs.rm(temporary,{force:true}).catch(()=>{});}
        })().finally(()=>{if(this.pending.get(key)===current)this.pending.delete(key);});
        this.pending.set(key,current);
        return this.wait(current,directory,options,"scan");
      }
    }
    return this.wait(job,directory,options,"cache");
  }
  private async wait(job:Pending,directory:string,options:Options,source:"cache"|"scan"){
    job.users++;if(options.progress)job.listeners.add(options.progress);
    if(options.waiting)job.waitingListeners.add(options.waiting);
    let abort:()=>void=()=>{};
    try{
      await Promise.race([job.promise,new Promise<never>((_,reject)=>{
        abort=()=>reject(options.signal?.reason||new Error("已取消"));
        options.signal?.addEventListener("abort",abort,{once:true});if(options.signal?.aborted)abort();
      })]);
      options.signal?.throwIfAborted();
      const index=await this.read(directory);if(!index)throw new Error("素材库索引写入后无法读取，请重试");
      return {index,source};
    }finally{
      options.signal?.removeEventListener("abort",abort);if(options.progress)job.listeners.delete(options.progress);
      if(options.waiting)job.waitingListeners.delete(options.waiting);
      if(--job.users===0)job.controller.abort(new Error("索引请求已取消"));
    }
  }
}







