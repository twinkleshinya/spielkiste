import {mixEnvelope,reviewAstraMix} from './AstraMixReview.js';
import {balanceContacts,clipFilters,independentMix,measureEditedClips,readContacts} from './IndependentMix.js';
import path from "node:path";
import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import { SfxRun, round, validateTimeline } from "./models.js";
import { isAstra, isModelDriven } from "./WorkflowPolicy.js";
import { MediaTools } from "./MediaTools.js";
import { exportTimeline } from "./SfxRunStore.js";
import { runFfmpeg } from "./FfmpegBinaries.js";
import { hydratePlacements } from "./HydratePlacements.js";
import { duckFilter, isCharacterVocal, isForeground, planAutoMix, shouldReapplySavedMixRules } from "./AutoMix.js";
import { writeJson } from "./SfxRunStore.js";
import { edgeFades,directedFades } from "./ClipEdit.js";
import { SFX_WORKFLOW } from "./WorkflowPolicy.js";
import { modelDuckFilter } from './AstraMixExecution.js';

export function placementsForOutputMode<T extends { enabled: boolean; category: string }>(
  run: Pick<SfxRun, "audioOutputMode" | "musicEnabled">,
  placements: T[]
): T[] {
  const mode = run.audioOutputMode || "all";
  return placements.filter(p => {
    if (!p.enabled) return false;
    if (mode === "sfx") return p.category !== "music";
    if (mode === "music") return p.category === "music";
    return p.category !== "music" || run.musicEnabled !== false;
  });
}

export function eventsForOutputMode<T extends { category: string }>(run: Pick<SfxRun, "audioOutputMode"> , events: T[]): T[] {
  const mode = run.audioOutputMode || "all";
  if (mode === "sfx") return events.filter(event => event.category !== "music");
  if (mode === "music") return events.filter(event => event.category === "music");
  return events;
}

/** Older directed scores saved their gains and v5 processing, before modelMixPlan existed. */
export function hasSavedV5Mix(run:SfxRun){
  return !run.modelMixPlan && run.autoMix && /^(?:sound-aware|project-recipe)-distance-priority-duck-v5$/.test(run.mixReport?.workflow || '');
}
/** Delivery must reproduce the same filters as the preview, including locked events. */
export function clipProcessing(run:SfxRun,p:SfxRun['placements'][number],active:SfxRun['placements'],planned:ReturnType<typeof planAutoMix>|undefined){
  if (isModelDriven(run.workflow?.requestedModel) && !hasSavedV5Mix(run)) {
    const item = run.modelMixPlan?.placements.find(value => value.placementId === p.id);
    if (!item) {
      // Re-identification and other timing-only edits intentionally reuse the
      // saved source edit and mix. Keep the saved edge fades when there is no
      // new model mix plan instead of inventing a neutral replacement.
      const fades = [p.fadeIn > 0 ? `afade=t=in:st=0:d=${p.fadeIn}` : '', p.fadeOut > 0 ? `afade=t=out:st=${Math.max(0,p.duration-p.fadeOut)}:d=${p.fadeOut}` : ''].filter(Boolean);
      return { duck: '', highPass: '', fades };
    }
    const duck = modelDuckFilter(p.id, p.start, p.duration, run.modelMixPlan!,active);
    const highPass = item.highPassHz > 0 ? `highpass=f=${item.highPassHz}` : '';
    const fades = [p.fadeIn > 0 ? `afade=t=in:st=0:d=${p.fadeIn}` : '', p.fadeOut > 0 ? `afade=t=out:st=${Math.max(0,p.duration-p.fadeOut)}:d=${p.fadeOut}` : ''].filter(Boolean);
    return { duck, highPass, fades };
  }
  // Short smooth dips keep warnings and contacts readable over a music bed.
  const duckEvents = p.category === "music" ? run.events.filter(e => !e.muted && e.category !== "music" && e.category !== "ambience" && (e.category === "impact" || /warning|预警|charge_release/.test(e.type)) && e.start >= p.start && e.start < p.start + p.duration).slice(0, 60) : [];
  const event = run.events.find(e => e.id === p.eventId);
  const asset = run.assets.find(a => a.id === p.assetId);
  const primaryVocalDuck = planned && event && isCharacterVocal(event, p, asset)
    ? duckFilter(p, planned.primaryDucks || [], false)
    : "";
  const kind=event?.direction?.kind;
  const yieldTo=kind==='land'?['warning','strike','recover']:kind==='swing'||kind==='rush'?['strike']:[];
  const accents=yieldTo.length?active.flatMap(other=>{
    const cue=run.events.find(e=>e.id===other.eventId);
    if(!cue?.direction||!yieldTo.includes(cue.direction.kind)||cue.start<=p.start||cue.start>p.start+p.duration+.064)return [];
    return [{start:cue.start-.064,full:cue.start+.008,hold:cue.start+.14,end:cue.start+.31}];
  }):[];
  const accentDuck=accents.length?duckFilter(p,accents,false,kind==='land'?.56:.5):'';
  const duck = event?.locked ? "" : planned
    ? (accentDuck || primaryVocalDuck || duckFilter(p, planned.ducks, event?.locked || isForeground(event, p, asset)))
    : duckEvents.length ? `volume='${duckEvents.map(e => `if(between(t,${Math.max(0, e.start - p.start - .08)},${e.start - p.start + .38}),0.55,1)`).join("*")}':eval=frame`
    : "";
  const {highPass,fades}=clipFilters(p,run.autoMix?kind:undefined);
  return {duck,highPass,fades};
}

export class SfxRenderer {
  async renderPreview(run: SfxRun, outputDir: string,options:{astraReview?:boolean;preserveSavedMix?:boolean;reapplySavedMixRules?:boolean;preserveSourceEdits?:boolean;videoSource?:string;preservePlacementIds?:ReadonlySet<string>}={}) {
    // Preview accepts readable source formats. For non-native sources, normalize only a
    // temporary copy so seek/sample boundaries match the later Reaper delivery check. The
    // library file is never rewritten; persistent converted media is created only on export.
    if(run.workflow?.options.audioWorkflow && run.audioOutputMode==='sfx'){
      await fs.mkdir(outputDir,{recursive:true});
      const temp=await fs.mkdtemp(path.join(outputDir,'.preview-normalized-'));
      const used=new Set(placementsForOutputMode(run,run.placements).map(p=>p.assetId));
      const originals=run.assets;
      try{
        const prepared=new Map<string,string>();
        for(const a of originals)if(used.has(a.id)){
          if(a.channels===2&&a.sampleRate===48000&&/\.wav$/i.test(a.path))continue;
          const dest=path.join(temp,randomUUID()+'.wav');
          await runFfmpeg(['-v','error','-nostdin','-i',a.path,'-vn','-ar','48000','-ac','2','-c:a','pcm_f32le',dest],{});
          prepared.set(a.id,dest);
        }
        if(!prepared.size)return this.renderPrepared(run,outputDir,options);
        const copy={...run,assets:originals.map(a=>prepared.has(a.id)?{...a,path:prepared.get(a.id)!,sampleRate:48000,channels:2}:a)};
        const render=await this.renderPrepared(copy,outputDir,options);
        run.placements=copy.placements;run.mixReport=copy.mixReport;
        await exportTimeline({...run,render},outputDir);
        return render;
      }finally{await fs.rm(temp,{recursive:true,force:true});}
    }
    return this.renderPrepared(run,outputDir,options);
  }
  private async renderPrepared(run:SfxRun,outputDir:string,options:NonNullable<Parameters<SfxRenderer['renderPreview']>[2]>) {
    const preserveSourceEdits=options.preserveSourceEdits ?? (run.workflow?.options.audioWorkflow==="1.0.0"||options.preserveSavedMix||run.workflow?.operation==="automix"&&run.workflow.source==="reused");
    const savedV5 = Boolean(options.preserveSavedMix && hasSavedV5Mix(run));
    const astraAuthority = isModelDriven(run.workflow?.requestedModel) && !savedV5;
    await hydratePlacements(run,{preserveEdits:preserveSourceEdits || astraAuthority});
    // A saved automatic v4 mix predates attack-priority and breathing/detail
    // rules. Reapply only the mix planner for that legacy report; current
    // automatic mixes and manual edits keep their saved levels.
    const allUnlockedArePreserved = !!options.preservePlacementIds && run.placements.filter(p => !p.locked).every(p => options.preservePlacementIds!.has(p.id));
    if (astraAuthority && run.placements.some(p => !p.locked) && !run.modelMixPlan && !options.preserveSavedMix && !allUnlockedArePreserved) throw new Error(`${run.workflow?.requestedModel || "所选模型"} 未返回完整混音方案，已停止渲染；原版本保持不变。`);
    const reapplySavedRules = options.reapplySavedMixRules === true || options.preserveSavedMix && shouldReapplySavedMixRules(run);
    const verify=independentMix(run)&&!options.preserveSavedMix&&!options.preservePlacementIds&&(!preserveSourceEdits||options.astraReview===true);
    const askAstra=verify&&options.astraReview===true&&run.aiSelection===true;
    // Apply the final cuts and fades before metering, even on first generation.
    const initial=run.placements;
    const edits=astraAuthority ? undefined : (verify&&!preserveSourceEdits?planAutoMix(run,{preserveLevels:true}):undefined);
    if(edits)run.placements=edits.placements;
    if(verify)await fs.mkdir(outputDir,{recursive:true});
    const measuredClips=verify?await measureEditedClips(run,outputDir):undefined;
    const planned = astraAuthority ? undefined : (run.autoMix ? planAutoMix(run,{measuredClips,preserveSourceEdits:verify||preserveSourceEdits,preserveLevels:options.preserveSavedMix && !reapplySavedRules,preservePlacementIds:options.preservePlacementIds}) : undefined);
    if (planned) { run.placements = planned.placements; run.mixReport = planned.report; }
    if (astraAuthority) {
      const plan = run.modelMixPlan;
      if (!plan) {
        run.mixReport = {workflow:`${run.workflow?.requestedModel || "model"}-preserved-mix-v1`,extendedTails:0,adjustedClips:0,peakConcurrency:0,duckWindows:0,targetLufs:SFX_WORKFLOW.mix.targetLufs,truePeakDb:SFX_WORKFLOW.mix.truePeakDb};
      } else {
      const byId = new Map(plan.placements.map(item => [item.placementId, item]));
      const preserveModelSource = run.workflow?.operation === 'automix' && run.workflow?.source === 'reused';
      for (const p of run.placements) {
        const item = byId.get(p.id);
        if (!item) { if (!options.preserveSavedMix && !options.preservePlacementIds?.has(p.id) && p.enabled && !p.locked) throw new Error(`${run.workflow?.requestedModel || "所选模型"} 混音方案缺少贴片 ${p.id}，已停止渲染。`); continue; }
        if(options.preserveSavedMix||p.locked||options.preservePlacementIds?.has(p.id))continue;
        p.enabled = item.enabled; p.gainDb = item.gainDb;
        // Fades are a fixed tool execution rule. The model may return them as
        // evidence, but cannot change the project's click-free fade policy.
        if (!preserveModelSource) {
          const asset = run.assets.find(a => a.id === p.assetId);
          const e=run.events.find(e=>e.id===p.eventId);
          const lead=Math.max(0,(e?.start??p.start)+(e?.layers?.find(l=>l.id===p.layerId)?.offset||0)-p.start);
          Object.assign(p, directedFades(e?.direction?.kind,p.duration,lead, !p.loop && asset?.duration !== undefined && p.sourceOffset + p.duration < asset.duration - .001));
        }
      }
      if (!options.preserveSavedMix && !options.preservePlacementIds && byId.size !== run.placements.filter(p => !p.locked).length) throw new Error(`${run.workflow?.requestedModel || "所选模型"} 混音方案与贴片数量不一致，已停止渲染。`);
      run.mixReport = {workflow:`${run.workflow?.requestedModel || "model"}-model-mix-v2`,extendedTails:0,adjustedClips:0,peakConcurrency:0,duckWindows:plan.ducks.length,targetLufs:SFX_WORKFLOW.mix.targetLufs,truePeakDb:SFX_WORKFLOW.mix.truePeakDb};
      }
    }
    // A model-driven plan owns source range and fades. Legacy projects still get
    // the historical edge-fade safety pass, but it must never overwrite a model
    // decision supplied by the selected model.
    if (!astraAuthority) {
      for(const p of run.placements.filter(p=>!preserveSourceEdits&&!options.preservePlacementIds?.has(p.id)&&p.enabled&&!p.locked&&!run.events.find(e=>e.id===p.eventId)?.locked)) {
        const a=run.assets.find(a=>a.id===p.assetId);
        Object.assign(p,edgeFades(p.duration,p.sourceOffset>0||p.sourceOffset+p.duration<(a?.duration??Infinity)-.001,p.fadeIn,p.fadeOut));
      }
    }
    if(run.workflow?.options.audioWorkflow&&run.audioOutputMode==='sfx')for(const p of run.placements){
      if(!p.enabled)continue;
      for(const field of ['start','sourceOffset','duration','fadeIn','fadeOut'] as const)p[field]=round(p[field]);
    }
    validateTimeline(run, run.events, run.placements);
    const metadata = await new MediaTools().inspect(run.videoPath);
    await fs.mkdir(outputDir, { recursive: true });
    const mutedEvents = new Set(run.events.filter(e=>e.muted).map(e=>e.id));
    const active = placementsForOutputMode(run, run.placements).filter(p => !mutedEvents.has(p.eventId));
    if(astraAuthority && run.mixReport){
      const edges=active.flatMap(p=>[[p.start,1],[p.start+p.duration,-1]]).sort(([a,da],[b,db])=>a-b||da-db);
      let overlap=0,peak=0;
      for(const [,delta] of edges){overlap+=delta;peak=Math.max(peak,overlap);}
      run.mixReport.peakConcurrency=peak;
      run.mixReport.duckWindows=run.modelMixPlan?.ducks.filter(d=>active.some(p=>p.id===d.sourcePlacementId)&&d.targetPlacementIds.some(id=>active.some(p=>p.id===id))).length||0;
    }
    const output=SFX_WORKFLOW.output,rate=String(output.sampleRate),channels=String(output.channels);
    const sampleCount = Math.round(run.duration * output.sampleRate);
    const temp = path.join(outputDir, `.render-${randomUUID()}`);
    await fs.mkdir(temp);
    const audio = path.join(outputDir, "preview.wav"); const video = path.join(outputDir, "preview.mp4");
    try {
      const mixTracks=async()=>{
      // Render tracks separately to bound command length and open decoder count for large timelines.
      const tracks: string[] = [];
      const base = path.join(temp, "base.wav");
      const baseInput = metadata.hasAudio&&!run.originalMuted ? ["-i", run.videoPath, "-map", "0:a:0", "-af", `volume=${run.originalGainDb}dB,apad`] : ["-f", "lavfi", "-i", `anullsrc=r=${rate}:cl=stereo`];
      await runFfmpeg( ["-hide_banner", "-loglevel", "error", "-y", ...baseInput, "-t", String(run.duration), "-ar", rate, "-ac", channels, "-c:a", "pcm_f32le", base], { });
      tracks.push(base);
      for (let i = 0; i < active.length; i += 16) {
        const batch = active.slice(i, i + 16); const args: string[] = ["-hide_banner", "-loglevel", "error", "-y"];
        for (const p of batch) args.push(...(p.loop ? ["-stream_loop", "-1", "-t", String(p.duration+p.sourceOffset+.05)] : ["-ss", String(p.sourceOffset), "-t", String(p.duration)]), "-i", run.assets.find(a => a.id === p.assetId)!.path);
        const filters = batch.map((p, j) => {
          const {duck,highPass,fades}=clipProcessing(run,p,active,planned);
          return `[${j}:a:0]${[`aresample=${rate}`,p.loop?`atrim=start_sample=${Math.round(p.sourceOffset*output.sampleRate)}:end_sample=${Math.round((p.sourceOffset+p.duration)*output.sampleRate)}`:"",highPass, "aformat=channel_layouts=stereo", "asetpts=PTS-STARTPTS", `volume=${p.gainDb}dB`, duck, ...fades, `adelay=${Math.round(p.start * 1000)}:all=1`].filter(Boolean).join(",")}[a${j}]`;
        });
        // Mixed short inputs can lose continuous timestamps; bound padding and trimming by samples.
        filters.push(`${batch.map((_, j) => `[a${j}]`).join("")}amix=inputs=${batch.length}:normalize=0:duration=longest,apad=whole_len=${sampleCount},atrim=end_sample=${sampleCount},asetpts=N/SR/TB[mix]`);
        const filterFile = path.join(temp, `filter-${i}.txt`); await fs.writeFile(filterFile, filters.join(";"));
        const track = path.join(temp, `track-${i}.wav`);
        await runFfmpeg( [...args, "-filter_complex_script", filterFile, "-map", "[mix]", "-t", String(run.duration), "-ar", rate, "-ac", channels, "-c:a", "pcm_f32le", track], { });
        tracks.push(track);
      }
      // Tree reduction keeps file descriptors bounded even for hundreds of placements.
      let layer = tracks; let generation = 0;
      while (layer.length > 1) {
        const next: string[] = [];
        for (let i = 0; i < layer.length; i += 16) {
          const group = layer.slice(i, i + 16); const out = path.join(temp, `mix-${generation}-${i}.wav`);
          await runFfmpeg( ["-hide_banner", "-loglevel", "error", "-y", ...group.flatMap(f => ["-i", f]), "-filter_complex", `${group.map((_, j) => `[${j}:a]`).join("")}amix=inputs=${group.length}:normalize=0:duration=longest[mix]`, "-map", "[mix]", "-t", String(run.duration), "-c:a", "pcm_f32le", out], { });
          next.push(out);
        }
        layer = next; generation++;
      }
      return layer[0];
      };
      let raw=await mixTracks();
      let passes=1;
      if(askAstra&&run.mixReport&&measuredClips&&(run.modelMixPlan||active.some(p=>p.scoreLevel))){
        const review=await reviewAstraMix(run,active,measuredClips,await mixEnvelope(raw));
        run.mixReport.astraReview=review;
        if(review && astraAuthority)run.mixReport.adjustedClips=review.adjusted;
        run.progress='正在复测动作层次并生成视频';
        if(review?.adjusted){raw=await mixTracks();passes++;}
      }
      const contacts=verify?await readContacts(run,temp,raw):[];
      const changes=balanceContacts(contacts);
      if(!astraAuthority&&changes.length){
        for(const c of changes){
          for(const p of active){
            const e=run.events.find(e=>e.id===p.eventId);
            if(!p.locked&&!e?.locked&&(p.eventId===c.id||e?.sourceAttackEventId===c.id))p.gainDb=round(Math.max(-60,p.gainDb+c.adjustmentDb));
          }
        }
        raw=await mixTracks();passes++;
      }
      if(!astraAuthority&&verify&&run.mixReport){
        if(edits){
          run.mixReport.extendedTails=edits.report.extendedTails;
          run.mixReport.naturalTailClips=edits.report.naturalTailClips;
        }
        run.mixReport.adjustedClips=run.placements.filter((p,i)=>p.gainDb!==initial[i].gainDb||p.duration!==initial[i].duration).length;
      }
      const tempAudio = path.join(temp, "preview.wav"); const tempVideo = path.join(temp, "preview.mp4");
      let master = "alimiter=limit=0.95:level=0:latency=1";
      const targetTp=run.mixReport?.truePeakDb??SFX_WORKFLOW.mix.truePeakDb;
      const loudness=`I=${run.mixReport?.targetLufs??SFX_WORKFLOW.mix.targetLufs}:TP=${targetTp}:LRA=${SFX_WORKFLOW.mix.loudnessRange}`;
      const modelMaster=astraAuthority && !!run.modelMixPlan && !!run.mixReport;
      if (planned || modelMaster) {
        const measured = await runFfmpeg(["-hide_banner", "-i", raw, "-af", `loudnorm=${loudness}:print_format=json`, "-f", "null", "-"], { });
        const match = measured.stderr.match(/\{\s*"input_i"[\s\S]*?\}/);
        const levels = match ? JSON.parse(match[0]) as Record<string, string> : undefined;
        const finite = levels && ["input_i", "input_tp", "input_lra", "input_thresh", "target_offset"].every(k => Number.isFinite(Number(levels[k])));
        if (finite && levels) {
          if(modelMaster||run.workflow?.options.audioWorkflow||verify||planned?.report.perspective.knownClips) {
            // Fixed gain retains the near/far hierarchy and avoids loudnorm's dynamic fallback.
            const ceiling=run.workflow?.options.audioWorkflow || modelMaster ? Math.min(targetTp,20*Math.log10(SFX_WORKFLOW.mix.limiter)-.15) : targetTp;
            const gainDb=round(Math.min((run.mixReport?.targetLufs??SFX_WORKFLOW.mix.targetLufs)-Number(levels.input_i),ceiling-Number(levels.input_tp)));
            master=`volume=${gainDb}dB,alimiter=limit=${SFX_WORKFLOW.mix.limiter}:level=0:latency=1`;
            if(run.mixReport)run.mixReport.mastering="linear-distance-headroom";
          } else {
            master = `loudnorm=${loudness}:measured_I=${levels.input_i}:measured_TP=${levels.input_tp}:measured_LRA=${levels.input_lra}:measured_thresh=${levels.input_thresh}:offset=${levels.target_offset}:linear=true,alimiter=limit=${SFX_WORKFLOW.mix.limiter}:level=0:latency=1`;
            if(run.mixReport)run.mixReport.mastering="loudnorm-two-pass";
          }
        }else if(run.mixReport)run.mixReport.mastering="peak-only";
      }
      await runFfmpeg( ["-hide_banner", "-loglevel", "error", "-y", "-i", raw, "-af", master, "-t", String(run.duration), "-ar", rate, "-ac", channels, "-c:a", output.audioCodec, tempAudio], { });
      if (run.mixReport && (planned || modelMaster)) {
        const measured = await runFfmpeg(["-hide_banner", "-i", tempAudio, "-af", `loudnorm=${loudness}:print_format=json`, "-f", "null", "-"], { });
        const match = measured.stderr.match(/\{\s*"input_i"[\s\S]*?\}/);
        const levels = match ? JSON.parse(match[0]) as Record<string, string> : {};
        run.mixReport.measuredLufs = Number.isFinite(Number(levels.input_i)) ? Number(levels.input_i) : null;
        run.mixReport.measuredTruePeakDb = Number.isFinite(Number(levels.input_tp)) ? Number(levels.input_tp) : null;
        if(contacts.length){
          const final=await readContacts(run,temp,tempAudio);
          const unresolved=balanceContacts(final).length;
          run.mixReport.scoreReview={passes,unresolved,contacts:contacts.map((c,i)=>({at:c.at,targetDb:c.targetDb,beforeDb:c.beforeDb,afterDb:final[i].afterDb,adjustmentDb:c.adjustmentDb}))};
          if(unresolved)run.warnings.push(`成片复测仍有 ${unresolved} 处主击强弱与设计不一致，请试听。`);
        }
        await writeJson(path.join(outputDir, "mix-report.json"), run.mixReport);
      }
      let copiedVideo=false;
      if(options.videoSource) {
        try {
          await runFfmpeg(["-hide_banner","-loglevel","error","-y","-i",options.videoSource,"-i",tempAudio,"-map","0:v:0","-map","1:a:0","-t",String(run.duration),"-c:v","copy","-c:a",output.previewAudioCodec,"-b:a","192k","-movflags","+faststart",tempVideo],{});
          copiedVideo=true;
        } catch { /* Missing/incompatible parent preview: encode from the source video. */ }
      }
      if(!copiedVideo)await runFfmpeg( ["-hide_banner", "-loglevel", "error", "-y", "-i", run.videoPath, "-i", tempAudio, "-map", "0:v:0", "-map", "1:a:0", "-t", String(run.duration), "-c:v", output.videoCodec, "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:a", output.previewAudioCodec, "-b:a", "192k", "-movflags", "+faststart", tempVideo], { });
      await fs.copyFile(tempAudio, audio); await fs.copyFile(tempVideo, video);
      await exportTimeline({...run,render:{audio,video,revision:run.revision}}, outputDir);
      return { audio, video, revision: run.revision };
    } catch (e) { throw new Error(`预览渲染失败，请检查 FFmpeg 和素材文件：${String(e instanceof Error ? e.message : e).slice(0, 600)}`); }
    finally { await fs.rm(temp, { recursive: true, force: true }); }
  }
}




