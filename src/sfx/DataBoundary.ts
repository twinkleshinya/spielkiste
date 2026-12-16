import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { projectProcessingPolicy, type CreativeBrief } from './CreativeBrief.js';

type FrameEvidence={time:number;sha256:string};
type OutboundKind='anonymous-features'|'visual-frames'|'audio-materials'|'library-metadata'|'full-video'|'style-documents';
type OutboundScope={kind:OutboundKind;frames?:FrameEvidence[]};
type RequestEvidence={kind:OutboundKind;destination:string;path:string;frames?:FrameEvidence[];audioMaterials:boolean;libraryMetadata:boolean;fullVideo:boolean};
type BoundaryReport={version:1;runId:string;operation:string;startedAt:string;completedAt?:string;policy:ReturnType<typeof projectProcessingPolicy>;requests:RequestEvidence[];blocked:{kind:string;reason:string}[];audioMaterialsSent:boolean;libraryMetadataSent:boolean;fullVideoUploaded:boolean;localSteps:string[];note:string};
type BoundaryContext={brief:CreativeBrief;report:BoundaryReport};
const jobs=new AsyncLocalStorage<BoundaryContext>();
const outbound=new AsyncLocalStorage<OutboundScope>();

export function withOutboundData<T>(kind:OutboundKind,work:()=>Promise<T>,frames?:FrameEvidence[]){return outbound.run({kind,frames},work);}
export function frameEvidence(bytes:Buffer,time:number):FrameEvidence{return {time,sha256:createHash('sha256').update(bytes).digest('hex')};}

/** Enforce even on loopback: a local company gateway is still a potential forwarding boundary. */
export function enforceDataBoundary(url:string|URL,init:RequestInit){
  const job=jobs.getStore();if(!job)return;
  const {report}=job,policy=report.policy,scope=outbound.getStore();
  const restricted=!policy.audioAllowed||!policy.internalDataAllowed||policy.framesOnly||!policy.visualAllowed;
  let containsAudio=false,containsVideo=false;
  if(typeof init.body==='string'){
    try{
      const visit=(value:any):void=>{
        if(!value||typeof value!=='object')return;
        if(value.type==='input_audio'||value.input_audio||value.audio_url||value.type==='audio'||/^(?:audio)\//.test(value.mime_type||value.mimeType||''))containsAudio=true;
        if(value.type==='input_file'||value.type==='video_url'||value.file_data||value.file_uri||/^(?:video)\//.test(value.mime_type||value.mimeType||''))containsVideo=true;
        for(const child of Object.values(value))if(typeof child==='object')Array.isArray(child)?child.forEach(visit):visit(child);
      };
      visit(JSON.parse(init.body));
    }catch{/* unclassified payloads below fail closed for private work */}
  }else if(init.body)containsVideo=true;
  const reason=scope?.kind==='anonymous-features' && (policy.privateProject || containsAudio || containsVideo) ? '禁止提交私有项目特征或媒体'
    :containsAudio&&!policy.audioAllowed?'禁止音频素材外发'
    :containsVideo&&(policy.framesOnly||!policy.audioAllowed||!policy.visualAllowed)?'禁止完整视频及原音轨外发'
    :restricted&&!scope?'禁止未分类数据外发'
    :scope?.kind==='visual-frames'&&!policy.visualAllowed?'禁止视频画面外发'
    :scope?.kind==='audio-materials'&&!policy.audioAllowed?'禁止音频素材外发'
    :scope?.kind==='library-metadata'&&(!policy.audioAllowed||!policy.internalDataAllowed)?'禁止素材名称与路径外发'
    :scope?.kind==='style-documents'&&!policy.internalDataAllowed?'禁止内部风格资料外发'
    :scope?.kind==='full-video'&&(policy.framesOnly||!policy.audioAllowed||!policy.visualAllowed)?'禁止完整视频及原音轨外发':undefined;
  if(reason){report.blocked.push({kind:scope?.kind||(containsAudio?'audio-materials':containsVideo?'full-video':'unclassified'),reason});throw new Error(`${reason}，已在网络请求前阻止。本地贴片仍可使用。`);}
  const endpoint=new URL(url);
  const kind=scope?.kind||'style-documents';
  report.requests.push({kind,destination:endpoint.origin,path:endpoint.pathname,frames:scope?.frames,audioMaterials:containsAudio||kind==='audio-materials',libraryMetadata:kind==='library-metadata'||kind==='audio-materials',fullVideo:containsVideo||kind==='full-video'});
}

/** Reports describe requests attempted by this run, not retention policies at a remote service. */
export async function withProjectDataBoundary<T>(brief:CreativeBrief&{id:string},outputDir:string,operation:string,work:()=>Promise<T>):Promise<T>{
  const report:BoundaryReport={version:1,runId:brief.id,operation,startedAt:new Date().toISOString(),policy:projectProcessingPolicy(brief),requests:[],blocked:[],audioMaterialsSent:false,libraryMetadataSent:false,fullVideoUploaded:false,
    localSteps:['素材扫描与索引','本地名称/路径/阶段筛选','本地声学测量与差异比较','FFmpeg裁剪与淡入淡出','本地自动混音','本地预览生成与REAPER导出'],
    note:'requests记录本次工具准备交给网络接口的请求类型及画面时间/哈希，不保存鉴权、音频正文或图片正文。记录发送尝试不证明远端收到、保存或删除；不追溯旧版本。画面及用户手填文字仍会发送至当前公司网关，其后端转发策略需由公司确认。'};
  return jobs.run({brief,report},async()=>{
    try{return await work();}
    finally{
      report.completedAt=new Date().toISOString();report.audioMaterialsSent=report.requests.some(r=>r.audioMaterials);report.libraryMetadataSent=report.requests.some(r=>r.libraryMetadata);report.fullVideoUploaded=report.requests.some(r=>r.fullVideo);
      await fs.mkdir(path.join(outputDir,'data-boundary-history'),{recursive:true});
      const text=JSON.stringify(report,null,2);
      await fs.writeFile(path.join(outputDir,'data-boundary-history',`${report.startedAt.replace(/[:.]/g,'-')}-${randomUUID()}.json`),text);
      const file=path.join(outputDir,'data-boundary-report.json'),temporary=`${file}.${randomUUID()}.tmp`;await fs.writeFile(temporary,text);await fs.rename(temporary,file);
    }
  });
}
