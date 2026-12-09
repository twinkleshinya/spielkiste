import { randomUUID } from "node:crypto";
import { SoundEvent, SoundLayer } from "./models.js";
import { isTargetReactionEvent } from "./ContactOutcome.js";

export class LayerPlanner {
  planLayers(event: SoundEvent): SoundLayer[] {
    if (event.layers?.length) return event.layers;
    const query = event.query || event.description;
    if (isTargetReactionEvent(event)) return [{ id: randomUUID(), role: "impact", query, offset: 0, candidates: [] }];
    const modestContact = /land|foot|(?:^|_)step(?:_|$)|chest.?pound|chest.?beat/.test(event.type) || event.intensity !== undefined && event.intensity < .5;
    if (event.category === "impact" && modestContact) return [{ id: randomUUID(), role: "impact", query, offset: 0, candidates: [] }];
    if (event.category === "music") return [{ id: randomUUID(), role: "music", query: `music ${query}`, offset: 0, candidates: [] }];
    if (event.category === "impact") {
      const main: SoundLayer = { id: randomUUID(), role: "impact", query: `${query} impact`, offset: 0, candidates: [] };
      // Use the recording's natural decay; material words do not justify
      // another recording of debris, sparks or a second impact tail.
      return [main];
    }
    if (event.category === "ambience") return [{ id: randomUUID(), role: "ambience", query, offset: 0, candidates: [] }];
    return [{ id: randomUUID(), role: event.category === "whoosh" ? "whoosh" : "foley", query, offset: 0, candidates: [] }];
  }
}
