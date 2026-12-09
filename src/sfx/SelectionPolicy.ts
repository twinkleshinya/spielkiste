import type { SoundEvent } from "./models.js";
import { SFX_WORKFLOW } from "./WorkflowPolicy.js";
import { isIncidentalDebris } from './SoundFocus.js';

/** Use model time on perceptually important or similarly ranked filename candidates. */
export function selectReviewEvents(events: SoundEvent[], scope: "selective" | "full") {
  const priority = (event: SoundEvent) => event.descriptionRequirementIds?.length ? 0
    : isIncidentalDebris(event) ? 3
    : event.category === 'music' || event.category === 'ambience' ? 2
    : event.importance === 'key' || event.category === 'impact' || /charge|cast|warning|telegraph|roar|蓄力|施法|预警|吼叫/.test(event.type) ? 0 : 1;
  const unlocked = events.filter(e => !e.locked).sort((a, b) => priority(a) - priority(b));
  if (scope === "full") return unlocked;
  const key = (event: SoundEvent) => event.importance === 'key' || Boolean(event.descriptionRequirementIds?.length) || ["music", "impact"].includes(event.category) || /^ui_|charge|cast|warning|telegraph|roar|预警|蓄力|施法/.test(event.type)
    || event.actor==='boss' && event.phase!=='contact' && /move|motion|foley|swing|抬臂|下压|挥动/i.test(`${event.type} ${event.query} ${event.description}`)
    || /grunt|growl|roar|vocal|bellow|howl|snarl|吼叫|低吼|叫声|咆哮/i.test(`${event.type} ${event.query} ${event.description}`)
    || (event.layers?.length ? event.layers.some(l=>!l.candidates.length) : !event.candidates.length);
  const ambiguous = unlocked.filter(event => {
    if (key(event)) return false;
    const layers = event.layers?.length ? event.layers : [{ candidates: event.candidates }];
    return layers.some(layer => {
      const [first, second] = layer.candidates;
      return first && second && Math.abs(first.score - second.score) <= Math.max(1, Math.abs(first.score) * .15);
    });
  }).sort((a,b) => a.confidence-b.confidence || a.start-b.start).slice(0,SFX_WORKFLOW.selection.ambiguousEvents);
  const reviewIds = new Set(ambiguous.map(e => e.id));
  return unlocked.filter(e => key(e) || reviewIds.has(e.id));
}
