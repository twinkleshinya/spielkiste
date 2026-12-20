import { randomUUID } from "node:crypto";
import { round, type AudioAsset, type SoundEvent } from "./models.js";

const environmentTarget = /^(?:environment|ground|floor|wall|terrain|地面|墙面|环境)$/i;

export const CONTACT_ANALYSIS_PROMPT = `攻击动作和命中结果分别判断。每个完成的攻击动作都输出contactOutcome=hit/miss/uncertain；preparation/motion保留攻击者挥动或释放声，不能因未命中就删除真实动作。看到武器、身体或技能与目标接触，或目标同步受击动画、伤害闪光、血条变化等可靠反馈可确认命中；不要把挥动光效当命中。命中时记录targetActor、contactTime（首次实际接触的绝对时间）、contactEvidence，并单列type=target_hit_react、actor=受击目标、category=impact、phase=contact的受击冲击；若提供sourceAttackEventId，使用同次返回攻击事件的id。受击声不等于必有痛呼，仅画面有明确发声表现时另列痛呼。挥空用miss，不配角色受击；遮挡/窗口结束前无法判断用uncertain，保留复核。地面、墙面、落地接触不等于角色受击，不填角色命中结果。接触源与目标距离分别判断，可输出targetDistance；受击取实际落点，不沿用投射物起点距离。contact字段只用于有关事件，其他事件省略，不填示例占位值。用户明确只要某种声音时仍遵守范围，受击不越过排他要求。`;

export function isTargetReactionEvent(event: Pick<SoundEvent, "type" | "sourceAttackEventId"> & Partial<Pick<SoundEvent, "category" | "phase" | "description" | "query">>): boolean {
  // Older projects called a post-hit roar hit_react; preserve that vocal as a separate phrase.
  if (event.category !== "impact" && event.phase !== "contact" && /roar|growl|grunt|vocal|scream|吼叫|咆哮|痛呼/i.test(`${event.query || ""} ${event.description || ""}`)) return false;
  return Boolean(event.sourceAttackEventId) || /(?:hit[_ -]?react|target[_ -]?hit|body[_ -]?hit|hurt|damage[_ -]?react|受击|受伤|被击)/i.test(event.type);
}

export function hitTime(event: SoundEvent): number | undefined {
  return event.contactTime ?? (event.phase === "contact" ? event.start : undefined);
}

export function isAttackEvent(event: SoundEvent): boolean {
  return !isTargetReactionEvent(event) && !["music", "ambience"].includes(event.category)
    && /(?:attack|sword_hit|swing|slash|projectile|shot|strike|bite|攻击|挥砍|挥刀|啃咬)/i.test(event.type);
}

/** An attack name or damage-coloured flash alone is not a confirmed target hit. */
export function isConfirmedHit(event: SoundEvent): boolean {
  return !isTargetReactionEvent(event) && event.contactOutcome === "hit" && Boolean(event.actor?.trim())
    && Boolean(event.targetActor?.trim()) && !environmentTarget.test(event.targetActor!)
    && event.targetActor !== event.actor && Boolean((event.contactEvidence || event.evidence)?.trim())
    // `phase=contact` can provide a useful fallback for legacy placement and
    // reporting, but it is not proof of the first visible contact frame. A
    // confirmed hit must carry the explicit contact time returned by visual
    // review; otherwise normalization keeps it uncertain and review-required.
    && Number.isFinite(event.contactTime);
}

export function isUncertainContact(event: SoundEvent): boolean {
  return !isTargetReactionEvent(event) && (event.contactOutcome === "uncertain" || event.contactOutcome === "hit" && !isConfirmedHit(event)
    || event.contactOutcome === undefined && isAttackEvent(event) && !["preparation", "sustain"].includes(event.phase || ""));
}

/** Keep obvious swing-only files for audition; an actual audio decision can override the name. */
export function isUnverifiedSwingForTarget(event: SoundEvent, asset: AudioAsset, reason: string): boolean {
  if (!isTargetReactionEvent(event) || /(?:Gemini|gpt-6\.3-astra).*音频片段[＋+]画面判断/i.test(reason)) return false;
  const name = asset.fileName.replace(/([a-z])([A-Z])/g, "$1_$2");
  return /(?:whoosh|swish|swing|挥舞|破空)/i.test(name) && !/(?:impact|hit|hurt|damage|pain|thud|接触|受击|命中|撞击)/i.test(name);
}

export function createTargetReactionEvent(attack: SoundEvent, duration: number): SoundEvent | undefined {
  if (!isConfirmedHit(attack)) return undefined;
  const start = round(hitTime(attack)!);
  if (start < 0 || start >= duration || start < attack.start - .001 || start > attack.end + .001) return undefined;
  const end = round(Math.min(duration, start + .3));
  if (end <= start) return undefined;
  const target = attack.targetActor!;
  const evidence = attack.contactEvidence || attack.evidence!;
  return {
    id: randomUUID(), start, end, type: `${target}_hit_react`, actor: target, phase: "contact", category: "impact",
    description: `${target}受到攻击：目标受击冲击（不默认附加痛呼）`, query: `${target} body hit impact`,
    ...(attack.direction?{direction:{kind:'receive' as const,db:Math.min(-6,attack.direction.db-4)},query:/shield|blunt|盾|钝/i.test(attack.query)?'flesh blunt hit':'flesh body hit'}:{}),
    confidence: attack.confidence, source: attack.source, candidates: [], requiresHumanReview: true,
    evidence, timingPrecision: attack.timingPrecision, contactEvidence: evidence, contactTime: start,
    sourceAttackEventId: attack.id,
    distance: attack.targetDistance || (attack.phase === "contact" ? attack.distance : undefined)
      || { range: "unknown", confidence: 0, evidence: "缺少目标受击位置的独立距离依据" },
    importance: attack.importance === "detail" ? "support" : attack.importance
  };
}

/** Called on fresh analysis after contact refinement, never on saved user edits. */
export function normalizeContactEvents(events: SoundEvent[], duration: number, options: { synthesize?: boolean; authoritative?: boolean } = {}): SoundEvent[] {
  const result = structuredClone(events);
  // Astra owns event existence, contact semantics, reaction links, and ordering.
  // The local layer only validates and executes the returned plan.
  if (options.authoritative) return result;
  for (const event of result.filter(event => !isTargetReactionEvent(event))) {
    if (event.contactOutcome === "hit") {
      const time = hitTime(event);
      if (!isConfirmedHit(event) || time! < event.start - .001 || time! > event.end + .001 || time! < 0 || time! >= duration) {
        event.contactOutcome = "uncertain";
        event.requiresHumanReview = true;
      } else event.contactTime = round(time!);
    }
    if (event.contactOutcome === "uncertain" || event.contactOutcome === "miss") {
      event.requiresHumanReview = true;
      // Keep the visible motion while removing its unsupported contact interpretation.
      if (event.phase === "contact" && event.category === "impact") {
        event.type = event.type.replace(/_hit$/, "_swing");
        event.phase = "motion"; event.category = "whoosh";
        event.query = `${event.actor || ""} attack swing whoosh`;
        event.layers = undefined; event.candidates = [];
      }
    }
  }
  const claimed = new Set<string>();
  for (const attack of result.filter(isConfirmedHit)) {
    const start = hitTime(attack)!;
    const reaction = result.filter(event => !claimed.has(event.id) && isTargetReactionEvent(event)
      && event.actor === attack.targetActor && (event.sourceAttackEventId === attack.id
        || !event.sourceAttackEventId && Math.abs((event.contactTime ?? event.start) - start) <= .2))
      .sort((a, b) => Number(Boolean(b.sourceAttackEventId)) - Number(Boolean(a.sourceAttackEventId)) || Math.abs(a.start - start) - Math.abs(b.start - start))[0];
    if (reaction) {
      claimed.add(reaction.id);
      const oldDuration = reaction.end - reaction.start;
      reaction.sourceAttackEventId = attack.id;
      reaction.start = reaction.contactTime = round(start);
      reaction.end = round(Math.min(duration, start + oldDuration));
      reaction.contactOutcome = undefined;
      reaction.contactEvidence ||= attack.contactEvidence || attack.evidence;
      reaction.requiresHumanReview = true;
    } else if (options.synthesize !== false && attack.descriptionAllowed !== false) {
      const added = createTargetReactionEvent(attack, duration);
      if (added) { claimed.add(added.id); result.push(added); }
    }
  }
  const byId = new Map(result.map(event => [event.id, event]));
  return result.filter(event => {
    if (!event.sourceAttackEventId) {
      if (!isTargetReactionEvent(event)) return true;
      // A coarse model pass may omit the link. Do not retain its receiving
      // sound if the nearest matching attack was disproved by contact review.
      const nearest = result.filter(candidate => !isTargetReactionEvent(candidate)
        && candidate.targetActor === event.actor && hitTime(candidate) !== undefined
        && Math.abs(hitTime(candidate)! - (event.contactTime ?? event.start)) <= .2)
        .sort((a,b) => Math.abs(hitTime(a)! - event.start) - Math.abs(hitTime(b)! - event.start))[0];
      return !nearest || !["miss", "uncertain"].includes(nearest.contactOutcome || "");
    }
    const parent = byId.get(event.sourceAttackEventId);
    return !parent || isConfirmedHit(parent);
  }).sort((a, b) => a.start - b.start);
}
