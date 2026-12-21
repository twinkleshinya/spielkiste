import assert from "node:assert/strict";
import { createPlacements } from "../src/sfx/PlacementEngine.js";
import { preserveModelEvents } from "../src/sfx/TemporalAnalysis.js";
import { clipProcessing, placementsForOutputMode } from "../src/sfx/SfxRenderer.js";
import { applyAstraExecutionPlan } from "../src/sfx/AstraMixExecution.js";
import { EventSchema, type AudioAsset, type SfxRun } from "../src/sfx/models.js";

const asset = (id: string, fileName: string): AudioAsset => ({
  id, path: `C:/library/${fileName}`, relativePath: fileName, fileName,
  size: 1, mtimeMs: 1, tags: [], usable: true, duration: 2,
  onset: 0, rmsDb: -20, peakDb: -3,
  acoustics: { version: 1, fingerprint: id, sampledStart: 0, sampledDuration: 2,
    activeDuration: 1.2, energyEnd: .2, centroid: 500, bands: [1], envelope: [1], label: "", attackTime: .03, rms90Db: -18 }
});

const event = (id: string, type: string, category: "impact" | "foley" = "impact") => EventSchema.parse({
  id, start: 1, end: 1.5, type, actor: "player", phase: "contact", category,
  description: type, query: type, source: "vision", confidence: .9,
  candidates: [{ assetId: "swing", score: 0, reason: "anonymous" }], requiresHumanReview: true,
  layers: [{ id: "main", role: category === "impact" ? "impact" : "foley", query: type, offset: 0,
    candidates: [{ assetId: "swing", score: 0, reason: "anonymous" }] }]
});

export function testAstraPlacementAuthority() {
  const ev = event("receive", "target_hit_react");
  const swing = asset("swing", "sword_whoosh.wav");
  const legacy = createPlacements([ev], [swing], 3);
  const astra = createPlacements([ev], [swing], 3, { modelAuthority: "astra" });
  assert.equal(legacy.length, 0, "legacy semantic guard should still reject an unverified swing for a receive event");
  assert.equal(astra.length, 1, "Astra-selected candidate must not be removed by the local semantic guard");
  assert.equal(astra[0].gainDb, 0, "Astra receives a neutral shell before its mix plan");
}

export function testAstraEventsPreserveModelCues() {
  const first = EventSchema.parse({ ...event("a", "swing", "foley"), start: 1, end: 1.2, id: "a" });
  const revised = EventSchema.parse({ ...first, start: 1.08, end: 1.28, description: "模型修正后的挥动" });
  const other = EventSchema.parse({ ...event("b", "strike"), id: "b", start: 2, end: 2.4 });
  const result = preserveModelEvents([[first], [revised, other]]);
  assert.deepEqual(result.map(item => item.id), ["a", "b"]);
  assert.equal(result[0].start, 1.08, "same-id review result is kept exactly as returned by the model");
  assert.equal(result[0].description, "模型修正后的挥动");
}

export function testAstraMixPlanIsTheOnlyMixAuthority() {
  const ev = event("hit", "weapon_hit");
  const a = asset("swing", "sword_whoosh.wav");
  const p = createPlacements([ev], [a], 4, { modelAuthority: "astra" })[0];
  const run = {
    workflow: { requestedModel: "gpt-6.3-astra" },
    duration: 4, assets: [a], events: [ev], placements: [p],
    modelMixPlan: {
      model: "gpt-6.3-astra", status: "complete",
      placements: [{ placementId: p.id, start: 1.25, sourceOffset: .2, duration: .6,
        loop: false, enabled: true, gainDb: -12, fadeIn: .01, fadeOut: .08, highPassHz: 80, reason: "model" }],
      ducks: [], targetLufs: -20, truePeakDb: -1.5
    }
  } as unknown as SfxRun;
  applyAstraExecutionPlan(run, run.modelMixPlan!);
  assert.equal(run.placements[0].start, 1.25);
  assert.equal(run.placements[0].sourceOffset, .2);
  assert.equal(run.placements[0].duration, .6);
  assert.equal(run.placements[0].gainDb, -12);
  assert.equal(run.placements[0].fadeIn, .005, "model fade cannot override the fixed tool fade-in");
  assert.equal(run.placements[0].fadeOut, .08, "tool keeps the fixed click-free fade-out");
  const filters = clipProcessing(run, run.placements[0], run.placements, undefined);
  assert.equal(filters.highPass, "highpass=f=80");
  assert.equal(filters.duck, "", "no local semantic duck is invented when Astra returned none");
}

export function testModelDrivenGeminiPlacementAuthority() {
  const ev = event("gemini-hit", "target_hit_react");
  const swing = asset("swing", "sword_whoosh.wav");
  const placement = createPlacements([ev], [swing], 3, { modelAuthority: "model" });
  assert.equal(placement.length, 1, "Gemini model-selected candidate must not be removed by local semantic guards");
  assert.equal(placement[0].gainDb, 0, "Gemini model path starts with a neutral shell before its mix plan");
}

export function testAstraOutputModeIsOnlyAHardFilter() {
  const placements = [
    { enabled: true, category: "music" },
    { enabled: true, category: "impact" },
    { enabled: false, category: "foley" }
  ];
  assert.deepEqual(placementsForOutputMode({ audioOutputMode: "sfx", musicEnabled: true }, placements).map(p => p.category), ["impact"]);
  assert.deepEqual(placementsForOutputMode({ audioOutputMode: "music", musicEnabled: true }, placements).map(p => p.category), ["music"]);
}