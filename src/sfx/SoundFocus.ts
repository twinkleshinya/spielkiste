import type { SoundEvent } from './models.js';
import { SFX_WORKFLOW } from './WorkflowPolicy.js';

export const SOUND_FOCUS_PROMPT = '先保证预警、持续蓄力、出手/释放、每次真实命中、主要落地和吼叫的点位及声音主线清楚，再考虑次要细节。可见接触和物理碎裂必须绑定画面证据，优先一个扎实的材质主体和自然衰减；在接触前后保留短暂抽静，让重音和低频核心清楚，不用碎片化层填满空隙。碎石、碎屑、火花、轻微摩擦不必逐粒逐次单列；同一次破碎或散落合成一个克制的细节段，不能为了填满时间轴给每次接触叠碎石、金属纹理和尾音。主要撞击使用一个完整主体与自然衰减，不额外复制一层尾巴；必要材质细节需有独立可见意义，轻于主体并避让。碎石或材质本身成为近景特写/画面主体，或用户明确要求时可单独表现，并记录依据；importance=key本身不能作为细碎声抢前景的理由。连续攻击的每次真实接触、预警、蓄力、吼叫仍逐项保留，不得为减少细节而合并主动作。';

const DEBRIS = /debris|rubble|pebbles?|(?:rock|stone)[_\s-]*(?:chips?|fragments?|scatter)|碎石|碎屑|碎片|石屑|石子|飞溅/iu;
const MAIN_ACTION = /ground.?slam|fist.?slam|sword.?hit|weapon.?hit|target.?hit|hit.?reaction|explosion|blast|捶地|砸地|命中|重击|踩踏|爆炸/iu;

const SUBJECT = /特写|画面主体|镜头主体|唯一动作|主要表现|最明显|close[ -]?up|main subject|focal point/iu;
const CONTINUOUS = /持续|连续|继续|拖擦|拖行|滚擦|滑行|drag|scrap|slid|sustain/iu;
const RESTART = /再次|第二次|重新|又一次|反向|反手|另一次|second|again|reverse/iu;
const ACTION = /attack|strike|swing|slash|rush|charge|warning|telegraph|release|cast|slam|smash|roar|growl|grunt|vocal|咆哮|吼叫|蓄力|预警|释放|施法|攻击|挥击|命中|受击|捶胸|捶地|砸地/iu;

function editableMotion(e: SoundEvent) {
  if (e.source !== 'vision' || e.locked || e.muted || e.descriptionRequirementIds?.length || e.sourceAttackEventId
    || e.contactOutcome || e.phase === 'contact' || !['foley','other'].includes(e.category)
    || /^(?:ui|hud)$/i.test(e.actor || '') || isIncidentalDebris(e) || e.layers?.length || e.candidates.length) return false;
  return e.direction ? ['foley','recover','other','prepare'].includes(e.direction.kind) : !ACTION.test(e.type + ' ' + e.description);
}

// Distinguish changes of state (unlock, extend, tension, release) from the
// repeated description of a single motion. Never cluster on proximity alone.
function motionFamily(e: SoundEvent) {
  if (!editableMotion(e) || !e.actor) return;
  const text = [e.type, e.description, e.query].join(' ');
  const material = /链|chain/i.test(text) ? 'chain' : /甲|armou?r|plate/i.test(text) ? 'armor'
    : /衣|布|cloth/i.test(text) ? 'cloth' : /刀|剑|blade|sword/i.test(text) ? 'blade' : /盾|shield/i.test(text) ? 'shield' : '';
  const motion = /拖擦|滚擦|摩擦|拖行|滑行|scrap|drag|slid/i.test(text) ? 'scrape'
    : /收势|复位|恢复姿态|recover|settle/i.test(text) ? 'recover'
    : /轻响|轻晃|随动|细响|rustle|rattle/i.test(text) ? 'rustle' : '';
  if (!motion || !material || /解扣|展开|收紧|绷紧|上锁|放链|收链|unlock|unfurl|tighten|retract/i.test(text)) return;
  return [e.actor, e.direction?.kind || e.type, e.phase, material, motion].join('|');
}

/** Only new automatic scores pass here, before selecting assets. Keep the
 * original timestamps and IDs separately so a merge is inspectable. */
export function applyDirectorFocus(events: SoundEvent[]) {
  const kept: SoundEvent[] = [];
  const recent = new Map<string, SoundEvent>();
  const combined: {into:string; from:string}[] = [];
  const omitted: string[] = [];
  for (const original of [...events].sort((a,b) => a.start - b.start)) {
    const event = {...original};
    if (event.direction?.focus === 'omit' && editableMotion(event)
        && !ACTION.test(event.description) && !SUBJECT.test(event.description + ' ' + (event.evidence || ''))) {
      omitted.push(event.id);
      continue;
    }
    const family = motionFamily(event);
    const text = [event.description, event.evidence].join(' ');
    const previous = family ? recent.get(family) : undefined;
    // A separate hit cannot bridge two scrapes. A landing inside a sustained
    // drag is a distinct cue, and need not restart the drag underneath it.
    if (event.actor && (['strike','receive','swing','rush'].includes(event.direction?.kind || '') || event.contactOutcome === 'hit')) {
      for (const [k, item] of recent) if (item.actor === event.actor) recent.delete(k);
    }
    if (previous && !RESTART.test(text) && previous.distance?.range === event.distance?.range &&
        (event.start < previous.end || event.direction?.focus !== 'lead' && previous.direction?.focus !== 'lead') &&
        event.start - previous.end <= SFX_WORKFLOW.director.mergeWindowSeconds &&
        (event.query === previous.query || CONTINUOUS.test(text) && CONTINUOUS.test(previous.description + ' ' + previous.evidence))) {
      previous.end = Math.max(previous.end,event.end);
      previous.confidence = Math.max(previous.confidence,event.confidence);
      previous.evidence = [previous.evidence,event.evidence].filter(Boolean).join('；').slice(0,2000) || undefined;
      if (event.importance === 'key' && (event.direction?.focus === 'lead' || SUBJECT.test(text))) {
        previous.importance = 'key';
        previous.direction = event.direction || previous.direction;
      }
      combined.push({into:previous.id,from:event.id});
      continue;
    }
    if (editableMotion(event) && event.importance === 'key' && event.direction?.focus !== 'lead' && !SUBJECT.test(text)
        && /轻响|细响|轻微|余波|随动|边缘|点缀|恢复姿态|rustle|rattle/iu.test(event.description)) event.importance = 'support';
    if (family) recent.set(family,event);
    kept.push(event);
  }
  return {events:kept,merged:combined.length,combined,omitted};
}

export function isIncidentalDebris(event: SoundEvent | undefined) {
  if (!event || event.source === 'manual' || event.locked || event.descriptionRequirementIds?.length
    || ['music', 'ambience'].includes(event.category) || /^(?:ui|hud)$/i.test(event.actor || '')) return false;
  const visual = `${event.description} ${event.evidence || ''}`;
  if (SUBJECT.test(visual)) return false;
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
