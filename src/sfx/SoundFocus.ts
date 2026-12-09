import type { SoundEvent } from './models.js';
import { SFX_WORKFLOW } from './WorkflowPolicy.js';

export const SOUND_FOCUS_PROMPT = '先保证预警、持续蓄力、出手/释放、每次真实命中、主要落地和吼叫的点位及声音主线清楚，再考虑次要细节。碎石、碎屑、火花、轻微摩擦不必逐粒逐次单列；同一次破碎或散落合成一个克制的细节段，不能为了填满时间轴给每次接触叠碎石、金属纹理和尾音。主要撞击使用一个完整主体与自然衰减，不额外复制一层尾巴；必要材质细节需有独立可见意义，轻于主体并避让。碎石或材质本身成为近景特写/画面主体，或用户明确要求时可单独表现，并记录依据；importance=key本身不能作为细碎声抢前景的理由。连续攻击的每次真实接触、预警、蓄力、吼叫仍逐项保留，不得为减少细节而合并主动作。';

const DEBRIS = /debris|rubble|pebbles?|(?:rock|stone)[_\s-]*(?:chips?|fragments?|scatter)|碎石|碎屑|碎片|石屑|石子|飞溅/iu;
const MAIN_ACTION = /ground.?slam|fist.?slam|sword.?hit|weapon.?hit|target.?hit|hit.?reaction|explosion|blast|捶地|砸地|命中|重击|踩踏|爆炸/iu;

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
