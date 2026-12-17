import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promises as fs,existsSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {appResource} from './RuntimePaths.js';
import {ffmpegBinary,ffprobeBinary} from './FfmpegBinaries.js';
import {writeJson} from './SfxRunStore.js';
import {taskCheckpoint,taskSignal} from './TaskControl.js';
import {SfxError,type SfxRun,type SoundEvent,type SoundPlacement} from './models.js';
import {isAstra,SFX_WORKFLOW} from './WorkflowPolicy.js';
import {planSourceEdit} from './ClipEdit.js';
import {ReaperExporter} from './ReaperExporter.js';
import {reaperWaveFormat} from './ReaperNative.js';
import {planAutoMix} from './AutoMix.js';
import {clipProcessing,placementsForOutputMode} from './SfxRenderer.js';

const resources=()=>appResource('templates','audio-workflow');
export function audioContract(){return JSON.parse(readFileSync(path.join(resources(),'workflow.json'),'utf8'));}
export function usesScore(run:SfxRun){
  return run.workflow?.options.audioWorkflow==='1.0.0' && isAstra(run.workflow.requestedModel) && run.audioOutputMode==='sfx';
}
const read=async(file:string)=>JSON.parse(await fs.readFile(file,'utf8'));
const policy=(run:SfxRun)=>run.workflow?.options.stereoPolicy==='convert'?'convert' as const:'strict' as const;
const roots=(run:SfxRun)=>[...new Set([run.libraryPath,...run.libraryPaths||[],...(run.libraryPreferences||[]).map(x=>x.path)].map(x=>path.resolve(x)))];
type Clock={frames:number;fps:number;duration:number;videoSha256:string};
type Cut={pos:number;length:number;src:number;lead:number;sync:number;converted:boolean;sha256:string;stereoDelta:number;peak:number};
const frameAt=(v:Clock,t:number)=>Math.max(0,Math.min(v.frames-1,Math.round(t*v.fps)));
const ms=(t:number)=>Math.round(t*1000);
const key=(event:string,layer:string,asset:string)=>JSON.stringify([event,layer,asset]);
const suffixes=['inspect','measure','resolve','projects','native','verify','archive'] as const;
async function worker(action:typeof suffixes[number],dir:string,video?:string){
  await taskCheckpoint();
  const signal=taskSignal();signal?.throwIfAborted();
  const ff=ffmpegBinary(),probe=ffprobeBinary();
  const bundled=path.join(path.dirname(ff),'audio-workflow','audio-workflow.exe');
  const packaged=path.isAbsolute(ff)&&existsSync(bundled);
  const py=process.env.SPIELKISTE_PYTHON||(process.platform==='win32'?'py':'python3');
  const args=packaged?[]:[...(py==='py'?['-3.13']:[]),'-B','-X','utf8',path.join(resources(),'scripts','worker.py')];
  await new Promise<void>((resolve,reject)=>{
    const child=spawn(packaged?bundled:py,[...args,action,dir,...video?[video]:[]],{signal,windowsHide:true,shell:false,
      stdio:['ignore','pipe','pipe'],env:{...process.env,FFMPEG_PATH:ff,FFPROBE_PATH:probe,SPIELKISTE_WORKFLOW_ROOT:resources(),OPENBLAS_NUM_THREADS:'1',PYTHONDONTWRITEBYTECODE:'1'}});
    let output='';
    for(const stream of [child.stdout,child.stderr])stream.setEncoding('utf8').on('data',s=>{output=(output+s).slice(-2400);});
    child.once('error',err=>reject(new Error('无法启动本地音频校验组件 '+err.message)));
    child.once('close',code=>code===0?resolve():reject(new Error('音频工作流 '+action+' '+(output.trim().split(/\r?\n/).filter(s=>!s.startsWith('[PYI-')).at(-1)||'退出码 '+code))));
  });
  await taskCheckpoint();
}
export async function inspectClock(run:SfxRun,dir:string):Promise<Clock>{
  const cfg=audioContract();
  if(cfg.workflow.model!==run.workflow?.requestedModel||cfg.workflow.policyVersion!==SFX_WORKFLOW.version||cfg.workflow.sampleRate!==SFX_WORKFLOW.output.sampleRate||cfg.workflow.channels!==SFX_WORKFLOW.output.channels)throw new Error('工程工作流和当前混音策略版本不匹配');
  await fs.mkdir(dir,{recursive:true});
  await worker('inspect',dir,run.videoPath);
  const clock=await read(path.join(dir,'video.json')) as Clock;
  const previous=run.workflow?.options.videoSha256;
  if(previous&&clock.videoSha256!==previous)throw new Error('原视频已变化，请重新分析画面');
  if(run.workflow)Object.assign(run.workflow.options,{videoSha256:clock.videoSha256,frames:clock.frames,fps:clock.fps});
  return clock;
}
export function quantizeScore(events:SoundEvent[],clock:Clock){
  for(const e of events){
    if(e.locked||e.source==='manual')continue;
    const frame=frameAt(clock,e.contactTime??e.start);
    e.start=ms(frame/clock.fps)/1000;
    if(e.contactTime!=null)e.contactTime=e.start;
    e.end=Math.min(clock.duration,Math.max(e.end,e.start+1/clock.fps));
    if(e.direction?.kind==='strike'&&e.contactOutcome==='miss'){
      e.direction.kind='swing';e.category='whoosh';e.type='weapon_swing';e.query='weapon swing whoosh';e.layers=[];e.candidates=[];
    }
  }
}
export async function measureScore(run:SfxRun,events:SoundEvent[],dir:string){
  const v=await inspectClock(run,dir);
  const assets=new Map(run.assets.map(a=>[a.id,a]));
  const layers=events.filter(e=>!e.locked&&!e.muted).flatMap(e=>(e.layers||[]).map(l=>({e,l})));
  const items=layers.flatMap(({e,l})=>l.candidates.flatMap(({assetId})=>{
    const a=assets.get(assetId);if(!a?.usable)return [];
    const frame=frameAt(v,e.start+l.offset),at=frame/v.fps;
    const span=Math.max(40,ms(planSourceEdit(e,l.role,a,v.duration,at).duration));
    return [{key:key(e.id,l.id,a.id),file:a.path,frame,at,delta:0,role:l.role,span}];
  }));
  run.progress='校验候选声道与实际剪辑段，测量素材重音';
  await writeJson(path.join(dir,'candidates.json'),{items,video:v,policy:policy(run),roots:roots(run)});
  await worker('measure',dir);
  const cuts:Record<string,Cut|{error:string}>=await read(path.join(dir,'measured.json'));
  const valid=new Map<string,Cut>();
  for(const {e,l} of layers){
    l.candidates=l.candidates.filter(c=>{
      const id=key(e.id,l.id,c.assetId),cut=cuts[id];
      if(!cut||'error' in cut)return false;
      valid.set(id,cut);return true;
    });
    l.alternatives=[...l.candidates];
  }
  for(const e of events)if(!e.locked)e.candidates=(e.layers||[]).flatMap(l=>l.candidates).slice(0,8);
  if(items.length>valid.size)run.warnings.push('已排除 '+(items.length-valid.size)+' 个格式、声道差异或可用时长不符的候选片段。');
  if(!valid.size&&layers.length&&!events.some(e=>e.locked))throw new SfxError(policy(run)==='strict'?'没有符合要求的原生 48 kHz 双声道 WAV。请增加素材库或选择允许转换后重新分析。':'没有找到可用的非静音素材片段，请检查素材库与筛选条件。');
  return {v,valid};
}
export type Measurements=Awaited<ReturnType<typeof measureScore>>;
export function applyAccents(run:SfxRun,data?:Measurements){
  if(!data)return;
  const {v,valid}=data;
  for(const p of run.placements){
    const e=run.events.find(x=>x.id===p.eventId);
    if(!e||e.locked||p.locked||!p.enabled||e.muted)continue;
    const edit=valid.get(key(e.id,p.layerId||'default',p.assetId));
    if(!edit)throw new Error('所选素材没有有效的声学测量 '+e.description);
    const {pos,src,length,sync,lead,sha256,converted}=edit;
    const frame=frameAt(v,(pos+lead)/1000);
    const fade=Math.min(Math.max(1,ms(p.fadeIn)),Math.floor(length/3),Math.max(5,lead));
    const tail=Math.min(Math.max(1,ms(p.fadeOut)),Math.floor(length/2),Math.max(1,length-lead-5));
    Object.assign(p,{start:pos/1000,sourceOffset:src/1000,duration:length/1000,loop:false,fadeIn:fade/1000,fadeOut:tail/1000,
      accent:{assetId:p.assetId,frame,sync,lead,sha256,converted},sourceEdit:{assetId:p.assetId,sourceOffset:src/1000,duration:length/1000,basis:'local-bounded',reason:'重音对齐画面第 '+frame+' 帧，保留前沿 '+lead+' ms'}});
  }
}
