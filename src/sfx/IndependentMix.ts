import {modelDuckFilter} from './AstraMixExecution.js';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {runFfmpeg} from './FfmpegBinaries.js';
import {round,type SfxRun,type SoundPlacement} from './models.js';
import {isAstra,SFX_WORKFLOW} from './WorkflowPolicy.js';
import {projectProcessingPolicy} from './CreativeBrief.js';
import {taskCheckpoint} from './TaskControl.js';

export function clipFilters(p:SoundPlacement,kind?:string){
  const cutoff=kind==='warning'?200:kind==='strike'?32:kind==='receive'||kind==='land'?65:kind==='swing'||kind==='rush'?45:35;
  return {highPass:kind?`highpass=f=${cutoff}`:'',fades:[p.fadeIn>0?`afade=t=in:st=0:d=${p.fadeIn}`:'',p.fadeOut>0?`afade=t=out:st=${Math.max(0,p.duration-p.fadeOut)}:d=${p.fadeOut}`:''].filter(Boolean)};
}
export function independentMix(run:SfxRun){
  return run.autoMix&&isAstra(run.workflow?.requestedModel)&&!projectProcessingPolicy(run).privateProject&&run.events.some(e=>e.direction);
}
const rate=SFX_WORKFLOW.output.sampleRate;
export function levels(pcm:Buffer){
  const frames=Math.floor(pcm.length/8),count=Math.min(frames,Math.round(rate*.09));
  const powers=new Float64Array(count);let peak=0,sum=0,best=0;
  for(let i=0;i<frames;i++){
    const a=pcm.readFloatLE(i*8),b=pcm.readFloatLE(i*8+4),power=(a*a+b*b)*.5;
    peak=Math.max(peak,Math.abs(a),Math.abs(b));sum+=power-powers[i%count];powers[i%count]=power;best=Math.max(sum,best);
  }
  return {rms90Db:10*Math.log10(Math.max(1e-12,best/Math.max(1,count))),peakDb:20*Math.log10(Math.max(1e-6,peak))};
}
async function measure(file:string,start:number,duration:number,dir:string,filters:string[]=[]){
  const temp=path.join(dir,`.level-${randomUUID()}.pcm`);
  try{
    await runFfmpeg(['-v','error','-ss',String(start),'-t',String(duration),'-i',file,'-vn','-af',filters.filter(Boolean).join(',')||'anull','-ar',String(rate),'-ac','2','-f','f32le',temp]);
    return levels(await fs.readFile(temp));
  }finally{await fs.rm(temp,{force:true});}
}
export async function measureEditedClips(run:SfxRun,dir:string){
  const assets=new Map(run.assets.map(a=>[a.id,a]));
  const result=new Map<string,ReturnType<typeof levels>>();
  const active=run.placements.filter(p=>p.enabled&&!run.events.find(e=>e.id===p.eventId)?.muted);
  for(const p of active){
    const e=run.events.find(e=>e.id===p.eventId),a=assets.get(p.assetId);
    if(!e?.direction||e.locked||e.muted||!a||!p.enabled||p.locked||p.loop||p.duration>30||run.audioOutputMode==='music'||['music','ambience'].includes(p.category))continue;
    await taskCheckpoint();
    const {highPass:legacyPass,fades}=clipFilters(p,e.direction.kind);
    const item=run.modelMixPlan?.placements.find(x=>x.placementId===p.id);
    const highPass=item?(item.highPassHz?'highpass=f='+item.highPassHz:''):legacyPass;
    const duck=item?modelDuckFilter(p.id,p.start,p.duration,run.modelMixPlan!,active):'';
    const data=await measure(a.path,p.sourceOffset,p.duration,dir,[`aresample=${rate}`,highPass,'aformat=channel_layouts=stereo','asetpts=PTS-STARTPTS',duck,...fades]);
    if(item && data.rms90Db<=-80)throw new Error('模型选取的源区间无有效信号：'+e.description);
    if(item || data.rms90Db>-65)result.set(p.id,data);
  }
  return result;
}
export async function readContacts(run:SfxRun,dir:string,file:string){
  const contacts=[];
  for(const e of run.events){
    if(e.direction?.kind!=='strike'||e.muted||e.locked||e.contactOutcome==='miss'||e.importance==='detail')continue;
    const p=run.placements.find(p=>p.eventId===e.id&&p.enabled&&!p.locked);
    if(!p)continue;
    const start=Math.max(0,e.start-.055),end=Math.min(run.duration,e.start+.295);
    if(end-start<.09)continue;
    await taskCheckpoint();
    const db=round((await measure(file,start,end-start,dir)).rms90Db);
    contacts.push({actor:e.actor,at:e.start,targetDb:round(e.direction.db+(p.perspective?.distanceGainDb??0)+(p.scoreLevel?.correctionDb??0)),beforeDb:db,afterDb:db,adjustmentDb:0,id:e.id});
  }
  return contacts.sort((a,b)=>a.at-b.at);
}
// Compare adjacent contacts by the same actor. Only attenuate excess energy,
// never raise a distant cue or impose a crescendo absent from the score.
export function balanceContacts(contacts:Awaited<ReturnType<typeof readContacts>>){
  for(const c of contacts){
    for(const other of contacts){
      const gap=Math.abs(c.at-other.at),wanted=other.targetDb-c.targetDb;
      if(c.actor!==other.actor||gap<.35||gap>3||wanted<1||other.afterDb< -55)continue;
      const excess=Math.min(4,wanted)-(other.afterDb-c.afterDb);
      if(excess>.8)c.adjustmentDb=Math.min(c.adjustmentDb,-round(Math.min(SFX_WORKFLOW.independent.maxCorrectionDb,excess)));
    }
  }
  return contacts.filter(c=>c.adjustmentDb<0);
}
