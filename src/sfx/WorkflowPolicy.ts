/** Maintained reference-v6 method. These values are executed, snapshotted and shown in the workbench. */
export const ASTRA_MODEL = "gpt-6.3-astra";
export const isAstra = (model?:string) => model === ASTRA_MODEL;
export const isSupportedModel = (model:string) => isAstra(model) || /^gemini(?:-|$)/i.test(model);
/** A model selected in the workbench must remain the model used by every stage. */
export function assertModelRoute(requested:string|undefined, actual:string|undefined, stage="模型请求") {
  if (!requested || !actual) return;
  if (requested !== actual) throw new Error(`${stage}网关未确认模型路由一致：请求 ${requested}，实际返回 ${actual}。已停止执行，不能静默切换模型。`);
}
/** Any selected gateway model is the semantic authority for the model-driven workflow. */
export const isModelDriven = (model?: string) => Boolean(model && isSupportedModel(model));
export const SFX_WORKFLOW = {
  id: "reference-v6", version: "1.5.0", name: "全片声音设计 · 动作连贯与重音层次", model: ASTRA_MODEL,
  referenceRunId: "0bb00d13-d84e-4812-9eca-9ed78b79bef9",
  // There is no product-level video duration cap. Long videos are handled in
  // the same overlapping windows; request and media-tool cancellation remain
  // available through the task controls.
  timing: {
    // Astra receives one full-film score request. This is a transport frame budget,
    // not a duration limit and never triggers semantic segmentation.
    astraFrameBudget:600,astraOverviewFrames:24,astraAuditFrames:24,
    fps:5,frameWidth:1024,windowSeconds:6,hopSeconds:5.6,reviewFps:12,reviewSeconds:3,reviewHopSeconds:2.8,contactFps:30
  },
  independent:{manifestSize:24,searchLimit:96,measuredFamilies:12,choices:8,warningSeconds:.403,warningBoostDb:30,maxCorrectionDb:4,mixReviewLimitDb:9},
  candidates: {searchLimit:40,measuredFamilies:8,alternatives:5,durationSimilarity:.8,bandSimilarity:.985,envelopeSimilarity:.965,centroidDifference:220},
  libraryPreference:{baseWeight:1,defaultWeight:3,minWeight:1,maxWeight:10,maxPaths:12,bonusPerStep:.04,maxBonus:4,overlap:"max",relevanceFirst:true},
  keywordPreference:{defaultWeight:3,minWeight:1,maxWeight:10,maxKeywords:12,match:"literal-name-tokens",overlap:"max",sharedPreferenceBudget:true,relevanceFirst:true},
  selection: {scope:"full",ambiguousEvents:12,maxAudioAssets:160,effectSampleSeconds:6,musicSampleSeconds:24},
  // D版声音导演取舍：关键动作先成片，连续细节合并，允许留白。
  director: {mode:"model-owned-full-film-continuous-design",mergeWindowSeconds:.16,detailCeilingDb:-18,supportCeilingDb:-13,keepSupportImpact:true,keepDescriptionRequirements:true,keepConfirmedHits:true,keepVocalActions:true,keepChargeWarningRelease:true,retainLowDetailOnlyWithEvidence:true,contactMaterialAnchor:true,criticalSilenceBeforeContactMs:90,criticalSilenceAfterContactMs:120,lowFrequencyCorePriority:true,dropUnmotivatedDebris:true},
  editing: {fadeInSeconds:.005,fadeOutSeconds:.08,vocalReleaseSeconds:.35,movementReleaseSeconds:.18,maxModelExtensionSeconds:.5,maxModelReleaseSeconds:.4},
  mix: {addedReverb:false,preservePitch:true,preserveSpeed:true,originalGainDb:-60,originalMuted:true,targetLufs:-20,truePeakDb:-1.5,loudnessRange:11,
    executionAuthority:"model-semantic-tool-technical-v1",criticalContact:{silenceBeforeMs:90,silenceAfterMs:120,lowFrequencyCore:true},
    density:{foregroundConcurrencyReview:5,consecutiveBossGapSeconds:.9,bossSecondaryLayers:1,incidentalDebrisGapSeconds:.9},
    debris:{targetRmsDb:-42,peakCeilingDb:-22,maxBoostDb:0,fallbackGainDb:-30,minPrimaryGapDb:14},
    perspective:{minConfidence:.65,distanceDb:{near:0,mid:-4,far:-10},importanceScale:{key:.8,support:1,detail:1.2}},
    footsteps:{targetRmsDb:-44,peakCeilingDb:-24,maxBoostDb:3,fallbackGainDb:-34},
    levels:{musicBase:-37,musicIntensity:4,ambience:-40,detail:-36,vocal:-23,warning:-22,foreground:-23,charge:-28,ui:-32,whoosh:-29,foley:-34},
    duck:{music:.36,ambience:.5,detail:.56,attackSeconds:.08,holdSeconds:.12,releaseSeconds:.5},limiter:.84},
  output:{sampleRate:48000,channels:2,audioCodec:"pcm_s24le",videoCodec:"libx264",previewAudioCodec:"aac"}
} as const;

export const WORKFLOW_STAGES = [
  {id:"timing",name:"画面点位",detail:"由当前选择的模型独立完成全片编排、查漏与接触复核；工具只做格式、时间范围和输出模式校验"},
  {id:"retrieval",name:"模型候选素材准备",detail:"工具只按指定目录、输出模式和排除项提供候选清单与匿名声学特征；名称、关键词、动作阶段与声学证据由当前模型判断"},
  {id:"diversity",name:"有差异的备选",detail:"工具只去除完全重复或声学近似的候选，不决定声音用途或优胜者"},
  {id:"selection",name:"模型最终选材",detail:"当前选择的模型根据全片画面、声音要求、风格、优先目录、关键词、可用的声学证据决定素材；模型失败不使用本地规则替代"},
  {id:"source",name:"源音频段落复核",detail:"由当前模型决定主体、重音和自然释放；工具只检查源区间并执行固定淡入淡出，不变速不变调"},
  {id:"mix",name:"模型混音与工具执行",detail:"模型决定相对层次、主次、让位、接触主体和细碎声取舍；模型按景别分配电平，工具执行固定淡入淡出、总线响度/真峰与成片复测，无新增混响"},
  {id:"delivery",name:"生成与检查",detail:"带音效视频、可编辑清单、实际配置、处理依据与检查报告"}
] as const;

export function workflowSnapshot(presetId:"reference-v6"|"custom",options:{analysisMode:string;selectionScope:string;musicEnabled:boolean;aiSelection:boolean;autoMix:boolean;originalGainDb:number;audioOutputMode?:"all"|"sfx"|"music"}) {
  // Scene/manual/Ollama workflows do not send requests through the selected
  // gateway model. Keep their snapshot explicitly legacy so model authority
  // guards cannot turn a manual timeline into a failed gateway run.
  const requestedModel = options.analysisMode === "auto" ? (process.env.SFX_CCSWITCH_MODEL?.trim()||SFX_WORKFLOW.model) : "legacy-fixture";
  return {presetId,version:SFX_WORKFLOW.version,name:presetId==="reference-v6"?SFX_WORKFLOW.name:"自定义流程",requestedModel,
    operation:"create" as "create"|"reselect"|"automix"|"edit"|"reidentify"|"augment"|"reanalyze",timing:"fresh" as "fresh"|"reused",selection:"fresh" as "fresh"|"reused",source:"fresh" as "fresh"|"reused",referenceRunId:SFX_WORKFLOW.referenceRunId,
    config:structuredClone(SFX_WORKFLOW),options:{...options,audioOutputMode:options.audioOutputMode||"all"}};
}





