import type { SoundEvent } from './models.js';
import { SFX_WORKFLOW } from './WorkflowPolicy.js';

export const SOUND_FOCUS_PROMPT = '先保证预警、持续蓄力、出手/释放、每次真实命中、主要落地和吼叫的点位及声音主线清楚，再考虑次要细节。碎石、碎屑、火花、轻微摩擦不必逐粒逐次单列；同一次破碎或散落合成一个克制的细节段，不能为了填满时间轴给每次接触叠碎石、金属纹理和尾音。主要撞击使用一个完整主体与自然衰减，不额外复制一层尾巴；必要材质细节需有独立可见意义，轻于主体并避让。碎石或材质本身成为近景特写/画面主体，或用户明确要求时可单独表现，并记录依据；importance=key本身不能作为细碎声抢前景的理由。连续攻击的每次真实接触、预警、蓄力、吼叫仍逐项保留，不得为减少细节而合并主动作。';

const DEBRIS = /debris|rubble|pebbles?|(?:rock|stone)[_\s-]*(?:chips?|fragments?|scatter)|碎石|碎屑|碎片|石屑|石子|飞溅/iu;
const MAIN_ACTION = /ground.?slam|fist.?slam|sword.?hit|weapon.?hit|target.?hit|hit.?reaction|explosion|blast|捶地|砸地|命中|重击|踩踏|爆炸/iu;



const DIRECTOR_HARD_KEY = /charge|charging|warning|telegraph|release|cast|ui_warning|hit|impact|slam|smash|roar|growl|grunt|vocal|咆哮|吼叫|蓄力|预警|释放|施法|命中|受击|捶胸|捶地|砸地|落地/iu;
const DIRECTOR_DETAIL = /footstep|step|walk|run|debris|rubble|pebble|cloth|breath|idle|recover|aftermath|texture|tail|碎石|碎屑|脚步|走路|奔跑|布料|呼吸|待机|收势|恢复|余波|细节/iu;

/** Hard keys are events that must occupy a distinct foreground slot. Generic
 * swings and recovery motions remain visible events, yet they do not block the
 * director from merging nearby support detail. */
function isTargetReactionLike(event: SoundEvent) {
  return Boolean(event.targetActor && event.sourceAttackEventId) || /hit.?reaction|受击|target.?hit/iu.test(`${event.type} ${event.description}`);
}
function isDirectorKey(event: SoundEvent) {
  if (event.source === 'manual' || event.locked || event.descriptionRequirementIds?.length) return true;
  if (event.category === 'music' || event.category === 'ambience') return true;
  if (isTargetReactionLike(event) || (event.contactOutcome === 'hit' && event.contactTime !== undefined)) return true;
  const text = [event.type, event.phase, event.description, event.query].join(' ');
  if (DIRECTOR_HARD_KEY.test(text)) return true;
  if (event.phase === 'contact' && event.category === 'impact') return true;
  // A visible swing or recovery can still be retained as support. It does not
  // automatically become an independent foreground sound.
  return false;
}
function sameDirectorCluster(a: SoundEvent, b: SoundEvent) {
  if (a.actor !== b.actor || isDirectorKey(a) || isDirectorKey(b)) return false;
  const compatibleCategory = a.category === b.category
    || [a.category, b.category].every(category => ['foley', 'whoosh', 'other'].includes(category));
  if (!compatibleCategory) return false;
  const gap = Math.max(0, b.start - a.end);
  return gap <= SFX_WORKFLOW.director.mergeWindowSeconds
    && (DIRECTOR_DETAIL.test([a.type, a.description, a.query].join(' ')) || DIRECTOR_DETAIL.test([b.type, b.description, b.query].join(' ')));
}
/**
 * D版导演取舍。识别仍负责覆盖画面，贴片规划前把同一连续动作中的低价值
 * 细节合并成声音弧线，并给关键动作留出清晰的前景。描述必需项、锁定项、
 * 真实命中和发声动作永远不会被这个步骤删掉。
 */
export function applyDirectorFocus(events: SoundEvent[]) {
  const sorted = [...events].sort((a, b) => a.start - b.start);
  const kept: SoundEvent[] = [];
  let merged = 0;
  let pruned = 0;
  for (const event of sorted) {
    if (isDirectorKey(event)) { kept.push(event); continue; }
    // A visible motion may be marked key by the model while still being a
    // support layer in the final sound design. Demote it before clustering so
    // every swing and recovery does not become a separate foreground cue.
    if (event.importance === 'key' && event.source !== 'manual' && !event.locked && !event.descriptionRequirementIds?.length) {
      event.importance = 'support';
    }
    const previous = kept.at(-1);
    if (previous && sameDirectorCluster(previous, event)) {
      previous.end = Math.max(previous.end, event.end);
      previous.confidence = Math.max(previous.confidence, event.confidence);
      previous.evidence = [previous.evidence, event.evidence].filter(Boolean).join('；').slice(0, 2000) || previous.evidence;
      merged++;
      continue;
    }
    // D版只保留有独立听觉意义的支持动作。普通脚步、碎屑和重复收势
    // 继续作为低权重候选参与混音，但不把同一段拆成许多贴片点。
    if (event.importance === 'detail' && DIRECTOR_DETAIL.test([event.type, event.description, event.query].join(' '))) {
      const recentSameActor = kept.filter(item => item.actor === event.actor && event.start - item.start < 1.2 && !isDirectorKey(item));
      const maxDetails = SFX_WORKFLOW.director.maxDetailEventsPerActor;
      if (recentSameActor.length >= maxDetails) { pruned++; continue; }
    }
    kept.push(event);
  }
  return { events: kept.sort((a, b) => a.start - b.start), merged, pruned };
}

export function isIncidentalDebris(event: SoundEvent | undefined) {
  if (!event || event.source === 'manual' || event.locked || event.descriptionRequirementIds?.length
    || ['music', 'ambience'].includes(event.category) || /^(?:ui|hud)$/i.test(event.actor || '')) return false;
  const visual = `${event.description} ${event.evidence || ''}`;
  if (/特写|画面主体|镜头主体|主要表现|close[ -]?up|main subject|focal point/iu.test(visual)) return false;
  // A ground slam mentioning stones remains the main ground slam.
  if (MAIN_ACTION.test(event.type)) return false;
  return DEBRIS.test(event.type)
    || DEBRIS.test(visual) && !MAIN_ACTION.test(event.description) && !/attack|swing|slash|charge|roar|warning|telegraph|攻击|挥刀|蓄力|吼叫|预警/iu.test(event.type);
}

/** Consolidate one scattering episode, never independent hits or explicit user requirements. */
export function consolidateIncidentalDebris(events: SoundEvent[]) {
  const retained: SoundEvent[] = [];
  const lastByActor = new Map<string, SoundEvent>();
  let consolidated = 0;
  for (const event of [...events].sort((a, b) => a.start - b.start)) {
    if (!isIncidentalDebris(event)) { retained.push(event); continue; }
    const actor = event.actor || 'environment';
    const previous = lastByActor.get(actor);
    const independentAction = previous && events.some(other => !isIncidentalDebris(other)
      && !['music', 'ambience'].includes(other.category) && other.start > previous.start && other.start <= event.start
      && (MAIN_ACTION.test(other.type) || other.importance === 'key' && !DEBRIS.test(other.type)));
    if (previous && event.start - previous.end <= SFX_WORKFLOW.mix.density.incidentalDebrisGapSeconds && !independentAction) {
      previous.end = Math.max(previous.end, event.end);
      consolidated++;
    } else {
      const detail = { ...event, importance: 'detail' as const };
      retained.push(detail);
      lastByActor.set(actor, detail);
    }
  }
  return { events: retained, consolidated };
}
