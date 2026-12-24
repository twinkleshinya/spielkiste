import { z } from "zod";
import { ReasoningEffortSchema } from "./ReasoningEffort.js";
import path from "node:path";
import {CreativeFields,DescriptionConstraintsSchema,DescriptionReviewSchema,StyleProfileSchema,ReferenceStyleSchema,StyleCompatibilitySchema,referenceWorksFrom} from "./CreativeBrief.js";
import { SFX_WORKFLOW } from "./WorkflowPolicy.js";

export const CategorySchema = z.enum(["foley", "impact", "whoosh", "ambience", "music", "other"]);
export const AcousticSchema = z.object({ version: z.literal(1), fingerprint: z.string(), attackTime:z.number().nonnegative().optional(),rms90Db:z.number().finite().optional(),sampledStart: z.number(), sampledDuration: z.number(), energyEnd: z.number(), activeDuration: z.number(), centroid: z.number(), bands: z.array(z.number()), envelope: z.array(z.number()), label: z.string() });
export const AssetSchema = z.object({
  id: z.string(), path: z.string(), relativePath: z.string(), fileName: z.string(),
  size: z.number(), mtimeMs: z.number(), tags: z.array(z.string()),
  musicOnly: z.boolean().optional(),
  duration: z.number().positive().optional(), channels: z.number().optional(), sampleRate: z.number().optional(),
  usable: z.boolean(), warning: z.string().optional()
  , onset: z.number().nonnegative().optional(), peakDb: z.number().optional(), rmsDb: z.number().optional(), pitchSweep: z.boolean().optional(), acoustics: AcousticSchema.optional()
});
export type AudioAsset = z.infer<typeof AssetSchema>;
export const LibraryPreferenceSchema=z.object({path:z.string().trim().min(1).max(2000),weight:z.number().finite().min(1).max(10)});
export type LibraryPreference=z.infer<typeof LibraryPreferenceSchema>;
export const KeywordPreferenceSchema=z.object({keyword:z.string().trim().min(1).max(120).refine(value=>/[\p{L}\p{N}]/u.test(value),"关键词需要包含文字或数字"),weight:z.number().finite().min(1).max(10),scope:z.enum(["all","boss","player","ui","ambience","music"]).default("all"),purpose:z.enum(["material","reference"]).optional()});
export const KeywordPreferencesSchema=z.array(KeywordPreferenceSchema).max(12);
export type KeywordPreference=z.infer<typeof KeywordPreferenceSchema>;
export const ExclusionFields = {
  excludedLibraryPaths:z.array(z.string().trim().min(1).max(2000).refine(value=>Boolean(value.replace(/^"|"$/g,"").trim()),"排除目录不能为空")).max(12).optional(),
  excludedKeywords:z.array(z.string().trim().min(1).max(120)).max(50).optional()
};
export const IndexSchema = z.object({...CreativeFields,audioOutputMode:z.enum(["all","sfx","music"]).optional(),descriptionConstraints:DescriptionConstraintsSchema.optional(),styleProfile:StyleProfileSchema.optional(),styleCompatibility:StyleCompatibilitySchema.optional(),referenceStyles:z.array(ReferenceStyleSchema).max(12).optional(), version: z.literal(1), root: z.string(), generatedAt: z.string(), assets: z.array(AssetSchema), warnings: z.array(z.string()), musicLibraryConfigured:z.boolean().optional(),libraryCount:z.number().int().nonnegative().optional(),libraryPathCount:z.number().int().nonnegative().optional(),excludedLibraryCount:z.number().int().nonnegative().optional(),libraryPreferences:z.array(LibraryPreferenceSchema).max(12).optional(),keywordPreferences:KeywordPreferencesSchema.optional(),...ExclusionFields });
export type AudioLibraryIndex = z.infer<typeof IndexSchema>;
export const CandidateSchema = z.object({ assetId: z.string(), score: z.number(), reason: z.string() });
export const LayerRoleSchema = z.enum(["ambience", "music", "foley", "impact", "whoosh", "texture", "tail"]);
export const MusicStageSchema = z.enum(["enter", "build", "climax", "release", "exit"]);
export const DistanceSchema = z.object({range:z.enum(["near","mid","far","unknown"]),confidence:z.number().min(0).max(1),evidence:z.string().max(2000)});
export const ImportanceSchema = z.enum(["key","support","detail"]);
export const ContactOutcomeSchema = z.enum(["hit", "miss", "uncertain"]);
export const ContactFields = {
  contactOutcome: ContactOutcomeSchema.optional(), targetActor: z.string().trim().max(200).optional(),
  contactEvidence: z.string().max(2000).optional(), contactTime: z.number().finite().nonnegative().optional(),
  sourceAttackEventId: z.string().optional(), targetDistance: DistanceSchema.optional()
};
export const PerspectiveSchema = z.object({version:z.literal(1),range:DistanceSchema.shape.range,importance:ImportanceSchema,
  basis:z.enum(["visual","unknown","exempt"]),distanceGainDb:z.number().finite().min(-24).max(0)});
export const SoundLayerSchema = z.object({
  id: z.string(), role: LayerRoleSchema, query: z.string().max(2000), offset: z.number().finite().nonnegative(),
  candidates: z.array(CandidateSchema).default([]),
  // Audition choices are never an automatic placement fallback.
  astraMix: z.object({assetId:z.string(),trimDb:z.number().min(-9).max(0)}).optional(),
  alternatives: z.array(CandidateSchema).optional()
});
export type SoundLayer = z.infer<typeof SoundLayerSchema>;
export const EventSchema = z.object({
  id: z.string().min(1), start: z.number().finite().nonnegative(), end: z.number().finite().positive(),
  type: z.string().min(1), description: z.string().max(2000), query: z.string().max(2000),
  category: CategorySchema, confidence: z.number().min(0).max(1), source: z.enum(["vision", "scene", "manual"]),
  direction:z.object({kind:z.enum(['warning','prepare','charge','rush','swing','strike','receive','land','recover','voice','foley','ui','other']),db:z.number().min(-60).max(0),focus:z.enum(['lead','support','detail','omit']).optional(),motif:z.string().max(160).optional()}).optional(),
  groupMuteWasMuted: z.boolean().optional(),
  candidates: z.array(CandidateSchema), requiresHumanReview: z.boolean(), locked: z.boolean().optional(), muted: z.boolean().optional(),
  layers: z.array(SoundLayerSchema).optional(), actor: z.string().max(200).optional(), phase: z.string().max(100).optional(),
  evidence: z.string().max(2000).optional(), timingPrecision: z.number().positive().optional(),
  musicStage: MusicStageSchema.optional(), intensity: z.number().min(0).max(1).optional(),
  distance: DistanceSchema.optional(), importance: ImportanceSchema.optional(), descriptionAllowed:z.boolean().optional(),descriptionRequirementIds:z.array(z.string()).optional(),
  ...ContactFields
}).refine(v => v.end > v.start, "事件结束时间必须大于开始时间");
export type SoundEvent = z.infer<typeof EventSchema>;
export const PlacementSchema = z.object({
  id: z.string().min(1), eventId: z.string().min(1), layerId: z.string().optional(), role: LayerRoleSchema.optional(), locked: z.boolean().optional(), assetId: z.string().min(1),
  start: z.number().finite().nonnegative(), duration: z.number().finite().positive(),
  sourceOffset: z.number().finite().nonnegative(), gainDb: z.number().finite().min(-60).max(SFX_WORKFLOW.independent.warningBoostDb),
  fadeIn: z.number().finite().nonnegative(), fadeOut: z.number().finite().nonnegative(),
  category: CategorySchema, enabled: z.boolean(), loop: z.boolean().optional(),
  accent:z.object({assetId:z.string(),sha256:z.string().regex(/^[a-f0-9]{64}$/),frame:z.number().int().nonnegative(),sync:z.number().int().nonnegative(),lead:z.number().int().nonnegative(),converted:z.boolean()}).optional(),
  sourceEdit: z.object({ assetId: z.string(), sourceOffset: z.number().nonnegative(), duration: z.number().positive(), basis: z.enum(["gemini-audio", "local-bounded", "manual"]), reason: z.string().max(2000) }).optional(),
  scoreLevel: z.object({assetId:z.string(),correctionDb:z.number().finite()}).optional(),
  mixEvidence: z.object({ sourceRmsDb: z.number().optional(), sourcePeakDb: z.number().optional(), targetRmsDb: z.number(), appliedGainDb: z.number(), appliedRmsDb: z.number().optional(), appliedPeakDb: z.number().optional(), maxBoostLimited: z.boolean(), peakLimited: z.boolean(), fallback: z.boolean() }).optional(),
  perspective: PerspectiveSchema.optional()
});
export type SoundPlacement = z.infer<typeof PlacementSchema>;
export const ModelMixPlacementSchema = z.object({
  placementId: z.string().min(1), enabled: z.boolean(),
  // Optional in legacy saved projects; newly requested Astra plans are validated
  // by AstraMixExecution with required executable source fields.
  start: z.number().finite().nonnegative().optional(),
  sourceOffset: z.number().finite().nonnegative().optional(),
  duration: z.number().finite().positive().optional(),
  loop: z.boolean().optional(),
  gainDb: z.number().finite().min(-60).max(12),
  fadeIn: z.number().finite().nonnegative(), fadeOut: z.number().finite().nonnegative(),
  highPassHz: z.number().finite().min(0).max(20000),
  reason: z.string().min(1).max(2000)
});
export const ModelMixDuckSchema = z.object({
  syncSeconds:z.number().finite().nonnegative().optional(), sourcePlacementId: z.string().min(1), targetPlacementIds: z.array(z.string().min(1)).max(1000),
  floor: z.number().finite().min(0).max(1),
  attackSeconds: z.number().finite().nonnegative().max(2),
  holdSeconds: z.number().finite().nonnegative().max(5),
  releaseSeconds: z.number().finite().nonnegative().max(5),
  reason: z.string().min(1).max(2000)
});
export const ModelMixPlanSchema = z.object({
  placements: z.array(ModelMixPlacementSchema).max(1000),
  ducks: z.array(ModelMixDuckSchema).max(1000),
  targetLufs: z.number().finite().min(-60).max(0).optional(),
  truePeakDb: z.number().finite().min(-20).max(0).optional(),
  reason: z.string().max(4000).optional()
});
export type ModelMixPlan = z.infer<typeof ModelMixPlanSchema> & { model: string; status: "complete" };
export const SceneSchema = z.object({ start: z.number(), end: z.number(), thumbnail: z.string().optional() });
export type Scene = z.infer<typeof SceneSchema>;
export const SelectionReportSchema = z.object({
  elapsedMs: z.number().nonnegative().optional(),
  processing:z.enum(['local','gateway']).optional(),pendingAuditionLayers:z.number().int().nonnegative().optional(),
  scope: z.enum(["selective", "full"]).optional(), ruleRetainedLayers: z.number().int().nonnegative().optional(),
  model: z.string(), status: z.enum(["complete", "partial", "fallback", "skipped"]), analyzedAssets: z.number().int().nonnegative(), cachedAssets: z.number().int().nonnegative(), selectedLayers: z.number().int().nonnegative(), rejectedLayers: z.number().int().nonnegative(), fallbackLayers: z.number().int().nonnegative(), warnings: z.array(z.string()),
  decisions: z.array(z.object({ eventIds: z.array(z.string()), taskId: z.string(), assetId: z.string().nullable(), reason: z.string(), basis: z.enum(["audio-context", "fallback", "local-name-acoustics", "anonymous-features", "model-decision", "model-rejected"]) })),
  audio: z.array(z.object({ assetId: z.string(), summary: z.string(), tags: z.array(z.string()), energy: z.number(), hasMusic: z.boolean(), hasSpeech: z.boolean() }))
});
export const RunSchema = z.object({...CreativeFields,descriptionConstraints:DescriptionConstraintsSchema.optional(),styleProfile:StyleProfileSchema.optional(),styleCompatibility:StyleCompatibilitySchema.optional(),referenceStyles:z.array(ReferenceStyleSchema).max(12).optional(),
  ...ExclusionFields,
  version: z.literal(1), id: z.string(), projectId: z.string().uuid().optional(), name: z.string(), createdAt: z.string(), revision: z.number().int().nonnegative(),
  status: z.enum(["analyzing", "ready", "rendering", "failed", "paused", "cancelled"]), progress: z.string(), error: z.string().optional(),
  taskControl:z.object({state:z.enum(['running','pausing','paused','cancelled']),stage:z.string(),operation:z.string(),updatedAt:z.string()}).optional(),
  videoPath: z.string(), libraryPath: z.string(), libraryPaths:z.array(z.string()).max(14).optional(), libraryPreferences:z.array(LibraryPreferenceSchema).max(12).optional(),keywordPreferences:KeywordPreferencesSchema.optional(),duration: z.number().nonnegative(), originalGainDb: z.number().min(-60).max(6),
  analysisMode: z.enum(["auto", "scene", "ollama", "gemini", "ccswitch"]), warnings: z.array(z.string()), scenes: z.array(SceneSchema),
  assets: z.array(AssetSchema), events: z.array(EventSchema), placements: z.array(PlacementSchema),
  audioOutputMode: z.enum(["all", "sfx", "music"]).optional(),
  musicEnabled: z.boolean().optional(), musicLibraryPath: z.string().optional(), aiSelection: z.boolean().optional(), selectionReport: SelectionReportSchema.optional(),
  autoMix: z.boolean().optional(),
  selectionScope: z.enum(["selective", "full"]).optional(),
  parentRunId: z.string().optional(),
  workflow: z.object({presetId:z.enum(["reference-v6","custom"]),version:z.string(),name:z.string(),requestedModel:z.string(),reasoningEffort:ReasoningEffortSchema.optional(),operation:z.enum(["create","reselect","automix","edit","reidentify","augment","reanalyze","restore","save","save-as","render","test","reference-exact"]),timing:z.enum(["fresh","reused"]),selection:z.enum(["fresh","reused"]),source:z.enum(["fresh","reused"]).optional(),referenceRunId:z.string(),config:z.record(z.string(),z.unknown()),options:z.record(z.string(),z.unknown())}).optional(),
  originalMuted:z.boolean().optional(),
  sourceReview: z.object({model:z.string(),status:z.enum(["skipped","complete","partial","fallback"]),reviewed:z.number().int().nonnegative(),basis:z.enum(["model-mix-plan","audio-audition","local-bounded"]).optional()}).optional(),
  modelMixPlan: ModelMixPlanSchema.extend({model:z.string().min(1),status:z.literal("complete")}).optional(),
  mixReport: z.object({ workflow: z.string(), extendedTails: z.number(), naturalTailClips: z.number().optional(), adjustedClips: z.number(), peakConcurrency: z.number(), duckWindows: z.number(), targetLufs: z.number(), truePeakDb: z.number(), measuredLufs: z.number().nullable().optional(), measuredTruePeakDb: z.number().nullable().optional(),
    footsteps:z.object({measured:z.number().int().nonnegative(),maxBoostLimited:z.number().int().nonnegative(),peakLimited:z.number().int().nonnegative(),fallback:z.number().int().nonnegative()}).optional(),
    perspective:z.object({workflow:z.literal("visual-distance-priority-v1"),knownClips:z.number(),attenuatedClips:z.number(),unknownClips:z.number(),exemptClips:z.number(),lockedClips:z.number(),energyReserveDb:z.number(),baseTargetLufs:z.number()}).optional(),
    astraReview:z.object({reviewed:z.number(),adjusted:z.number(),pending:z.number()}).optional(),
    scoreReview:z.object({passes:z.number(),contacts:z.array(z.object({at:z.number(),targetDb:z.number(),beforeDb:z.number(),afterDb:z.number(),adjustmentDb:z.number()})),unresolved:z.number()}).optional(),
    mastering:z.enum(["linear-distance-headroom","loudnorm-two-pass","peak-only"]).optional()
  }).optional(),
  analysisReport: z.object({ descriptionReview:DescriptionReviewSchema.optional(), workflow: z.string(), model: z.string(), windows: z.number(), refinedContacts: z.number(), timingNote: z.string() }).optional(),
  render: z.object({ video: z.string(), audio: z.string(), revision: z.number(), delivery:z.object({
    status:z.enum(['passed','failed']), runId:z.string(),revision:z.number(),key:z.string().uuid().optional(),
    cues:z.number().optional(),tracks:z.number().optional(),native:z.boolean().optional(),error:z.string().optional(),
    converted:z.number().optional(),nullRmsDb:z.number().optional(),stereoPolicy:z.enum(['strict','convert']).optional()
  }).optional() }).optional()
});
export type SfxRun = z.infer<typeof RunSchema>;
export const ExpectedAiSchema = z.object({
  model: z.string().trim().min(1).max(200), reasoningEffort: ReasoningEffortSchema
}).optional();
export const CreateRunSchema = z.object({...CreativeFields,
  stereoPolicy:z.enum(['strict','convert']).default('strict'),verifyNativeReaper:z.boolean().default(false),
  expectedAi: ExpectedAiSchema,referenceProjectRunId:z.string().uuid().optional(),
  ...ExclusionFields,
  videoPath: z.string().trim().min(1), libraryPath: z.string().trim().min(1), libraryPaths:z.array(z.string().trim().min(1).max(2000)).max(14).optional(),libraryPreferences:z.array(LibraryPreferenceSchema).max(12).optional(),keywordPreferences:KeywordPreferencesSchema.optional(),
  projectId: z.string().uuid().optional(),
  name: z.string().trim().max(120).default(""), analysisMode: z.enum(["auto", "scene", "ollama"]).default("auto"), autoRender: z.boolean().default(true),
  audioOutputMode: z.enum(["all", "sfx", "music"]).default("all"),
  musicEnabled: z.boolean().default(true), musicLibraryPath: z.string().trim().optional(), aiSelection: z.boolean().default(true), autoMix: z.boolean().default(true), selectionScope: z.enum(["selective", "full"]).default("selective"),
  workflowPreset:z.enum(["reference-v6","custom"]).optional(),originalGainDb:z.number().min(-60).max(6).default(0),reusePreserved:z.boolean().default(true),
  parentRunId:z.string().optional(), reanalysisMode:z.enum(["visual","brief"]).optional()
}).transform(input=>{
  const videoName=path.win32.parse(input.videoPath).name.trim();
  input={...input,name:input.name||(videoName||"视频音效贴片").slice(0,120)};
  input={...input,referenceWorks:referenceWorksFrom(input),keywordPreferences:input.keywordPreferences?.filter(p=>p.purpose!=="reference")};
  const libraryPaths=[...new Set([input.libraryPath,...(input.libraryPaths||[])].map(value=>value.trim()).filter(Boolean))];
  input={...input,libraryPath:libraryPaths[0],libraryPaths,libraryRootNames:input.libraryRootNames?.length ? input.libraryRootNames : libraryPaths.map(value=>path.basename(value)).filter(Boolean)};
  const workflowPreset=input.workflowPreset||(input.analysisMode==="auto"?"reference-v6":"custom");
  const audioOutputMode = input.audioOutputMode || "all";
  // Output mode is a generation constraint. In "sfx" mode we do not even
  // create music events/candidates; the renderer still enforces the filter
  // for edit-preview and legacy runs.
  const musicEnabled = workflowPreset === "reference-v6"
    ? audioOutputMode !== "sfx"
    : audioOutputMode === "sfx" ? false : input.musicEnabled;
  return workflowPreset==="reference-v6"?{...input,workflowPreset,analysisMode:"auto" as const,autoRender:true,aiSelection:true,autoMix:true,audioOutputMode,musicEnabled,selectionScope:SFX_WORKFLOW.selection.scope,originalGainDb:SFX_WORKFLOW.mix.originalGainDb}:{...input,workflowPreset,audioOutputMode,musicEnabled};
});
export class SfxError extends Error { constructor(message: string, public status = 400) { super(message); } }
export const round = (n: number) => Math.round(n * 1000) / 1000;

export function validateTimeline(run: Pick<SfxRun, "duration" | "assets">, events: SoundEvent[], placements: SoundPlacement[]) {
  if (events.length > 1000 || placements.length > 1000) throw new SfxError("最多支持 1000 个事件或贴片");
  if (new Set(events.map(e => e.id)).size !== events.length || new Set(placements.map(p => p.id)).size !== placements.length) throw new SfxError("事件或贴片 ID 重复");
  const assetMap = new Map(run.assets.map(a => [a.id, a]));
  const eventIds = new Set(events.map(e => e.id));
  for (const e of events) if (e.end > run.duration + 0.001) throw new SfxError("事件超出视频时长");
  for (const p of placements) {
    const a = assetMap.get(p.assetId);
    if (!a?.usable || !eventIds.has(p.eventId)) throw new SfxError("贴片引用了无效素材或事件");
    if (p.start + p.duration > run.duration + 0.001 || a.duration !== undefined && (p.loop ? p.sourceOffset >= a.duration : p.sourceOffset + p.duration > a.duration + 0.001)) throw new SfxError("贴片超出视频或素材时长");
    if (p.fadeIn + p.fadeOut > p.duration + 0.001) throw new SfxError("淡入淡出总时长不能超过贴片时长");
  }
}




