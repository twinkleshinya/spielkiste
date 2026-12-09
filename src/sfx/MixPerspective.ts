import type { AudioAsset, SoundEvent, SoundPlacement, SfxRun } from "./models.js";
import { round } from "./models.js";
import { isCharacterVocal } from "./ClipEdit.js";
import { isBreathingEvent, isDecorativeNonContactMaterialAsset } from "./AssetIntent.js";
import { SFX_WORKFLOW } from "./WorkflowPolicy.js";
import { isIncidentalDebris } from './SoundFocus.js';

type Importance = "key" | "support" | "detail";
/** Classify the visible action first; an asset filename alone cannot turn a landing into a routine step. */
export function isOrdinaryFootstep(event: SoundEvent | undefined, asset?: Pick<AudioAsset,"fileName">) {
  if (!event || ["music","ambience"].includes(event.category) || /^(?:ui|hud)$/i.test(event.actor || "")) return false;
  const action=[event.type,event.description].join(" ");
  if (/land(?:ing)?|stomp|ground.?slam|foot.?slam|落地|着地|踩踏|跺脚|命中|重击|捶地/i.test(event.type)
    || /跳.*落地|落地冲击|踩踏攻击|跺地|捶地|命中|重击/i.test(event.description)) return false;
  return /foot.?step|footfall|(?:^|[_\s])step(?:[_\s]|$)|脚步|行走|走路|普通迈步/i.test(action)
    || /foot.?step|footfall|脚步/i.test([event.query,asset?.fileName].join(" "));
}
export function planFootstepGain(asset: Pick<AudioAsset,"rmsDb"|"peakDb">) {
  const policy=SFX_WORKFLOW.mix.footsteps;
  if(asset.rmsDb===undefined) return { gainDb: policy.fallbackGainDb, evidence: {
    targetRmsDb: policy.targetRmsDb, appliedGainDb: policy.fallbackGainDb,
    maxBoostLimited:false, peakLimited:false, fallback:true
  } };
  const rawGain=policy.targetRmsDb-asset.rmsDb;
  const boostLimited=rawGain>policy.maxBoostDb;
  const cappedBoost=Math.min(rawGain,policy.maxBoostDb);
  const peakGain=asset.peakDb===undefined?Infinity:policy.peakCeilingDb-asset.peakDb;
  const peakLimited=cappedBoost>peakGain;
  const gainDb=round(Math.max(-60,Math.min(6,cappedBoost,peakGain)));
  return { gainDb, evidence: {
    sourceRmsDb:asset.rmsDb, sourcePeakDb:asset.peakDb, targetRmsDb:policy.targetRmsDb,
    appliedGainDb:gainDb, appliedRmsDb:round(asset.rmsDb+gainDb),
    appliedPeakDb:asset.peakDb===undefined?undefined:round(asset.peakDb+gainDb),
    maxBoostLimited:boostLimited, peakLimited, fallback:false
  } };
}
export function isScreenOrBed(event: SoundEvent | undefined, p: Pick<SoundPlacement,"category">) {
  return ["music","ambience"].includes(p.category) || /^(?:ui|hud)$/i.test(event?.actor || "") || /^(?:ui|hud)_/i.test(event?.type || "");
}
export function planDebrisGain(asset: Pick<AudioAsset, 'rmsDb' | 'peakDb'>) {
  const policy = SFX_WORKFLOW.mix.debris;
  if (asset.rmsDb === undefined) return policy.fallbackGainDb;
  return round(Math.max(-60, Math.min(policy.maxBoostDb, policy.targetRmsDb - asset.rmsDb,
    asset.peakDb === undefined ? Infinity : policy.peakCeilingDb - asset.peakDb)));
}
export function trustedDistance(distance: SoundEvent["distance"]) {
  return distance && distance.range !== "unknown" && distance.confidence >= SFX_WORKFLOW.mix.perspective.minConfidence && distance.evidence.trim() ? distance : undefined;
}
export function mixImportance(event: SoundEvent | undefined, p: SoundPlacement, asset?: Pick<AudioAsset,"fileName">): Importance {
  if (p.role === "texture" || p.role === "tail") return "detail";
  if (isIncidentalDebris(event)) return 'detail';
  if (event && isDecorativeNonContactMaterialAsset(event, asset || { fileName: "" })) return "detail";
  if (event && event.importance !== "key" && isBreathingEvent(event, asset)) return "detail";
  // A mislabeled minor layer must not bury an actual vocal warning or held charge.
  if (isCharacterVocal(event,p,asset) || /warning|telegraph|charge|charging|预警|蓄力|充能/i.test(event?.type || "")) return "key";
  // Ordinary movement is supporting texture even when the vision model marks
  // the event as key.  This keeps footsteps from competing with a visible
  // attack, vocal cue, warning, or contact.  A true landing/impact remains
  // eligible for a separate key event and is not covered by this rule.
  if (isOrdinaryFootstep(event,asset)) return "detail";
  if (event?.importance) return event.importance;
  if (/debris|rubble|pebble|dust|recover_stance|weapon_handling|碎屑/i.test(event?.type || "")) return "detail";
  return "support";
}
export function planPerspective(event: SoundEvent, p: SoundPlacement, asset?: Pick<AudioAsset,"fileName">): NonNullable<SoundPlacement["perspective"]> {
  const importance=mixImportance(event,p,asset),distance=trustedDistance(event.distance);
  const basis=isScreenOrBed(event,p)?"exempt":distance?"visual":"unknown";
  const range=basis==="visual"?distance!.range:"unknown";
  const config=SFX_WORKFLOW.mix.perspective;
  return {version:1,range,importance,basis,distanceGainDb:basis==="visual"&&range!=="unknown"?round(config.distanceDb[range]*config.importanceScale[importance]):0};
}

/** Reserve the energy lost to distance; a master gain must not bring an all-far scene back to near loudness. */
export function perspectiveSummary(run: Pick<SfxRun,"duration"|"events"|"assets"|"placements"|"musicEnabled">) {
  const events=new Map(run.events.map(e=>[e.id,e])),assets=new Map(run.assets.map(a=>[a.id,a]));
  let actualEnergy=0,referenceEnergy=0,knownClips=0,attenuatedClips=0,unknownClips=0,exemptClips=0,lockedClips=0;
  for(const p of run.placements.filter(p=>p.enabled&&!events.get(p.eventId)?.muted&&(p.category!=="music"||run.musicEnabled!==false))) {
    const event=events.get(p.eventId),spatial=p.perspective;
    if(p.locked||event?.locked)lockedClips++;
    const exempt=isScreenOrBed(event,p);
    if(exempt)exemptClips++;
    else if(spatial?.basis==="visual"){knownClips++;if(spatial.distanceGainDb<0)attenuatedClips++;}
    else unknownClips++;
    const reduction=!exempt&&spatial?.basis==="visual"?spatial.distanceGainDb:0;
    const energy=Math.max(0,Math.min(p.duration,run.duration-p.start))*10**(((assets.get(p.assetId)?.rmsDb??-24)+p.gainDb)/10);
    actualEnergy+=energy;referenceEnergy+=energy*10**(-reduction/10);
  }
  const energyReserveDb=actualEnergy>0&&referenceEnergy>0?round(Math.min(0,10*Math.log10(actualEnergy/referenceEnergy))):0;
  return {workflow:"visual-distance-priority-v1" as const,knownClips,attenuatedClips,unknownClips,exemptClips,lockedClips,energyReserveDb,baseTargetLufs:SFX_WORKFLOW.mix.targetLufs};
}
