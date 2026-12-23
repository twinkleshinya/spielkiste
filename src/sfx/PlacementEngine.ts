import { randomUUID } from "node:crypto";
import { AudioAsset, SoundEvent, SoundPlacement, round } from "./models.js";
import { isChargeSustain, isLoopAsset, isNonContactBodyMovement, isDecorativeNonContactMaterialAsset } from "./AssetIntent.js";
import { planSourceEdit } from "./ClipEdit.js";
import { eligibleAssets,type AssetExclusions } from "./AssetExclusions.js";
import { isOrdinaryFootstep, planFootstepGain, planDebrisGain } from "./MixPerspective.js";
import { isIncidentalDebris } from './SoundFocus.js';
import { SFX_WORKFLOW } from "./WorkflowPolicy.js";
import { isTargetReactionEvent, isUnverifiedSwingForTarget } from "./ContactOutcome.js";

/**
 * Construct executable shells for model-selected layers. In Astra mode these
 * values are deliberately neutral: the model must return the final absolute
 * time, source range, gain, fades, loop and duck plan. Legacy mode keeps the
 * historical local planner for backward-compatible projects.
 */
export function createPlacements(events: SoundEvent[], assets: AudioAsset[], videoDuration: number, exclusions: AssetExclusions & { modelAuthority?: "astra" | "model" | "legacy" } = {}): SoundPlacement[] {
  const ordered = events.filter(e => e.descriptionAllowed !== false).sort((a, b) => a.start - b.start);
  const assetById = new Map(eligibleAssets(assets, exclusions).map(a => [a.id, a]));
  const astra = exclusions.modelAuthority === "astra";
  const modelDriven = astra || exclusions.modelAuthority === "model";
  let musicAnchor = 0, previousMusic: { end: number; assetId: string } | undefined;
  return ordered.flatMap(event => (event.layers?.length ? event.layers : [{ id: "default", role: event.category === "impact" ? "impact" : event.category, query: event.query, offset: 0, candidates: event.candidates }]).flatMap(layer => {
    const pinned = modelDriven && 'astraMix' in layer ? layer.astraMix?.assetId : undefined;
    const choices = modelDriven ? (pinned ? layer.candidates.filter(c=>c.assetId===pinned) : layer.candidates.slice(0,1)) : layer.candidates;
    const asset = choices.flatMap(c => {
      const a = assetById.get(c.assetId);
      return a?.usable && (modelDriven || !isUnverifiedSwingForTarget(event, a, c.reason)) ? [a] : [];
    })[0];
    if (!asset?.usable && modelDriven && (pinned || layer.candidates.length)) throw new Error('所选素材已失效或被排除，请重新选材：'+event.description);
    if (!asset?.usable) return [];
    // Mechanical safety constraint: a measured pronounced pitch sweep cannot
    // become a tiny UI click. Semantic model choices remain authoritative for
    // all other assets and event types.
    const uiEvent = event.actor === "ui" || /^ui[_-]/i.test(event.type) || /界面|按钮|提示音/.test(event.description);
    if (!modelDriven && uiEvent && asset.pitchSweep) return [];
    const sync = (isTargetReactionEvent(event) && event.contactTime !== undefined ? event.contactTime : event.start) + layer.offset;
    const kind = event.direction?.kind;

    if (modelDriven) {
      const start = round(Math.max(0, Math.min(videoDuration - .001, sync)));
      // Keep the neutral shell valid before the model supplies its source edit.
      // A long visual event can be paired with a short candidate; the shell must
      // never violate the persisted asset boundary while waiting for Astra.
      const duration = round(Math.max(.01, Math.min(videoDuration - start, event.end - event.start, asset.duration ?? Infinity)));
      if (duration <= 0) return [];
      const music = event.category === "music";
      const role = ["ambience", "music", "foley", "impact", "whoosh", "texture", "tail"].includes(layer.role)
        ? layer.role as SoundPlacement["role"] : undefined;
      return [{
        id: randomUUID(), eventId: event.id, layerId: layer.id, role,
        locked: Boolean(event.locked), assetId: asset.id, start, duration,
        sourceOffset: 0, gainDb: 0, fadeIn: Math.min(.005, duration / 3),
        fadeOut: Math.min(.08, duration / 3), category: event.category,
        enabled: true, ...(music ? {} : {})
      }];
    }

    // Legacy local planning path.
    const preRoll = kind && ['strike', 'receive', 'land', 'warning', 'swing', 'rush', 'prepare', 'recover'].includes(kind)
      ? Math.min(kind === 'swing' || kind === 'rush' ? .38 : kind === 'prepare' || kind === 'recover' ? .22 : .12, Math.max(0, (asset.acoustics?.attackTime ?? 0) - (asset.onset ?? 0))) : 0;
    const start = round(Math.max(0, sync - preRoll));
    const music = event.category === "music";
    const sustained = music || event.category === "ambience" || isChargeSustain(event) && isLoopAsset(asset);
    let sourceOffset = Math.min(asset.onset ?? 0, Math.max(0, (asset.duration ?? 1) - .01));
    if (music) {
      if (!previousMusic || previousMusic.assetId !== asset.id || Math.abs(previousMusic.end - event.start) > .3) musicAnchor = event.start;
      sourceOffset = (event.start - musicAnchor + sourceOffset) % (asset.duration ?? 1e9);
      previousMusic = { end: event.end, assetId: asset.id };
    }
    const hasNextCue = music && ordered.some(e => e.category === "music" && Math.abs(e.start - event.end) < .05);
    if (kind && ['strike', 'receive', 'land', 'warning', 'swing', 'rush', 'prepare', 'recover'].includes(kind) && asset.acoustics?.attackTime !== undefined) {
      const anchor = asset.acoustics.attackTime;
      if (anchor >= sourceOffset && anchor < (asset.duration ?? Infinity)) sourceOffset = round(Math.max(sourceOffset, anchor - (sync - start)));
    }
    const edit = planSourceEdit(event, layer.role, kind ? { ...asset, onset: sourceOffset } : asset, videoDuration, start);
    const intended = event.end - start + (hasNextCue ? .18 : 0);
    const duration = music ? Math.floor(Math.min(intended, videoDuration - start) * 1000) / 1000 : edit.duration;
    if (duration <= 0) return [];
    const debris = isIncidentalDebris(event);
    const role = debris ? 'texture' as const : ["ambience", "music", "foley", "impact", "whoosh", "texture", "tail"].includes(layer.role) ? layer.role as never : undefined;
    const footstep = isOrdinaryFootstep(event, asset), foot = SFX_WORKFLOW.mix.footsteps;
    const target = footstep ? foot.targetRmsDb : music ? -30 + (event.intensity ?? .5) * 7 : event.category === "ambience" ? -33 : layer.role === "texture" || layer.role === "tail" ? -27 : event.category === "impact" ? -19 : /charge/.test(event.type) ? -24 : -23;
    const restrainedMovement = isNonContactBodyMovement(event);
    const decorativeMaterial = isDecorativeNonContactMaterialAsset(event, asset);
    const materialDetailPenalty = decorativeMaterial ? -6 : 0;
    const footstepPlan = footstep ? planFootstepGain(asset) : undefined;
    const gainDb = debris ? planDebrisGain(asset) : footstepPlan?.gainDb ?? (asset.rmsDb !== undefined ? round(Math.max(-35, Math.min(9, target - asset.rmsDb + materialDetailPenalty, -3 - (asset.peakDb ?? 0)))) : restrainedMovement ? -24 + materialDetailPenalty : music ? -17 + (event.intensity ?? .5) * 6 : layer.role === "ambience" ? -18 : -6);
    return [{ id: randomUUID(), eventId: event.id, layerId: layer.id, role, locked: Boolean(event.locked), assetId: asset.id, start: round(start), duration, sourceOffset: round(sourceOffset), gainDb, ...(footstepPlan ? { mixEvidence: footstepPlan.evidence } : {}), fadeIn: Math.min(music ? (start === musicAnchor ? .65 : .18) : event.category === "ambience" ? .3 : edit.fadeIn, duration / 3), fadeOut: Math.min(music ? hasNextCue ? .18 : event.musicStage === "exit" ? duration * .7 : .8 : event.category === "ambience" ? .5 : edit.fadeOut, duration / 3), category: event.category, enabled: true, ...(sustained && asset.duration !== undefined && sourceOffset + duration > asset.duration ? { loop: true } : {}) }];
  }));
}