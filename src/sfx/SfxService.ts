import {applyProjectReference, exactReferenceCompatibility, applyExactProjectReference} from './ProjectSoundReference.js';
import {directSearch} from './ModelSearchDirection.js';
import {measureShortlist} from "./CandidatePreparation.js";
import {selectAstra,selectModel} from './AstraSelector.js';
import {requestAstraMixPlan,requestModelMixPlan, applyAstraExecutionPlan} from './AstraMixExecution.js';
import {isAstra,isModelDriven,isSupportedModel,ASTRA_MODEL} from './WorkflowPolicy.js';
import {usesScore,inspectClock,meterManifest,deliverWorkflow,archiveFile} from './AudioWorkflow.js';
import {referenceWorksFrom} from './CreativeBrief.js';
import {StyleResearcher,sharedProjectStyleDirectory} from "./StyleResearch.js";
import {assertProjectExternalProcessingAllowed,creativeContext,requiresProjectAudioReview,projectProcessingPolicy,type CreativeBrief} from "./CreativeBrief.js";
import {selectLocalAudio} from './LocalAudioSelector.js';
import {withProjectDataBoundary} from './DataBoundary.js';
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CreateRunSchema, ExpectedAiSchema, EventSchema, ExclusionFields, KeywordPreferencesSchema, PlacementSchema, SfxError, SfxRun, round, validateTimeline,type KeywordPreference } from "./models.js";
import {AudioLibraryCache} from "./AudioLibraryCache.js";
import { SfxRunStore, exportTimeline, writeJson } from "./SfxRunStore.js";
import { AudioLibraryIndexer } from "./AudioLibraryIndexer.js";
import { SfxVideoAnalyzer } from "./SfxVideoAnalyzer.js";
import { MediaTools, type MediaSource } from "./MediaTools.js";
import { OllamaVisionProvider } from "./OllamaVisionProvider.js";
import { CcSwitchVisionProvider } from "./CcSwitchVisionProvider.js";
import { createPlacements } from "./PlacementEngine.js";
import { SfxRenderer, eventsForOutputMode, placementsForOutputMode } from "./SfxRenderer.js";
import { probeAudio } from "./AudioLibraryIndexer.js";
import { hydratePlacements } from "./HydratePlacements.js";
import { buildEventTimeline } from "./EventTimelineBuilder.js";
import { planAllEventCandidatesResponsive, modelSearch, repairEventCandidates } from "./CandidatePlanner.js";
import { assetNameAdvice } from "./AssetIntent.js";
import { planAutoMix, shouldReapplySavedMixRules } from "./AutoMix.js";
import { usagePhase, withModelUsage } from "./ModelUsage.js";
import { selectReviewEvents } from "./SelectionPolicy.js";
import { prepareCandidates } from "./PrepareCandidates.js";
import { GeminiAudioSelector } from "./GeminiAudioSelector.js";
import { CcSwitchAudioProvider } from "./CcSwitchAudioProvider.js";
import { AudioCandidateClips } from "./AudioCandidateClips.js";
import { compareRuns, type SfxComparison } from "./SfxComparison.js";
import { prepareDiverseCandidates, measureDiverseShortlist } from "./CandidatePreparation.js";
import { diverseCandidates } from "./CandidateDiversity.js";
import { reviewSourceEdits } from "./GeminiSourceEditor.js";
import { edgeFades } from "./ClipEdit.js";
import { SFX_WORKFLOW, workflowSnapshot } from "./WorkflowPolicy.js";
import {buildWorkflowReport} from "./WorkflowReport.js";
import {PreservedSounds} from "./PreservedSounds.js";
import {additionalLibraryRoots,preferenceKey,normalizeExcludedLibraryPaths,normalizeKeywordPreferences,normalizeLibraryPreferences} from "./LibraryPreferences.js";
import {assetExclusionReasonResolver,normalizeExcludedKeywords,type AssetExclusions} from "./AssetExclusions.js";
import { applyEventTiming, DescribedEventResultSchema, DescribedEventsResultSchema, EventTimingResultSchema, type EventTimingProvider } from "./EventTiming.js";
import { SfxProjectStore } from "./SfxProjectStore.js";
import { SfxGitStore } from "./SfxGitStore.js";
import { ProjectGit } from "./ProjectGit.js";
import { ReaperExporter } from "./ReaperExporter.js";
import { AiConfigService, type AiReasoningEffort } from "./SfxAiConfig.js";
import {TaskControl,taskCheckpoint,taskSignal} from './TaskControl.js';
import {CONTACT_ANALYSIS_PROMPT,normalizeContactEvents} from './ContactOutcome.js';

function creativeFields(input:CreativeBrief):CreativeBrief{
  const value=input as CreativeBrief & { assets?: unknown[]; libraryPaths?: string[] };
  return {
    descriptionConstraints:input.descriptionConstraints,audioOutputMode:input.audioOutputMode,
    videoDescription:input.videoDescription,soundRequirements:input.soundRequirements,style:input.style,
    referenceWorks:input.referenceWorks,styleProfile:input.styleProfile,styleCompatibility:input.styleCompatibility,
    referenceStyles:input.referenceStyles,libraryPreferences:input.libraryPreferences,keywordPreferences:input.keywordPreferences,
    excludedKeywords:input.excludedKeywords,excludedLibraryPaths:input.excludedLibraryPaths,
    libraryRootNames:input.libraryRootNames ?? value.libraryPaths?.map(item=>path.basename(item)).filter(Boolean),
    libraryCount:input.libraryCount ?? value.assets?.length,
    libraryPathCount:input.libraryPathCount ?? value.libraryPaths?.length ?? 1,
    excludedLibraryCount:input.excludedLibraryCount ?? input.excludedLibraryPaths?.length ?? 0
  };
}

export function assertRequiredAudio(run:Pick<SfxRun,'analysisReport'|'events'|'placements'|'audioOutputMode'>){
  const review=run.analysisReport?.descriptionReview;
  const audible=new Set(run.placements.filter(p=>p.enabled&&p.duration>0&&(run.audioOutputMode==='sfx'?p.category!=='music':run.audioOutputMode==='music'?p.category==='music':true)).map(p=>p.eventId));
  const active=run.events.filter(e=>audible.has(e.id)&&!e.muted);
  const missing=review?.requirements.filter(r=>r.status!=='located'||!r.eventIds.length||r.eventIds.some(id=>!active.some(e=>e.id===id)))||[];
  if(missing.length)throw new SfxError(`描述中要求的声音没有实际启用：${missing.map(r=>r.text).join('；')}。请补充画面说明或更换素材库后重新分析。`);
  if(review?.constraints.exclusive && active.some(e=>!review.requirements.some(r=>r.eventIds.includes(e.id))))throw new SfxError('存在未获用户允许的额外声音，已停止生成，请重新分析。');
  if(!active.length)throw new SfxError('没有可发声的贴片，已停止生成。请核对画面、要求或素材库。');
}

type PreviewRenderer = { renderPreview(run: SfxRun, outputDir: string, options?: { preserveSavedMix?: boolean; preserveSourceEdits?: boolean; videoSource?: string; preservePlacementIds?: ReadonlySet<string> }): Promise<{ video: string; audio: string; revision: number }> };
const QUEUED_PROGRESS="等待其他生成任务完成，完成后会自动开始";
const INTERRUPTED_PROGRESS="上次任务被中断；点击继续可重新执行未完成操作，原版本保持不变";
const interruptedStatus=(run:{status:string;progress:string})=>['analyzing','rendering'].includes(run.status)||run.status==='paused'&&run.progress===QUEUED_PROGRESS;

const EditSchema = z.object({ revision: z.number().int().nonnegative(), events: z.array(EventSchema).max(1000), placements: z.array(PlacementSchema).max(1000), originalGainDb: z.number().finite().min(-60).max(6), originalMuted:z.boolean().optional(), audioOutputMode:z.enum(["all","sfx","music"]).optional(), musicEnabled: z.boolean().optional(),keywordPreferences:KeywordPreferencesSchema.optional(),...ExclusionFields });
const QuickEditSchema = z.object({revision:z.number().int().nonnegative(),target:z.enum(["event","placement"]),targetId:z.string().min(1),action:z.enum(["mute","unmute","delete"])});
const ReaperExportSchema = z.object({ templatePath: z.string().trim().min(1).optional(), outputPath: z.string().trim().min(1).optional(), channelMode: z.enum(["preserve", "mono", "stereo"]).default("preserve"),audioFormat:z.enum(["preserve","wav16","wav24","wav32f","wav64f"]).default("preserve"),sampleRate:z.union([z.literal(0),z.literal(44100),z.literal(48000),z.literal(88200),z.literal(96000),z.literal(192000)]).default(0),dither:z.enum(["auto","on","off"]).default("auto"),noiseShaping:z.boolean().default(false) });
function checkExpectedAi(expected: z.infer<typeof ExpectedAiSchema>, active: {model: string; reasoningEffort?: AiReasoningEffort}) {
  if (expected && (expected.model !== active.model || expected.reasoningEffort !== (active.reasoningEffort || "high"))) {
    throw new SfxError(`AI 设置已变化，页面选择 ${expected.model} / ${expected.reasoningEffort}，当前配置 ${active.model} / ${active.reasoningEffort || "high"}。已停止提交，请打开 AI 连接确认后再生成。`, 409);
  }
}
async function assertAutomaticAiReady(parsed: z.infer<typeof CreateRunSchema>): Promise<{ model: string; reasoningEffort?: AiReasoningEffort } | undefined> {
  if (parsed.analysisMode !== "auto") return undefined;

  // Every automatic run is pinned to the model selected in the workbench and
  // resolved through the local CC Switch compatible gateway. Direct Google
  // Gemini environment variables must never silently replace that selection.
  const service = new AiConfigService();
  // Validate the page snapshot against the active connection before checking readiness.
  // A stale page is a 409 model conflict; an unavailable gateway is a 503 readiness error.
  const snapshot = await service.snapshot();
  checkExpectedAi(parsed.expectedAi, snapshot);
  if (!snapshot.ready) throw new SfxError(`AI 连接未就绪：${snapshot.error || "请先打开右上角 AI 连接设置并测试连接"}`, 503);
  return { model: snapshot.model, reasoningEffort: snapshot.reasoningEffort || "high" };
}

export class SfxService {
  public libraryCache:AudioLibraryCache;
  private indexJobs=new Map<string,{id:string;status:"indexing"|"ready"|"failed";progress:string;error?:string;libraries:Array<{path:string;count:number;generatedAt:string}>}>();
  public store: SfxRunStore;
  public styles: StyleResearcher;
  public projects: SfxProjectStore;
  public projectGit: ProjectGit;
  private pending = new Map<string, Promise<void>>();
  private active = new Map<string, SfxRun>();
  private locks = new Set<string>();
  private failedWrites = new Map<string, SfxRun>();
  private controls = new Map<string,TaskControl>();
  private static readonly MAX_ACTIVE_GENERATIONS = 3;
  private generationSlots = 0;
  private queued = new Map<string,{run:SfxRun;work:()=>Promise<void>;operation:string;ready:Promise<void>;started:Promise<void>;wake:()=>void}>();
  constructor(
    public root = path.resolve(".output/sfx"),
    private selectorFactory = (model?:string, effort?:AiReasoningEffort,brief?:CreativeBrief): Pick<GeminiAudioSelector,'select'> => isAstra(model) ? {select:(events,index,options)=>selectAstra(events,index,options,effort,undefined,model)} : new GeminiAudioSelector(new CcSwitchAudioProvider(model, effort,brief), new AudioCandidateClips()),
    private timingFactory = (model?:string, effort?:AiReasoningEffort,brief?:CreativeBrief): EventTimingProvider => new CcSwitchVisionProvider(model, effort,brief),
    private mediaFactory = (): MediaSource => new MediaTools(),
    private rendererFactory = (): PreviewRenderer => new SfxRenderer()
  ) {
    this.libraryCache=new AudioLibraryCache(path.join(root,"indexes"));
    this.styles = new StyleResearcher(path.join(root,"style-profiles"),undefined,undefined,path.resolve(root)===path.resolve('.output/sfx')?sharedProjectStyleDirectory():undefined);
    this.store = new SfxRunStore(path.join(root, "runs"));
    this.projectGit = new ProjectGit(path.join(root,'project-git'));
    const metadataRoot = path.resolve(root) === path.resolve(".output/sfx") ? path.resolve("projects") : path.join(root, "projects");
    this.projects = new SfxProjectStore(metadataRoot, this.store, new SfxGitStore(path.resolve(".")));
  }
  refreshLibraryIndexes(input:unknown){
    const {paths}=z.object({paths:z.array(z.string().trim().min(1).max(2000)).min(1).max(14)}).parse(input);
    for(const [id,old]of this.indexJobs)if(old.status!=="indexing")this.indexJobs.delete(id);
    if(this.indexJobs.size>=4)throw new SfxError("正在更新素材库索引，请等待当前任务完成",409);
    const job={id:randomUUID(),status:"indexing" as "indexing"|"ready"|"failed",progress:"准备更新素材库索引",libraries:[] as Array<{path:string;count:number;generatedAt:string}>,error:undefined as string|undefined};
    this.indexJobs.set(job.id,job);
    void(async()=>{try{
      const unique=new Map(paths.map(p=>[preferenceKey(p),p]));
      for(const directory of unique.values()){
        job.progress=`更新索引：${directory}`;
        const {index}=await this.libraryCache.get(directory,{refresh:true,progress:count=>{job.progress=`更新索引：${directory} · ${count.toLocaleString()} 个音频`;},waiting:minutes=>{job.progress=`仍在更新索引：${directory} · ${minutes} 分钟未收到新文件，扫描继续；可检查共享盘连接`;}});
        job.libraries.push({path:index.root,count:index.assets.length,generatedAt:index.generatedAt});
      }
      job.status="ready";job.progress=`索引已更新 · ${job.libraries.reduce((n,l)=>n+l.count,0).toLocaleString()} 个音频`;
    }catch(error){job.status="failed";job.error=error instanceof Error?error.message:String(error);job.progress="索引更新失败，已保留上次成功记录";}})();
    return {id:job.id};
  }
  libraryIndexStatus(id:string){const job=this.indexJobs.get(id);if(!job)throw new SfxError("索引更新任务不存在或服务已重启，请重新更新",404);return job;}
  private async buildDelivery(run:SfxRun,native=false){
    if(!run.render||!usesScore(run)||run.render.revision!==run.revision)return;
    const status=run.status,progress=run.progress;
    try{
      run.status='rendering';
      run.render.delivery=await deliverWorkflow(this.root,run,native);
    }catch(error){
      taskSignal()?.throwIfAborted();
      const message=String(error instanceof Error?error.message:error).slice(0,450);
      run.render.delivery={runId:run.id,revision:run.revision,status:'failed',error:message};
      run.warnings.push('预览已保留，工程包未通过校验。'+message);
    }finally{run.status=status;run.progress=progress;}
  }
  async rebuildDelivery(id:string,body:unknown){
    const input=z.object({revision:z.number().int(),native:z.boolean().default(false)}).parse(body);
    if(this.pending.has(id)||this.locks.has(id))throw new SfxError('任务处理中，请稍后再试',409);
    this.locks.add(id);
    try{
      const run=await this.readRun(id);
      if(run.status!=='ready'||run.revision!==input.revision||!usesScore(run)||run.render?.revision!==run.revision)throw new SfxError('请先更新当前版本预览',409);
      run.render.delivery=await deliverWorkflow(this.root,run,input.native);
      await this.store.save(run);
      try {
        const usage=JSON.parse(await fs.readFile(path.join(this.store.directory(run.id),'usage-report.json'),'utf8'));
        await writeJson(path.join(this.store.directory(run.id),'workflow-report.json'),buildWorkflowReport(run,usage));
      } catch { /* delivery remains valid even if report rewrite is unavailable */ }
      return run.render.delivery;
    }finally{this.locks.delete(id);}
  }
  async deliveryFile(id:string){return archiveFile(this.root,await this.readRun(id));}
  private async saveProjectVersion(run: SfxRun, operation = run.workflow?.operation || "save") {
    // Saving a project/version persists the analysis, editable placements and preview only.
    // REAPER delivery is intentionally opt-in: it is generated only from the explicit
    // “导出 Reaper 工程” action after the user has listened to and approved the preview.
    await taskCheckpoint();
    run.projectId = this.projects.deriveProjectId(run);
    await this.store.save(run);
    const result = await this.projects.registerRun(run, operation);
    return result;
  }
  private runIndex(run:SfxRun) {
    return {...creativeFields({...run,libraryCount:run.assets.length,libraryPathCount:run.libraryPaths?.length || 1,excludedLibraryCount:run.excludedLibraryPaths?.length || 0}),version:1 as const,root:run.libraryPath,generatedAt:run.createdAt,assets:run.assets,warnings:[],musicLibraryConfigured:run.audioOutputMode === "sfx" ? false : Boolean(run.musicLibraryPath && path.resolve(run.musicLibraryPath)!==path.resolve(run.libraryPath) && run.musicEnabled !== false),libraryPreferences:run.libraryPreferences,keywordPreferences:run.keywordPreferences,excludedLibraryPaths:run.excludedLibraryPaths,excludedKeywords:run.excludedKeywords};
  }
  private async pinCurrentModel(workflow:NonNullable<SfxRun['workflow']>) {
    // Legacy/manual runs have no gateway model authority. Their local workflow
    // marker must never be compared with the current CC Switch connection.
    if (!isModelDriven(workflow.requestedModel)) return;
    // Derived operations keep the model selected for the parent run. A changed
    // global CC Switch selection is a conflict, never a silent reroute.
    const active = await new AiConfigService().snapshot();
    if (!active.configured) return;
    if (workflow.requestedModel && active.model !== workflow.requestedModel) {
      throw new SfxError(`AI 设置已变化：当前版本固定使用 ${workflow.requestedModel}，当前连接是 ${active.model}。请切回原模型后重试。`,409);
    }
    if (workflow.requestedModel && workflow.reasoningEffort && (active.reasoningEffort || 'high') !== workflow.reasoningEffort) {
      throw new SfxError(`推理档位已变化：当前版本固定使用 ${workflow.requestedModel} / ${workflow.reasoningEffort}，当前连接是 ${active.model} / ${active.reasoningEffort || 'high'}。请恢复原档位后重试。`,409);
    }
    if (!active.ready) throw new SfxError(`AI 连接未就绪：${active.error || '请先测试连接'}`,503);
    if (!workflow.requestedModel) workflow.requestedModel=active.model;
    workflow.config.model=workflow.requestedModel;
    workflow.reasoningEffort=workflow.reasoningEffort || active.reasoningEffort || 'high';
  }
  private audioProvider(run:SfxRun) {return new CcSwitchAudioProvider(run.workflow?.requestedModel, run.workflow?.reasoningEffort || "high",creativeFields(run));}
  async status(id: string) {
    const run = await this.readPlayback(id);
    const finishing = this.pending.has(id) && !["analyzing", "rendering", "paused", "cancelled"].includes(run.status);
    const queue=this.queued.has(id)?{
      position:[...this.queued.keys()].indexOf(id)+1,total:this.queued.size,
      activeTasks:[...this.active.values()].map(active=>({runId:active.id,name:active.name,status:active.status,progress:active.progress}))
    }:undefined;
    const progress=queue?`排队 ${queue.position}/${queue.total} · ${queue.activeTasks.length?queue.activeTasks.map(active=>`等待“${active.name}”：${active.status==='paused'?'已停止，需在该项目点击继续':active.progress}`).join('；'):'正在结束前一任务并释放资源'}；完成后自动开始`:finishing?"正在保存项目版本与生成记录…":run.progress+(this.controls.get(id)?.requestProgress()||'');
    return { id: run.id, requestedModel:run.workflow?.requestedModel, status: finishing ? "analyzing" : run.status, progress, error: run.error, revision: run.revision,taskControl:run.taskControl,queued:Boolean(queue),queue,generation:{limit:SfxService.MAX_ACTIVE_GENERATIONS,active:this.generationSlots,queued:this.queued.size},canResume:this.controls.has(id)||['failed','paused'].includes(run.status) };
  }
  async readPlayback(id:string) {
    const run=this.failedWrites.get(id)||this.active.get(id)||this.queued.get(id)?.run;
    if(run)return run;
    const saved=await this.store.readPlayback(id);
    if(interruptedStatus(saved)&&!this.pending.has(id))return {...saved,status:'paused' as const,progress:INTERRUPTED_PROGRESS,error:undefined};
    return saved;
  }
  async readAssetPath(id:string,assetId:string) {
    const run=this.failedWrites.get(id)||this.active.get(id)||this.queued.get(id)?.run;
    return run?run.assets.find(asset=>asset.id===assetId)?.path:this.store.readAssetPath(id,assetId);
  }
  async controlTask(id:string,action:'pause'|'resume'|'terminate'){
    const control=this.controls.get(id);
    const queued=this.queued.get(id);
    if(!control&&queued&&action==='resume')return {runId:id,...await this.status(id)};
    if(!control&&queued&&action==='terminate'){this.queued.delete(id);await queued.ready;queued.run.status='cancelled';queued.run.progress='本次任务已终止，原版本保持不变';queued.run.taskControl={state:'cancelled',stage:queued.run.progress,operation:queued.operation,updatedAt:new Date().toISOString()};try{await this.store.save(queued.run);}finally{queued.wake();}return {runId:id,...await this.status(id)};}
    if(control){
      if(action==='pause')await control.pause();
      else if(action==='resume')await control.resume();
      else await control.terminate();
      return {runId:id,...await this.status(id)};
    }
    const run=await this.readRun(id);
    if(action==='resume'){
      if(run.status==='cancelled')throw new SfxError('该任务已终止，请从原版本重新发起。',409);
      if(!['failed','paused'].includes(run.status))throw new SfxError('当前任务无需继续',409);
      if(run.workflow?.options.audioWorkflow==='1.0.0' && run.selectionReport?.model===run.workflow.requestedModel && run.selectionReport?.fallbackLayers===0 && run.placements.length && !run.modelMixPlan && !run.render && run.workflow.selection==='fresh'){
        return this.retryModelMix(id,{revision:run.revision});
      }
      const source=run.parentRunId?await this.readRun(run.parentRunId):run;
      const operation=run.taskControl?.operation||run.workflow?.options.operation||run.workflow?.operation;
      // Failed/restarted tasks re-enter their original operation from its preserved source.
      if(operation==='add-described-event'||operation==='augment')return this.addDescribedEvent(source.id,{revision:source.revision,description:run.workflow?.options.description});
      if(operation==='reidentify-event'||operation==='reidentify')return this.locateEvent(source.id,{revision:source.revision,eventId:run.workflow?.options.eventId,description:run.workflow?.options.description,startHint:run.workflow?.options.startHint,endHint:run.workflow?.options.endHint});
      if(operation==='render-saved-timeline'||operation==='render'||operation==='edit')return this.render(id);
      if(operation==='reselect-reused-timing'||operation==='reselect')return this.reselect(source.id,{revision:source.revision,selectionScope:run.selectionScope,autoRender:true});
      if(operation==='automix-reused-timing-selection'||operation==='automix')return this.automix(source.id,{revision:source.revision,autoRender:true,reviewSource:run.workflow?.source==='fresh',astraReview:run.workflow?.options.astraReview===true});
      return this.create({...run.workflow?.options,projectId:run.projectId,parentRunId:run.id,videoPath:run.videoPath,libraryPath:run.libraryPath,name:run.name,reusePreserved:false},run);
    }
    if(action==='terminate'&&run.status==='paused'){
      run.status='cancelled';run.progress='本次任务已终止，原版本保持不变';run.taskControl={state:'cancelled',stage:run.taskControl?.stage||run.progress,operation:run.taskControl?.operation||'interrupted',updatedAt:new Date().toISOString()};delete run.error;await this.store.save(run);return {runId:id,...await this.status(id)};
    }
    throw new SfxError('当前没有正在运行的任务',409);
  }
  async compare(localId?: string, geminiId?: string): Promise<SfxComparison> {
    const ids = localId && geminiId ? { localId, geminiId } : await this.defaultComparisonIds();
    const [local, gemini] = await Promise.all([this.readRun(ids.localId), this.readRun(ids.geminiId)]);
    return compareRuns(local, gemini);
  }
  private async defaultComparisonIds() {
    const summaries = await this.store.list();
    const runs = await Promise.all(summaries.map(async summary => {
      try { return await this.readRun(summary.id); } catch { return undefined; }
    }));
    const gemini = runs.filter((run): run is SfxRun => Boolean(run?.selectionReport?.model)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (!gemini) throw new SfxError("没有找到带 Gemini 音频选材报告的项目，请先生成一个 Gemini 版本。", 404);
    const sameVideoLocal = runs.filter((run): run is SfxRun => Boolean(run && !run.selectionReport && pathEqualForComparison(run.videoPath, gemini.videoPath))).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    const local = sameVideoLocal || runs.filter((run): run is SfxRun => Boolean(run && !run.selectionReport)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (!local) throw new SfxError("没有找到本地规则选材版本，请先生成一个关闭 Gemini 音频选材的项目。", 404);
    return { localId: local.id, geminiId: gemini.id };
  }
  async readRun(id: string) {
    if (this.failedWrites.has(id)) return this.failedWrites.get(id)!;
    if (this.active.has(id)) return structuredClone(this.active.get(id)!);
    if (this.queued.has(id)) return structuredClone(this.queued.get(id)!.run);
    const run = await this.store.readRun(id);
    // Legacy runs predate stable project IDs. Derive the ID on read so the
    // current editor can immediately show project actions and version history;
    // the next saved version persists it in the run snapshot.
    if (!run.projectId) run.projectId = this.projects.deriveProjectId(run);
    if (interruptedStatus(run) && !this.pending.has(id)) {
      run.taskControl={state:'paused',stage:run.progress,operation:run.taskControl?.operation||run.workflow?.operation||'create',updatedAt:new Date().toISOString()};
      run.status = "paused"; run.progress = INTERRUPTED_PROGRESS;
      delete run.error; await this.store.save(run);
    }
    return run;
  }
  async checkStyleDirection(body:unknown,requested?:{model:string;reasoningEffort?:AiReasoningEffort},refresh=false):Promise<CreativeBrief>{
    const input=z.object({style:z.string().trim().max(120).optional(),referenceWorks:z.array(z.string().trim().min(1).max(120)).max(12).optional(),soundRequirements:z.string().trim().max(4000).optional()}).parse(body);
    if(!input.style&&!input.referenceWorks?.length)return {};
    const config=requested||await new AiConfigService().resolve(),effort=config.reasoningEffort||'high';
    const styleProfile=input.style?await this.styles.research(input.style,config.model,effort,undefined,refresh):undefined;
    assertProjectExternalProcessingAllowed({styleProfile},'visual');
    const referenceStyles=[];
    for(const name of input.referenceWorks||[]){const profile=await this.styles.research(name,config.model,effort,undefined,refresh,'work');assertProjectExternalProcessingAllowed({styleProfile:profile},'visual');referenceStyles.push({keyword:name,profile});}
    const brief:CreativeBrief={...input,styleProfile,referenceStyles};
    const compatibility=await this.styles.checkCompatibility(brief,config.model,effort);
    const unresolved=compatibility.conflicts.filter(c=>!c.resolvedByRequirements);
    if(unresolved.length){
      const aspects={timbre:'音色',material:'材质',dynamics:'动态',space:'空间',music:'音乐',rhythm:'节奏',other:'声音方向'};
      const details=unresolved.map(c=>`「${c.left}」与「${c.right}」的${aspects[c.aspect]}存在冲突`).join('；');
      throw Object.assign(new SfxError(`${details}。请选择一种混合方式，或补充自定义声音要求后重新检查。`,409),{code:'STYLE_CONFLICT',conflicts:unresolved,suggestions:compatibility.suggestions});
    }
    return {...brief,styleCompatibility:compatibility};
  }
  async create(input: unknown, resumed?:SfxRun) {
    const parsed = CreateRunSchema.parse(input);
    parsed.projectId = parsed.projectId || randomUUID();
    const video = path.resolve(parsed.videoPath); const libraries = [...new Set((parsed.libraryPaths || [parsed.libraryPath]).map(value => path.resolve(value)))]; const library = libraries[0];
    if (!/\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(video)) throw new SfxError("请选择支持的视频文件");
    try { if (!(await fs.stat(video)).isFile() || !(await fs.stat(library)).isDirectory()) throw new Error(); }
    catch { throw new SfxError("视频文件或音效文件夹不存在"); }
    for(const directory of libraries.slice(1)) { try { if (!(await fs.stat(directory)).isDirectory()) throw new Error(); } catch { throw new SfxError(`音效素材库路径不存在或无法读取：${directory}`); } }
    const musicLibrary = parsed.musicLibraryPath ? path.resolve(parsed.musicLibraryPath) : undefined;
    if (musicLibrary) { try { if (!(await fs.stat(musicLibrary)).isDirectory()) throw new Error(); } catch { throw new SfxError("背景音乐文件夹不存在"); } }
    parsed.libraryPreferences=normalizeLibraryPreferences(parsed.libraryPreferences);
    parsed.keywordPreferences=normalizeKeywordPreferences(parsed.keywordPreferences);
    parsed.excludedLibraryPaths=normalizeExcludedLibraryPaths(parsed.excludedLibraryPaths);
    parsed.excludedKeywords=normalizeExcludedKeywords(parsed.excludedKeywords);
    for(const preference of parsed.libraryPreferences) {
      try {if(!(await fs.stat(preference.path)).isDirectory())throw new Error();}
      catch {throw new SfxError(`优先素材目录不存在或无法读取：${preference.path}`);}
    }
    // A model-driven request must always honor the current model, user brief,
    // library preferences and output mode. Reusing a preserved preview here
    // would bypass the selected model's new analysis. Preservation is therefore
    // reserved for legacy/manual runs; explicit model requests always re-run.
    // A model-driven request must always honor the current model, user brief,
    // library preferences and output mode. Reusing a preserved preview here
    // would bypass the selected model's new analysis. Preservation is therefore
    // reserved for legacy/manual runs; explicit model requests always re-run.
    if(!parsed.referenceProjectRunId && parsed.reusePreserved && !parsed.expectedAi?.model && !(parsed.workflowPreset==='reference-v6'&&parsed.audioOutputMode==='sfx'&&isAstra(parsed.expectedAi?.model||ASTRA_MODEL))) {
      const preserved=new PreservedSounds(path.join(this.root,"preserved"));
      const record=await preserved.find({...parsed,videoPath:video,libraryPath:library,musicLibraryPath:musicLibrary,audioOutputMode:parsed.audioOutputMode || "all"});
      if(record) {
        const existing=await this.readRun(record.runId);
        let selectedModel:string|undefined, selectedEffort:AiReasoningEffort|undefined;
        if(parsed.analysisMode==="auto") {
          try {const config=await new AiConfigService().resolve();selectedModel=config.model;selectedEffort=config.reasoningEffort || "high";}catch { /* accepted previews remain accessible offline */ }
        }
        const existingModel=existing.analysisReport?.model||existing.workflow?.requestedModel;
        if (parsed.expectedAi) {
          if (selectedModel) checkExpectedAi(parsed.expectedAi, {model:selectedModel,reasoningEffort:selectedEffort});
          else { selectedModel=parsed.expectedAi.model; selectedEffort=parsed.expectedAi.reasoningEffort; }
        }
        if(!selectedModel||(selectedModel===existingModel && selectedEffort===(existing.workflow?.reasoningEffort || "high"))) {
          await preserved.verify(record,existing);return {runId:existing.id,reused:true};
        }
      }
    }
    // Fail before creating a run or scanning a large library. A preserved
    // accepted version above remains usable without a live model connection.
    const requestedModel = await assertAutomaticAiReady(parsed);
    // A stale-window guard belongs to this submission, not future retries or exported projects.
    delete parsed.expectedAi;
    const direction=await this.checkStyleDirection(parsed,requestedModel);
    if(parsed.referenceProjectRunId){
      if(!isAstra(requestedModel?.model)||parsed.audioOutputMode!=='sfx'||parsed.workflowPreset!=='reference-v6')throw new SfxError('参考已有项目仅适用于 Astra 仅音效工程');
      const reference=await this.store.readRun(parsed.referenceProjectRunId);
      if(reference.status!=='ready'||reference.render?.revision!==reference.revision)throw new SfxError('请选择已生成并更新预览的参考版本');
      if(projectProcessingPolicy(reference).privateProject||projectProcessingPolicy(direction).privateProject)throw new SfxError('受保护的项目不能用于跨项目声音参考');
    }
    const run = await this.store.createRun({ ...parsed, videoPath: video, libraryPath: library, libraryPaths: libraries });
    Object.assign(run,{styleProfile:direction.styleProfile,referenceStyles:direction.referenceStyles,styleCompatibility:direction.styleCompatibility});
    // Persist every user-facing constraint before any model stage starts. This
    // snapshot is the single creative brief passed to vision, candidate choice,
    // source editing and model mix planning.
    Object.assign(run, creativeFields({ ...run, ...direction, libraryCount: 0, libraryPathCount: libraries.length, excludedLibraryCount: parsed.excludedLibraryPaths?.length || 0 }));
    if (parsed.parentRunId) {
      run.parentRunId = parsed.parentRunId;
      if (run.workflow) {
        run.workflow.operation = "reanalyze";
        run.workflow.timing = "fresh";
        run.workflow.selection = "fresh";
        run.workflow.source = "fresh";
        run.workflow.options = { ...run.workflow.options, reanalysisMode: parsed.reanalysisMode || "brief", parentRunId: parsed.parentRunId };
      }
      await this.store.save(run);
    }
    if (requestedModel && run.workflow) {
      run.workflow.requestedModel = requestedModel.model;
      if(parsed.workflowPreset==='reference-v6'&&parsed.audioOutputMode==='sfx'&&isAstra(requestedModel.model)){
        Object.assign(run.workflow.options,{audioWorkflow:'1.0.0',stereoPolicy:parsed.stereoPolicy,verifyNativeReaper:parsed.verifyNativeReaper,referenceProjectRunId:parsed.referenceProjectRunId});
      }
      // Keep the persisted run snapshot in lockstep with the current policy
      // before any delivery-stage check reads it. Older snapshots were created
      // with 1.4.0 and then rejected even though runtime policy is 1.5.0.
      run.workflow.version=SFX_WORKFLOW.version;
      run.workflow.config={...run.workflow.config,version:SFX_WORKFLOW.version,policyVersion:SFX_WORKFLOW.version};
      run.workflow.config.model = requestedModel.model;
      run.workflow.reasoningEffort = requestedModel.reasoningEffort || "high";
      await this.store.save(run);
    }
    // When the user explicitly chooses an already accepted Astra version and all
    // immutable inputs match, replay the saved design byte-for-byte. Re-running
    // the model cannot guarantee identical event structure or source decisions.
    let exactReference: SfxRun | undefined;
    if (parsed.referenceProjectRunId && isModelDriven(run.workflow?.requestedModel)) {
      const reference = await this.store.readRun(parsed.referenceProjectRunId);
      const compatibility = await exactReferenceCompatibility(run, reference, {
        model: run.workflow?.requestedModel || 'gpt-6.3-astra',
        reasoningEffort: run.workflow?.reasoningEffort || 'high',
        libraryPaths: run.libraryPaths,
        audioOutputMode: run.audioOutputMode,
        videoDescription: run.videoDescription,
        soundRequirements: run.soundRequirements,
        style: run.style,
        referenceWorks: run.referenceWorks,
        libraryPreferences: run.libraryPreferences,
        keywordPreferences: run.keywordPreferences,
        excludedLibraryPaths: run.excludedLibraryPaths,
        excludedKeywords: run.excludedKeywords,
        stereoPolicy: run.workflow?.options.stereoPolicy as string | undefined
      });
      if (compatibility.ok) {
        exactReference = reference;
        run.workflow!.options = { ...run.workflow!.options, exactReference: true, exactReferenceRunId: reference.id, exactReferenceReason: compatibility.reason };
        run.warnings.push(`已确认可精确复用参考版本：${compatibility.reason}`);
        await this.store.save(run);
      } else {
        run.warnings.push(`未启用精确复现：${compatibility.reason}；将按当前输入重新执行 Astra Max 独立分析。`);
      }
    }
    const controller = new AbortController();
    this.launch(run, async () => { try {
      if (exactReference) {
        run.status = 'rendering';
        run.progress = '正在精确复用 Astra Max 已验收版本';
        await applyExactProjectReference(run, exactReference, this.store.directory(run.id), run.workflow?.options.videoSha256 as string | undefined);
        run.status = 'ready';
        await exportTimeline(run, this.store.directory(run.id));
        await this.saveProjectVersion(run, 'create');
        return;
      }
      // Read the actual video clock; the chosen model owns the cue timings.
      const clock=usesScore(run)?await inspectClock(run,this.store.directory(run.id)):undefined;
      const resumeDir=resumed?.workflow && resumed.workflow.requestedModel===run.workflow?.requestedModel &&
        resumed.workflow.reasoningEffort===run.workflow?.reasoningEffort && (!clock || resumed.workflow.options.videoSha256===clock.videoSha256)
        ? this.store.directory(resumed.id) : undefined;
      run.progress = "读取已保存的素材库索引"; await this.store.save(run);
      let lastProgress=0;
      const scan=async(directory:string)=>{
        await taskCheckpoint();
        // Normal generation reuses the last successful local index. The explicit
        // “更新素材库索引” action performs the incremental change check; this
        // keeps generation fast on large or shared libraries without changing
        // Astra analysis or selection.
        const result=await this.libraryCache.get(directory,{checkChanges:false,signal:taskSignal(controller.signal),progress:count=>{
          if(Date.now()-lastProgress>300){lastProgress=Date.now();run.progress=`正在核对素材库索引：${directory} · 已扫描 ${count.toLocaleString()} 个音频`;}
        },waiting:minutes=>{run.progress=`仍在扫描：${directory} · ${minutes} 分钟未收到新文件，扫描继续；可检查共享盘连接`;}});
        run.progress=result.source==="cache"?`使用已保存索引：${result.index.assets.length.toLocaleString()} 个音频 · ${result.index.generatedAt}`:`素材库索引已保存：${result.index.assets.length.toLocaleString()} 个音频`;
        return result.index;
      };
      const index=await scan(library);
      for(const directory of libraries.slice(1)){
        const extra=await scan(directory),existing=new Set(index.assets.map(a=>a.id));
        for(const asset of extra.assets)if(!existing.has(asset.id))index.assets.push({...asset,relativePath:`[素材库 ${path.basename(directory)}] ${asset.relativePath}`});
        index.warnings.push(...extra.warnings);
      }
      for(const directory of additionalLibraryRoots(library,run.libraryPreferences)){
        const extra=await scan(directory),existing=new Set(index.assets.map(a=>a.id));
        for(const asset of extra.assets)if(!existing.has(asset.id))index.assets.push({...asset,relativePath:`[优先目录 ${path.basename(directory)}] ${asset.relativePath}`});
        index.warnings.push(...extra.warnings);
      }
      index.libraryPreferences=run.libraryPreferences;
      index.keywordPreferences=run.keywordPreferences;
      index.excludedLibraryPaths=run.excludedLibraryPaths;
      index.excludedKeywords=run.excludedKeywords;
      taskSignal(controller.signal)!.throwIfAborted();
      // A sfx-only run must not scan or expose a music library at any stage.
      // The mode is enforced here as well as in the renderer and index search
      // because a stale request can still carry a musicLibraryPath.
      index.musicLibraryConfigured = parsed.audioOutputMode !== "sfx" && Boolean(musicLibrary && musicLibrary !== library && parsed.musicEnabled);
      run.assets = index.assets; run.warnings = index.warnings;
      if (parsed.audioOutputMode !== "sfx" && musicLibrary && musicLibrary !== library && parsed.musicEnabled) {
        run.progress = "索引单独选择的背景音乐目录";
        const musicIndex = await scan(musicLibrary);
        const existing = new Set(index.assets.map(a => a.id));
        index.assets.push(...musicIndex.assets.filter(a => !existing.has(a.id)).map(a => ({ ...a, musicOnly: true, relativePath: `[music] ${a.relativePath}` })));
        index.warnings.push(...musicIndex.warnings);
      }
      if (!index.assets.some(a => a.usable)) run.warnings.push("素材库没有可用音效，可先编辑事件，再补充素材重新分析。");
      Object.assign(run,{libraryCount:index.assets.length});
      Object.assign(index,creativeFields(run));
      // Many individually bounded model calls can legitimately take over 30
      // minutes. Providers and media tools enforce their own request deadlines.
      run.progress = parsed.analysisMode === "scene" ? "检测镜头边界并生成复核清单" : "分析画面动作、物体、环境和声音意图";
      await this.store.save(run);
      const useVision = parsed.analysisMode === "auto" || parsed.analysisMode === "ollama";
      if (parsed.analysisMode === "auto" && process.env.SFX_USE_CCSWITCH === "0") throw new SfxError("自动点位分析必须连接 AI。请打开本机 CC Switch 兼容网关后重试。");
      // The model pinned at submission is the authority for every automatic
      // stage. Never let a direct Google Gemini environment variable or an old
      // custom-workflow branch silently replace the model selected in the UI.
      const provider = !useVision ? undefined
        : parsed.analysisMode === "ollama" ? new OllamaVisionProvider()
        : new CcSwitchVisionProvider(run.workflow?.requestedModel, run.workflow?.reasoningEffort || "high",creativeFields(run));
      if (parsed.analysisMode === "auto" && provider?.kind === "ccswitch") run.progress = "读取 CC Switch 本地配置，分析关键帧动作和声音事件";
      const result = await usagePhase("video-timing", () => new SfxVideoAnalyzer(new MediaTools(), provider).analyze(video, this.store.directory(run.id), { ...creativeFields(run),frameDuration:clock?.duration,resumeDir,signal: taskSignal(controller.signal)!, musicEnabled: parsed.musicEnabled, progress: message => { run.progress = message; } }));
      if (parsed.analysisMode === "auto" && !["gemini", "ccswitch"].includes(result.mode)) throw new SfxError(`AI 未完成动作点位分析，请检查连接后重试。${result.warnings.slice(0, 2).join("；")}`);
      taskSignal(controller.signal)!.throwIfAborted();
      run.duration = result.duration; run.scenes = result.scenes; run.events = result.events.length || result.report ? result.events : buildEventTimeline({ duration: result.duration, scenes: result.scenes }, { includeReviewEvents: true, previous: run.events });
      // The selected output is also an analysis scope. This prevents a
      // "仅音效" run from creating music events and a "仅音乐" run from
      // creating action/ambience candidates that can leak into exports.
      run.events = eventsForOutputMode({ audioOutputMode: parsed.audioOutputMode }, run.events);
      run.analysisMode = result.mode; run.warnings.push(...result.warnings);
      run.analysisReport = result.report; run.descriptionConstraints=result.report?.descriptionReview?.constraints; Object.assign(index,{...creativeFields(run),libraryCount:index.assets.length,libraryPathCount:libraries.length,excludedLibraryCount:parsed.excludedLibraryPaths?.length||0}); run.musicEnabled = parsed.musicEnabled; run.musicLibraryPath = musicLibrary;
      if (!parsed.musicEnabled) run.events = run.events.filter(e => e.category !== "music");
      if (parsed.analysisMode === "scene" || result.mode === "scene") run.events = buildEventTimeline({ duration: result.duration, scenes: result.scenes }, { includeReviewEvents: true, previous: run.events });
      // Scene fallback can rebuild the timeline from saved scenes. Reapply the
      // selected output boundary after that rebuild so a sfx-only request never
      // grows music events back into candidate planning.
      run.events = eventsForOutputMode({ audioOutputMode: parsed.audioOutputMode }, run.events);
      if (!isModelDriven(run.workflow?.requestedModel)) {
        await planAllEventCandidatesResponsive(run.events,index,taskSignal(controller.signal)!,message=>{run.progress=message;});
      }
      if (!isModelDriven(run.workflow?.requestedModel)) await prepareCandidates(run.events, index, message => { run.progress = message; }, taskSignal(controller.signal)!);
      if (!isModelDriven(run.workflow?.requestedModel)) await usagePhase("candidate-diversity",()=>prepareDiverseCandidates(run.events,index,this.store.directory(run.id),taskSignal(controller.signal)!,message=>{run.progress=message;}));
      // Model-driven runs must always execute the model selection stage. The
      // tool never treats a missing or disabled aiSelection flag as permission
      // to choose by filename or to create a default placement.
      // Scene/manual analysis is review-only. Automatic gateway runs always
      // execute model-owned selection; legacy review runs do not instantiate a
      // gateway audio selector just because aiSelection defaults to true.
      if ((parsed.analysisMode === "auto" && parsed.aiSelection) || isModelDriven(run.workflow?.requestedModel)) await this.selectAudio(run,taskSignal(controller.signal)!,resumeDir);
      // A model may deliberately reject an optional layer when none of the
      // bounded candidates fits the full-scene design. That is a valid model
      // decision and must not block the rest of the preview. Only a missing
      // model response (fallbackLayers) is a hard failure; explicit user
      // requirements are checked later by assertRequiredAudio().
      if (isModelDriven(run.workflow?.requestedModel) && run.selectionReport?.rejectedLayers) {
        run.warnings.push(`${run.workflow?.requestedModel} 主动拒绝 ${run.selectionReport.rejectedLayers} 个不合适的候选层；这些层按模型设计保持静音，不使用本地规则替代。`);
      }
      const uncovered = run.events.filter(event => !["ambience", "music"].includes(event.category) && !(event.layers || []).some(layer => layer.candidates.length));
      if (uncovered.length) run.warnings.push(`有 ${uncovered.length} 个动作暂未找到同类素材，已保留事件供复核：${uncovered.slice(0, 8).map(e => e.description).join("；")}`);
      const musicEvents = run.events.filter(e => e.category === "music");
      if (musicEvents.some(e => !e.candidates.length)) run.warnings.push("背景音乐点位已列出，但未找到可用音乐素材；请选择音乐目录或在音乐点位搜索替换。");
      const actionCount = run.events.filter(e => !["ambience", "music"].includes(e.category)).length;
      const ambienceCount = run.events.filter(e => e.category === "ambience").length;
      run.warnings.push(parsed.audioOutputMode === "sfx"
        ? `仅音效模式：已跳过音乐分析、独立音乐目录扫描和音乐候选；已列动作 ${actionCount} 个、环境 ${ambienceCount} 段；缺少动作素材 ${uncovered.length} 个。事件数量不等于识别准确率，请复核试听。`
        : `已列动作 ${actionCount} 个；环境 ${ambienceCount} 段；音乐 ${musicEvents.length} 段；缺少动作素材 ${uncovered.length} 个。事件数量不等于识别准确率，请复核试听。`);
      if (result.report) run.warnings.push(result.report.timingNote);
      if (isModelDriven(run.workflow?.requestedModel) && run.selectionReport?.fallbackLayers) throw new SfxError(`${run.workflow?.requestedModel || "所选模型"} 没有完成全部候选选材，已保留缺口；不会用本地规则替代。请点击继续重试或调整素材库。`);
      run.placements = createPlacements(run.events, run.assets, run.duration,{...run,modelAuthority:isAstra(run.workflow?.requestedModel)?"astra":/^gemini(?:-|$)/i.test(run.workflow?.requestedModel||"")?"model":"legacy"});
      await hydratePlacements(run,{preserveEdits:true});
      if (isAstra(run.workflow?.requestedModel) || /^gemini(?:-|$)/i.test(run.workflow?.requestedModel||"")) {
        run.progress = `${run.workflow?.requestedModel} 正在制定全片源区间与混音方案`;
        run.modelMixPlan = await requestModelMixPlan(run, taskSignal());
        if (run.modelMixPlan) applyAstraExecutionPlan(run, run.modelMixPlan);
      }
      if(parsed.analysisMode==="auto") {
        const reviewed = await usagePhase("audio-source-edit",()=>reviewSourceEdits(run,this.audioProvider(run),new AudioCandidateClips(),this.store.directory(run.id),taskSignal(controller.signal)!));
        run.warnings.push(...reviewed.warnings);
      }
      await hydratePlacements(run,{preserveEdits:isModelDriven(run.workflow?.requestedModel)});
      const descriptionGaps=run.analysisReport?.descriptionReview?.requirements.filter(r=>r.status!=='located'||!r.eventIds.length||r.eventIds.some(id=>!run.events.some(e=>e.id===id&&!e.muted)||!run.placements.some(p=>p.eventId===id&&p.enabled)));
      if(isModelDriven(run.workflow?.requestedModel))assertRequiredAudio(run);
      if(descriptionGaps?.length)run.warnings.push(`描述要求尚未完整配声：${descriptionGaps.map(r=>r.text).join('；')}。请补充画面说明或更换素材库后重新分析。`);
      if (parsed.autoRender && run.placements.length) {
        run.progress = "已识别动作和声音层，正在生成带音效视频";
        run.render = await usagePhase("render-and-mix", () => new SfxRenderer().renderPreview(run, this.store.directory(run.id),{astraReview:true}));
      }
      run.status = "ready"; run.progress = descriptionGaps?.length?"分析完成，描述要求仍有缺项，请查看生成记录":"分析完成，请复核事件与贴片"; await exportTimeline(run, this.store.directory(run.id)); await this.saveProjectVersion(run, "create");
    } finally { controller.abort(); } });
    return { runId: run.id };
  }

  async reanalyze(id: string, body: unknown) {
    if (this.pending.has(id) || this.locks.has(id)) throw new SfxError("任务处理中，请稍后重新分析", 409);
    const source = await this.readRun(id);
    if (!["ready","failed"].includes(source.status)) throw new SfxError("请等待当前项目完成后再重新分析", 409);
    const input = z.object({
      mode: z.enum(["visual", "brief"]),referenceProjectRunId:z.string().uuid().optional(),
      expectedAi: ExpectedAiSchema,
      videoPath: z.string().trim().min(1).optional(),
      libraryPath: z.string().trim().min(1).optional(),
      libraryPaths: z.array(z.string().trim().min(1).max(2000)).max(14).optional(),
      libraryPreferences: z.array(z.object({path:z.string().trim().min(1).max(2000),weight:z.number().finite().min(1).max(10)})).max(12).optional(),
      musicLibraryPath: z.string().trim().optional(),
      stereoPolicy:z.enum(['strict','convert']).optional(),verifyNativeReaper:z.boolean().optional(),
      audioOutputMode: z.enum(["all","sfx","music"]).optional(),
      musicEnabled: z.boolean().optional(),
      autoMix: z.boolean().optional(),
      excludedLibraryPaths: z.array(z.string().trim().min(1).max(2000)).max(12).optional(),
      excludedKeywords: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
      videoDescription: z.string().trim().max(4000).optional(),
      soundRequirements: z.string().trim().max(4000).optional(),
      style: z.string().trim().max(120).optional(),
      referenceWorks:z.array(z.string().trim().min(1).max(120)).max(12).optional(),
      keywordPreferences: KeywordPreferencesSchema.optional()
    }).parse(body);
    const cleanName = source.name.replace(/ · (?:重新分析|编辑|定位|补声|自动混音|Gemini选材|AI选材|本地选材)(?:副本|\d+)?$/, "").slice(0, 100);
    const result = await this.create({
      projectId: source.projectId || this.projects.deriveProjectId(source),
      parentRunId: source.id,
      reanalysisMode: input.mode,referenceProjectRunId:input.referenceProjectRunId,
      expectedAi: input.expectedAi,
      stereoPolicy:input.stereoPolicy??source.workflow?.options.stereoPolicy,verifyNativeReaper:input.verifyNativeReaper??source.workflow?.options.verifyNativeReaper,
      name: `${cleanName} · 重新分析`,
      videoPath: input.videoPath ?? source.videoPath,
      libraryPath: input.libraryPath ?? source.libraryPath,
      libraryPaths: input.libraryPaths ?? source.libraryPaths,
      musicLibraryPath: input.musicLibraryPath ?? source.musicLibraryPath,
      audioOutputMode: (input.audioOutputMode ?? source.audioOutputMode) || "all",
      musicEnabled: input.musicEnabled ?? source.musicEnabled !== false,
      aiSelection: true,
      autoMix: input.autoMix ?? source.autoMix !== false,
      originalGainDb: source.originalGainDb,
      workflowPreset: source.workflow?.presetId || "reference-v6",
      selectionScope: source.selectionScope || "selective",
      libraryPreferences: input.libraryPreferences ?? source.libraryPreferences,
      keywordPreferences: input.keywordPreferences ?? source.keywordPreferences,
      excludedLibraryPaths: input.excludedLibraryPaths ?? source.excludedLibraryPaths,
      excludedKeywords: input.excludedKeywords ?? source.excludedKeywords,
      videoDescription: input.mode === "visual" ? undefined : input.videoDescription,
      soundRequirements: input.soundRequirements ?? source.soundRequirements,
      style: input.style ?? source.style,
      referenceWorks:input.referenceWorks??referenceWorksFrom(source),
      reusePreserved: false
    });
    return result;
  }
  async preserve(id:string,body:unknown) {
    if(this.pending.has(id)||this.locks.has(id))throw new SfxError("任务处理中",409);
    this.locks.add(id);
    try {
      const {revision}=z.object({revision:z.number().int().nonnegative()}).parse(body);
      const run=await this.readRun(id);
      if(revision!==run.revision)throw new SfxError("任务已更新，请重新打开后保留音效",409);
      return await new PreservedSounds(path.join(this.root,"preserved")).preserve(run);
    }finally {this.locks.delete(id);}
  }

  async saveVersion(projectId: string, name: string, sourceRunId?: string) {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 120) throw new SfxError("版本名称不能为空且不能超过 120 个字符");
    const project = await this.projects.project(projectId);
    const source = await this.readRun(sourceRunId || project.currentRunId);
    if ((source.projectId || this.projects.deriveProjectId(source)) !== projectId) throw new SfxError("当前版本不属于此项目", 409);
    if (source.status !== "ready" || !source.render || source.render.revision !== source.revision) {
      throw new SfxError("请先点击“更新视频预览”，再保存为新版本", 409);
    }
    const child = await this.store.createRun({
      projectId,
      name: trimmed,
      videoPath: source.videoPath,
      libraryPath: source.libraryPath,
      libraryPaths: source.libraryPaths,
      libraryPreferences: source.libraryPreferences,
      keywordPreferences: source.keywordPreferences,
      excludedLibraryPaths: source.excludedLibraryPaths,
      excludedKeywords: source.excludedKeywords,
      workflowPreset: source.workflow?.presetId || "custom",
      musicLibraryPath: source.musicLibraryPath,
      musicEnabled: source.musicEnabled !== false,
      audioOutputMode: source.audioOutputMode || "all",
      aiSelection: source.aiSelection === true,
      autoMix: source.autoMix !== false,
      originalGainDb: source.originalGainDb,
      selectionScope: source.selectionScope || "selective",
      reusePreserved: false
    });
    const versions = await this.projects.listVersions(projectId);
    const nextRevision = Math.max(source.revision, ...versions.map(version => version.revision)) + 1;
    Object.assign(child, structuredClone(source), {
      id: child.id,
      projectId,
      name: trimmed,
      createdAt: child.createdAt,
      revision: nextRevision,
      parentRunId: source.id,
      status: "ready",
      progress: "已保存为新版本",
      error: undefined,
      render: source.render ? { ...source.render, revision: nextRevision } : undefined
    });
    child.workflow = structuredClone(source.workflow || workflowSnapshot("custom", {
      analysisMode: source.analysisMode,
      selectionScope: source.selectionScope || "selective",
      musicEnabled: source.musicEnabled !== false,
      aiSelection: source.aiSelection === true,
      autoMix: source.autoMix === true,
      originalGainDb: source.originalGainDb,
      audioOutputMode: source.audioOutputMode || "all"
    }));
    Object.assign(child.workflow, { operation: "save", timing: "reused", selection: "reused", source: "reused" });
    child.workflow.options = { ...child.workflow.options, savedFromRunId: source.id, versionName: trimmed };
    await exportTimeline(child, this.store.directory(child.id));
    const result = await this.saveProjectVersion(child, "save");
    return { runId: child.id, projectId, git: result.git };
  }

  async renameProject(projectId: string, name: string) {
    return this.projects.rename(projectId, name);
  }

  async syncProject(projectId: string, includeMedia = false) {
    const project=await this.projects.project(projectId);
    const versions=await this.projects.listVersions(projectId);
    const runs=[];for(const version of versions)runs.push(await this.readRun(version.runId));
    const git=await this.projectGit.publish(project,runs,includeMedia);
    return {project:await this.projects.recordGitResult(projectId,git),git};
  }

  async importGitProject(projectId:string) {
    if((await this.projects.listProjects()).some(item=>item.projectId===projectId))throw new SfxError('本机已有同名 ID 项目，请先另存为，避免覆盖本机历史。',409);
    const downloaded=await this.projectGit.download(projectId,path.join(this.root,'imported-projects'));
    for(const run of downloaded.runs){try{await this.store.readRun(run.id);}catch(error){if(error instanceof SfxError&&error.status===404)continue;throw error;}throw new SfxError('本机已有相同版本 ID，已停止导入以保护现有项目。',409);}
    for(const run of downloaded.runs){await this.store.save(run);await this.projects.registerRun(run);}
    await this.projects.rename(projectId,downloaded.name);
    return {runId:downloaded.currentRunId,projectId};
  }

  async saveProjectAs(projectId: string, name: string) {
    const project = await this.projects.project(projectId);
    const source = await this.readRun(project.currentRunId);
    const newProjectId = randomUUID();
    const child = await this.store.createRun({
      projectId: newProjectId,
      name: name.trim(),
      videoPath: source.videoPath,
      libraryPath: source.libraryPath,
      libraryPaths: source.libraryPaths,
      libraryPreferences: source.libraryPreferences,
      keywordPreferences: source.keywordPreferences,
      excludedLibraryPaths: source.excludedLibraryPaths,
      excludedKeywords: source.excludedKeywords,
      workflowPreset: source.workflow?.presetId || "custom",
      musicLibraryPath: source.musicLibraryPath,
      musicEnabled: source.musicEnabled !== false,
      aiSelection: source.aiSelection === true,
      autoMix: source.autoMix !== false,
      originalGainDb: source.originalGainDb,
      selectionScope: source.selectionScope || "selective",
      reusePreserved: false
    });
    Object.assign(child, structuredClone(source), {
      id: child.id,
      projectId: newProjectId,
      name: name.trim(),
      createdAt: child.createdAt,
      revision: 0,
      parentRunId: undefined,
      status: source.status === "failed" ? "ready" : source.status,
      progress: "已另存为新项目",
      error: undefined
    });
    if (child.render) child.render = { ...child.render, revision: 0 };
    // The preview and source paths are intentionally reused locally. Git stores
    // only the project metadata; large media remains on the originating machine.
    await exportTimeline(child, this.store.directory(child.id));
    const result = await this.saveProjectVersion(child, "save-as");
    return { runId: child.id, projectId: newProjectId, project: await this.projects.project(newProjectId), git: result.git };
  }

  async restoreProjectVersion(projectId: string, targetRunId: string) {
    const project = await this.projects.project(projectId);
    const current = await this.readRun(project.currentRunId);
    const target = await this.readRun(targetRunId);
    if ((target.projectId || this.projects.deriveProjectId(target)) !== projectId) throw new SfxError("目标版本不属于当前项目", 409);
    const child = await this.store.createRun({
      projectId,
      name: `${project.name} · 回退${current.revision + 1}`.slice(0, 120),
      videoPath: target.videoPath,
      libraryPath: target.libraryPath,
      libraryPaths: target.libraryPaths,
      libraryPreferences: target.libraryPreferences,
      keywordPreferences: target.keywordPreferences,
      excludedLibraryPaths: target.excludedLibraryPaths,
      excludedKeywords: target.excludedKeywords,
      workflowPreset: target.workflow?.presetId || "custom",
      musicLibraryPath: target.musicLibraryPath,
      musicEnabled: target.musicEnabled !== false,
      aiSelection: target.aiSelection === true,
      autoMix: target.autoMix !== false,
      originalGainDb: target.originalGainDb,
      selectionScope: target.selectionScope || "selective",
      reusePreserved: false
    });
    Object.assign(child, structuredClone(target), {
      id: child.id,
      projectId,
      name: `${project.name} · 回退${current.revision + 1}`.slice(0, 120),
      createdAt: child.createdAt,
      revision: current.revision + 1,
      parentRunId: current.id,
      status: "ready",
      progress: `已从版本 ${target.revision} 回退`,
      error: undefined,
      render: target.render ? { ...target.render, revision: current.revision + 1 } : undefined
    });
    child.workflow = structuredClone(target.workflow || workflowSnapshot("custom", {
      analysisMode: target.analysisMode,
      selectionScope: target.selectionScope || "selective",
      musicEnabled: target.musicEnabled !== false,
      aiSelection: target.aiSelection === true,
      autoMix: target.autoMix === true,
      originalGainDb: target.originalGainDb
    }));
    Object.assign(child.workflow, { operation: "restore", timing: "reused", selection: "reused", source: "reused" });
    child.workflow.options = { ...child.workflow.options, restoredFromRunId: target.id };
    await exportTimeline(child, this.store.directory(child.id));
    const result = await this.saveProjectVersion(child, "restore");
    return { runId: child.id, projectId, git: result.git };
  }
  private async lookupByModel(run:SfxRun,events:SfxRun['events'],index:ReturnType<SfxService['runIndex']>,signal?:AbortSignal) {
    const lookup=modelSearch(index);
    for(const [i,event] of events.entries()){
      await taskCheckpoint();signal?.throwIfAborted();
      run.progress=`按模型检索词查库 ${i+1}/${events.length} · ${event.query}`;
      lookup(event,SFX_WORKFLOW.independent.searchLimit);
      await new Promise<void>(r=>setImmediate(r));
    }
  }
  private async inspectManifest(run:SfxRun,events:SfxRun['events'],signal?:AbortSignal){
    if (!isAstra(run.workflow?.requestedModel)) return;
    const assets=new Map(run.assets.map(a=>[a.id,a]));
    const layers=events.filter(e=>!e.locked).flatMap(e=>e.layers||[]);
    const checked=new Set<string>(),invalid=new Set<string>();
    let cached=0;
    const limit=SFX_WORKFLOW.independent.manifestSize;
    // Refill from the same literal search after a technical rejection. Do not
    // run the legacy action/length heuristic on a model-authored score.
    while(true){
      signal?.throwIfAborted();
      const ids=new Set(layers.flatMap(l=>l.candidates.filter(c=>!invalid.has(c.assetId)).slice(0,limit).map(c=>c.assetId)));
      const pending=[...ids].filter(id=>!checked.has(id)).map(id=>assets.get(id)!);
      if(!pending.length)break;
      pending.forEach(a=>checked.add(a.id));
      if(usesScore(run)){
        const result=await meterManifest(run,pending,this.store.directory(run.id),signal);
        cached+=result.cached;result.invalid.forEach(id=>invalid.add(id));
      }else{
        for(let i=0;i<pending.length;i+=3){
          const group=pending.slice(i,i+3);
          const results=await Promise.allSettled(group.map(a=>measureShortlist(a,this.store.directory(run.id),signal)));
          signal?.throwIfAborted();
          results.forEach((result,n)=>{if(result.status==='rejected'||!group[n].usable)invalid.add(group[n].id);});
        }
      }
    }
    for(const l of layers){
      l.candidates=l.candidates.filter(c=>!invalid.has(c.assetId)).slice(0,limit);
      l.alternatives=structuredClone(l.candidates);
    }
    for(const e of events)if(!e.locked)e.candidates=(e.layers||[]).flatMap(l=>l.candidates).slice(0,8);
    run.warnings.push('本机核对 '+checked.size+' 份候选，复用测量 '+cached+' 份，排除格式或信号不合格 '+invalid.size+' 份。');
  }
  private async repeatModelQuery(run:SfxRun,events:SfxRun['events'],index:ReturnType<SfxService['runIndex']>,options:import('./GeminiAudioSelector.js').SelectionOptions,report:NonNullable<SfxRun['selectionReport']>){
    if(!isAstra(run.workflow?.requestedModel) || !options.newQueries?.size || report.fallbackLayers)return;
    const more=events.flatMap(e=>{
      const layers=(e.layers||[]).filter(l=>options.newQueries!.has(l.id)&&!l.candidates.length);
      for(const l of layers)l.query=options.newQueries!.get(l.id)!;
      return layers.length?[{...e,layers}]:[];
    });
    if(!more.length)return;
    const dir=this.store.directory(run.id);
    await writeJson(path.join(dir,'selection-first-pass.json'),report);
    await this.lookupByModel(run,more,index,options.signal);
    await this.inspectManifest(run,more,options.signal);
    const second=await this.selectorFactory(run.workflow!.requestedModel,run.workflow!.reasoningEffort,options.brief).select(more,index,{...options,newQueries:undefined,fullScore:events,resumeDir:options.resumeDir?path.join(options.resumeDir,'search-retry'):undefined,outputDir:path.join(dir,'search-retry')});
    const decisions=new Map(second.decisions.map(d=>[d.taskId,d]));
    report.decisions=report.decisions.map(d=>decisions.get(d.taskId)??d);
    report.selectedLayers+=second.selectedLayers;
    report.rejectedLayers-=second.selectedLayers+second.fallbackLayers;
    report.fallbackLayers+=second.fallbackLayers;
    report.status=report.rejectedLayers||report.fallbackLayers?'partial':'complete';
    report.elapsedMs=(report.elapsedMs||0)+(second.elapsedMs||0);
    report.analyzedAssets=new Set(events.flatMap(e=>(e.layers||[]).flatMap(l=>(l.alternatives||l.candidates).map(c=>c.assetId)))).size;
    report.warnings=[...report.warnings.filter(w=>!w.includes('明确拒绝')),report.model+' 重新检索后补选 '+second.selectedLayers+' 层，仍拒选 '+report.rejectedLayers+' 层。'];
    for(const e of events)e.candidates=(e.layers||[]).flatMap(l=>l.candidates).slice(0,8);
    await writeJson(path.join(dir,'selection-report.json'),report);
  }
  private async selectAudio(run: SfxRun, signal?: AbortSignal,resumeDir?:string) {
    const localOnly=projectProcessingPolicy(run).localAudio;
    if (localOnly && isModelDriven(run.workflow?.requestedModel)) throw new SfxError(`当前项目禁止向外部模型发送音频素材；所选 ${run.workflow?.requestedModel} 无法执行模型试听选材，请改用允许外发的项目或人工模式。`);
    if(!localOnly)assertProjectExternalProcessingAllowed(run,'audio');
    run.aiSelection = true;
    // A model-driven run never leaves unselected events to local filename rules.
    // The selected model must decide every unlocked layer; selective review is
    // reserved for the legacy/local compatibility path.
    const modelDriven = isModelDriven(run.workflow?.requestedModel);
    if (usesScore(run) && run.analysisReport?.workflow==='whole-film-voices-v2' && run.workflow?.timing==='fresh' && run.events.length>1 && run.events.length<=200 && !run.descriptionConstraints?.exclusive){
      run.progress=run.workflow.requestedModel+' 正在根据素材库真实命名复核全片声部';
      await directSearch(run,run.events.filter(e=>!e.locked),this.runIndex(run),this.store.directory(run.id),signal,undefined,resumeDir);
    }
    const scope = modelDriven || requiresProjectAudioReview(run) ? "full" : run.selectionScope || "full";
    const reviewed = modelDriven
      ? run.events.filter(event => !event.locked)
      : selectReviewEvents(run.events, run.descriptionConstraints?.exclusive||run.descriptionConstraints?.restrictions.length ? "full" : scope);
    if (!isModelDriven(run.workflow?.requestedModel)) await usagePhase("candidate-diversity",()=>prepareDiverseCandidates(reviewed,this.runIndex(run),this.store.directory(run.id),signal,message=>{run.progress=message;})); else await this.lookupByModel(run,reviewed,this.runIndex(run),signal);
    await this.inspectManifest(run,reviewed,signal);
    const selectionOptions={resumeDir,strictStereoVerified:isAstra(run.workflow?.requestedModel)&&usesScore(run)&&run.workflow?.options.stereoPolicy!=='convert',newQueries:new Map<string,string>(),brief:creativeFields(run),outputDir:this.store.directory(run.id),cacheDir:path.join(this.root,'audio-selection-cache'),signal,previousPlacements:run.placements,progress:(message:string)=>{run.progress=message;}};
    const effectiveBrief = creativeFields(run);
    run.selectionReport = await usagePhase("audio-selection", () => {
      if (localOnly) {
        if (isModelDriven(run.workflow?.requestedModel)) throw new SfxError(`${run.workflow?.requestedModel} 不能在禁止音频外发的项目中执行模型主导选材；已停止，不使用本地规则替代。`, 409);
        return selectLocalAudio(reviewed, this.runIndex(run), selectionOptions);
      }
      return this.selectorFactory(run.workflow?.requestedModel, run.workflow?.reasoningEffort || "high", effectiveBrief).select(reviewed, this.runIndex(run), selectionOptions);
    });
    await this.repeatModelQuery(run,reviewed,this.runIndex(run),selectionOptions,run.selectionReport);
    if(!localOnly&&isModelDriven(run.workflow?.requestedModel)&&run.selectionReport.fallbackLayers)throw new SfxError(`${run.workflow?.requestedModel} 未完成全部候选选择，已停止执行；不会使用本地规则替代，请点击继续重试或调整素材库。`);
    const referenceId=run.workflow?.options.referenceProjectRunId;
    if(typeof referenceId==='string'&&run.workflow?.timing==='fresh'){
      await applyProjectReference(run,await this.store.readRun(referenceId),this.store.directory(run.id),signal);
    }
    run.selectionReport.scope = scope;
     if (!isModelDriven(run.workflow?.requestedModel)) {
    const assetMap=new Map(run.assets.map(a=>[a.id,a]));
    for(const event of run.events.filter(e=>!e.locked)) {
      for(const layer of event.layers||[]) {
        const distinct=diverseCandidates(layer.candidates.flatMap(c=>{const asset=assetMap.get(c.assetId);return asset?[{asset,...c}]:[];}),SFX_WORKFLOW.candidates.alternatives);
        layer.candidates=distinct.map(({asset,score,reason})=>({assetId:asset.id,score,reason}));
      }
      event.candidates=(event.layers||[]).flatMap(l=>l.candidates).slice(0,8);
    }
     }
    const reviewedIds = new Set(reviewed.map(e => e.id));
    run.selectionReport.ruleRetainedLayers = (run.selectionReport.ruleRetainedLayers || 0) + run.events.filter(e => !e.locked && !reviewedIds.has(e.id)).reduce((sum, e) => sum + (e.layers?.length || 1), 0);
    run.warnings.push(...run.selectionReport.warnings);
  }

  /** Run candidate selection only for events introduced by a described-event operation. */
  private async selectAudioForEvents(run: SfxRun, events: SfxRun["events"], signal?: AbortSignal, brief?: CreativeBrief) {
    const localOnly=projectProcessingPolicy(run).localAudio || Boolean(brief&&projectProcessingPolicy(brief).localAudio);
    if (localOnly && isModelDriven(run.workflow?.requestedModel)) throw new SfxError(`当前项目禁止向外部模型发送音频素材；所选 ${run.workflow?.requestedModel} 无法执行模型试听选材，请改用允许外发的项目或人工模式。`);
    if(!localOnly){assertProjectExternalProcessingAllowed(run,'audio');if(brief)assertProjectExternalProcessingAllowed(brief,'audio');}
    if (!events.length) return;
    run.aiSelection = true;
    const index = { ...this.runIndex(run), ...(brief ? creativeFields(brief) : {}) };
    if (!isModelDriven(run.workflow?.requestedModel)) await usagePhase("candidate-diversity", () => prepareDiverseCandidates(events, index, this.store.directory(run.id), signal, message => { run.progress = message; })); else await this.lookupByModel(run,events,index,signal);
    await this.inspectManifest(run,events,signal);
    const selectionOptions={strictStereoVerified:isAstra(run.workflow?.requestedModel)&&usesScore(run)&&run.workflow?.options.stereoPolicy!=='convert',newQueries:new Map<string,string>(),brief:creativeFields(brief ? {...run,...brief} : run),
      outputDir: this.store.directory(run.id),
      cacheDir: path.join(this.root, "audio-selection-cache"),
      signal,
      previousPlacements: [],
      progress: (message:string) => { run.progress = message; }
    };
    const effectiveBrief = creativeFields(brief ? { ...run, ...brief } : run);
    const report = await usagePhase("audio-selection", () => {
      if (localOnly) {
        if (isModelDriven(run.workflow?.requestedModel)) throw new SfxError(`${run.workflow?.requestedModel} 不能在禁止音频外发的项目中执行模型主导选材；已停止，不使用本地规则替代。`, 409);
        return selectLocalAudio(events, index, selectionOptions);
      }
      return this.selectorFactory(run.workflow?.requestedModel, run.workflow?.reasoningEffort || "high", effectiveBrief).select(events, index, selectionOptions);
    });
    await this.repeatModelQuery(run,events,index,selectionOptions,report);
    if (run.selectionReport) {
      run.selectionReport = {
        ...run.selectionReport,
        processing:report.processing,pendingAuditionLayers:(run.selectionReport.pendingAuditionLayers||0)+(report.pendingAuditionLayers||0),
        model: report.model,
        status: report.status,
        analyzedAssets: run.selectionReport.analyzedAssets + report.analyzedAssets,
        cachedAssets: run.selectionReport.cachedAssets + report.cachedAssets,
        selectedLayers: run.selectionReport.selectedLayers + report.selectedLayers,
        rejectedLayers: run.selectionReport.rejectedLayers + report.rejectedLayers,
        fallbackLayers: run.selectionReport.fallbackLayers + report.fallbackLayers,
        warnings: [...run.selectionReport.warnings, ...report.warnings],
        decisions: [...run.selectionReport.decisions, ...report.decisions],
        audio: [...run.selectionReport.audio, ...report.audio]
      };
    } else run.selectionReport = report;
    run.selectionReport.scope = requiresProjectAudioReview(index)||isAstra(report.model)?"full":run.selectionScope || "selective";
    run.warnings.push(...report.warnings);
    if(!localOnly&&isModelDriven(run.workflow?.requestedModel)&&report.fallbackLayers)throw new SfxError(`${run.workflow?.requestedModel} 补声选材未完成，请点击继续重试；没有使用本地首选素材替代。`);
  }
  async reselect(id: string, body: unknown) {
    if (this.pending.has(id) || this.locks.has(id)) throw new SfxError("任务处理中", 409);
    this.locks.add(id);
    try {
      const input = z.object({ revision: z.number().int().nonnegative(), autoRender: z.boolean().default(true), selectionScope: z.enum(["selective", "full"]).default("full") }).parse(body);
      const source = await this.readRun(id);
      if (input.revision !== source.revision) throw new SfxError("任务已更新，请重新打开后再选材", 409);
      if (!source.duration || !source.events.length) throw new SfxError("请先完成视频动作分析");
      const localOnly=projectProcessingPolicy(source).localAudio;
      const selectionName=localOnly?'本地选材':'AI选材';
      const run = await this.store.createRun({ projectId: source.projectId, name: `${source.name} · ${selectionName}`.slice(0, 120), videoPath: source.videoPath, libraryPath: source.libraryPath, libraryPaths:source.libraryPaths, libraryPreferences:source.libraryPreferences,keywordPreferences:source.keywordPreferences,excludedLibraryPaths:source.excludedLibraryPaths,excludedKeywords:source.excludedKeywords,workflowPreset:"custom",musicLibraryPath: source.musicLibraryPath, audioOutputMode: source.audioOutputMode || "all", musicEnabled: source.musicEnabled !== false, aiSelection: true, autoMix:source.autoMix,originalGainDb:source.originalGainDb,selectionScope: input.selectionScope });
      Object.assign(run, structuredClone({ ...creativeFields(source),duration: source.duration, originalGainDb: source.originalGainDb, originalMuted:source.originalMuted===true,assets: source.assets, events: source.events, placements: source.placements, scenes: source.scenes, analysisReport: source.analysisReport, analysisMode: source.analysisMode }));
      run.workflow=structuredClone(source.workflow||workflowSnapshot("custom",{analysisMode:source.analysisMode,selectionScope:input.selectionScope,musicEnabled:source.musicEnabled!==false,aiSelection:true,autoMix:source.autoMix===true,originalGainDb:source.originalGainDb}));
      await this.pinCurrentModel(run.workflow);
      if(input.selectionScope!=="selective") {run.workflow.presetId="custom";run.workflow.name="自定义流程";}
      Object.assign(run.workflow,{operation:"reselect",timing:"reused",selection:"fresh",source:"fresh"});
      Object.assign(run.workflow.options,{selectionScope:input.selectionScope,aiSelection:true});
      run.parentRunId = source.id;
      run.warnings = source.warnings.filter(w=>/动作查漏部分失败|角色局部复查失败|部分短窗复查失败|局部接触复核失败/.test(w)); run.progress = localOnly?"保留画面点位，使用本地名称与声学测量重新选材，素材不外发":"保留画面点位，使用当前模型重新选材";
      const lockedIds = new Set(source.placements.filter(p => p.locked).map(p => p.eventId));
      const originalLocks = new Map(run.events.map(e => [e.id, e.locked]));
      for (const e of run.events) if (lockedIds.has(e.id)) e.locked = true;
      // Preserve the source report for export; the new run does not repeat visual model calls.
      try { await fs.copyFile(path.join(this.store.directory(source.id), "analysis-review.json"), path.join(this.store.directory(run.id), "analysis-review.json")); } catch { /* legacy run */ }
      await this.store.save(run);
      const controller = new AbortController();
      this.launch(run, async () => {
        try {
          const index = this.runIndex(run);
          if (!isModelDriven(run.workflow?.requestedModel)) {
            for (const event of run.events.filter(e => !e.locked)) {
              run.progress=`匹配本地素材：${event.start.toFixed(2)} 秒 ${event.type}`;
              await new Promise<void>(resolve=>setImmediate(resolve));
              repairEventCandidates(event, index);
            }
          }
          const candidateIds = new Set(run.events.filter(e => !e.locked).flatMap(e => [...e.candidates, ...(e.layers || []).flatMap(l => l.candidates)].map(c => c.assetId)));
          for (const asset of run.assets.filter(a => candidateIds.has(a.id))) {
            taskSignal(controller.signal)!.throwIfAborted();
            try {
              const stat = await fs.stat(asset.path);
              if (!stat.isFile()) throw new Error("不是音频文件");
              if (asset.size !== stat.size || asset.mtimeMs !== stat.mtimeMs) {
                Object.assign(asset, { size: stat.size, mtimeMs: stat.mtimeMs, usable: true });
                delete asset.duration; delete asset.onset; delete asset.peakDb; delete asset.rmsDb; delete asset.pitchSweep; delete asset.acoustics; delete asset.warning;
              }
            } catch { asset.usable = false; asset.warning = "候选素材已移动或无法访问"; run.warnings.push(`${asset.fileName}：${asset.warning}`); }
          }
          await this.selectAudio(run, taskSignal(controller.signal)!);
          for (const e of run.events) { const locked = originalLocks.get(e.id); if (locked === undefined) delete e.locked; else e.locked = locked; }
          const keep = source.placements.filter(p => lockedIds.has(p.eventId) || source.events.find(e => e.id === p.eventId)?.locked);
          const keepIds = new Set(keep.map(p => p.eventId));
          run.placements = [...createPlacements(run.events.filter(e => !keepIds.has(e.id)), run.assets, run.duration,{...run,modelAuthority:isAstra(run.workflow?.requestedModel)?"astra":/^gemini(?:-|$)/i.test(run.workflow?.requestedModel||"")?"model":"legacy"}), ...structuredClone(keep)];
          if (isModelDriven(run.workflow?.requestedModel)) {
            run.progress = `${run.workflow?.requestedModel} 正在重新制定全片源区间与混音方案`;
            run.modelMixPlan = await requestModelMixPlan(run, taskSignal());
            if (run.modelMixPlan) applyAstraExecutionPlan(run, run.modelMixPlan);
          }
          await hydratePlacements(run,{preserveEdits:isModelDriven(run.workflow?.requestedModel)});
          const reviewed = await usagePhase("audio-source-edit",()=>reviewSourceEdits(run,this.audioProvider(run),new AudioCandidateClips(),this.store.directory(run.id),taskSignal(controller.signal)!));
          run.warnings.push(...reviewed.warnings);
          if (isModelDriven(run.workflow?.requestedModel))assertRequiredAudio(run);
          if (input.autoRender && run.placements.length) { run.progress = `${localOnly?'本地':'AI'}选材完成，正在自动混音并生成新的视频预览`; run.render = await usagePhase("render-and-mix", () => new SfxRenderer().renderPreview(run, this.store.directory(run.id),{astraReview:true})); }
          run.status = "ready"; run.progress = localOnly?"本地选材已完成，素材未外发，请试听复核":"AI 选材及预览已完成，请试听复核";
          await exportTimeline(run, this.store.directory(run.id)); await this.saveProjectVersion(run, "reselect");
        } finally { controller.abort(); }
      }, "reselect-reused-timing");
      return { runId: run.id };
    } finally { this.locks.delete(id); }
  }

  async addDescribedEvent(id: string, body: unknown) {
    if (this.pending.has(id) || this.locks.has(id)) throw new SfxError("任务处理中", 409);
    this.locks.add(id);
    try {
      const input = z.object({ revision: z.number().int().nonnegative(), description: z.string().trim().min(1, "请描述需要补充的声音").max(2000) }).parse(body);
      const source = await this.readRun(id);
      if (input.revision !== source.revision) throw new SfxError("任务已更新，请重新打开后再补声", 409);
      if (!source.duration || !source.scenes.length) throw new SfxError("请先完成视频动作分析");
      // A supplement is a new explicit instruction for new events only. Historical
      // exclusive descriptions continue to describe the parent, not veto this edit.
      const supplementBrief: CreativeBrief = {
        ...creativeFields(source), videoDescription: undefined,
        soundRequirements: `本次只为新增点位执行用户最新补声要求：${input.description}。原有点位及声音保持不变；辅助声音不能遮蔽主体。`,
        descriptionConstraints: { exclusive: true, restrictions: ["只新增本次补声要求中的声音；动作锚点仅用于定位，不重复添加其声音"], requirements: [{id:"supplement",text:input.description,requiresSound:true}],conflicts:[] }
      };
      const child = await this.store.createRun({
        projectId: source.projectId,
        name: `${source.name.replace(/ · (?:编辑|定位|补声)(?:副本|\d+)?$/, "").slice(0, 100)} · 补声${source.revision + 1}`,
        videoPath: source.videoPath,
        libraryPath: source.libraryPath,
        libraryPaths: source.libraryPaths,
        libraryPreferences: source.libraryPreferences,
        keywordPreferences: source.keywordPreferences,
        excludedLibraryPaths: source.excludedLibraryPaths,
        excludedKeywords: source.excludedKeywords,
        workflowPreset: "custom",
        musicLibraryPath: source.musicLibraryPath,
        musicEnabled: source.musicEnabled !== false,
        aiSelection: source.aiSelection === true,
        autoMix: source.autoMix !== false,
        originalGainDb: source.originalGainDb
      });
      Object.assign(child, structuredClone({
        ...creativeFields(source),duration: source.duration,
        originalGainDb: source.originalGainDb,
        originalMuted: source.originalMuted === true,
        assets: source.assets,
        events: source.events,
        placements: source.placements,
        scenes: source.scenes,
        analysisMode: source.analysisMode,
        analysisReport: source.analysisReport,
        selectionReport: source.selectionReport,
        selectionScope: source.selectionScope,
        sourceReview: source.sourceReview,
        modelMixPlan: source.modelMixPlan,
        autoMix: source.autoMix,
        musicEnabled: source.musicEnabled,
        musicLibraryPath: source.musicLibraryPath
      }));
      child.revision = source.revision + 1;
      child.parentRunId = source.id;
      child.workflow = structuredClone(source.workflow || workflowSnapshot("custom", {
        analysisMode: source.analysisMode,
        selectionScope: source.selectionScope || "selective",
        musicEnabled: source.musicEnabled !== false,
        aiSelection: source.aiSelection === true,
        autoMix: source.autoMix === true,
        originalGainDb: source.originalGainDb
      }));
      await this.pinCurrentModel(child.workflow);
      Object.assign(child.workflow, { operation: "augment", timing: "fresh", selection: "fresh", source: "reused" });
      child.workflow.options = { ...child.workflow.options, operation: "add-described-event", description: input.description };
      child.warnings = [...source.warnings, "本版本只为新增描述补充声音；原有事件、素材、剪辑和混音均沿用父版本。"];
      child.progress = "准备 AI 根据描述查找动作";
      delete child.render;
      await this.store.save(child);
      const controller = new AbortController();
      this.launch(child, async () => {
        try {
          const media = this.mediaFactory();
          if (!media.sampleFrames) throw new SfxError("当前媒体工具不支持按描述扫描画面");
          assertProjectExternalProcessingAllowed(child,'visual');
          const provider = this.timingFactory(child.workflow?.requestedModel, child.workflow?.reasoningEffort || "high",creativeFields(child));
          if (!provider.locateEvents) throw new SfxError("当前 AI 视觉配置不支持描述式补声");
          const frameDir = path.join(this.store.directory(child.id), "frames", "described-event");
          const sampleFrames = async (start: number, end: number, fps: number, name: string) => {
            let frames = await media.sampleFrames!(source.videoPath, start, end, fps, path.join(frameDir, name), taskSignal(controller.signal)!, 768);
            if (frames.length > 48) frames = frames.filter((_, index) => index % Math.ceil(frames.length / 48) === 0).slice(0, 48);
            if (!frames.length) throw new SfxError("描述式补声没有抽取到可分析的画面");
            return frames;
          };
          child.progress = `AI 正在全片查找：${input.description}`;
          await this.store.save(child);
          const overviewFrames = await sampleFrames(0, source.duration, Math.min(1.5, 48 / Math.max(1, source.duration)), "overview");
          const prompt = [
            "你是游戏视频声音导演。用户描述了一个缺失的声音，请扫描完整视频，只返回画面中真正出现该动作的所有候选时间段。",
            `缺失声音描述：${input.description}`,
            `已有动作点位仅作定位参考，不是新增声音清单：${JSON.stringify(source.events.slice(0,120).map(({start,end,type,description})=>({start,end,type,description})))}`,
            '区分画面定位的锚点与要新增的声音：例如“在猩猩吼叫时加一点风声”，用吼叫动作定位时间，但新增事件必须是风声，query应检索wind/gust，不要再次添加吼叫或要求画面必须出现可见的风。原有声音保持不变。辅助氛围作为detail层，轻于锚点的关键动作。',
            "不要因为镜头切换、静止或推测画外动作添加事件。每个可见动作单独返回，时间使用视频开头起算的绝对秒数。query必须是适合本地音效文件名检索的中英文关键词，包含动作、主体和材质；description写实际画面行为。",
            "category只能是foley/impact/whoosh/ambience/music/other；phase可用preparation/motion/contact/aftermath；importance为key/support/detail，烘托氛围使用detail；返回JSON：{\"events\":[{\"start\":0,\"end\":1,\"type\":\"monster_bite\",\"description\":\"猩猩张嘴咬住角色\",\"query\":\"gorilla bite jaw attack\",\"category\":\"impact\",\"confidence\":0.9,\"evidence\":\"中文画面证据\",\"actor\":\"boss\",\"phase\":\"contact\"}]}。没有看到动作时返回空数组。"
          ].join("\n");
          const coarse = DescribedEventsResultSchema.parse(await provider.locateEvents(overviewFrames, prompt+"\n"+CONTACT_ANALYSIS_PROMPT+creativeContext(supplementBrief), taskSignal(controller.signal)!));
          if (!coarse.events.length) throw new SfxError(`AI 未找到“${input.description}”对应的可见动作`);
          const eventIds = new Map(coarse.events.flatMap(event => event.id ? [[event.id, randomUUID()] as const] : []));
          const addedEvents: SfxRun["events"] = [];
          const locationReport: unknown[] = [];
          for (let i = 0; i < coarse.events.length; i++) {
            taskSignal(controller.signal)!.throwIfAborted();
            const candidate = coarse.events[i];
            const focusStart = Math.max(0, candidate.start - 1.2);
            const focusEnd = Math.min(source.duration, Math.max(candidate.end + 1.2, focusStart + .5));
            child.progress = `AI 正在精定位第 ${i + 1}/${coarse.events.length} 个“${input.description}”动作`;
            const frames = await sampleFrames(focusStart, focusEnd, SFX_WORKFLOW.timing.reviewFps, `refine-${i + 1}`);
            const refinePrompt = [
              "你是 AI 视频音效时间编辑器。请逐帧精定位下面这个已发现的动作，只修正它的真实开始、接触和结束时间。",
              `用户描述：${input.description}`,
              '只定位用户要求的声音应跟随的动作锚点；用户要求添加的辅助氛围不必肉眼可见。例如吼叫时加风声，以吼叫的开始结束为锚点，不能因风不可见而丢弃。',
              `候选事件：${JSON.stringify(candidate)}`,
              "攻击动作的 start/end 与首次命中的 contactTime 分开返回，不可用起手时间替代接触时间；确认命中时显式返回 contactOutcome、targetActor、contactEvidence 和 contactTime。目标受击事件的 contactTime 与其首次接触对齐。",
              `检查范围：${focusStart.toFixed(3)}–${focusEnd.toFixed(3)} 秒。不要把镜头切换或静止当成动作。只返回JSON：{\"start\":0,\"end\":1,\"confidence\":0.0,\"evidence\":\"中文画面证据\",\"timingPrecision\":0.083}`
            ].join("\n");
            const timing = EventTimingResultSchema.parse(await provider.locateEvent(frames, refinePrompt+"\n"+CONTACT_ANALYSIS_PROMPT, taskSignal(controller.signal)!));
            if (timing.start < focusStart - .001 || timing.end > focusEnd + .001) {
              locationReport.push({ candidate, rejected: "精定位结果超出检查窗口", timing, focus: { start: focusStart, end: focusEnd } });
              continue;
            }
            const refined = DescribedEventResultSchema.parse({ ...candidate, start: timing.start, end: timing.end, confidence: timing.confidence, evidence: timing.evidence, timingPrecision: timing.timingPrecision,
              ...(timing.contactOutcome!==undefined?{contactOutcome:timing.contactOutcome}:{}),...(timing.targetActor?{targetActor:timing.targetActor}:{}),
              ...(timing.contactTime!==undefined?{contactTime:timing.contactTime}:{}),
              ...(candidate.contactOutcome!==undefined||timing.contactOutcome!==undefined?{contactEvidence:timing.contactEvidence||timing.evidence}:{}) });
            if (refined.start < 0 || refined.end > source.duration + .001) continue;
            const event = EventSchema.parse({ ...refined, id: candidate.id ? eventIds.get(candidate.id) : randomUUID(),
              sourceAttackEventId: refined.sourceAttackEventId ? eventIds.get(refined.sourceAttackEventId) || refined.sourceAttackEventId : undefined,
              start: round(refined.start), end: round(Math.min(source.duration, refined.end)), source: "vision", candidates: [], requiresHumanReview: refined.confidence < .8 });
            addedEvents.push(event);
            locationReport.push({ candidate, refined, eventId: event.id, focus: { start: focusStart, end: focusEnd } });
          }
          if (!addedEvents.length) throw new SfxError(`AI 未能确认“${input.description}”的有效动作点位`);
          // These are already scoped to the new request. A confirmed requested
          // attack includes its target impact; strict audio selection still
          // rejects anything outside an explicit "only ..." sound requirement.
          if(!isModelDriven(child.workflow?.requestedModel)) addedEvents.splice(0,addedEvents.length,...normalizeContactEvents(addedEvents,source.duration));
          child.events = [...source.events, ...addedEvents].sort((a, b) => a.start - b.start);
          const index = this.runIndex(child);
          if (!isModelDriven(child.workflow?.requestedModel)) await planAllEventCandidatesResponsive(addedEvents,index,taskSignal(controller.signal)!,message=>{child.progress=message;});
          if (!isModelDriven(child.workflow?.requestedModel)) await prepareCandidates(addedEvents, index, message => { child.progress = message; }, taskSignal(controller.signal)!);
          await this.selectAudioForEvents(child, addedEvents, taskSignal(controller.signal)!, supplementBrief);
          const uncovered = addedEvents.filter(event => !(event.layers || []).some(layer => layer.candidates.length) && event.candidates.length === 0);
          if (uncovered.length) {
            for (const event of uncovered) event.requiresHumanReview = true;
            child.warnings.push(`新增描述事件暂未找到可用素材，已保留事件供人工复核：${uncovered.slice(0, 8).map(event => event.description).join("；")}`);
          }
           if (isModelDriven(child.workflow?.requestedModel) && child.selectionReport?.fallbackLayers) throw new SfxError(`${child.workflow?.requestedModel || "所选模型"} 没有完成新增事件的候选选材，已保留缺口；不会用本地规则替代。`);
          const newPlacements = createPlacements(addedEvents, child.assets, child.duration,{...child,modelAuthority:isAstra(child.workflow?.requestedModel)?"astra":/^gemini(?:-|$)/i.test(child.workflow?.requestedModel||"")?"model":"legacy"});
          child.placements = [...source.placements, ...newPlacements];
          const preservedParentPlacementIds = new Set(source.placements.map(placement => placement.id));
           if (isModelDriven(child.workflow?.requestedModel)) {
             child.modelMixPlan = await requestModelMixPlan(child, taskSignal(controller.signal)!, preservedParentPlacementIds);
             if (child.modelMixPlan) applyAstraExecutionPlan(child, child.modelMixPlan, preservedParentPlacementIds);
           }
          const reviewRun = { ...child, events: addedEvents, placements: newPlacements };
          const reviewed = await usagePhase("audio-source-edit", () => reviewSourceEdits(reviewRun, this.audioProvider(child), new AudioCandidateClips(), this.store.directory(child.id), taskSignal(controller.signal)!));
          child.warnings.push(...reviewed.warnings);
          await hydratePlacements(reviewRun, { preserveEdits: isModelDriven(reviewRun.workflow?.requestedModel) });
          const reviewedIds = new Set(addedEvents.map(event => event.id));
          child.placements = [...source.placements, ...child.placements.filter(placement => reviewedIds.has(placement.eventId))];
          const activeAdded = () => placementsForOutputMode(child, child.placements).filter(p => reviewedIds.has(p.eventId) && !child.events.find(e => e.id === p.eventId)?.muted);
          const supplementReport = () => ({ version: 2, sourceRunId: source.id, description: input.description, selectionBrief: supplementBrief, events: locationReport, addedEventIds: [...reviewedIds], activePlacementIds: activeAdded().map(p => p.id), missingEventIds: addedEvents.filter(e => !activeAdded().some(p => p.eventId === e.id)).map(e => e.id) });
          await writeJson(path.join(this.store.directory(child.id), "described-event-report.json"), supplementReport());
          if (!activeAdded().length) throw new SfxError("已定位动作，但未添加任何可播放音效贴片；请查看选材缺口及生成内容设置，原预览保持不变。");
          validateTimeline(child, child.events, child.placements);
          child.status = "rendering";
          child.progress = "描述动作已定位并匹配素材，正在自动混音生成新预览";
          await this.store.save(child);
          child.render = await usagePhase("render-and-mix", () => this.rendererFactory().renderPreview(child, this.store.directory(child.id), {
            preserveSavedMix: false,
            preserveSourceEdits: true,
            preservePlacementIds: new Set(source.placements.map(placement => placement.id)),
            videoSource: source.render?.revision === source.revision ? source.render.video : undefined
          }));
          if (!activeAdded().length) { delete child.render; throw new SfxError("混音后未保留任何新增音效贴片，不能标记补声成功。"); }
          await writeJson(path.join(this.store.directory(child.id), "described-event-report.json"), supplementReport());
          child.status = "ready";
          const completed = new Set(activeAdded().map(p => p.eventId)).size;
          child.progress = `已为“${input.description}”添加 ${activeAdded().length} 个启用音效贴片，覆盖 ${completed}/${addedEvents.length} 个点位并生成预览${completed < addedEvents.length ? "；部分点位缺素材，需复核" : "，请试听确认"}`;
          await exportTimeline(child, this.store.directory(child.id));
          await this.saveProjectVersion(child, "augment");
        } finally { controller.abort(); }
      }, "add-described-event");
      return { runId: child.id };
    } finally { this.locks.delete(id); }
  }
  /** Retry only the saved Astra mix stage without rescanning or reselecting. */
  async retryModelMix(id: string, body: unknown) {
    if (this.pending.has(id) || this.locks.has(id)) throw new SfxError("任务处理中", 409);
    const input = z.object({ revision: z.number().int().nonnegative() }).parse(body);
    const source = await this.readRun(id);
    if (source.revision !== input.revision) throw new SfxError("任务已更新，请重新打开后重试", 409);
    if (!isModelDriven(source.workflow?.requestedModel)) throw new SfxError("当前项目不是模型主导流程", 409);
    if (!source.events.length || !source.placements.length || !source.selectionReport) throw new SfxError("尚无可复用的点位和选材结果", 409);
    const run = await this.store.createRun({ projectId: source.projectId, name: `${source.name} · 重试混音`.slice(0, 120), videoPath: source.videoPath, libraryPath: source.libraryPath, libraryPaths: source.libraryPaths, libraryPreferences: source.libraryPreferences, keywordPreferences: source.keywordPreferences, excludedLibraryPaths: source.excludedLibraryPaths, excludedKeywords: source.excludedKeywords, workflowPreset: source.workflow?.presetId || "reference-v6", musicLibraryPath: source.musicLibraryPath, audioOutputMode: source.audioOutputMode || "all", musicEnabled: source.musicEnabled !== false, aiSelection: true, autoMix: true, originalGainDb: source.originalGainDb, selectionScope: source.selectionScope || "selective" });
    Object.assign(run, structuredClone({ ...creativeFields(source), duration: source.duration, originalGainDb: source.originalGainDb, originalMuted: source.originalMuted === true, assets: source.assets, events: source.events, placements: source.placements, scenes: source.scenes, analysisMode: source.analysisMode, analysisReport: source.analysisReport, selectionReport: source.selectionReport, selectionScope: source.selectionScope, sourceReview: source.sourceReview, modelMixPlan: undefined }));
    run.workflow = structuredClone(source.workflow!); run.workflow.operation = "automix"; run.workflow.timing = "reused"; run.workflow.selection = "reused"; run.workflow.source = "reused"; run.parentRunId = source.id;
    run.warnings = ["复用原视频点位、候选与模型选材；仅重试 Astra 全片源区间和混音方案。", ...source.warnings];
    await this.store.save(run);
    this.launch(run, async () => {
      run.progress = `${run.workflow?.requestedModel} 正在制定全片源区间与混音方案`;
      run.modelMixPlan = await requestModelMixPlan(run, taskSignal());
      if (!run.modelMixPlan) throw new SfxError(`${run.workflow?.requestedModel} 未返回混音方案`);
      applyAstraExecutionPlan(run, run.modelMixPlan);
      assertRequiredAudio(run);
      run.render = await usagePhase("render-and-mix", () => new SfxRenderer().renderPreview(run, this.store.directory(run.id), { astraReview: true }));
      await exportTimeline(run, this.store.directory(run.id)); run.status = "ready"; run.progress = "Astra 混音重试完成，请试听复核"; await this.saveProjectVersion(run, "automix");
    }, "automix");
    return { runId: run.id };
  }
  async automix(id: string, body: unknown) {
    if (this.pending.has(id) || this.locks.has(id)) throw new SfxError("任务处理中", 409);
    this.locks.add(id);
    try {
      const input = z.object({ revision: z.number().int().nonnegative(), autoRender: z.boolean().default(true), reviewSource: z.boolean().default(false), astraReview:z.boolean().default(false), refreshAlternatives:z.boolean().default(false) }).parse(body);
      const source = await this.readRun(id);
      if (source.revision !== input.revision) throw new SfxError("任务已更新，请重新打开后再混音", 409);
      if (!source.placements.length) throw new SfxError("请先完成点位分析并选用音效");
      const run = await this.store.createRun({ projectId: source.projectId, name: `${source.name} · 自动混音`.slice(0, 120), videoPath: source.videoPath, libraryPath: source.libraryPath, libraryPaths:source.libraryPaths, libraryPreferences:source.libraryPreferences,keywordPreferences:source.keywordPreferences,excludedLibraryPaths:source.excludedLibraryPaths,excludedKeywords:source.excludedKeywords,workflowPreset:"custom",musicLibraryPath: source.musicLibraryPath, audioOutputMode: source.audioOutputMode || "all", musicEnabled: source.musicEnabled !== false, aiSelection: source.aiSelection,originalGainDb:source.originalGainDb,autoMix: true });
      Object.assign(run, structuredClone({ ...creativeFields(source),duration: source.duration, originalGainDb: source.originalGainDb,originalMuted:source.originalMuted===true,assets: source.assets, events: source.events, placements: source.placements, modelMixPlan: source.modelMixPlan, scenes: source.scenes, analysisMode: source.analysisMode, analysisReport: source.analysisReport, selectionReport: source.selectionReport,selectionScope: source.selectionScope,sourceReview:source.sourceReview }));
      run.workflow=structuredClone(source.workflow||workflowSnapshot("custom",{analysisMode:source.analysisMode,selectionScope:source.selectionScope||"full",musicEnabled:source.musicEnabled!==false,aiSelection:source.aiSelection===true,autoMix:true,originalGainDb:source.originalGainDb}));
      run.modelMixPlan = structuredClone(source.modelMixPlan);
      // Repair legacy continuous shells before the retry reaches strict timeline validation.
      // Only ambience/music may loop; one-shot action clips stay bounded to their source.
      for (const placement of run.placements) {
        const asset = run.assets.find(item => item.id === placement.assetId);
        const event = run.events.find(item => item.id === placement.eventId);
        if (asset?.duration !== undefined && placement.sourceOffset + placement.duration > asset.duration + 0.001
          && (placement.category === "ambience" || placement.category === "music" || placement.role === "ambience" || placement.role === "music"
            || event?.category === "ambience" || event?.category === "music")) placement.loop = true;
      }
      Object.assign(run.workflow,{operation:"automix",timing:"reused",selection:"reused",source:input.reviewSource?"fresh":"reused"});
      run.workflow.options.autoMix=true;
      run.workflow.options.astraReview=input.astraReview;
      run.workflow.version=SFX_WORKFLOW.version;
      Object.assign(run.workflow.config,{version:SFX_WORKFLOW.version,independent:SFX_WORKFLOW.independent,director:SFX_WORKFLOW.director,mix:SFX_WORKFLOW.mix});
      if(!input.reviewSource)try {await fs.copyFile(path.join(this.store.directory(source.id),"source-edit-report.json"),path.join(this.store.directory(run.id),"source-edit-report.json"));}catch { /* legacy source */ }
      run.parentRunId = source.id;
      run.warnings = ["复用上一版点位和选材；名称仅作匹配参考，本次保留实际已选素材并记录名称疑点。自动混音不新增模型请求，选材报告为继承记录。",...source.warnings.filter(w=>/动作查漏部分失败|角色局部复查失败|部分短窗复查失败|局部接触复核失败/.test(w))];
      if(input.astraReview)run.warnings[0]="复用点位、选材与剪辑，按初混电平复核声音层次。";
      run.progress = input.reviewSource?"复核源音频段落并自动混音":"保留已选素材和截取范围，仅调整混音";
      try { await fs.copyFile(path.join(this.store.directory(id), "analysis-review.json"), path.join(this.store.directory(run.id), "analysis-review.json")); } catch { /* older manually edited timeline */ }
      await this.store.save(run);
      this.launch(run, async () => {
        const assets = new Map(run.assets.map(a => [a.id, a]));
        const events = new Map(run.events.map(e => [e.id, e]));
        const advisories: { eventId: string; start: number; fileName: string; warnings: string[] }[] = [];
        for (const p of run.placements) {
          const e = events.get(p.eventId), asset = assets.get(p.assetId);
          if (!e || !asset) continue;
          const advice = assetNameAdvice(e, p.role || p.category, asset);
          if (p.enabled && advice.warnings.length) advisories.push({ eventId: e.id, start: p.start, fileName: asset.fileName, warnings: advice.warnings });
        }
        await hydratePlacements(run,{preserveEdits:!input.reviewSource || isModelDriven(run.workflow?.requestedModel)});
        if(input.refreshAlternatives) {
          if (isModelDriven(run.workflow?.requestedModel)) {
            run.warnings.push("模型主导模式不使用本地规则刷新备选；如需重新选材，请点击“重新选材”，由当前固定模型重新判断候选。");
          } else {
            for(const e of run.events.filter(e=>!e.locked))for(const layer of e.layers||[]) {
              const selected=run.placements.find(p=>p.enabled&&p.eventId===e.id&&p.layerId===layer.id);
              if(selected)layer.candidates=[{assetId:selected.assetId,score:layer.candidates[0]?.score||1,reason:"保留当前已选素材"},...layer.candidates.filter(c=>c.assetId!==selected.assetId)];
            }
            await usagePhase("candidate-diversity",()=>prepareDiverseCandidates(run.events,this.runIndex(run),this.store.directory(run.id),undefined,message=>{run.progress=message;}));
          }
        }
        if(input.reviewSource) {
          run.warnings[0]="复用上一版画面点位与已选素材，重新复核角色发声的源音频区间，并比较不同音色备选；模型请求见本次用量报告。";
          const reviewed=await usagePhase("audio-source-edit",()=>reviewSourceEdits(run,this.audioProvider(run),new AudioCandidateClips(),this.store.directory(run.id)));
          run.warnings.push(...reviewed.warnings);
        }
        if (isModelDriven(run.workflow?.requestedModel)) {
          if (input.reviewSource) {
            run.progress = `${run.workflow?.requestedModel} 正在${input.reviewSource ? "复核" : "执行"}现有贴片的全片混音方案`;
            run.modelMixPlan = await requestModelMixPlan(run, taskSignal());
          }
          if (!run.modelMixPlan) throw new SfxError(`${run.workflow?.requestedModel || "所选模型"} 缺少已保存的混音方案；不会使用本地混音规则替代。请点击继续重试模型混音。`, 409);
          applyAstraExecutionPlan(run, run.modelMixPlan, undefined, { preserveSource: !input.reviewSource });
        }
        await writeJson(path.join(this.store.directory(run.id), "name-stage-review.json"), { sourceRunId: id, policy: "advisory", repairs: [], advisories });
        if (input.autoRender) run.render = await usagePhase("render-and-mix", () => new SfxRenderer().renderPreview(run, this.store.directory(run.id),{astraReview:input.astraReview,videoSource:source.render?.video}));
        else if (!isModelDriven(run.workflow?.requestedModel)) { const mixed = planAutoMix(run,{preserveSourceEdits:!input.reviewSource}); run.placements = mixed.placements; run.mixReport = mixed.report; }
        run.status = "ready"; run.progress = "自动混音版本已生成，原版本已保留";
        await exportTimeline(run, this.store.directory(run.id)); await this.saveProjectVersion(run, "automix");
      }, "automix-reused-timing-selection");
      return { runId: run.id };
    } finally { this.locks.delete(id); }
  }
  private launch(run: SfxRun, work: () => Promise<void>, operation = "analyze-and-render") {
    if (this.generationSlots >= SfxService.MAX_ACTIVE_GENERATIONS) {
      run.status = "paused";
      run.progress = QUEUED_PROGRESS;
      run.taskControl = { state: "paused", stage: run.progress, operation, updatedAt: new Date().toISOString() };
      let wake!:()=>void;
      const started=new Promise<void>(resolve=>{wake=resolve;});
      const ready=this.store.save(run).catch(error=>{run.error=`排队状态保存失败：${String(error)}`;this.failedWrites.set(run.id,structuredClone(run));});
      this.queued.set(run.id,{run,work,operation,ready,started,wake});
      return;
    }
    this.generationSlots++;
    let previousStatus:SfxRun['status']=run.status,stage=run.progress,wasPaused=false;
    const control=new TaskControl(async state=>{
      if(state==='pausing') stage=run.progress;
      if(state==='paused'){previousStatus=run.status;stage=run.progress;wasPaused=true;}
      run.taskControl={state,stage,operation,updatedAt:new Date().toISOString()};
      if(state==='paused'){
        // Publish 'paused' only after the recoverable timeline is on disk.
        const paused={...run,status:'paused' as const,progress:`已停止，点击继续 · ${stage}`};
        await this.store.save(paused);
        run.status=paused.status;run.progress=paused.progress;return;
      }
      if(state==='running'&&wasPaused){run.status=previousStatus;run.progress=stage;wasPaused=false;}
      await this.store.save(run);
    });
    this.controls.set(run.id,control);
    run.taskControl={state:'running',stage,operation,updatedAt:new Date().toISOString()};
    this.active.set(run.id, run);
    const task = control.run(()=>withProjectDataBoundary(run,this.store.directory(run.id),operation,()=>withModelUsage(run.id, this.store.directory(run.id), operation, async()=>{await taskCheckpoint();await work();control.controller.signal.throwIfAborted();}))).catch(async e => {
      const lastStage=run.progress;
      if(control.controller.signal.aborted){run.status='cancelled';run.progress='本次任务已终止，原版本保持不变';delete run.error;run.taskControl={state:'cancelled',stage:lastStage,operation,updatedAt:new Date().toISOString()};}
      else {run.status = "failed"; run.progress = "处理失败，可查看原因后点击继续重试"; run.error = `${String(e instanceof Error ? e.message : e)}${lastStage?`；中断阶段：${lastStage}`:""}`.slice(0, 1500);}
      try { await this.store.save(run); }
      catch (storageError) {
        run.error += `；错误状态无法写盘：${String(storageError instanceof Error ? storageError.message : storageError).slice(0, 300)}`;
        this.failedWrites.set(run.id, structuredClone(run));
      }
    }).finally(async () => {
      try {const usage=JSON.parse(await fs.readFile(path.join(this.store.directory(run.id),"usage-report.json"),"utf8"));await writeJson(path.join(this.store.directory(run.id),"workflow-report.json"),buildWorkflowReport(run,usage));} catch { /* export route can reconstruct the report if a write was interrupted */ }
      this.pending.delete(run.id); this.active.delete(run.id);this.controls.delete(run.id);
      this.generationSlots = Math.max(0, this.generationSlots - 1);
      while(this.queued.size&&this.generationSlots<SfxService.MAX_ACTIVE_GENERATIONS){
        const [queuedId,queued]=this.queued.entries().next().value!;
        await queued.ready;
        if(this.queued.get(queuedId)!==queued)continue;
        if(this.generationSlots>=SfxService.MAX_ACTIVE_GENERATIONS)break;
        this.queued.delete(queuedId);this.failedWrites.delete(queuedId);
        queued.run.status='analyzing';queued.run.progress='开始处理排队中的生成任务';
        this.launch(queued.run,queued.work,queued.operation);queued.wake();
      }
    });
    this.pending.set(run.id, task);
  }
  async waitForIdle(id: string) {
    for(;;){const queued=this.queued.get(id);if(queued){await queued.started;continue;}const task=this.pending.get(id);if(task){await task;continue;}return this.readRun(id);}
  }
  async search(id: string, query: string, category?: string,options:{eventId?:string;keywordPreferences?:KeywordPreference[]}&AssetExclusions={}) {
    if (this.locks.has(id) || this.pending.has(id)) throw new SfxError("任务处理中，请稍后搜索", 409);
    this.locks.add(id);
    try {
      const run = await this.readRun(id);
      // A manually added event may not have been saved yet; keep search available.
      const context=options.eventId?run.events.find(event=>event.id===options.eventId):undefined;
      const index=this.runIndex(run);
      if(options.keywordPreferences!==undefined)index.keywordPreferences=normalizeKeywordPreferences(KeywordPreferencesSchema.parse(options.keywordPreferences));
      const exclusions=z.object(ExclusionFields).parse(options);
      if(exclusions.excludedLibraryPaths!==undefined)index.excludedLibraryPaths=normalizeExcludedLibraryPaths(exclusions.excludedLibraryPaths);
      if(exclusions.excludedKeywords!==undefined)index.excludedKeywords=normalizeExcludedKeywords(exclusions.excludedKeywords);
      if (index.audioOutputMode === "sfx" && category === "music") return [];
      if (category === "music" && index.musicLibraryConfigured !== true) return [];
      const initial = new AudioLibraryIndexer().search(index, category === "music" ? `music ${query}` : query, 40,context);
      const shortlist=category==="music"?diverseCandidates(initial,8):await measureDiverseShortlist(initial,this.store.directory(run.id));
      const results=diverseCandidates(shortlist.filter(r=>r.asset.usable),5);
      await Promise.all(results.map(async result => {
        if (result.asset.duration !== undefined) return;
        try { Object.assign(result.asset, await probeAudio(result.asset.path)); delete result.asset.warning; }
        catch (error) { result.asset.usable = false; result.asset.warning = "无法读取音频，请检查文件或 FFprobe：" + String(error instanceof Error ? error.message : error).slice(0, 200); }
      }));
      // Searching only returns candidate metadata. Saving new choices is an explicit edit.
      try {await this.store.rememberCandidateMedia(run,results.map(({asset})=>({id:asset.id,path:asset.path})));}
      catch { /* read-only storage can still resolve the candidate from the saved library */ }
      return results.map(r => ({ assetId: r.asset.id, score: r.score, reason: r.reason, asset: r.asset }));
    } finally { this.locks.delete(id); }
  }
  async exportReaper(id: string, body: unknown) {
    if (this.pending.has(id) || this.locks.has(id)) throw new SfxError("任务处理中，请稍后导出", 409);
    const input = ReaperExportSchema.parse(body);
    const run = await this.readRun(id);
    if (run.status !== "ready") throw new SfxError("请等待视频分析或预览生成完成后再导出 Reaper 工程", 409);
    if (!run.duration || !run.placements.length) throw new SfxError("当前项目没有可导出的音效贴片", 409);
    this.locks.add(id);
    try { return await new ReaperExporter(undefined, path.resolve(this.root, "..", "reaper-exports")).exportRun(run, input); }
    finally { this.locks.delete(id); }
  }
  async quickEdit(id:string,body:unknown) {
    const edit=QuickEditSchema.parse(body),run=await this.readRun(id);
    if(edit.revision!==run.revision)throw new SfxError("任务已更新，请重新打开后编辑",409);
    const target=edit.target==="event"?run.events.find(e=>e.id===edit.targetId):run.placements.find(p=>p.id===edit.targetId);
    if(!target)throw new SfxError("要编辑的事件或音效已不存在",404);
    if(edit.target==="event") {
      if(edit.action==="delete") {run.events=run.events.filter(e=>e.id!==edit.targetId);run.placements=run.placements.filter(p=>p.eventId!==edit.targetId);}
      else run.events.find(e=>e.id===edit.targetId)!.muted=edit.action==="mute";
    } else if(edit.action==="delete")run.placements=run.placements.filter(p=>p.id!==edit.targetId);
    else run.placements.find(p=>p.id===edit.targetId)!.enabled=edit.action==="unmute";
    return this.editPreview(id,{revision:edit.revision,events:run.events,placements:run.placements,originalGainDb:run.originalGainDb,originalMuted:run.originalMuted,musicEnabled:run.musicEnabled});
  }
  async locateEvent(id: string, body: unknown) {
    if (this.pending.has(id) || this.locks.has(id)) throw new SfxError("任务处理中", 409);
    this.locks.add(id);
    try {
      const input = z.object({
        revision: z.number().int().nonnegative(),
        eventId: z.string().min(1),
        description: z.string().trim().max(2000).optional(),
        startHint: z.number().finite().nonnegative().optional(),
        endHint: z.number().finite().positive().optional()
      }).refine(value => value.startHint === undefined || value.endHint === undefined || value.endHint > value.startHint, "时间提示的结束必须大于开始").parse(body);
      const source = await this.readRun(id);
      if (input.revision !== source.revision) throw new SfxError("任务已更新，请重新打开后再重新定位", 409);
      if (!source.duration || !source.events.length) throw new SfxError("请先完成视频动作分析");
      const event = source.events.find(item => item.id === input.eventId);
      if (!event) throw new SfxError("要重新定位的事件不存在", 404);
      const child = await this.store.createRun({
        projectId: source.projectId,
        name: `${source.name.replace(/ · (?:编辑|定位)(?:副本|\d+)?$/, "").slice(0, 100)} · 定位${source.revision + 1}`,
        videoPath: source.videoPath,
        libraryPath: source.libraryPath,
        libraryPaths: source.libraryPaths,
        libraryPreferences: source.libraryPreferences,
        keywordPreferences: source.keywordPreferences,
        excludedLibraryPaths: source.excludedLibraryPaths,
        excludedKeywords: source.excludedKeywords,
        workflowPreset: "custom",
        musicLibraryPath: source.musicLibraryPath,
        musicEnabled: source.musicEnabled !== false,
        aiSelection: source.aiSelection === true,
        autoMix: source.autoMix === true,
        originalGainDb: source.originalGainDb
      });
      Object.assign(child, structuredClone({
        ...creativeFields(source),duration: source.duration,
        originalGainDb: source.originalGainDb,
        originalMuted: source.originalMuted === true,
        assets: source.assets,
        events: source.events,
        placements: source.placements,
        scenes: source.scenes,
        analysisMode: source.analysisMode,
        analysisReport: source.analysisReport,
        selectionReport: source.selectionReport,
        selectionScope: source.selectionScope,
        sourceReview: source.sourceReview,
        autoMix: source.autoMix
      }));
      child.revision = source.revision + 1;
      child.parentRunId = source.id;
      child.workflow = structuredClone(source.workflow || workflowSnapshot("custom", {
        analysisMode: source.analysisMode,
        selectionScope: source.selectionScope || "selective",
        musicEnabled: source.musicEnabled !== false,
        aiSelection: source.aiSelection === true,
        autoMix: source.autoMix === true,
        originalGainDb: source.originalGainDb
      }));
      await this.pinCurrentModel(child.workflow);
      Object.assign(child.workflow, { operation: "reidentify", timing: "fresh", selection: "reused", source: "reused" });
      child.workflow.options = { ...child.workflow.options, operation: "reidentify-event", eventId: event.id,description:input.description,startHint:input.startHint,endHint:input.endHint };
      child.warnings = [...source.warnings, "本版本只重新定位一个事件的时间点；音效素材、源音频区间、增益、淡入淡出和混音均沿用上一版。"];
      child.progress = "准备 AI 重新定位当前事件";
      for (const file of ["analysis-review.json", "source-edit-report.json", "name-stage-review.json"]) {
        try { await fs.copyFile(path.join(this.store.directory(source.id), file), path.join(this.store.directory(child.id), file)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      await this.store.save(child);
      const controller = new AbortController();
      this.launch(child, async () => {
        try {
          const media = this.mediaFactory();
          if (!media.sampleFrames) throw new SfxError("当前媒体工具不支持按事件抽取画面帧");
          const hasHint = input.startHint !== undefined || input.endHint !== undefined;
          const hintStart = input.startHint ?? event.start;
          const hintEnd = input.endHint ?? event.end;
          const padding = hasHint ? .75 : 0;
          const focusStart = hasHint ? Math.max(0, hintStart - padding) : 0;
          const focusEnd = hasHint ? Math.min(source.duration, Math.max(hintEnd + padding, focusStart + .5)) : source.duration;
          child.progress = `AI 正在重新定位：${input.description?.trim() || event.description}`;
          await this.store.save(child);
          const frameDir = path.join(this.store.directory(child.id), "frames", "reidentify-event");
          const description = input.description?.trim() || event.description;
          const buildPrompt = (stage: "coarse" | "refine", rangeStart: number, rangeEnd: number) => [
            "你是 AI 视频音效时间编辑器。只重新定位一个已经存在的声音事件，不要重新分析整段视频，不要选择或评价音效素材。",
            `事件描述：${description}`,
            `原事件时间：${event.start.toFixed(3)}–${event.end.toFixed(3)} 秒。当前检查范围：${rangeStart.toFixed(3)}–${rangeEnd.toFixed(3)} 秒。`,
            stage === "coarse" ? "这是全片粗定位：请在所有画面中寻找与描述最匹配的动作，先返回最可能的实际时间范围。" : "这是局部精定位：请逐帧复核动作真正开始、接触或结束的画面，修正粗定位结果。",
            "start/end 使用视频开头起算的绝对秒数，精确到 0.001 秒。不要把镜头切换或静止画面当成动作。",
            "只返回 JSON：{\"start\":0.000,\"end\":0.000,\"confidence\":0.0,\"evidence\":\"中文画面证据\",\"timingPrecision\":0.033}。confidence 小于 0.8 时必须保留较低置信度，不能假装确认。"
          ].join("\n");
          assertProjectExternalProcessingAllowed(child,'visual');
          const provider = this.timingFactory(child.workflow?.requestedModel, child.workflow?.reasoningEffort || "high",creativeFields(child));
          const sampleFrames = media.sampleFrames;
          if (!sampleFrames) throw new SfxError("当前媒体工具不支持按事件抽取画面帧");
          const sample = async (start: number, end: number, fps: number, name: string) => {
            let frames = await sampleFrames.call(media, source.videoPath, start, end, fps, path.join(frameDir, name), taskSignal(controller.signal)!, 768);
            if (frames.length > 48) {
              const stride = Math.ceil(frames.length / 48);
              frames = frames.filter((_, index) => index % stride === 0).slice(0, 48);
            }
            if (!frames.length) throw new SfxError("当前事件没有抽取到可分析的画面帧");
            return frames;
          };
          let result: z.infer<typeof EventTimingResultSchema>;
          if (hasHint) {
            const frames = await sample(focusStart, focusEnd, SFX_WORKFLOW.timing.reviewFps, "hint");
            result = EventTimingResultSchema.parse(await provider.locateEvent(frames, buildPrompt("refine", focusStart, focusEnd), taskSignal(controller.signal)!));
          } else {
            const coarseFrames = await sample(0, source.duration, Math.min(1.5, 48 / Math.max(1, source.duration)), "coarse");
            const coarse = EventTimingResultSchema.parse(await provider.locateEvent(coarseFrames, buildPrompt("coarse", 0, source.duration), taskSignal(controller.signal)!));
            const refineStart = Math.max(0, coarse.start - 1.5);
            const refineEnd = Math.min(source.duration, Math.max(coarse.end + 1.5, refineStart + .5));
            const refineFrames = await sample(refineStart, refineEnd, SFX_WORKFLOW.timing.reviewFps, "refine");
            result = EventTimingResultSchema.parse(await provider.locateEvent(refineFrames, buildPrompt("refine", refineStart, refineEnd), taskSignal(controller.signal)!));
          }
          const located = applyEventTiming(event, source.placements, { ...result, description: input.description?.trim() }, source.duration);
          child.events = child.events.map(item => item.id === event.id ? located.event : item);
          child.placements = located.placements;
          // Re-identification is timing-only: the selected model moves the
          // event, while the parent recording, source range, level and fades
          // remain the saved edit. Do not ask the model to re-mix old clips.
                    await writeJson(path.join(this.store.directory(child.id), "timing-reidentify.json"), {
            version: 1,
            sourceRunId: source.id,
            eventId: event.id,
            description: input.description?.trim() || event.description,
            focus: { start: focusStart, end: focusEnd },
            result
          });
          validateTimeline(child, child.events, child.placements);
          child.status = "rendering";
          child.progress = result.confidence < .8 ? "点位已重新识别，正在生成预览（待人工复核）" : "点位已重新识别，正在生成新预览";
          await this.store.save(child);
          try {
            child.render = await usagePhase("render-and-mix", () => this.rendererFactory().renderPreview(child, this.store.directory(child.id), {
              preserveSavedMix: true,
              preserveSourceEdits: true,
              preservePlacementIds: new Set(source.placements.map(placement => placement.id)),
              videoSource: source.render?.revision === source.revision ? source.render.video : undefined
            }));
          } catch (error) {
            child.status = "failed";
            child.progress = "新预览未生成，原版本仍可播放";
            child.error = `新预览未生成，原版本仍可播放：${String(error instanceof Error ? error.message : error).slice(0, 900)}`;
            await this.store.save(child);
            return;
          }
          child.status = "ready";
          child.progress = result.confidence < .8 ? "点位已重新定位并生成预览，请人工复核" : "点位已重新定位并生成预览";
          await exportTimeline(child, this.store.directory(child.id));
          await this.saveProjectVersion(child, "reidentify");
        } finally { controller.abort(); }
      }, "reidentify-event");
      return { runId: child.id };
    } finally { this.locks.delete(id); }
  }
  async editPreview(id:string,body:unknown) {
    const updated=await this.update(id,body,{fork:true,preview:true});
    return {runId:updated.id};
  }
  async update(id: string, body: unknown,options:{fork?:boolean;preview?:boolean}={}) {
    if (this.locks.has(id) || this.pending.has(id)) throw new SfxError("任务处理中，请稍后再保存", 409);
    this.locks.add(id);
    try {
      const edit = EditSchema.parse(body); let run = await this.readRun(id);
      const parentRender=run.render?.revision===run.revision?run.render:undefined;
      if (edit.revision !== run.revision) throw new SfxError("任务已更新，请重新打开后编辑", 409);
      if(options.preview&&!run.duration)throw new SfxError("请先完成视频分析");
      const originalMuted=edit.originalMuted??(edit.originalGainDb!==run.originalGainDb?false:run.originalMuted===true);
      const keywordPreferences=normalizeKeywordPreferences(edit.keywordPreferences??run.keywordPreferences);
      if(edit.keywordPreferences!==undefined)edit.keywordPreferences=keywordPreferences;
      const referenceStyles=run.referenceStyles; // Material keyword edits do not change style research.
      const excludedLibraryPaths=normalizeExcludedLibraryPaths(edit.excludedLibraryPaths??run.excludedLibraryPaths);
      const excludedKeywords=normalizeExcludedKeywords(edit.excludedKeywords??run.excludedKeywords);
      if(edit.excludedLibraryPaths!==undefined)edit.excludedLibraryPaths=excludedLibraryPaths;
      if(edit.excludedKeywords!==undefined)edit.excludedKeywords=excludedKeywords;
      const unchanged=isDeepStrictEqual(edit.events,run.events)&&isDeepStrictEqual(edit.placements,run.placements)
        &&edit.originalGainDb===run.originalGainDb&&originalMuted===(run.originalMuted===true)
        &&(edit.audioOutputMode ?? run.audioOutputMode ?? "all")===(run.audioOutputMode || "all")
        &&isDeepStrictEqual(keywordPreferences,normalizeKeywordPreferences(run.keywordPreferences))
        &&isDeepStrictEqual(excludedLibraryPaths,normalizeExcludedLibraryPaths(run.excludedLibraryPaths))
        &&isDeepStrictEqual(excludedKeywords,normalizeExcludedKeywords(run.excludedKeywords))
        &&((edit.musicEnabled??run.musicEnabled)!==false)===(run.musicEnabled!==false);
      if(unchanged) {
        if(options.preview) {
          const record=await new PreservedSounds(path.join(this.root,"preserved")).findRun(id);
          if(record)await new PreservedSounds(path.join(this.root,"preserved")).verify(record,run);
          const media=run.render?.revision===run.revision?await Promise.allSettled([fs.access(run.render.video),fs.access(run.render.audio)]):[];
          if(media.length!==2||media.some(result=>result.status==="rejected"))await this.startSavedPreview(run);
        }
        return run;
      }
      // Retain existing placements, but never let stale candidates become new forbidden selections.
      const excluded=assetExclusionReasonResolver({excludedLibraryPaths,excludedKeywords});
      const oldPlacements=new Map(run.placements.map(p=>[p.id,p]));
      const byId=new Map(run.assets.map(a=>[a.id,a]));
      for(const placement of edit.placements) {
        const previous=oldPlacements.get(placement.id),asset=byId.get(placement.assetId);
        if(previous?.eventId===placement.eventId&&previous.assetId===placement.assetId)continue;
        const reason=asset&&excluded(asset);
        if(reason)throw new SfxError(`不能选用该素材。${reason}`);
      }
      // Search metadata stays read-only; measure newly saved selections before validating their ranges.
      for(const asset of run.assets.filter(a=>a.duration===undefined&&edit.placements.some(p=>p.assetId===a.id)))
        Object.assign(asset,await probeAudio(asset.path));
      for(const p of edit.placements) {
        const asset=run.assets.find(a=>a.id===p.assetId);
        const previous=run.placements.find(old=>old.id===p.id);
        // Candidate swaps and older clients retain the saved gain, including its distance component.
        if(!p.perspective&&previous?.perspective&&previous.eventId===p.eventId)p.perspective=structuredClone(previous.perspective);
        const changedSource=!previous||previous.assetId!==p.assetId||previous.sourceOffset!==p.sourceOffset||previous.duration!==p.duration;
        if(changedSource) p.sourceEdit={assetId:p.assetId,sourceOffset:p.sourceOffset,duration:p.duration,basis:"manual",reason:"用户编辑的源音频区间"};
        if((changedSource||previous?.fadeIn!==p.fadeIn||previous?.fadeOut!==p.fadeOut)&&!p.locked&&!edit.events.find(e=>e.id===p.eventId)?.locked)
          Object.assign(p,edgeFades(p.duration,p.sourceOffset>0||p.sourceOffset+p.duration<(asset?.duration??Infinity)-.001,p.fadeIn,p.fadeOut));
      }
      validateTimeline(run, edit.events, edit.placements);
      const preserved=new PreservedSounds(path.join(this.root,"preserved"));
      const record=await preserved.findRun(id);
      if(record||options.fork) {
        if(record)await preserved.verify(record,run);
        const source=run;
        const child=await this.store.createRun({projectId:source.projectId,name:`${source.name.replace(/ · 编辑(?:副本|\d+)$/,"").slice(0,100)} · 编辑${source.revision+1}`,videoPath:source.videoPath,libraryPath:source.libraryPath,libraryPaths:source.libraryPaths,libraryPreferences:source.libraryPreferences,keywordPreferences:source.keywordPreferences,excludedLibraryPaths:source.excludedLibraryPaths,excludedKeywords:source.excludedKeywords,workflowPreset:"custom"});
        run={...structuredClone({...source,assets:[]}),assets:source.assets,id:child.id,createdAt:child.createdAt,name:child.name,parentRunId:source.id};
        delete run.render;
        run.workflow=structuredClone(source.workflow||workflowSnapshot("custom",{analysisMode:source.analysisMode,selectionScope:source.selectionScope||"selective",musicEnabled:source.musicEnabled!==false,aiSelection:source.aiSelection===true,autoMix:source.autoMix===true,originalGainDb:source.originalGainDb}));
        Object.assign(run.workflow,{operation:"edit",timing:"reused",selection:"reused",source:"reused"});
        for(const file of ["analysis-review.json","source-edit-report.json","name-stage-review.json"])
          try{await fs.copyFile(path.join(this.store.directory(id),file),path.join(this.store.directory(run.id),file));}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
      }
      Object.assign(run, edit, { audioOutputMode:(edit.audioOutputMode ?? run.audioOutputMode ?? "all"), originalMuted,revision: run.revision + 1, status: "ready", progress: "修改已保存，请重新生成预览" });
      run.referenceStyles=referenceStyles;
      if(run.workflow)Object.assign(run.workflow.options,{keywordPreferences:run.keywordPreferences||[],excludedLibraryPaths:run.excludedLibraryPaths||[],excludedKeywords:run.excludedKeywords||[]});
      delete run.error;delete run.mixReport;
      await withModelUsage(run.id,this.store.directory(run.id),"save-manual-edits",async()=>{
        await exportTimeline(run,this.store.directory(run.id));
        await this.saveProjectVersion(run, "edit");
      });
      if(options.preview) {
        await this.startSavedPreview(run,parentRender?.video,parentRender);
      }
      this.failedWrites.delete(id);return run;
    } finally { this.locks.delete(id); }
  }
  async render(id: string) {
    if (this.pending.has(id) || this.locks.has(id)) throw new SfxError("任务处理中", 409);
    this.locks.add(id);
    try {
      const run = await this.readRun(id);
      if (!run.duration) throw new SfxError("请先完成视频分析");
      const preserved=new PreservedSounds(path.join(this.root,"preserved")),record=await preserved.findRun(id);
      if(record)await preserved.verify(record,run);
      // A preview generated with the legacy automatic-mix rules is stale even
      // when its revision matches the timeline. Force one local re-mix so the
      // current attack-priority / breathing-detail rules reach the rendered
      // audio without re-running Gemini or changing selected assets.
      const legacyAutomaticMix = run.autoMix === true && shouldReapplySavedMixRules(run);
      if(run.status==="ready"&&run.render?.revision===run.revision&&!legacyAutomaticMix) {
        const available=await Promise.allSettled([fs.access(run.render.video),fs.access(run.render.audio)]);
        if(available.every(result=>result.status==="fulfilled"))return {runId:id,reused:true};
      }
      const fallbackRender = run.render?.revision !== run.revision ? run.render : undefined;
      await this.startSavedPreview(run, undefined, fallbackRender);
      return { runId: id };
    } finally { this.locks.delete(id); }
  }
  private async startSavedPreview(run:SfxRun,videoSource?:string,fallbackRender?:SfxRun["render"]) {
    if(!run.duration)throw new SfxError("请先完成视频分析");
    run.status="rendering";run.progress="正在更新声音并生成新预览";delete run.error;
    if (fallbackRender) run.render = fallbackRender;
    else if (run.render?.revision !== run.revision) delete run.render;
    await this.store.save(run);this.failedWrites.delete(run.id);
    this.launch(run,async()=>{
      try {
        // Re-rendering an old automatic mix is also the migration point for
        // updated hierarchy rules. Manual edits have no mixReport and remain
        // protected by preserveSavedMix in the renderer.
        run.render=await usagePhase("render-and-mix",()=>new SfxRenderer().renderPreview(run,this.store.directory(run.id),{preserveSavedMix:true,reapplySavedMixRules:shouldReapplySavedMixRules(run),videoSource}));
      } catch (error) {
        const detail = String(error instanceof Error ? error.message : error).slice(0, 900);
        if (fallbackRender) {
          run.render = fallbackRender;
          run.status = "failed";
          run.progress = "新预览未生成，已保留上一版预览";
          run.error = `新预览未生成，上一版预览仍可播放：${detail}`;
          await this.store.save(run);
          return;
        }
        throw error;
      }
      run.status="ready";run.progress="新预览已生成";await this.saveProjectVersion(run, run.workflow?.operation || "render");
    },"render-saved-timeline");
  }
}

function pathEqualForComparison(a: string, b: string): boolean {
  return a.trim().replaceAll("/", "\\").toLowerCase() === b.trim().replaceAll("/", "\\").toLowerCase();
}























