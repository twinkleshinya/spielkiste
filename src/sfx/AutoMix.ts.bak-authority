import { isNonSkillSceneContext, projectRecipeTargetLevel, resolveProjectRecipe } from "./ProjectStyleRecipe.js";
import type { AudioAsset, SfxRun, SoundEvent, SoundPlacement } from "./models.js";
import { isBreathingEvent, isChargeSustain, isNonContactBodyMovement, isDecorativeNonContactMaterialAsset } from "./AssetIntent.js";
import { round } from "./models.js";
import { edgeFades, planSourceEdit, isCharacterVocal } from "./ClipEdit.js";
import { SFX_WORKFLOW } from "./WorkflowPolicy.js";
import { isOrdinaryFootstep, mixImportance, planFootstepGain, planDebrisGain, planPerspective, perspectiveSummary } from "./MixPerspective.js";
import { isIncidentalDebris } from './SoundFocus.js';
export { isCharacterVocal } from "./ClipEdit.js";

export type DuckWindow = { start: number; full: number; hold: number; end: number };
const PRIMARY_ACTION_GAP_DB = 8;
const CURRENT_MIX_RULES_WORKFLOW = "sound-aware-distance-priority-duck-v5";

/**
 * Older automatic mixes were written before attack priority and breathing
 * suppression were applied. They may be safely recalculated because the
 * timeline, selected source, source range and fades remain independent data.
 * A manual edit clears mixReport, so it is never silently overwritten here.
 */
export function shouldReapplySavedMixRules(run: Pick<SfxRun, "mixReport">) {
  const workflow = run.mixReport?.workflow;
  return workflow === "sound-aware-distance-priority-duck-v4"
    || workflow === "project-recipe-distance-priority-duck-v4";
}
function isBreathingDetail(event: SoundEvent | undefined, p: SoundPlacement, asset?: Pick<AudioAsset, "fileName">) {
  if (!event || ["music", "ambience"].includes(p.category) || event.importance === "key") return false;
  return isBreathingEvent(event, asset);
}
type MixInput = Pick<SfxRun, "duration" | "events" | "assets" | "placements" | "musicEnabled" | "audioOutputMode"> & Partial<Pick<SfxRun, "styleProfile" | "referenceStyles" | "videoDescription" | "soundRequirements">>;
/**
 * A primary action is the sound the player must read first at an overlap.
 * Vocal reactions remain foreground when they are alone, but yield to a
 * visible attack/contact so a loud roar cannot mask the hit that caused it.
 */
export function isPrimaryAction(event: SoundEvent | undefined, p: SoundPlacement, asset?: Pick<AudioAsset, "fileName">) {
  if (!event || ["music", "ambience"].includes(p.category) || isCharacterVocal(event, p, asset) || isOrdinaryFootstep(event, asset)
    || isIncidentalDebris(event) || ['texture', 'tail'].includes(p.role || '')) return false;
  if (p.role === "impact" || p.category === "impact") return true;
  const text = [event.type, event.phase, event.query, event.description].join(" ");
  if (event.phase === "contact" && event.importance !== "detail" && !/ui|hud/i.test(text)) return true;
  return event.importance !== "detail" && /attack|strike|slash|impact|hit|slam|smash|release|cast|重劈|劈砍|斩击|命中|重击|捶地|砸地|释放|接触/i.test(text);
}
export function isForeground(event: SoundEvent | undefined, p: SoundPlacement, asset?: Pick<AudioAsset, "fileName">) {
  if (["music","ambience"].includes(p.category) || mixImportance(event,p,asset)==="detail") return false;
  return mixImportance(event,p,asset)==="key" || p.role === "impact" || event?.phase === "contact" && p.category === "impact";
}
function targetLevel(event: SoundEvent | undefined, p: SoundPlacement, asset?: Pick<AudioAsset, "fileName" | "relativePath">, recipe?: ReturnType<typeof resolveProjectRecipe>) {
  if (recipe) {
    const projectLevel = projectRecipeTargetLevel(recipe, event, p, asset);
    if (projectLevel) return projectLevel.targetRmsDb;
  }
  const levels=SFX_WORKFLOW.mix.levels;
  if (p.category === "music") return levels.musicBase + (event?.intensity ?? .5) * levels.musicIntensity;
  if (p.category === "ambience") return levels.ambience;
  if (isBreathingDetail(event, p, asset)) return -44;
  if (isOrdinaryFootstep(event,asset)) return SFX_WORKFLOW.mix.footsteps.targetRmsDb;
  if (mixImportance(event,p,asset)==="detail") return levels.detail;
  if (isCharacterVocal(event, p, asset)) return levels.vocal;
  if (/warning|telegraph|预警/i.test(event?.type || "")) return levels.warning;
  if (/charge|charging|蓄力|充能/i.test(event?.type || "")) return levels.charge;
  if (event?.actor==="ui" || /^ui_/.test(event?.type || "")) return levels.ui;
  if (isForeground(event, p, asset)) return levels.foreground;
  if (p.category === "whoosh") return levels.whoosh;
  return levels.foley;
}

/** Timing remains visual; decays and level hierarchy are sound-editing decisions. */
export function planAutoMix(run: MixInput,options:{measuredClips?:Map<string,{rms90Db:number;peakDb:number}>;preserveSourceEdits?:boolean;preserveLevels?:boolean;preservePlacementIds?:ReadonlySet<string>}={}) {
  const events = new Map(run.events.map(e => [e.id, e]));
  const assets = new Map(run.assets.map(a => [a.id, a]));
  const placements = structuredClone(run.placements);
  const audible = (p:SoundPlacement) => p.enabled && !events.get(p.eventId)?.muted && (run.audioOutputMode === 'music' ? p.category === 'music' : run.audioOutputMode === 'sfx' ? p.category !== 'music' : p.category !== 'music' || run.musicEnabled !== false);
  const recipe = resolveProjectRecipe(run);
  const nonSkillScene = recipe ? isNonSkillSceneContext({ videoDescription: run.videoDescription, soundRequirements: run.soundRequirements, events: run.events,styleProfile:run.styleProfile,referenceStyles:run.referenceStyles }) : false;
  const original = new Map(run.placements.map(p => [p.id, p]));
  let extendedTails = 0, naturalTailClips = 0;
  for (const p of placements.filter(p => audible(p) && !p.locked && !events.get(p.eventId)?.locked)) {
    const a = assets.get(p.assetId), event = events.get(p.eventId);
    if (!a || !event) continue;
    const preservePlacement = options.preservePlacementIds?.has(p.id) === true;
    const sustained = ["music", "ambience"].includes(p.category) || isChargeSustain(event) || p.loop;
    const approved = p.sourceEdit?.assetId === p.assetId && p.sourceEdit.sourceOffset === p.sourceOffset && p.sourceEdit.duration === p.duration;
    if (!options.preserveSourceEdits && !preservePlacement && !sustained && !approved) {
      const edit = planSourceEdit(event, p.role, { ...a, onset: p.sourceOffset }, run.duration, p.start);
      if (edit.duration > p.duration + .015) extendedTails++;
      if (edit.duration > event.end - p.start + .015) naturalTailClips++;
      p.duration = edit.duration;
      p.sourceEdit = { assetId:p.assetId,sourceOffset:p.sourceOffset,duration:p.duration,basis:"local-bounded",reason:edit.reason };
    }
    if(!options.preserveLevels && !preservePlacement) {
    delete p.scoreLevel;
    const debris = isIncidentalDebris(event);
    if (debris) p.role = 'texture';
    const hint = event.layers?.find(layer => layer.id === p.layerId)?.astraMix;
    const target = targetLevel(event, p, a, recipe) + (hint?.assetId === a.id && !recipe ? hint.trimDb : 0);
    const footstep=isOrdinaryFootstep(event,a);
    const decorativeMaterialPenalty = isDecorativeNonContactMaterialAsset(event, a) ? -6 : 0;
    const footstepPlan=footstep ? planFootstepGain(a) : undefined;
    let gain = debris ? planDebrisGain(a) : footstepPlan?.gainDb ?? (a.rmsDb === undefined ? isNonContactBodyMovement(event) ? -24 + decorativeMaterialPenalty : p.category === "music" ? -18 : p.category === "ambience" ? -24 : mixImportance(event,p,a)==="detail" ? -24 : isForeground(event, p, a) ? -9 : -15 : target - a.rmsDb + decorativeMaterialPenalty);
    const clip=options.measuredClips?.get(p.id);
    const directed=event.direction&&!recipe&&!footstep&&!debris&&!isBreathingDetail(event,p,a)&&(clip||a.acoustics?.rms90Db!==undefined);
    if(directed){
      const {db,kind}=event.direction!;
      // Only foreground score voices are exempt from ducking. Measuring a
      // quiet support layer is not permission to promote it in the final review.
      const support = ['foley','recover','other','prepare'].includes(kind) && event.importance !== 'key'
        && !event.descriptionRequirementIds?.length;
      const detail = ['texture','tail'].includes(p.role||'') || event.importance==='detail';
      if (clip && !support && !detail) p.scoreLevel={assetId:p.assetId,correctionDb:0};
      const cap=detail ? SFX_WORKFLOW.director.detailCeilingDb : support ? SFX_WORKFLOW.director.supportCeilingDb
        : kind==='land'&&event.importance!=='key'?-11:kind==='receive'?-5:kind==='recover'?-9:0;
      const correction=hint?.assetId===a.id ? (support||detail ? hint.trimDb : Math.max(-2,hint.trimDb)) : 0;
      gain=-15+Math.min(db,cap)+correction-(clip?.rms90Db??a.acoustics!.rms90Db!)+(p.scoreLevel?0:decorativeMaterialPenalty);
    }
    const peakCeiling = debris ? SFX_WORKFLOW.mix.debris.peakCeilingDb : footstep ? SFX_WORKFLOW.mix.footsteps.peakCeilingDb : directed ? -2 : isForeground(event, p, a) ? -6 : -11;
    // For measured breathing/idle recordings, use a conservative detail cap
    // even when the saved event's old `importance` or source level would
    // otherwise preserve a foreground gain.
    const quietCue=directed&&event.direction?.kind==='warning'&&clip&&clip.rms90Db>-62;
    const breathingDetailCap = isBreathingEvent(event, a) ? -12 : quietCue ? SFX_WORKFLOW.independent.warningBoostDb : directed ? 12 : 6;
    const baseGain=Math.max(-60, Math.min(breathingDetailCap, gain, peakCeiling - (directed&&clip?clip.peakDb:a.peakDb ?? 0)));
    const perspective=planPerspective(event,p,a);
    p.gainDb = round(Math.max(-60,baseGain+perspective.distanceGainDb));
    if(footstepPlan) p.mixEvidence={...footstepPlan.evidence,appliedGainDb:p.gainDb,
      ...(footstepPlan.evidence.appliedRmsDb!==undefined?{appliedRmsDb:round(footstepPlan.evidence.appliedRmsDb+perspective.distanceGainDb)}:{}),
      ...(footstepPlan.evidence.appliedPeakDb!==undefined?{appliedPeakDb:round(footstepPlan.evidence.appliedPeakDb+perspective.distanceGainDb)}:{})};
    p.perspective={...perspective,distanceGainDb:round(p.gainDb-baseGain)};
    }
    if(!options.preserveSourceEdits && !preservePlacement)Object.assign(p, edgeFades(p.duration, p.sourceOffset+p.duration < (a.duration ?? Infinity)-.001, p.fadeIn, p.fadeOut));
  }
  const foreground = placements.filter(p => audible(p) && isForeground(events.get(p.eventId), p, assets.get(p.assetId)));
  const primary = placements.filter(p => audible(p) && isPrimaryAction(events.get(p.eventId), p, assets.get(p.assetId)));
  if (!options.preserveLevels) for (const p of placements.filter(p => audible(p) && !p.locked && !events.get(p.eventId)?.locked
    && !options.preservePlacementIds?.has(p.id) && isIncidentalDebris(events.get(p.eventId)))) {
    const asset = assets.get(p.assetId);
    if (asset?.rmsDb === undefined) continue;
    const overlapping = foreground.filter(main => main.id !== p.id && main.start < p.start + p.duration && main.start + main.duration > p.start);
    if (!overlapping.length) continue;
    const mainLevel = Math.max(...overlapping.map(main => (assets.get(main.assetId)?.rmsDb ?? -24) + main.gainDb));
    p.gainDb = round(Math.max(-60, Math.min(p.gainDb, mainLevel - SFX_WORKFLOW.mix.debris.minPrimaryGapDb - asset.rmsDb)));
  }
  // When a vocal reaction overlaps a visible attack, keep the attack above it
  // even if both source files were normalized to a similar RMS. This is a
  // bounded correction and does not affect isolated vocal performances.
  for (const p of placements.filter(p => audible(p) && !p.locked && !events.get(p.eventId)?.locked && !options.preservePlacementIds?.has(p.id) && !isPrimaryAction(events.get(p.eventId), p, assets.get(p.assetId)))) {
    const event = events.get(p.eventId), asset = assets.get(p.assetId);
    if (options.preserveLevels || !event || !asset || !isCharacterVocal(event, p, asset) || asset.rmsDb === undefined) continue;
    const overlapping = primary.filter(main => main.start < p.start + p.duration && main.start + main.duration > p.start);
    if (!overlapping.length) continue;
    const strongest = Math.max(...overlapping.map(main => {
      const mainAsset = assets.get(main.assetId);
      return (mainAsset?.rmsDb ?? -24) + main.gainDb;
    }));
    const desired = strongest - PRIMARY_ACTION_GAP_DB;
    if (asset.rmsDb + p.gainDb > desired) p.gainDb = round(Math.max(-60, p.gainDb + desired - (asset.rmsDb + p.gainDb)));
  }
  // Preserve each action, but lower secondary detail during crowded main contacts.
  for (const p of placements.filter(p => audible(p) && !p.locked && !events.get(p.eventId)?.locked && !options.preservePlacementIds?.has(p.id) && !["music", "ambience"].includes(p.category) && !isForeground(events.get(p.eventId), p, assets.get(p.assetId)))) {
    const count = foreground.filter(main => main.start < p.start + p.duration && main.start + Math.min(main.duration, .5) > p.start).length;
    if (!options.preserveLevels && !p.scoreLevel && count >= 2) p.gainDb = round(Math.max(-60, p.gainDb - Math.min(8, 3 * Math.log2(count))));
  }
  const windows = foreground.map(p => {
    const phrase = isCharacterVocal(events.get(p.eventId), p, assets.get(p.assetId)) ? Math.min(p.duration, 4) : Math.min(p.duration, .45);
    return { start: Math.max(0, p.start - SFX_WORKFLOW.mix.duck.attackSeconds), full: p.start,
      hold: Math.min(run.duration, p.start + phrase + SFX_WORKFLOW.mix.duck.holdSeconds), end: Math.min(run.duration, p.start + phrase + SFX_WORKFLOW.mix.duck.releaseSeconds) };
  })
    .sort((a,b) => a.start - b.start);
  const ducks: DuckWindow[] = [];
  for (const w of windows) {
    const last = ducks.at(-1);
    if (last && w.start <= last.hold + .08) { last.hold = Math.max(last.hold, w.hold); last.end = Math.max(last.end, w.end); }
    else ducks.push(w);
  }
  const primaryDucks: DuckWindow[] = primary.map(p => ({
    start: Math.max(0, p.start - SFX_WORKFLOW.mix.duck.attackSeconds),
    full: p.start,
    hold: Math.min(run.duration, p.start + Math.min(p.duration, .4) + SFX_WORKFLOW.mix.duck.holdSeconds),
    end: Math.min(run.duration, p.start + Math.min(p.duration, .4) + SFX_WORKFLOW.mix.duck.releaseSeconds)
  })).sort((a,b) => a.start - b.start);
  let peakConcurrency = 0;
  for (const time of placements.filter(audible).flatMap(p => [p.start, p.start + .01])) {
    peakConcurrency = Math.max(peakConcurrency, placements.filter(p => audible(p) && !["music","ambience"].includes(p.category) && p.start <= time && p.start + p.duration > time).length);
  }
  const perspective=perspectiveSummary({...run,placements:placements.filter(audible)});
  const footstepEvidence=placements.filter(p=>audible(p)&&p.mixEvidence);
  const baseTargetLufs = recipe ? (nonSkillScene ? recipe.inGameMix.integratedLufs : recipe.skillShowcaseMix.integratedLufs) : SFX_WORKFLOW.mix.targetLufs;
  const baseTruePeakDb = recipe ? (nonSkillScene ? recipe.inGameMix.truePeakDbfs : recipe.skillShowcaseMix.truePeakDbfs) : SFX_WORKFLOW.mix.truePeakDb;
  return { placements, ducks, primaryDucks, report: { workflow: recipe ? "project-recipe-distance-priority-duck-v5" : CURRENT_MIX_RULES_WORKFLOW, extendedTails, naturalTailClips,
    adjustedClips: placements.filter(p => p.gainDb !== original.get(p.id)?.gainDb || p.duration !== original.get(p.id)?.duration).length,
    peakConcurrency, duckWindows: ducks.length, targetLufs: round(baseTargetLufs+perspective.energyReserveDb), truePeakDb: baseTruePeakDb,
    footsteps:{measured:footstepEvidence.filter(p=>p.mixEvidence?.fallback===false).length,maxBoostLimited:footstepEvidence.filter(p=>p.mixEvidence?.maxBoostLimited).length,peakLimited:footstepEvidence.filter(p=>p.mixEvidence?.peakLimited).length,fallback:footstepEvidence.filter(p=>p.mixEvidence?.fallback).length}, perspective } };
}

function duckFloor(p: SoundPlacement) {
  if (p.scoreLevel?.assetId===p.assetId) return 1;
  return p.category === "music" ? SFX_WORKFLOW.mix.duck.music : p.category === "ambience" ? SFX_WORKFLOW.mix.duck.ambience : ["texture", "tail", "foley"].includes(p.role || p.category) ? SFX_WORKFLOW.mix.duck.detail : 1;
}
export function duckGainAt(p: SoundPlacement, absoluteTime: number, windows: DuckWindow[]) {
  if (p.locked) return 1;
  const floor = duckFloor(p);
  return windows.reduce((gain, w) => {
    if (absoluteTime <= w.start || absoluteTime >= w.end) return gain;
    const envelope = absoluteTime < w.full ? (absoluteTime-w.start)/Math.max(.001,w.full-w.start)
      : absoluteTime <= w.hold ? 1 : (w.end-absoluteTime)/Math.max(.001,w.end-w.hold);
    return Math.min(gain, 1 - (1-floor)*envelope);
  }, 1);
}
export function duckFilter(p: SoundPlacement, windows: DuckWindow[], foreground = false,floor=duckFloor(p)) {
  if (p.locked || foreground || floor === 1) return "";
  const overlapping = windows.filter(w => w.start < p.start+p.duration && w.end > p.start);
  const ramps = overlapping.map(w => {
    const [start,full,hold,end] = [w.start,w.full,w.hold,w.end].map(v => round(v-p.start));
    return `if(lt(t,${start}),1,if(lt(t,${full}),1-(1-${floor})*(t-(${start}))/${Math.max(.001,round(full-start))},if(lte(t,${hold}),${floor},if(lt(t,${end}),${floor}+(1-${floor})*(t-(${hold}))/${Math.max(.001,round(end-hold))},1))))`;
  });
  if (!ramps.length) return "";
  const expression = ramps.reduce((a,b) => `min(${a},${b})`);
  return `volume='${expression}':eval=frame`;
}
