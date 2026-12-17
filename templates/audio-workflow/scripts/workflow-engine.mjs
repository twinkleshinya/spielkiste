import path from 'node:path';
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readJSON,saveJSON,configFrom,loadHost,ensureInputs,reserveOutput,python,safeFile,safeText,within} from './common.mjs';
import {normalizeScore,prepare} from './selection.mjs';

export function makeEvents(host,score,duration){
  const events=[],placements=[];
  for(let i=0;i<score.cues.length;i+=100){
    const cues=score.cues.slice(i,i+100);
    events.push(...host.AstraDirector.directedEvents({cues},0,duration,duration,1/score.fps));
  }
  const number=i=>String(i+1).padStart(2,'0');
  for(const [i,event] of events.entries()){
    const c=score.cues[i], id=number(i),layerId='L'+id,assetId=c.assetId;
    event.id='E'+id;event.source='manual';
    if(c.actor==='environment'){event.category='ambience';event.type='ambience';delete event.direction}
    if(c.kind==='voice'&&c.actor==='boss')event.type='boss_growl';
    if(c.role==='impact'&&c.kind==='other')event.category='impact';
    if(c.kind==='warning')event.type='telegraph';
    if(c.eventType)event.type=c.eventType;
    if(c.attackFrame!=null){
      const j=score.cues.findIndex(a=>a.frame===c.attackFrame&&a.kind==='strike'&&a.target===c.actor&&a.outcome==='hit');
      assert(j>=0&&c.attackFrame<=c.frame,'受击找不到对应接触 F'+c.frame);event.sourceAttackEventId='E'+number(j);
    }
    const reason=`${c.proof} 同步点 ${c.sync} ms，保留 ${c.lead} ms 前沿。`;
    event.candidates=[{assetId,score:1,reason}];
    event.layers=[{id:layerId,role:c.role,offset:0,query:c.query,candidates:event.candidates}];
    const p={id:'P'+id,eventId:event.id,layerId,assetId,enabled:true,role:c.role,category:event.category,start:c.pos/1000,
      duration:c.length/1000,sourceOffset:c.src/1000,loop:false,fadeIn:c.fade/1000,fadeOut:c.tail/1000,gainDb:0};
    p.sourceEdit={assetId,sourceOffset:p.sourceOffset,duration:p.duration,basis:'manual',reason};placements.push(p);
  }
  return {events,placements};
}

// Mirror SfxRenderer's precedence. A null test after rendering catches host changes.
function filterPlan(host,run){
  const {planAutoMix,isCharacterVocal,duckFilter,isForeground}=host.AutoMix;
  const plan=planAutoMix(run,{preserveSourceEdits:true,preserveLevels:true});
  const byId=rows=>new Map(rows.map(v=>[v.id,v]));
  const events=byId(run.events),assets=byId(run.assets);
  const filters=run.placements.map(p=>{
    const event=events.get(p.eventId),asset=assets.get(p.assetId),kind=event.direction?.kind;
    const foreground=isForeground(event,p,asset);
    const vocal=isCharacterVocal(event,p,asset)?duckFilter(p,plan.primaryDucks||[],false):'';
    const yieldTo=kind==='land'?['warning','strike','recover']:['swing','rush'].includes(kind)?['strike']:[];
    const accents=yieldTo.length?run.placements.flatMap(other=>{
      const cue=events.get(other.eventId);
      if(!yieldTo.includes(cue.direction?.kind)||cue.start<=p.start||cue.start>p.start+p.duration+.064)return [];
      return [{start:cue.start-.064,full:cue.start+.008,hold:cue.start+.14,end:cue.start+.31}];
    }):[];
    const accent=accents.length?duckFilter(p,accents,false,kind==='land'?.56:.5):'';
    const duck=accent||vocal||duckFilter(p,plan.ducks,event.locked||foreground);
    const highpass=Number(host.IndependentMix.clipFilters(p,kind).highPass.split('=').at(-1))||0;
    return {id:p.id,kind,duck,highpass,foreground,assetId:p.assetId};
  });
  return {filters,ducks:plan.ducks,primaryDucks:plan.primaryDucks,policy:host.WorkflowPolicy.SFX_WORKFLOW,
    format:host.ReaperNative.reaperWaveFormat('wav24'),package:host.version};
}

export async function render(work,config,video,host,{score,assets}){
  const at=f=>path.join(work,f), scratch=at('engine'), duration=video.duration;
  await fs.mkdir(scratch);const sampler=new host.AudioCandidateClips.AudioCandidateClips();
  const measured=[];
  for(const {id,path:file,relativePath,fileName} of assets){
    const {size,mtimeMs}=await fs.stat(file);
    const a={id,path:file,relativePath,fileName,size,mtimeMs,usable:true,tags:fileName.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean)};
    await sampler.sample(a,false,scratch);
    assert(a.channels===2&&a.sampleRate===48000&&Number.isFinite(a.acoustics?.rms90Db),'测量失败 '+fileName);
    measured.push(a);
    if(measured.length%20===0)console.log(`素材测量 ${measured.length}/${assets.length}`);
  }
  const settings={audioOutputMode:'sfx',originalMuted:true,autoMix:true,musicEnabled:false};
  const bounds=[0,...score.cuts.map(f=>f/video.fps),duration];
  const run=host.models.RunSchema.parse({version:1,workflow:host.WorkflowPolicy.workflowSnapshot('reference-v6',settings),
    id:randomUUID(),name:config.name,createdAt:new Date().toISOString(),status:'ready',revision:1,progress:'完成对画',analysisMode:'auto',
    videoPath:config.videoPath,libraryPath:config.libraryPaths[0],libraryPaths:config.libraryPaths,keywordPreferences:config.keywords,
    duration,...settings,originalGainDb:-60,aiSelection:false,videoDescription:config.videoDescription||'',soundRequirements:config.soundRequirements||'',
    scenes:bounds.slice(1).map((end,i)=>({start:bounds[i],end})),warnings:[],assets:measured,...makeEvents(host,score,duration)});
  host.models.validateTimeline(run,run.events,run.placements);assert(host.IndependentMix.independentMix(run));
  console.log('Spielkiste',host.version,'reference-v6',host.WorkflowPolicy.SFX_WORKFLOW.version,'开始混音');
  run.render=await new host.SfxRenderer.SfxRenderer().renderPreview(run,scratch,{preserveSourceEdits:false,videoSource:run.videoPath});
  for(const [i,p] of run.placements.entries()){
    const c=score.cues[i];assert(p.enabled&&p.assetId===c.assetId&&p.start===c.pos/1000&&p.duration===c.length/1000&&p.sourceOffset===c.src/1000,'宿主改变了剪辑 '+p.id);
  }
  const fx=filterPlan(host,run);host.models.RunSchema.parse(run);
  await saveJSON(at('run.json'),run);await saveJSON(at('fx.json'),fx);
  const dest=at('first-export');await fs.mkdir(dest);const outputPath=path.join(dest,'base.rpp');
  const result=await new host.ReaperExporter.ReaperExporter(undefined,at('manifests')).exportRun(run,{outputPath,channelMode:'preserve',audioFormat:'preserve'});
  assert(result.placementTrackCount===score.cues.length&&!result.skippedPlacements.length,'宿主导出丢失贴片');
  await saveJSON(at('export.json'),result.manifest);
  console.log('已导出宿主底稿',run.placements.length,'个贴片',run.mixReport?.measuredLufs,'LUFS-I');
}

export async function runOffline(configFile,options={}){
  const cfg=await configFrom(configFile);
  if(options.out)cfg.outputDirectory=path.resolve(options.out);
  if(options.noNative)cfg.verifyNativeReaper=false;
  for(const v of Object.values(cfg.actorLabels||{}))assert(safeFile(v),'角色标签不能包含文件名保留字符');
  for(const v of [...Object.values(cfg.groupLabels||{}),...(cfg.seriesLabels||[])])assert(safeText(v),'标签无效');
  const out=cfg.outputDirectory, only=!!options.analyzeOnly;
  if(!only)await ensureInputs(cfg);
  assert(path.basename(out)&&safeFile(path.basename(out)),'请提供有效输出文件夹名称');
  await reserveOutput(out,!only&&cfg.packageZip);
  const work=await fs.mkdtemp(path.join(path.dirname(out),'.sfx-'));
  const at=f=>path.join(work,f),stage=at('delivery');console.log('中间文件',work);
  try{
    const host=only?null:await loadHost(options.resourceRoot||cfg.resourceRoot);
    const env=only?{}:{FFMPEG_PATH:host.FfmpegBinaries.ffmpegBinary(),FFPROBE_PATH:host.FfmpegBinaries.ffprobeBinary()};
    if(only)await python('video.py',[cfg.videoPath,stage,'--sheets'],env);
    else{
      await python('video.py',[cfg.videoPath,work],env);
      const video=await readJSON(at('video.json'));
      const score=normalizeScore(await readJSON(cfg.timingScorePath),video);
      const resolved=await prepare(score,cfg,host,work,env);
      await render(work,cfg,video,host,resolved);
      await python('deliver.py',[work],env);
      if(cfg.verifyNativeReaper)await python('native_check.py',[work],env);
      await python('verify_output.py',[stage,...(cfg.verifyNativeReaper?['--native',at('native.json')]:[])],env);
      if(cfg.packageZip)await python('package_output.py',[stage,at('deliver.zip'),path.basename(out)],env);
    }
    await reserveOutput(out,!only&&cfg.packageZip);
    await fs.rename(stage,out);
    if(!only&&cfg.packageZip)await fs.rename(at('deliver.zip'),out+'.zip');
    if(!options.keepWork){
      const parent=await fs.realpath(path.dirname(out)),owned=await fs.realpath(work);
      assert(within(parent,owned)&&path.dirname(owned)===parent&&path.basename(owned)===path.basename(work)&&/^\.sfx-[\w-]+$/.test(path.basename(owned)),'临时目录路径有变化，停止清理');
      await fs.rm(owned,{recursive:true}).catch(()=>console.warn('请在关闭占用进程后清理本次临时目录',owned));
    }
    return {directory:out,...(!only?{manifest:path.join(out,'output-manifest.json'),report:path.join(out,'quality.json'),...(cfg.packageZip?{zip:out+'.zip'}:{})}:{}),...(options.keepWork?{work}:{})};
  }catch(err){console.error('失败现场保留于',work);throw err}
}
