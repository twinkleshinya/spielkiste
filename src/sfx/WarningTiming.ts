import {promises as fs} from 'node:fs';
import path from 'node:path';
import {runFfmpeg} from './FfmpegBinaries.js';
import {round,type SoundEvent,type Scene} from './models.js';

// Use only inside an AI-confirmed flash cue. A steady HUD or a bright cut is not an onset.
export function lineOnset(data:Buffer,vertical:boolean){
  const width=144,height=144,area=width*height;
  const levels:number[]=[];
  for(let offset=0;offset+area<=data.length;offset+=area){
    let maximum=0,across=0,total=0;
    const rows=new Uint16Array(height),cols=new Uint16Array(width);
    for(let y=17;y<121;y++)for(let x=9;x<135;x++)if(data[offset+y*width+x]>=210){rows[y]++;cols[x]++;total++;}
    maximum=Math.max(...(vertical?cols:rows));across=Math.max(...(vertical?rows:cols));
    levels.push(maximum>=15&&maximum>=across*1.8&&total<1200?maximum:0);
  }
  const onsets=levels.flatMap((v,i)=>i>=2&&v&&levels[i+1]&&!levels[i-1]&&!levels[i-2]?[i]:[]);
  return onsets.length===1?onsets[0]:undefined;
}
export async function refineWarnings(events:SoundEvent[],frames:Scene[],outputDir:string,signal?:AbortSignal){
  for(const e of events){
    if(e.direction?.kind!=='warning'||e.locked)continue;
    const text=[e.description,e.evidence,e.query].join(' ');
    if(!/亮线|光线|闪线|白线|横闪|竖闪|light (?:line|streak)/i.test(text))continue;
    const start=frames.findIndex(f=>f.start>=e.start-.35);
    if(start<0||!frames[start].thumbnail||!path.isAbsolute(frames[start].thumbnail!))continue;
    const count=frames.slice(start,start+30).filter(f=>f.start<e.start+.32).length;
    if(count<5)continue;
    const file=path.join(outputDir,'flash-check.gray');
    try{
      await runFfmpeg(['-v','error','-y','-start_number',String(start+1),'-i',path.join(outputDir,'frames','dense','raw-%05d.jpg'),'-frames:v',String(count),'-vf','scale=144:144:flags=area','-pix_fmt','gray','-f','rawvideo',file],{cancelSignal:signal});
      const pixels=await fs.readFile(file);
      const axis=/竖|纵|vertical/i.test(text)?[true]:/横|horizontal/i.test(text)?[false]:[false,true];
      const found=axis.map(v=>lineOnset(pixels,v)).filter(i=>i!==undefined);
      if(found.length!==1)continue;
      const time=frames[start+found[0]].start;
      if(Math.abs(time-e.start)>.23)continue;
      e.end=round(Math.min(frames.at(-1)!.end,time+(e.end-e.start)));
      e.evidence=`${e.evidence||''}；连续亮线首帧 ${time}s（模型 ${e.start}s）`;
      e.start=round(time);e.timingPrecision=round(time-frames[start+found[0]-1].start);
    }finally{await fs.rm(file,{force:true});}
  }
}
