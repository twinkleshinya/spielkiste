import {assertProjectExternalProcessingAllowed,compatibilityEvidence,requiresProjectAudioReview,scopeProjectStyleProfile,projectProcessingPolicy,type CreativeBrief} from "./CreativeBrief.js";
import {isModelDriven} from "./WorkflowPolicy.js";
import type {AiReasoningEffort} from "./ReasoningEffort.js";
import {selectLocalAudio} from './LocalAudioSelector.js';
import { AudioAsset, AudioLibraryIndex, SoundEvent, SoundPlacement } from "./models.js";
import { assetNameAdvice } from "./AssetIntent.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { writeJson } from "./SfxRunStore.js";
import { SFX_WORKFLOW } from "./WorkflowPolicy.js";
import {keywordPreferenceResolver,pathPreference,referenceStylesFor} from "./LibraryPreferences.js";
import { chargeContinuityAdvice } from "./SoundIntentReview.js";
import {eligibleAssets,filterEventCandidates} from "./AssetExclusions.js";
import {AudioLibraryIndexer} from './AudioLibraryIndexer.js';

export type AudioSample = { assetId: string; data: string; format: "wav"; segments: { start: number; end: number }[] };
export type AudioDescription = { assetId: string; summary: string; tags: string[]; energy: number; hasMusic: boolean; hasSpeech: boolean };
export type SelectionTask = { creativeBrief?:CreativeBrief; taskId: string; event: Pick<SoundEvent, "id" | "category" | "description" | "query" | "type" | "start" | "end" | "actor" | "phase" | "evidence" | "musicStage" | "intensity" | "distance" | "importance" | "contactOutcome" | "targetActor" | "contactEvidence" | "contactTime" | "sourceAttackEventId">; role: string; layerQuery: string; previousAssetId?: string; candidates: (AudioDescription & { fileName: string; relativePath?: string; duration?: number; pathPreference?: {path:string;weight:number}; pathPreferences?: {path:string;weight:number}[]; keywordPreference?: NonNullable<AudioLibraryIndex["keywordPreferences"]>[number]; keywordPreferences?: NonNullable<AudioLibraryIndex["keywordPreferences"]>[number][]; pitchSweep?: boolean; nameAdvice?: ReturnType<typeof assetNameAdvice>; continuityAdvice?: ReturnType<typeof chargeContinuityAdvice> })[] };
export type RecoveryTask = {taskId:string;query:string;description:string;reason:string};
export type RecoveryAsset = {assetId:string;fileName:string;relativePath:string;acoustics?:AudioAsset['acoustics']};
export type AudioSelectionModel = { model: string; reasoningEffort?: AiReasoningEffort; initialize?(): Promise<void>; describe(samples: AudioSample[], signal?: AbortSignal): Promise<unknown>; choose(tasks: SelectionTask[], signal?: AbortSignal,samples?:AudioSample[]): Promise<unknown>; discover?(tasks:RecoveryTask[],catalogue:RecoveryAsset[],signal?:AbortSignal):Promise<unknown> };
export type AudioClipSource = { sample(asset: AudioAsset, music: boolean, outputDir: string, signal?: AbortSignal): Promise<AudioSample>; inspect?(asset: AudioAsset, signal?: AbortSignal): Promise<boolean> };
export type SelectionOptions = { brief?: CreativeBrief; outputDir: string; cacheDir: string; signal?: AbortSignal; progress?: (message: string) => void; previousPlacements?: SoundPlacement[]; measurements?:ReadonlyMap<string,{sync:number;stereoDelta:number;peak:number}>; recoveryAttempt?:boolean };
export type SelectionReport = { ruleRetainedLayers?:number; elapsedMs?: number; processing?:'local'|'gateway'; pendingAuditionLayers?:number; model: string; status: "complete" | "partial" | "fallback" | "skipped"; analyzedAssets: number; cachedAssets: number; selectedLayers: number; rejectedLayers: number; fallbackLayers: number; warnings: string[]; decisions: { eventIds: string[]; taskId: string; assetId: string | null; reason: string; basis: "audio-context" | "fallback" | "local-name-acoustics" | "anonymous-features" | "model-decision" | "model-rejected" }[]; audio: AudioDescription[] };

function uniqueCandidates<T extends { assetId: string }>(items: T[], limit = Number.POSITIVE_INFINITY): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    if (seen.has(item.assetId)) continue;
    seen.add(item.assetId);
    result.push(item);
    if (result.length >= limit) break;
  }
  return result;
}

const descriptionSchema = z.object({ assetId: z.string(), summary: z.string().min(1).max(2000), tags: z.array(z.string().max(100)).max(20), energy: z.number().min(0).max(1), hasMusic: z.boolean(), hasSpeech: z.boolean() });
const choicesSchema = z.object({ choices: z.array(z.object({ taskId: z.string(), assetId: z.string().nullable(), reason: z.string().min(1).max(2000), confidence: z.number().min(0).max(1),meetsDescription:z.boolean().optional(),meetsProjectStyle:z.boolean().optional() })).max(100) });

export class GeminiAudioSelector {
  constructor(private model: AudioSelectionModel, private clips: AudioClipSource) {}
  async select(events: SoundEvent[], index: AudioLibraryIndex, options: SelectionOptions): Promise<SelectionReport> {
    if(projectProcessingPolicy(index).localAudio){
      if(isModelDriven(this.model.model)) throw new Error(`${this.model.model} 不能在禁止音频外发的项目中执行素材试听选材；已停止，不使用本地规则替代。`);
      return selectLocalAudio(events,index,options);
    }
    assertProjectExternalProcessingAllowed(index,'audio');
    const selectionStarted = Date.now();
    options.signal?.throwIfAborted();
    await this.model.initialize?.();
    const report: SelectionReport = { model: this.model.model, status: "skipped", analyzedAssets: 0, cachedAssets: 0, selectedLayers: 0, rejectedLayers: 0, fallbackLayers: 0, warnings: [], decisions: [], audio: [] };
    filterEventCandidates(events.filter(e=>!e.locked),index.assets,index);
    const assets = new Map(eligibleAssets(index.assets,index).map(a => [a.id, a]));
    type Group = { taskId: string; events: SoundEvent[]; layers: NonNullable<SoundEvent["layers"]>; ids: string[] };
    const groups: Group[] = [];
    const unlocked = events.filter(e => !e.locked && (index.audioOutputMode === 'sfx' ? e.category !== 'music' : index.audioOutputMode === 'music' ? e.category === 'music' : true));
    // Keep manual audition choices apart from the shortlist that may be used
    // automatically. Strict rejection and cross-layer dedup must not erase them.
    for(const event of unlocked) {
      if(!event.layers?.length)event.layers=[{id:'default',role:event.category==='other'?'texture':event.category,query:event.query,offset:0,candidates:[...event.candidates]}];
      for(const layer of event.layers){
        const seen=new Set<string>();
        layer.alternatives=uniqueCandidates([...layer.candidates,...layer.alternatives||[]].flatMap(c=>{const asset=assets.get(c.assetId);return asset?.usable&&!seen.has(asset.id)&&Boolean(seen.add(asset.id))?[{assetId:asset.id,score:c.score,reason:`待试听备选（非自动选用）：${c.reason}`}]:[];}),SFX_WORKFLOW.candidates.alternatives);
      }
    }
    for (const event of unlocked.filter(e => e.category !== "music")) {
      if (!event.layers?.length) event.layers = [{ id: "default", role: event.category === "other" ? "texture" : event.category, query: event.query, offset: 0, candidates: [...event.candidates] }];
      for (const layer of event.layers || []) {
        layer.candidates = layer.candidates.filter(c => assets.get(c.assetId)?.usable);
        const ids = layer.candidates.slice(0, Math.min(12, layer.candidates.length)).map(c => c.assetId);
        if (ids.length) groups.push({ taskId: `${event.id}:${layer.id}`, events: [event], layers: [layer], ids });
      }
    }
    const musicEvents = unlocked.filter(e => e.category === "music");
    if (musicEvents.length) {
      const ids = [...new Set(musicEvents.flatMap(e => e.candidates.map(c => c.assetId)))].filter(id => assets.get(id)?.usable).slice(0, 6);
      for (const event of musicEvents) if (!event.layers?.length && event.candidates.length) event.layers = [{ id: "default", role: "music", query: event.query, offset: 0, candidates: [...event.candidates] }];
      if (ids.length) groups.unshift({ taskId: "music:continuous", events: musicEvents, layers: musicEvents.flatMap(e => e.layers || []), ids });
    }
    const wanted = [...new Set(groups.flatMap(g => g.ids))].slice(0, SFX_WORKFLOW.selection.maxAudioAssets);
    const descriptions = new Map<string, AudioDescription>();
    const descriptionFailures = new Set<string>();
    const auditionSamples=new Map<string,AudioSample>();
    const keys = new Map<string, string>();
    await fs.mkdir(options.cacheDir, { recursive: true });
    for (const id of wanted) {
      const a = assets.get(id)!;
      const key = createHash("sha256").update(JSON.stringify(["audio-v3-effort", this.model.model, this.model.reasoningEffort || "high", a.path, a.size, a.mtimeMs, groups.some(g => g.taskId === "music:continuous" && g.ids.includes(id))])).digest("hex");
      keys.set(id, path.join(options.cacheDir, `${key}.json`));
      try {
        const cached = descriptionSchema.parse(JSON.parse(await fs.readFile(keys.get(id)!, "utf8")));
        if (cached.assetId === id && (!this.clips.inspect || await this.clips.inspect(a, options.signal))) {
          if ((a.pitchSweep === undefined && groups.some(g => /^ui_/.test(g.events[0].type) && g.ids.includes(id))) || !a.acoustics && !groups.some(g=>g.taskId==="music:continuous"&&g.ids.includes(id))) await this.clips.sample(a, false, options.outputDir, options.signal);
          descriptions.set(id, cached); report.cachedAssets++;
        }
      } catch { /* stale or missing cache */ }
    }
    const pending = wanted.filter(id => !descriptions.has(id));
    for (let i = 0; i < pending.length; i += 3) {
      options.signal?.throwIfAborted();
      const samples: AudioSample[] = [];
      for (const id of pending.slice(i, i + 3)) {
        if(!assets.get(id)?.usable)continue;
        try { samples.push(await this.clips.sample(assets.get(id)!, groups.some(g => g.taskId === "music:continuous" && g.ids.includes(id)), options.outputDir, options.signal)); }
        catch (error) {
          options.signal?.throwIfAborted();
          const asset=assets.get(id)!;
          // Keep decode failures as non-executable candidates rather than
          // discarding them from the user's alternatives.
          asset.warning ||= "候选片段试听转换失败，保留候选供模型/人工复核";
          const detail=error instanceof Error ? error.message.slice(0,180) : "转换失败";
          descriptions.set(id,{assetId:id,summary:`本地试听片段转换失败（${detail}）；仅提供文件名、目录与声学索引，未声称已试听`,tags:[...asset.tags,asset.fileName],energy:Math.max(0,Math.min(1,((asset.rmsDb??-48)+48)/48)),hasMusic:Boolean(asset.musicOnly),hasSpeech:false});
          report.warnings.push(`候选 ${asset.fileName} 无法制作试听片段，保留候选继续分析：${detail}`);
        }
      }
      if (!samples.length) continue;
      for(const sample of samples)auditionSamples.set(sample.assetId,sample);
      options.progress?.(`${this.model.model} 分析本地候选声音：${Math.min(i + 3, pending.length)}/${pending.length}，另有 ${report.cachedAssets} 份缓存`);
      try {
        const parsed = z.object({ assets: z.array(descriptionSchema).max(10) }).parse(await this.model.describe(samples, options.signal));
        for (const sample of samples) {
          const matching = parsed.assets.filter(a => a.assetId === sample.assetId);
          if (matching.length === 1) { descriptions.set(sample.assetId, matching[0]); await writeJson(keys.get(sample.assetId)!, matching[0]); }
          else report.warnings.push(`候选 ${assets.get(sample.assetId)!.fileName} 缺少有效音频分析。`);
        }
      } catch { options.signal?.throwIfAborted();
        for (const sample of samples) descriptionFailures.add(sample.assetId);
        report.warnings.push(`${this.model.model} 第 ${Math.floor(i/3)+1} 批音频分析未完成，其余批次继续处理；本批未听取的候选保留缺口，需重试或人工试听。`);
      }
    }
    report.audio = [...descriptions.values()]; report.analyzedAssets = descriptions.size;
    for(const group of groups) {
      // Keep failed IDs until the per-group failure pass below records the gap.
      // They are not sent to the model because candidateRows requires a description.
      group.ids=group.ids.filter(id=>assets.get(id)?.usable || descriptionFailures.has(id));
      for(const layer of group.layers)layer.candidates=layer.candidates.filter(c=>assets.get(c.assetId)?.usable);
    }
    for(const group of groups.filter(g=>g.taskId!=="music:continuous")) {
      // Keep the complete bounded manifest for the selected model. Only the
      // number of clips sent for acoustic audition is capped below; a model may
      // still choose any valid candidate from the user's path/keyword pool.
      group.ids=uniqueCandidates(group.ids.map(assetId=>({assetId,score:1,reason:"模型候选池"})),SFX_WORKFLOW.independent.searchLimit).map(r=>r.assetId);
    }
    if(index.audioOutputMode==="sfx")for(const group of groups){
      const musical=new Set(group.ids.filter(id=>descriptions.get(id)?.hasMusic));
      if(!musical.size)continue;
      group.ids=group.ids.filter(id=>!musical.has(id));
      for(const layer of group.layers)layer.candidates=layer.candidates.filter(c=>!musical.has(c.assetId));
      report.warnings.push("仅音效模式：已排除音频分析确认混有音乐的候选；保留手动试听备选。");
    }
    const tasks: SelectionTask[] = groups.map(g => {
      const event = g.events[0];
      const previousAssetId = options.previousPlacements?.find(p => p.enabled && p.eventId === event.id && p.layerId === g.layers[0]?.id && g.ids.includes(p.assetId))?.assetId;
      const layerQuery = g.layers.map(l => l.query).join("；").slice(0, 2000);
      const candidateRows = g.ids.filter(id => descriptions.has(id)).map(id => {
        const asset = assets.get(id)!;
        const pref = pathPreference(asset.path, index.libraryPreferences);
        const allPrefs = (index.libraryPreferences || []).flatMap((item, index) => {
          const target = asset.path.replace(/\\/g, "/").toLowerCase();
          const wanted = item.path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
          return wanted && (target === wanted || target.startsWith(`${wanted}/`))
            ? [{ path: `priority-${index + 1}`, weight: item.weight }]
            : [];
        });
        const keywordResolver = keywordPreferenceResolver(index.keywordPreferences, event);
        const keyword = keywordResolver(asset);
        const allKeywords = (index.keywordPreferences || []).filter(item => {
          if (item.purpose === "reference" || item.weight <= 1) return false;
          const name = `${asset.fileName} ${asset.relativePath} ${asset.path}`.normalize("NFKC").toLowerCase();
          return name.includes(item.keyword.normalize("NFKC").toLowerCase());
        });
        return { ...descriptions.get(id)!, fileName: asset.fileName, relativePath: asset.relativePath.split(/[\/]/).slice(-2).join('/').slice(0, 240), pathPreference: pref ? { path: allPrefs[0]?.path || "priority-directory", weight: pref.weight } : undefined, pathPreferences: allPrefs, keywordPreference: keyword, keywordPreferences: allKeywords, duration: asset.duration, pitchSweep: asset.pitchSweep, nameAdvice: assetNameAdvice(event, g.layers[0]?.role || event.category, asset), continuityAdvice: chargeContinuityAdvice(event, layerQuery, descriptions.get(id)!.summary, descriptions.get(id)!.tags) };
      });
      return { creativeBrief: { audioOutputMode: index.audioOutputMode, descriptionConstraints: index.descriptionConstraints, videoDescription: index.videoDescription, soundRequirements: index.soundRequirements, style: index.style, referenceWorks: index.referenceWorks, libraryRootNames: index.libraryRootNames, libraryPreferences: index.libraryPreferences, keywordPreferences: index.keywordPreferences, excludedKeywords: index.excludedKeywords, excludedLibraryPaths: index.excludedLibraryPaths, libraryCount: index.libraryCount ?? index.assets.length, libraryPathCount: index.libraryPathCount ?? 1, excludedLibraryCount: index.excludedLibraryCount ?? index.excludedLibraryPaths?.length ?? 0, styleProfile: scopeProjectStyleProfile(index.styleProfile, { videoDescription: index.videoDescription, soundRequirements: index.soundRequirements, audioOutputMode: index.audioOutputMode, event }), styleCompatibility: compatibilityEvidence(index.styleCompatibility), referenceStyles: referenceStylesFor(event, index.referenceStyles)?.map(r => ({ ...r, profile: scopeProjectStyleProfile(r.profile, { videoDescription: index.videoDescription, soundRequirements: index.soundRequirements, audioOutputMode: index.audioOutputMode, event })! })) }, taskId: g.taskId, role: g.layers[0]?.role || event.category, layerQuery, previousAssetId, event: { id: event.id, start: event.start, end: g.events.at(-1)!.end, type: event.type, category: event.category, description: event.category === "music" ? g.events.map(e => `${e.musicStage || ""}: ${e.description}`).join("；").slice(0, 2000) : event.description, query: g.events.map(e => e.query).join("；").slice(0, 2000), actor: event.actor, phase: event.phase, evidence: event.evidence, musicStage: event.musicStage, intensity: event.intensity, distance: event.distance, importance: event.importance, contactOutcome: event.contactOutcome, targetActor: event.targetActor, contactEvidence: event.contactEvidence, contactTime: event.contactTime, sourceAttackEventId: event.sourceAttackEventId }, candidates: candidateRows };
    });
    // A model cannot make a final decision for a layer if any of the bounded
    // candidates it was supposed to compare failed acoustic analysis. The
    // original candidates already live in `alternatives` for manual audition;
    // clear the executable shortlist so a later placement pass cannot turn a
    // local rule candidate into audio while the selected model is incomplete.
    const blockedByDescription = new Set<string>();
    for (const group of groups) {
      // A decode/description failure belongs to the individual recording. It
      // must not erase other valid candidates from the same event.
      const failedIds = new Set(group.ids.filter(id => descriptionFailures.has(id)));
      if (!failedIds.size) continue;
      for (const layer of group.layers) {
        layer.candidates = layer.candidates.filter(candidate => !failedIds.has(candidate.assetId));
      }
      group.ids = group.ids.filter(id => !failedIds.has(id));
      report.warnings.push(`${this.model.model} 有 ${failedIds.size} 份候选无法完成音频分析；已剔除失败文件，保留同层其余候选继续交给模型。`);
      if (!group.ids.some(id => descriptions.has(id))) {
        blockedByDescription.add(group.taskId);
        for (const event of group.events) event.requiresHumanReview = true;
        for (const layer of group.layers) {
          layer.alternatives = uniqueCandidates(layer.alternatives || layer.candidates, SFX_WORKFLOW.candidates.alternatives);
          layer.candidates = [];
        }
        report.fallbackLayers += group.layers.length;
        report.decisions.push({taskId: group.taskId, eventIds: group.events.map(e => e.id), assetId: null, basis: 'fallback', reason: `${this.model.model} 未完成该层候选音频分析；同层没有剩余可用候选，工具仅保留人工试听备选并停止贴片，不使用本地规则替代`});
      }
    }
    for (let i = 0; i < tasks.length; i += 8) {
      options.signal?.throwIfAborted();
      const batch = tasks.slice(i, i + 8).filter(t => t.candidates.length);
      let choices: z.infer<typeof choicesSchema>["choices"] = [];
      let batchFailure: unknown;
      if (batch.length) {
        const selectionLabel = index.audioOutputMode === "sfx"
          ? "音效"
          : index.audioOutputMode === "music"
            ? "音乐"
            : "音效与音乐";
        options.progress?.(`${this.model.model} 结合画面选择${selectionLabel}：${Math.min(i + 8, tasks.length)}/${tasks.length} 层`);
        try {
          const audio:AudioSample[]=[];
          for(const id of new Set(batch.flatMap(t=>t.candidates.map(c=>c.assetId)))){
            if(!auditionSamples.has(id))auditionSamples.set(id,await this.clips.sample(assets.get(id)!,batch.some(t=>t.event.category==='music'&&t.candidates.some(c=>c.assetId===id)),options.outputDir,options.signal));
            audio.push(auditionSamples.get(id)!);
          }
          choices = choicesSchema.parse(await this.model.choose(batch, options.signal,audio)).choices;
        }
        catch (error) {
          options.signal?.throwIfAborted();
          batchFailure = error;
          const detail = error instanceof Error ? error.message.slice(0, 240) : "模型请求失败";
          report.warnings.push(`${this.model.model} 选材决策失败：${detail}；本批不使用本地候选替代，需重试。`);
        }
      }
      for (const task of tasks.slice(i, i + 8)) {
        if (blockedByDescription.has(task.taskId)) continue;
        const group = groups.find(g => g.taskId === task.taskId)!;
        // A failed request is a transport/model failure, not an intentional
        // rejection. Keep the candidate manifest for retry and mark the layer as
        // fallback so the service stops before creating placements.
        if (batchFailure) {
          for (const event of group.events) event.requiresHumanReview = true;
          for (const layer of group.layers) {
            layer.alternatives = uniqueCandidates(layer.alternatives || layer.candidates, SFX_WORKFLOW.candidates.alternatives);
            layer.candidates = [];
          }
          report.fallbackLayers += group.layers.length;
          report.decisions.push({ taskId: task.taskId, eventIds: group.events.map(e => e.id), assetId: null, basis: "fallback", reason: `${this.model.model} 未完成该批最终选材，工具仅保留人工试听备选，不使用本地规则替代：${batchFailure instanceof Error ? batchFailure.message.slice(0, 240) : "模型请求失败"}` });
          continue;
        }
        // Captions can miss swept tones; apply measured UI constraints before trusting them.
        const matches = choices.filter(c => c.taskId === task.taskId);
        const choice = matches.length === 1 ? matches[0] : undefined;
        const strictDescription=Boolean(index.descriptionConstraints&&(index.descriptionConstraints.exclusive||index.descriptionConstraints.restrictions.length||group.events.some(e=>e.descriptionRequirementIds?.length)));
        if(requiresProjectAudioReview(index)&&(!choice||choice.meetsProjectStyle!==true||choice.assetId===null||!task.candidates.some(c=>c.assetId===choice.assetId))){
          for(const layer of group.layers){ layer.alternatives=uniqueCandidates(layer.candidates,SFX_WORKFLOW.candidates.alternatives); layer.candidates=[]; }
          for(const event of group.events)event.requiresHumanReview=true;
          report.rejectedLayers+=group.layers.length;
          const reason=choice?.reason||'未获得项目风格试听符合性判断';
          report.warnings.push(`${task.event.start.toFixed(3)}秒 ${task.event.description}：项目风格未通过试听复核，保留缺口与人工备选。`);
          report.decisions.push({taskId:task.taskId,eventIds:group.events.map(e=>e.id),assetId:null,basis:'audio-context',reason});
          continue;
        }
        if(strictDescription&&(!choice||choice.meetsDescription!==true||choice.assetId!==null&&!task.candidates.some(c=>c.assetId===choice.assetId))){
          for(const layer of group.layers){ layer.alternatives=uniqueCandidates(layer.candidates,SFX_WORKFLOW.candidates.alternatives); layer.candidates=[]; }
          report.rejectedLayers+=group.layers.length;
          report.warnings.push(`${task.event.start.toFixed(3)}秒 ${task.event.description}：素材未通过描述要求复核，保留缺口，不使用规则回退。`);
          report.decisions.push({taskId:task.taskId,eventIds:group.events.map(e=>e.id),assetId:null,basis:'audio-context',reason:choice?.reason||'未获得描述符合性判断'});
          continue;
        }
        if (!choice || choice.assetId !== null && !task.candidates.some(c => c.assetId === choice.assetId)) {
          for (const layer of group.layers) {
            layer.alternatives = uniqueCandidates(layer.candidates, SFX_WORKFLOW.candidates.alternatives);
            layer.candidates = [];
          }
          for (const event of group.events) event.requiresHumanReview = true;
          report.rejectedLayers += group.layers.length;
          report.decisions.push({ taskId: task.taskId, eventIds: group.events.map(e => e.id), assetId: null, basis: "model-rejected", reason: "所选模型未返回有效候选，工具不使用本地规则替代" });
          continue;
        }
        const chosenCandidate = choice.assetId ? task.candidates.find(candidate => candidate.assetId === choice.assetId) : undefined;
        const uiEvent = task.event.actor === "ui" || /^ui[_-]/i.test(task.event.type) || /界面|按钮|提示音/.test(task.event.description);
        if (uiEvent && chosenCandidate?.pitchSweep) {
          for (const layer of group.layers) {
            layer.alternatives = uniqueCandidates(layer.candidates, SFX_WORKFLOW.candidates.alternatives);
            layer.candidates = [];
          }
          for (const event of group.events) event.requiresHumanReview = true;
          report.rejectedLayers += group.layers.length;
          const reason = "声学测量检测到明显扫频/变调，不适合作为细小界面提示音；保留人工备选，不使用本地规则替代";
          report.warnings.push(`${task.event.start.toFixed(3)}秒 ${task.event.description}：候选 ${chosenCandidate.fileName} 被硬性声学约束拒绝（扫频）`);
          report.decisions.push({ taskId: task.taskId, eventIds: group.events.map(e => e.id), assetId: null, basis: "model-rejected", reason });
          continue;
        }
        const preferred=choice.assetId?pathPreference(assets.get(choice.assetId)!.path,index.libraryPreferences):undefined;
        const modelLabel = /gemini/i.test(this.model.model) ? `Gemini（${this.model.model}）` : this.model.model;
        const reason = `${modelLabel} 音频片段＋画面判断：${choice.reason}${preferred?`；路径优先 ×${preferred.weight}（相关性优先）`:""}`;
        for (const layer of group.layers) {
          if (choice.assetId === null) layer.candidates = [];
          else layer.candidates = [{ assetId: choice.assetId, score: choice.confidence * 100, reason }, ...(strictDescription||requiresProjectAudioReview(index)?[]:layer.candidates.filter(c => c.assetId !== choice.assetId))];
        }
        if (choice.assetId === null) report.rejectedLayers += group.layers.length; else report.selectedLayers += group.layers.length;
        report.decisions.push({ taskId: task.taskId, eventIds: group.events.map(e => e.id), assetId: choice.assetId, reason, basis: "audio-context" });
      }
    }
    // The selected model owns cross-layer deduplication and the final winner.
    // Local code only keeps usable IDs and never turns a missing model decision
    // into a local-rule selection.
    for (const event of unlocked) if (event.layers) event.candidates = event.layers.flatMap(l => l.candidates).slice(0, 8);
    for(const group of groups)for(const layer of group.layers) {
      const selectedId=layer.candidates[0]?.assetId,description=selectedId?descriptions.get(selectedId):undefined;
      if(!description)continue;
      const advice=chargeContinuityAdvice(group.events[0],layer.query,description.summary,description.tags);
      if(advice.warnings.length) {
        for(const event of group.events)event.requiresHumanReview=true;
        report.warnings.push(`${group.events[0].start.toFixed(3)}秒 ${assets.get(selectedId!)?.fileName}：${advice.warnings.join("；")}`);
      }
    }
    // A rejected shortlist is a retrieval gap, not proof the library lacks that sound.
    // One recovery pass broadens intent and hears new recordings; never force a rejected pick.
    const missing=unlocked.flatMap(event=>(event.layers||[]).filter(layer=>!layer.candidates.length).map(layer=>({event,layer,taskId:`${event.id}:${layer.id}`})));
    if(missing.length&&!options.recoveryAttempt&&this.model.discover){
      options.progress?.(`${this.model.model} 扩展声音意图检索：${missing.length} 个缺声层`);
      const recoverySchema=z.object({recoveries:z.array(z.object({taskId:z.string(),queries:z.array(z.string().max(300)).max(6),assetIds:z.array(z.string()).max(8)})).max(100)});
      // A bounded, distributed catalogue includes opaque names; it is a discovery sample,
      // never a claim that Gemini listened to the entire library.
      const available=[...assets.values()].filter(a=>a.usable),catalogue:RecoveryAsset[]=[];
      for(let i=0;i<Math.min(240,available.length);i++){const a=available[Math.floor(i*available.length/Math.min(240,available.length))];catalogue.push({assetId:a.id,fileName:"",relativePath:"",acoustics:a.acoustics});}
      const retryEvents:SoundEvent[]=[];
      try{
        for(let offset=0;offset<missing.length;offset+=8){
          const batch=missing.slice(offset,offset+8);
          const discovered=recoverySchema.parse(await this.model.discover(batch.map(({event,layer,taskId})=>({taskId,query:`${event.query}; ${layer.query}`,description:event.description,reason:report.decisions.find(d=>d.taskId===taskId)?.reason||'初筛无候选'})),catalogue,options.signal));
          for(const {event,layer,taskId} of batch){
            const recovery=discovered.recoveries.filter(r=>r.taskId===taskId);if(recovery.length!==1)continue;
            const tried=new Set(groups.find(g=>g.taskId===taskId)?.ids||[]);
            const ranked=recovery[0].queries.flatMap(query=>new AudioLibraryIndexer().search(index,query,24,event));
            const direct=recovery[0].assetIds.flatMap(id=>{const a=assets.get(id);return a?.usable?[{asset:a,score:1,reason:`${this.model.model} 扩展目录候选，待听取验证`}]:[];});
            // Include model-discovered opaque filenames; a large lexical list must not
            // consume every listening slot before these recordings can be heard.
            const pool=[...direct.slice(0,2),...ranked.sort((a,b)=>b.score-a.score),...direct.slice(2)];
            const seen=new Set<string>();
            const candidates=uniqueCandidates(pool.filter(r=>!tried.has(r.asset.id)&&!seen.has(r.asset.id)&&Boolean(seen.add(r.asset.id))).map(r=>({assetId:r.asset.id,score:r.score,reason:r.reason})),Math.min(12,pool.length));
            if(candidates.length){
              const existing=retryEvents.find(e=>e.id===event.id);
              if(existing)existing.layers!.push({...layer,candidates});
              else retryEvents.push({...event,layers:[{...layer,candidates}],candidates});
            }
          }
        }
        if(retryEvents.length){
          const retry=await this.select(retryEvents,index,{...options,recoveryAttempt:true,outputDir:path.join(options.outputDir,'retrieval-recovery')});
          const taskIds=new Set(retryEvents.flatMap(e=>e.layers!.map(l=>`${e.id}:${l.id}`)));
          for(const taskId of taskIds){
            const old=report.decisions.find(d=>d.taskId===taskId),decision=retry.decisions.find(d=>d.taskId===taskId);
            if(old){if(old.basis==='fallback')report.fallbackLayers--;else if(old.assetId===null)report.rejectedLayers--;else report.selectedLayers--;}
            report.decisions=report.decisions.filter(d=>d.taskId!==taskId);
            if(decision)report.decisions.push({...decision,reason:`扩展检索后试听：${decision.reason}`});
          }
          for(const e of retryEvents)for(const recovered of e.layers!){const original=unlocked.find(v=>v.id===e.id)!,layer=original.layers!.find(l=>l.id===recovered.id)!;layer.candidates=recovered.candidates;layer.alternatives=recovered.alternatives;}
          report.selectedLayers+=retry.selectedLayers;report.rejectedLayers+=retry.rejectedLayers;report.fallbackLayers+=retry.fallbackLayers;
          report.cachedAssets+=retry.cachedAssets;report.analyzedAssets+=retry.analyzedAssets;report.audio=[...new Map([...report.audio,...retry.audio].map(a=>[a.assetId,a])).values()];report.warnings.push(...retry.warnings);
        }
      }catch(error){options.signal?.throwIfAborted();report.warnings.push(`扩展检索未完成：${error instanceof Error?error.message:'模型请求失败'}；缺项保留，不能视为已配声。`);}
    }
    for(const event of unlocked){
      // Do not deduplicate across layers after the model has made its choices:
      // two layers may intentionally share a motif or the same recording. Only
      // remove assets that became unusable and bound the manual alternatives.
      for(const layer of event.layers||[]){
        layer.candidates=layer.candidates.filter(c=>assets.get(c.assetId)?.usable);
        layer.alternatives=uniqueCandidates((layer.alternatives||[]).filter(c=>assets.get(c.assetId)?.usable),SFX_WORKFLOW.candidates.alternatives);
      }
      event.candidates=(event.layers||[]).flatMap(l=>l.candidates).slice(0,8);
    }
    const remaining=unlocked.flatMap(event=>(event.layers||[]).filter(l=>!l.candidates.length).map(l=>`${event.start.toFixed(3)}秒 ${event.description}（${l.query}）`));
    report.warnings=report.warnings.filter(w=>!unlocked.some(e=>(e.layers||[]).every(l=>l.candidates.length)&&[`${e.start.toFixed(3)}秒 ${e.description}：素材未通过描述要求复核`,`${e.start.toFixed(3)}秒 ${e.description}：项目风格未通过试听复核`].some(prefix=>w.startsWith(prefix))));
    for(const {event,taskId} of missing)if(!report.decisions.some(d=>d.taskId===taskId)){
      report.rejectedLayers++;report.decisions.push({taskId,eventIds:[event.id],assetId:null,basis:'audio-context',reason:'初筛及扩展检索均未获得可验证候选，声音尚未匹配'});
    }
    if(remaining.length)report.warnings.push(`声音尚未匹配，需补充素材或重试：${remaining.join('；')}`);
    report.status = !groups.length&&!missing.length ? "skipped" : report.fallbackLayers > 0 && report.selectedLayers + report.rejectedLayers === 0 ? "fallback" : remaining.length ? "partial" : report.fallbackLayers === 0 ? "complete" : report.selectedLayers + report.rejectedLayers > 0 ? "partial" : "fallback";
    report.warnings = [...new Set(report.warnings)];
    if (wanted.length < new Set(groups.flatMap(g => g.ids)).size) report.warnings.push(`候选音频分析达到${SFX_WORKFLOW.selection.maxAudioAssets}份上限，未分析的候选不代替模型决策；${requiresProjectAudioReview(index)?'仅供人工试听。':'可在模型重试或更新索引后继续。'}`);
    report.elapsedMs = Date.now() - selectionStarted;
    await writeJson(path.join(options.outputDir, "selection-report.json"), report);
    return report;
  }
}





