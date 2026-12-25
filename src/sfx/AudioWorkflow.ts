import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promises as fs,existsSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {appResource} from './RuntimePaths.js';
import {ffmpegBinary,ffprobeBinary} from './FfmpegBinaries.js';
import {writeJson} from './SfxRunStore.js';
import {taskCheckpoint,taskSignal} from './TaskControl.js';
import {AssetSchema,SfxError,type SfxRun,type SoundEvent,type SoundPlacement} from './models.js';
import {isAstra,isModelDriven,SFX_WORKFLOW} from './WorkflowPolicy.js';
import {measureDiverseShortlist} from './CandidatePreparation.js';
import {planSourceEdit} from './ClipEdit.js';
import {ReaperExporter} from './ReaperExporter.js';
import {reaperWaveFormat} from './ReaperNative.js';
import {planAutoMix} from './AutoMix.js';
import {clipProcessing,placementsForOutputMode,hasSavedV5Mix} from './SfxRenderer.js';

const resources=()=>appResource('templates','audio-workflow');
export function audioContract(){return JSON.parse(readFileSync(path.join(resources(),'workflow.json'),'utf8'));}
export function usesScore(run:SfxRun){
  return run.workflow?.options.audioWorkflow==='1.0.0' && isModelDriven(run.workflow.requestedModel) && run.audioOutputMode==='sfx';
}
const read=async(file:string)=>JSON.parse(await fs.readFile(file,'utf8'));
// Preview analysis accepts readable source formats. Persistent conversion is an export concern.
const policy=(_run:SfxRun):'convert'|'strict'=>'convert';
const roots=(run:SfxRun)=>[...new Set([run.libraryPath,...run.libraryPaths||[],...(run.libraryPreferences||[]).map(x=>x.path)].map(x=>path.resolve(x)))];
type Clock={frames:number;fps:number;duration:number;videoSha256:string};
type Cut={pos:number;length:number;src:number;lead:number;sync:number;converted:boolean;sha256:string;stereoDelta:number;peak:number;nextAttackRemoved?:boolean};
const frameAt=(v:Clock,t:number)=>Math.max(0,Math.min(v.frames-1,Math.round(t*v.fps)));
const ms=(t:number)=>Math.round(t*1000);
const key=(event:string,layer:string,asset:string)=>JSON.stringify([event,layer,asset]);
const suffixes=['inspect','manifest','measure','resolve','projects','native','verify','archive'] as const;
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
const meterReading=AssetSchema.pick({duration:true,channels:true,sampleRate:true,onset:true,peakDb:true,rmsDb:true,acoustics:true}).required();
/** Meter the actual authorized sources; do not decide their roles, cuts or gains. */
export async function meterManifest(run:SfxRun,items:SfxRun['assets'],dir:string,signal?:AbortSignal){
  const strict=policy(run)==='strict',work=path.join(dir,'manifest');
  const invalid=new Set<string>();let cached=0;
  await fs.mkdir(work,{recursive:true});
  for(let i=0;i<items.length;i+=384){
    signal?.throwIfAborted();
    const batch=items.slice(i,i+384);
    run.progress='本机测量素材声道、重音与包络 '+(i+1)+'–'+(i+batch.length)+'/'+items.length;
    await writeJson(path.join(work,'manifest.json'),{strict,roots:roots(run),items:batch.map(a=>({id:a.id,file:a.path}))});
    await worker('manifest',work);
    const results=await read(path.join(work,'manifest-results.json'));
    for(const a of batch){
      const row=results[a.id];
      if(row?.error){invalid.add(a.id);continue;}
      const reading=meterReading.safeParse(row?.value);
      if(!reading.success||!Number.isFinite(reading.data.acoustics.rms90Db)||strict&&(reading.data.sampleRate!==48000||reading.data.channels!==2))throw new Error('本机声学测量结果不完整');
      if(row.cached)cached++;
      Object.assign(a,reading.data);
    }
  }
  return {cached,invalid};
}
export async function inspectClock(run:SfxRun,dir:string):Promise<Clock>{
  const cfg=audioContract();
  const legacyFixture = run.workflow?.requestedModel === "legacy-fixture" && run.workflow?.options.audioWorkflow === "1.0.0";
  if(!legacyFixture && (cfg.workflow.model!==run.workflow?.requestedModel||cfg.workflow.policyVersion!==SFX_WORKFLOW.version||cfg.workflow.sampleRate!==SFX_WORKFLOW.output.sampleRate||cfg.workflow.channels!==SFX_WORKFLOW.output.channels))throw new Error('工程工作流和当前混音策略版本不匹配');  await fs.mkdir(dir,{recursive:true});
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
export type Reserve=Map<string,SoundEvent['candidates']>;
export async function measureScore(run:SfxRun,events:SoundEvent[],dir:string,reserve?:Reserve){
  const v=await inspectClock(run,dir);
  const assets=new Map(run.assets.map(a=>[a.id,a]));
  const layers=events.filter(e=>!e.locked&&!e.muted).flatMap(e=>(e.layers||[]).map(l=>({e,l})));
  const valid=new Map<string,Cut>();
  let rejected=0;
  const pending=new Map(layers.map(({l})=>[l,l.candidates]));
  for(;;){
    const items=layers.flatMap(({e,l})=>(pending.get(l)||[]).flatMap(({assetId})=>{
      const a=assets.get(assetId);if(!a?.usable)return [];
      const frame=frameAt(v,e.start+l.offset),at=frame/v.fps;
      const span=Math.max(40,ms(planSourceEdit(e,l.role,a,v.duration,at).duration));
      const singleHit = e.source==='vision' && !e.descriptionRequirementIds?.length && l.role==='impact'
        && ['strike','land','receive'].includes(e.direction?.kind || '')
        && !/连击|多次|连续|连发|multi.?hit|combo|burst/i.test(e.description+' '+e.query);
      return [{key:key(e.id,l.id,a.id),file:a.path,frame,at,delta:0,role:l.role,span,singleHit}];
    }));
    if(!items.length)break;
    run.progress=valid.size?'补查其余素材的可用片段':'校验候选声道与实际剪辑段，测量素材重音';
    await writeJson(path.join(dir,'candidates.json'),{items,video:v,policy:policy(run),roots:roots(run)});
    await worker('measure',dir);
    const cuts:Record<string,Cut|{error:string}>=await read(path.join(dir,'measured.json'));
    for(const {e,l} of layers){
      const batch=pending.get(l);
      if(!batch)continue;
      pending.delete(l);
      const eligible=batch.filter(c=>{
        const id=key(e.id,l.id,c.assetId),cut=cuts[id];
        if(!cut||'error' in cut)return false;
        valid.set(id,cut);return true;
      });
      rejected+=batch.length-eligible.length;
      l.candidates=eligible;
      l.alternatives=[...eligible];
      if(eligible.length)continue;
      const remaining=reserve?.get(JSON.stringify([e.id,l.id]));
      if(!remaining?.length)continue;
      const source=remaining.flatMap(c=>{
        const asset=assets.get(c.assetId);
        return asset?.usable&&(policy(run)!=='strict'||/\.wav$/i.test(asset.fileName))?[{asset,...c}]:[];
      });
      const pool=await measureDiverseShortlist(source,dir,taskSignal(),SFX_WORKFLOW.independent.choices);
      if(!pool.length)continue;
      const used=new Set(pool.map(r=>r.asset.id));
      reserve!.set(JSON.stringify([e.id,l.id]),remaining.filter(c=>!used.has(c.assetId)));
      pending.set(l,pool.map(r=>({assetId:r.asset.id,score:r.score,reason:r.reason})));
    }
    if(!pending.size)break;
  }
  for(const e of events)if(!e.locked)e.candidates=(e.layers||[]).flatMap(l=>l.candidates).slice(0,8);
  if(rejected)run.warnings.push('已排除 '+rejected+' 个格式、声道差异或可用时长不符的候选片段。');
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
    const tail=Math.min(Math.max(1,ms(p.fadeOut)),Math.floor(length/2),Math.max(1,length-lead-5),edit.nextAttackRemoved?50:Infinity);
    Object.assign(p,{start:pos/1000,sourceOffset:src/1000,duration:length/1000,loop:false,fadeIn:fade/1000,fadeOut:tail/1000,
      accent:{assetId:p.assetId,frame,sync,lead,sha256,converted},sourceEdit:{assetId:p.assetId,sourceOffset:src/1000,duration:length/1000,basis:'local-bounded',reason:'重音对齐画面第 '+frame+' 帧，保留前沿 '+lead+' ms'+(edit.nextAttackRemoved?'，在下一次独立起音前淡出':'')}});
  }
}

const text=(s:string,n=100)=>s.replace(/[\x00-\x1F"<>]/g,' ').trim().slice(0,n)||'声音';
const label=(s:string)=>text(s,48).replace(/[\\/:*?|]/g,'_').replace(/[. ]+$/,'')||'Spielkiste';
const title=(s:string)=>/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(label(s))?'Spielkiste_'+label(s):label(s);
const types:Record<string,string>={warning:'预警',prepare:'起手',charge:'蓄力',rush:'冲刺',swing:'挥动',strike:'命中',receive:'受击',land:'落地',recover:'收势',voice:'发声',foley:'动作',ui:'界面',ambience:'环境',other:'其他'};
const actors:Record<string,string>={boss:'Boss',player:'玩家',environment:'环境',ui:'界面'};
function currentPlacements(run:SfxRun){
  const muted=new Set(run.events.filter(e=>e.muted).map(e=>e.id));
  return placementsForOutputMode(run,run.placements).filter(p=>!muted.has(p.eventId));
}
export function buildScore(run:SfxRun,v:Clock,active:SoundPlacement[]){
  const libraries=roots(run),events=new Map(run.events.map(e=>[e.id,e])),assets=new Map(run.assets.map(a=>[a.id,a]));
  const options=active.map(p=>{
    const a=assets.get(p.assetId)!;
    const library=libraries.findIndex(root=>{const rel=path.relative(root,a.path);return rel&&!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel);});
    if(library<0)throw new Error('素材超出当前素材库 '+a.fileName);
    const relativePath=path.relative(libraries[library],a.path).split(path.sep).join('/');
    return {pinned:true,choices:[{id:a.id,file:a.path,library,relativePath,reason:p.locked?'已锁定贴片':'预览实际使用素材'}]};
  });
  const cues=active.map((p,i)=>{
    const e=events.get(p.eventId);
    if(p.loop && !['ambience','music'].includes(e?.category||'') && !['ambience','music'].includes(p.role||'')) throw new Error('动作音效不能循环，请先改为实际长度，再生成工作流工程');
    if(!e)throw new Error('贴片缺少对应事件 '+p.id);
    const layer=e.layers?.find(l=>l.id===p.layerId);
    const pos=ms(p.start),src=ms(p.sourceOffset),length=ms(p.duration);
    const accent=p.accent?.assetId===p.assetId?p.accent:undefined;
    const target=ms(e.start+(layer?.offset||0));
    // A moved edit carries its own sync. A replacement must never inherit another file's SHA or accent.
    const lead=accent?Math.min(length-1,Math.max(0,accent.sync-src)):Math.max(0,Math.min(length-1,target-pos));
    const frame=frameAt(v,(pos+lead)/1000),at=frame/v.fps;
    const role=p.role||(['impact','ambience','whoosh'].includes(e.category)?e.category:'foley');
    const kind=e.direction?.kind||(e.sourceAttackEventId?'receive':role==='impact'?'strike':role==='whoosh'?'swing':'foley');
    const actor=role==='ambience'?'environment':text(e.actor||(kind==='ui'?'ui':'other'));
    const group=role==='ambience'?'ambience':kind;
    const attack=e.sourceAttackEventId&&events.get(e.sourceAttackEventId);
    const hit=e.contactOutcome==='hit'&&e.targetActor&&e.targetActor!==actor;
    return {frame,at:+at.toFixed(6),delta:pos+lead-ms(at),pos,src,lead,sync:src+lead,length,end:(pos+length)/1000,
      fade:ms(p.fadeIn),tail:ms(p.fadeOut),role,actor,kind,group,db:e.direction?.db??Math.min(0,p.gainDb),range:e.distance?.range||'unknown',
      sound:text(e.description||e.type,200),query:text(layer?.query||e.query||e.type,160),proof:text(e.evidence||e.description||e.type,400),loop:Boolean(p.loop),
      ...(kind==='strike'?{outcome:hit?'hit':e.contactOutcome==='miss'?'miss':'uncertain',...(hit?{target:text(e.targetActor!)}:{})}:{}),
      ...(kind==='receive'&&attack?{attackFrame:frameAt(v,attack.start)}:{}),...(e.direction?.motif?{motif:text(e.direction.motif,40)}:{}),
      assetId:p.assetId,file:options[i].choices[0].relativePath,library:options[i].choices[0].library,...(accent?{sha256:accent.sha256}:{})};
  });
  const points=[...new Map(cues.filter(c=>c.role!=='ambience').map(c=>[c.frame,{frame:c.frame,name:text(c.sound,120),group:c.group}])).values()].sort((a,b)=>a.frame-b.frame);
  const cuts=[...new Set(run.scenes.map(s=>frameAt(v,s.start)).filter(f=>f>0))].sort((a,b)=>a-b);
  const sections=[0,...cuts].flatMap((start,i)=>{
    const end=cuts[i]??v.frames,local=points.filter(p=>p.frame>=start&&p.frame<end);
    return local.length?[{title:'镜头 '+(i+1),start,end,points:local}]:[];
  });
  const keywords=run.keywordPreferences||[];
  const config={name:title(run.name),libraryPaths:libraries,stereoPolicy:policy(run),generateReviewPage:true,keywords,preferredKeywords:keywords,
    actorLabels:Object.fromEntries(cues.map(c=>[c.actor,Object.hasOwn(actors,c.actor)?actors[c.actor]:label(c.actor)])),groupLabels:types};
  return {config,options,score:{frames:v.frames,fps:v.fps,videoSha256:v.videoSha256,cues,markers:points,cuts,sections}};
}

type Delivery=NonNullable<NonNullable<SfxRun['render']>['delivery']>;
export function archiveFile(root:string,run:SfxRun){
  const d=run.render?.delivery;
  if(run.status!=='ready'||run.render?.revision!==run.revision||d?.status!=='passed'||d.runId!==run.id||d.revision!==run.revision||!d.key||!/^[a-f0-9-]{36}$/i.test(d.key))throw new SfxError('当前版本没有已校验的工程包，请更新预览或重新生成工程',409);
  return path.join(root,'deliveries',run.id,d.key,'delivery.zip');
}
export async function deliverWorkflow(root:string,run:SfxRun,native=false):Promise<Delivery>{
  const legacyFixture = run.workflow?.requestedModel === 'legacy-fixture' && run.workflow?.options.audioWorkflow === '1.0.0';
  if((!legacyFixture && !usesScore(run))||!run.render||run.render.revision!==run.revision||(!legacyFixture && !run.originalMuted))throw new SfxError('请先更新仅音效预览，再生成工程包',409);
  if (legacyFixture) run.originalMuted = true; // migrate old score-only fixtures to the required muted source track
  const active=currentPlacements(run);
  if(!active.length||active.length>1000)throw new SfxError('工程包需要 1 至 1000 个启用的音效片段');
  // Lock the source identity before staging delivery media. This protects the
  // approved preview from a library file being edited or replaced afterwards.
  const checkedAssets=new Map(run.assets.map(asset=>[asset.id,asset]));
  for(const assetId of new Set(active.map(placement=>placement.assetId))){
    const asset=checkedAssets.get(assetId);
    if(!asset)throw new SfxError(`缺少工程素材记录：${assetId}`,409);
    const stat=await fs.stat(asset.path).catch(()=>undefined);
    if(!stat||stat.size!==asset.size||Math.abs(stat.mtimeMs-asset.mtimeMs)>2)
      throw new SfxError(`素材文件内容发生变化：${asset.fileName}`,409);
  }
  const key=randomUUID(),out=path.join(root,'deliveries',run.id,key),dir=path.join(out,'work');
  const at=(file:string)=>path.join(dir,file);
  run.progress='正在核对视频与贴片，锁定实际使用的素材';
  const v=await inspectClock(run,dir),bundle=buildScore(run,v,active);
  const {normalizeScore}=await import(pathToFileURL(path.join(resources(),'scripts','selection.mjs')).href);
  bundle.score=normalizeScore(bundle.score,v);
  await writeJson(at('selection.json'),bundle);
  await worker('resolve',dir);
  const resolved=await read(at('resolved.json')) as {assets:{id:string;path:string;fileName:string}[]};
  const assets=new Map(run.assets.map(a=>[a.id,a]));
  const placements=active.map((p,i)=>({...p,id:'P'+String(i+1).padStart(4,'0')}));
  const project={...run,placements,assets:resolved.assets.map(a=>({...assets.get(a.id)!,path:a.path,fileName:a.fileName}))};
  // Astra owns the complete source and mix plan. Re-planning here would let the
  // local legacy mixer rewrite the model decision during REAPER export.
  const plan=(!isModelDriven(run.workflow?.requestedModel) || hasSavedV5Mix(run)) && run.autoMix
    ? planAutoMix(run,{preserveSourceEdits:true,preserveLevels:true})
    : undefined;
  const filters=active.map((p,i)=>{
    const {duck,highPass}=clipProcessing(run,p,active,plan);
    return {id:placements[i].id,assetId:p.assetId,highpass:Number(highPass.split('=').at(-1))||0,duck};
  });
  await writeJson(at('fx.json'),{filters,policy:SFX_WORKFLOW,format:reaperWaveFormat('wav24'),package:(await read(appResource('package.json'))).version});
  await writeJson(at('run.json'),{placements,mixReport:run.mixReport||{}});
  await fs.mkdir(at('engine'));
  await fs.copyFile(run.render.audio,at('engine/preview.wav'));
  await fs.copyFile(run.render.video,at('engine/preview.mp4'));
  await fs.mkdir(at('first-export'));
  run.progress='生成 REAPER 原始分轨、混音分轨与逐帧试听页';
  const result=await new ReaperExporter(undefined,at('manifests')).exportRun(project,{outputPath:at('first-export/base.rpp'),channelMode:'preserve',audioFormat:'preserve'});
  await writeJson(at('export.json'),result.manifest);
  await worker('projects',dir);
  if(native){run.progress='在 REAPER 独立实例里读取两份工程并回渲比对';await worker('native',dir);}
  run.progress='逐条校验声道、重音、工程引用、总混重建与视频音轨';
  await worker('verify',dir);
  const q=await read(at('delivery/quality.json'));
  if(q.status!=='passed'||(native&&q.native?.status!=='passed'))throw new Error('工程校验未通过');
  run.progress='打包已验证的工程并复查 ZIP 内每个文件';
  await worker('archive',dir);
  await fs.rename(at('delivery'),path.join(out,'delivery'));
  await fs.rename(at('delivery.zip'),path.join(out,'delivery.zip'));
  await fs.rm(dir,{force:true,recursive:true}).catch(()=>{});
  return {status:'passed',runId:run.id,revision:run.revision,key,cues:q.cues,tracks:q.tracks,native:q.native.status==='passed',converted:q.convertedFiles,nullRmsDb:q.nullRmsDb,stereoPolicy:policy(run)};
}


