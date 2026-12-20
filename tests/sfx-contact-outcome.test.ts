import assert from "node:assert/strict";
import { EventSchema, type AudioAsset, type SfxRun } from "../src/sfx/models.js";
import { isConfirmedHit, isUncertainContact, isTargetReactionEvent, normalizeContactEvents } from "../src/sfx/ContactOutcome.js";
import { parseEvents, analyzeTemporal, mergeWindowEvents } from "../src/sfx/TemporalAnalysis.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { planEventCandidates } from "../src/sfx/CandidatePlanner.js";
import { createPlacements } from "../src/sfx/PlacementEngine.js";
import { buildWorkflowReport } from "../src/sfx/WorkflowReport.js";
import { applyEventTiming } from "../src/sfx/EventTiming.js";
import { SfxVideoAnalyzer } from "../src/sfx/SfxVideoAnalyzer.js";
import { GeminiAudioSelector, type SelectionTask } from "../src/sfx/GeminiAudioSelector.js";
import { testAddDescribedEventApiLocatesAndPreservesExistingTimeline } from "./sfx-described-event.test.js";
import { editorHarness } from "./sfx-edit-preview-ui.test.js";

const testOutputRoot = path.join(process.cwd(), ".output");
await fs.mkdir(testOutputRoot, { recursive: true });

const asset = (id: string, fileName: string, duration = 2): AudioAsset => ({
  id, path: fileName, relativePath: fileName, fileName, size: 1, mtimeMs: 1,
  tags: [], usable: true, duration, onset: 0, rmsDb: -24, peakDb: -6
});

const attack = (extra: Record<string, unknown> = {}) => EventSchema.parse({
  id: "attack", start: 1, end: 2, type: "sword_hit", actor: "player", phase: "contact",
  category: "impact", description: "玩家攻击目标", query: "sword impact hit", confidence: .9,
  source: "vision", candidates: [], requiresHumanReview: true, ...extra
});

export function testConfirmedHitRequiresTargetReactionPlacement() {
  const hit = attack({ contactOutcome: "hit", targetActor: "boss", contactEvidence: "武器接触目标并出现受击反馈", contactTime: 1.72 });
  const reaction = EventSchema.parse({
    id: "reaction", start: 1.72, end: 2, type: "boss_hit_react", actor: "boss", phase: "contact",
    category: "impact", description: "Boss 受到攻击并产生受击反应", query: "boss body hit reaction",
    confidence: .9, source: "vision", candidates: [{ assetId: "hit", score: 2, reason: "target reaction" }],
    requiresHumanReview: true, sourceAttackEventId: hit.id, contactTime: 1.72
  });
  assert.equal(isConfirmedHit(hit), true);
  assert.equal(isTargetReactionEvent(reaction), true);
  const assets = [asset("swing", "sword_swing_whoosh.wav"), asset("hit", "boss_body_hit.wav")];
  hit.candidates = [{ assetId: "swing", score: 2, reason: "attack" }];
  const placements = createPlacements([hit, reaction], assets, 4);
  const reactionPlacement = placements.find(item => item.eventId === reaction.id);
  assert.ok(reactionPlacement, "confirmed hit must have an independently placed target reaction");
  assert.equal(reactionPlacement?.start, 1.72, "target reaction starts at contact time");
}

export function testAttackMissDoesNotCreateTargetHit() {
  const miss = attack({ contactOutcome: "miss", contactEvidence: "挥空，目标未接触" });
  assert.equal(isConfirmedHit(miss), false);
  assert.equal(isTargetReactionEvent(miss), false);
}

export function testHitWithoutExplicitContactTimeRemainsUncertain() {
  const hit = attack({ contactOutcome: "hit", targetActor: "boss", contactEvidence: "武器接触目标并出现受击反馈" });
  assert.equal(isConfirmedHit(hit), false, "confirmed hit requires the first visible contact time");
  const normalized = normalizeContactEvents([hit], 4);
  assert.equal(normalized.some(isTargetReactionEvent), false, "missing contact time must not fabricate a target reaction");
  assert.equal(normalized[0]?.contactOutcome, "uncertain");
  assert.equal(normalized[0]?.requiresHumanReview, true);
}

export function testUncertainContactRemainsReviewRequired() {
  const uncertain = attack({ contactOutcome: "uncertain", contactEvidence: "遮挡，无法确认是否接触" });
  assert.equal(isConfirmedHit(uncertain), false);
  assert.equal(isUncertainContact(uncertain), true);
  assert.equal(uncertain.requiresHumanReview, true);
}

export function testVisionHitParsingCreatesSeparateTargetReaction() {
  const parsed = parseEvents({ events: [{
    start: 1, end: 2, type: "sword_hit", actor: "player", phase: "contact", category: "impact",
    description: "玩家挥剑击中Boss", query: "sword impact hit", confidence: .9,
    evidence: "剑刃与Boss身体接触，Boss明显后仰", contactOutcome: "hit", targetActor: "boss",
    contactEvidence: "1.72秒首次接触，目标后仰", contactTime: 1.72
  }] }, 4, 1 / 30);
  const events = normalizeContactEvents(parsed, 4);
  assert.equal(events.length, 2, "a confirmed hit must produce attack and target reaction events");
  const reaction = events.find(event => isTargetReactionEvent(event));
  assert.ok(reaction);
  assert.equal(reaction?.actor, "boss");
  assert.equal(reaction?.sourceAttackEventId, events[0].id);
  assert.equal(reaction?.start, 1.72);
}

export function testTargetReactionCandidateUsesImpactIntent() {
  const reaction = EventSchema.parse({
    id: "reaction", start: 1.72, end: 2, type: "boss_hit_react", actor: "boss", phase: "contact",
    category: "impact", description: "Boss受击后仰", query: "boss body hit reaction", confidence: .9,
    source: "vision", candidates: [], requiresHumanReview: true, sourceAttackEventId: "attack"
  });
  const index = { version: 1 as const, root: ".", generatedAt: "now", assets: [
    asset("whoosh", "sword_swing_whoosh.wav"), asset("hit", "creature_body_hit_impact.wav")
  ], warnings: [] };
  planEventCandidates(reaction, index);
  assert.equal(reaction.layers?.[0]?.role, "impact");
  assert.equal(reaction.candidates[0]?.assetId, "hit", "target reaction must not select attacker whoosh as its first candidate");
}

export function testHitReactionVocalRemainsSeparateFromBodyImpact() {
  const vocal = attack({ id: "vocal", type: "boss_hit_react", category: "other", actor: "boss", phase: "aftermath",
    description: "巨猿受击后张嘴吼叫", query: "ape roar" });
  planEventCandidates(vocal, { version: 1, root: ".", generatedAt: "now", assets: [asset("roar", "ape_roar.wav"), asset("body", "boss_body_hit.wav")], warnings: [] });
  assert.equal(vocal.candidates[0]?.assetId, "roar", "existing roar reaction cannot be converted into a body impact");
  assert.notEqual(vocal.layers?.[0]?.role, "impact");
}

export function testImpactReleaseIgnoresStaleVocalQuery() {
  const contact = attack({ end: 1.1, type: "ground_hit", description: "拳头实际碰撞地面", query: "ape roar", category: "impact" });
  contact.candidates = [{ assetId: "ground", score: 1, reason: "已选接触素材" }];
  const placement = createPlacements([contact], [asset("ground", "ground_hit.wav")], 4)[0];
  assert.ok(placement.duration > 1.9, "a measured impact source must retain its decay despite a stale query");
}

export function testHitCoverageReportSeparatesAttackAndReaction() {
  const hit = attack({ contactOutcome: "hit", targetActor: "boss", contactTime: 1, contactEvidence: "明显命中" });
  hit.candidates = [{ assetId: "attack", score: 1, reason: "attack" }];
  const base = {
    version: 1 as const, id: "run", name: "run", createdAt: "now", revision: 0,
    status: "ready" as const, progress: "done", videoPath: "video.mp4", libraryPath: ".",
    duration: 4, originalGainDb: -60, analysisMode: "ccswitch" as const, warnings: [], scenes: [],
    assets: [asset("attack", "sword_swing.wav"), asset("hit", "boss_body_hit.wav")],
    events: [hit], placements: createPlacements([hit], [asset("attack", "sword_swing.wav")], 4),
    musicEnabled: false, autoMix: true
  } as SfxRun;
  const missing = buildWorkflowReport(base).quality.checks.find(check => check.id === "hit-reaction-coverage");
  assert.equal(missing?.status, "review");
  assert.equal(missing?.count, 1);
  const reaction = EventSchema.parse({
    id: "reaction", start: 1, end: 2, type: "boss_hit_react", actor: "boss", phase: "contact",
    category: "impact", description: "Boss受击", query: "boss body hit", confidence: .9,
    source: "vision", candidates: [{ assetId: "hit", score: 1, reason: "hit" }], requiresHumanReview: true,
    sourceAttackEventId: hit.id
  });
  const complete = { ...base, events: [hit, reaction], placements: createPlacements([hit, reaction], base.assets, 4) };
  const covered = buildWorkflowReport(complete).quality.checks.find(check => check.id === "hit-reaction-coverage");
  assert.equal(covered?.status, "pass");
  assert.match(covered?.detail || "", /1\/1/);
  const muted = buildWorkflowReport({ ...complete, events: [hit, { ...reaction, muted: true }] });
  assert.equal(muted.quality.checks.find(check => check.id === "hit-reaction-coverage")?.status, "review");
}

export function testContactEvidenceAndVideoBoundsAreRequired() {
  for (const extra of [
    { contactEvidence: "", evidence: undefined }, { targetActor: "player" }, { targetActor: "environment" },
    { contactTime: 5 }, { contactTime: -1 }
  ]) {
    const value = { ...attack({ contactOutcome: "hit", targetActor: "boss", contactTime: 1.7, contactEvidence: "接触与受击后仰可见" }), ...extra };
    const result = normalizeContactEvents([value], 4);
    assert.equal(result.filter(isTargetReactionEvent).length, 0, "invalid contact evidence must not fabricate a receiving-body sound");
    assert.equal(result[0].requiresHumanReview, true);
  }
  const nearEnd = normalizeContactEvents([attack({ start: 3.9, end: 4, contactOutcome: "hit", targetActor: "boss", contactTime: 3.99, contactEvidence: "末帧命中" })], 4);
  assert.ok(nearEnd.every(event => event.end <= 4 && event.end > event.start));
  const raw = parseEvents({ events: [{ ...attack(), contactOutcome: "hit", targetActor: "boss", contactTime: 8, contactEvidence: "时间超界" }] }, 4, .2);
  assert.equal(normalizeContactEvents(raw, 4).some(isTargetReactionEvent), false);
}

export function testContactNormalizationPreservesExplicitReactionsAndDistance() {
  const hit = attack({ contactOutcome: "hit", targetActor: "boss", contactEvidence: "命中", contactTime: 1.72,
    category: "whoosh", phase: "motion", distance: { range: "near", confidence: .9, evidence: "投射物从近处发出" } });
  const explicit = attack({ id: "receiving", type: "boss_hit_react", actor: "boss", start: 1.74, end: 2,
    description: "Boss身体受击", query: "creature body hit", contactOutcome: undefined });
  const result = normalizeContactEvents([hit, explicit], 4);
  assert.equal(result.length, 2, "an explicit target reaction must not be doubled by synthesis");
  const reaction = result.find(isTargetReactionEvent)!;
  assert.equal(reaction.id, explicit.id);
  assert.equal(reaction.sourceAttackEventId, hit.id);
  assert.equal(reaction.start, 1.72);
  const inferred = normalizeContactEvents([hit], 4).find(isTargetReactionEvent)!;
  assert.equal(inferred.distance?.range, "unknown", "target distance cannot inherit a projectile launch distance");
  assert.equal(normalizeContactEvents(result, 4).length, 2, "normalization must be idempotent");
  const ground = attack({ type: "ground_slam", actor: "boss", targetActor: undefined, contactOutcome: undefined, description: "拳触地，未击中玩家" });
  assert.equal(normalizeContactEvents([ground], 4).length, 1);
}

export function testMissAndUncertainDoNotPlayReceivingOrContactImpact() {
  const body = asset("body", "creature_body_hit.wav"), swing = asset("swing", "sword_swing.wav");
  for (const outcome of ["miss", "uncertain"] as const) {
    const hit = attack({ contactOutcome: outcome, targetActor: "boss", contactTime: 1.7, contactEvidence: "未确认接触" });
    const reaction = attack({ id: "receiving", type: "boss_hit_react", actor: "boss", sourceAttackEventId: hit.id,
      candidates: [{ assetId: body.id, score: 1, reason: "旧候选" }] });
    const events = normalizeContactEvents([hit, reaction], 4);
    const currentAttack = events.find(event => event.id === hit.id)!;
    planEventCandidates(currentAttack, { version: 1, root: ".", generatedAt: "now", assets: [body, swing], warnings: [] });
    const placements = createPlacements(events, [body, swing], 4);
    assert.ok(!placements.some(placement => placement.eventId === reaction.id), "miss or uncertain attacks must not enable linked target sound");
    assert.ok(!placements.some(placement => placement.category === "impact"), "an unconfirmed attack cannot keep a target impact through its attack event");
    assert.ok(placements.some(placement => placement.assetId === swing.id), "visible attack movement remains audible");
  }
}

export function testMissingTargetMaterialsDoNotUseAttackerWhoosh() {
  const hit = attack({ contactOutcome: "hit", targetActor: "boss", contactEvidence: "可见接触后仰", contactTime: 1.7 });
  const events = normalizeContactEvents([hit], 4);
  const reaction = events.find(isTargetReactionEvent)!;
  planEventCandidates(reaction, { version: 1, root: ".", generatedAt: "now", assets: [asset("swing", "sword_swing_whoosh.wav")], warnings: [] });
  // A filename can remain an audition alternative, but a pure swing is not a verified target hit.
  assert.equal(createPlacements([reaction], [asset("swing", "sword_swing_whoosh.wav")], 4).length, 0);
  const verified = [{ assetId: "swing", score: 90, reason: "Gemini 音频片段＋画面判断：名称含swing但实际是短促身体受击" }];
  const heard = { ...reaction, candidates: verified, layers: reaction.layers?.map(layer => ({ ...layer, candidates: verified })) };
  assert.equal(createPlacements([heard], [asset("swing", "sword_swing_whoosh.wav")], 4).length, 1, "verified audio can override a misleading name");
}

export function testContactMergeKeepsAttackReactionLink() {
  const hit = attack({ contactOutcome: "hit", targetActor: "boss", contactEvidence: "接触", contactTime: 1.7 });
  const anotherPass = { ...hit, id: "pass2", confidence: 1 };
  const reaction = attack({ id: "reaction", start: 1.7, type: "boss_hit_react", actor: "boss", sourceAttackEventId: anotherPass.id });
  const merged = mergeWindowEvents([[hit], [anotherPass, reaction]]);
  assert.equal(merged.find(isTargetReactionEvent)?.sourceAttackEventId, hit.id, "overlap merging must keep links to the retained attack ID");
}

export async function testRefinedHitTimeControlsReceivingSound() {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".output", "contact-test-"));
  try {
    let promptSeen = false;
    const director = { model: "legacy-fixture", analyzeFrames: async (_frames: unknown[], prompt: string) => {
      if (prompt.includes("先理解完整视频")) return { context: "挥剑攻击巨兽", events: [] };
      if (prompt.includes("逐帧复核")) {
        promptSeen = true;
        assert.match(prompt, /contactOutcome/);
        return { visible: true, start: 1.733, end: 1.9, confidence: .95, evidence: "1.700尚未接触，1.733首次接触，Boss后仰", contactOutcome: "hit", targetActor: "boss" };
      }
      if (prompt.includes("完整场景")) return { events: [attack({ contactOutcome: "hit", targetActor: "boss", contactTime: 1.7, contactEvidence: "命中", start: 1.7 })] };
      return { events: [] };
    } };
    const media: any = { sampleFrames: async (_video: string, start: number, end: number) => [{ start, end, thumbnail: "fixture.jpg" }] };
    const result = await analyzeTemporal("fixture.mp4", 4, root, media, director, { musicEnabled: false });
    assert.ok(promptSeen);
    const reaction = result.events.find(isTargetReactionEvent)!;
    assert.ok(reaction);
    assert.equal(reaction.start, 1.733, "body hit must follow the refined contact frame, not a stale coarse timestamp");
    assert.equal(reaction.contactTime, 1.733);
    assert.equal(result.events.filter(isTargetReactionEvent).length, 1);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

export async function testContactReviewCanDisproveCoarseHit() {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".output", "contact-miss-test-"));
  try {
    const director = { model: "legacy-fixture", analyzeFrames: async (_frames: unknown[], prompt: string) => {
      if (prompt.includes("先理解完整视频")) return { context: "挥刀未命中", events: [] };
      if (prompt.includes("逐帧复核")) return { visible: false, contactOutcome: "miss", evidence: "刀刃从目标身侧划过，无接触也无受击反应" };
      if (prompt.includes("完整场景")) return { events: [attack({ start: 1.7, contactOutcome: "hit", targetActor: "boss", contactTime: 1.7, contactEvidence: "初判接触" })] };
      return { events: [] };
    } };
    const media: any = { sampleFrames: async (_video: string, start: number, end: number) => [{ start, end, thumbnail: "fixture.jpg" }] };
    const result = await analyzeTemporal("fixture.mp4", 4, root, media, director, { musicEnabled: false });
    assert.equal(result.events.some(isTargetReactionEvent), false);
    const current = result.events.find(event => event.contactOutcome === "miss")!;
    assert.ok(current);
    const swing = asset("swing", "sword_swing_whoosh.wav");
    planEventCandidates(current, { version: 1, root: ".", generatedAt: "now", assets: [swing], warnings: [] });
    assert.equal(createPlacements([current], [swing], 4).length, 1, "disproving a hit must preserve the visible swing sound");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

export async function testSwingOutcomeIsReviewedWhenInitiallyMissing() {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".output", "contact-gap-test-"));
  try {
    const director = { model: "legacy-fixture", analyzeFrames: async (_frames: unknown[], prompt: string) => {
      if (prompt.includes("先理解完整视频")) return { context: "挥剑击中", events: [] };
      if (prompt.includes("逐帧复核")) return { visible: true, start: 1.7, end: 1.9, contactOutcome: "hit", targetActor: "boss", evidence: "武器命中身体，Boss后仰" };
      if (prompt.includes("完整场景")) return { events: [attack({ type: "sword_swing", category: "whoosh", phase: "motion" })] };
      return { events: [] };
    } };
    const media: any = { sampleFrames: async (_video: string, start: number, end: number) => [{ start, end, thumbnail: "fixture.jpg" }] };
    const result = await analyzeTemporal("fixture.mp4", 4, root, media, director, { musicEnabled: false });
    assert.equal(result.events.filter(isTargetReactionEvent).length, 1, "missing coarse outcome must get an actual visual outcome review");
    assert.equal(result.events.find(event => event.type === "sword_swing")?.start, 1, "contact refinement must preserve the swing start");
    assert.equal(result.events.find(isTargetReactionEvent)?.start, 1.7);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

export async function testAudioSelectionReceivesTargetContactEvidence() {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".output", "contact-selection-test-"));
  try {
    const hit = attack({ contactOutcome: "hit", targetActor: "boss", contactTime: 1.7, contactEvidence: "目标后仰" });
    const events = normalizeContactEvents([hit], 4), receiving = events.find(isTargetReactionEvent)!;
    receiving.candidates = [{ assetId: "body", score: 1, reason: "身体受击" }];
    let task: SelectionTask | undefined;
    const model = { model: "audio-fixture", describe: async () => ({ assets: [{ assetId: "body", summary: "单次身体撞击，短尾", tags: ["body", "hit"], energy: .6, hasMusic: false, hasSpeech: false }] }),
      choose: async (tasks: SelectionTask[]) => { task = tasks[0]; return { choices: tasks.map(item => ({ taskId: item.taskId, assetId: "body", confidence: .9, reason: "目标受击冲击" })) }; } };
    const clips: any = { sample: async () => ({ assetId: "body", data: "fixture", format: "wav", segments: [{ start: 0, end: 2 }] }) };
    await new GeminiAudioSelector(model, clips).select([receiving], { version: 1, root: ".", generatedAt: "now", assets: [asset("body", "body_hit.wav")], warnings: [] }, { outputDir: root, cacheDir: path.join(root, "cache") });
    assert.equal((task?.event as any).sourceAttackEventId, hit.id, "audio model must distinguish receiving sound from attack movement");
    assert.equal((task?.event as any).contactEvidence, "目标后仰");
    assert.equal((task?.event as any).contactTime, 1.7);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

export function testReidentifiedReactionMovesContactMetadata() {
  const reaction = attack({ id: "reaction", start: 1, end: 1.3, actor: "boss", type: "boss_hit_react", sourceAttackEventId: "attack", contactTime: 1 });
  const moved = applyEventTiming(reaction, [], { start: 2, end: 2.3, confidence: .9, evidence: "校正接触" }, 4).event;
  moved.candidates = [{ assetId: "body", score: 1, reason: "受击" }];
  assert.equal(createPlacements([moved], [asset("body", "body_hit.wav")], 4)[0]?.start, 2, "reidentified event must not retain stale contact time");
}

export async function testLegacyVisionRetainsHitMetadata() {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".output", "contact-legacy-test-"));
  try {
    const media: any = { inspect: async () => ({ duration: 4, hasAudio: false }), scenes: async () => [], thumbnail: async () => "frame.jpg" };
    const provider: any = { kind: "ccswitch", describe: async () => [attack({ contactOutcome: "hit", targetActor: "boss", contactTime: 1.7, contactEvidence: "目标受击后仰" })] };
    const result = await new SfxVideoAnalyzer(media, provider).analyze("fixture.mp4", root, { musicEnabled: false });
    assert.ok(result.events.some(isConfirmedHit));
    assert.ok(result.events.some(event => isTargetReactionEvent(event) && event.actor === "boss"));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

export function testHitReportDoesNotCertifyUnassessedAttackOrMusicMode() {
  const swing = attack({ type: "sword_swing", category: "whoosh", phase: "motion", contactOutcome: undefined });
  const run = { version: 1 as const, id: "run", name: "run", createdAt: "now", revision: 0, status: "ready" as const, progress: "done",
    videoPath: "v", libraryPath: ".", duration: 4, originalGainDb: -60, analysisMode: "ccswitch" as const, warnings: [], scenes: [], assets: [], events: [swing], placements: [] } as SfxRun;
  assert.equal(buildWorkflowReport(run).quality.checks.find(check => check.id === "hit-reaction-coverage")?.status, "review", "an attack with no outcome cannot certify a miss");
  const uncertain = { ...swing, contactOutcome: "uncertain" as const };
  assert.equal(buildWorkflowReport({ ...run, audioOutputMode: "music", events: [uncertain] }).quality.checks.find(check => check.id === "hit-reaction-coverage")?.status, "pass");
}

export async function testDescribedHitAddsReceivingSoundAndPreservesParent() {
  await testAddDescribedEventApiLocatesAndPreservesExistingTimeline(false,"confirmed-hit");
}

export async function testDescribedHitRetainsExplicitModelReactionLink() {
  await testAddDescribedEventApiLocatesAndPreservesExistingTimeline(false,"confirmed-linked");
}

export async function testManualReactionTimingKeepsContactAligned() {
  const ui = await editorHarness();
  ui.exec('run.events.find(e=>e.id===selectedId).contactTime=run.events.find(e=>e.id===selectedId).start;');
  const before = ui.exec('run.events.find(e=>e.id===selectedId)') as {start:number;contactTime:number};
  const initialTime = before.start;
  ui.$('event-start').value = String(initialTime + .25);
  ui.$('event-start').oninput();
  assert.equal(ui.exec('run.events.find(e=>e.id===selectedId).contactTime'), initialTime + .25,
    'manual event moves must also move contact metadata so later candidate replacement cannot jump back');
  ui.$('event-start').value = String(initialTime + .5);
  ui.$('event-end').value = String(initialTime + 2);
  await ui.exec('applyManualTiming()');
  assert.equal(ui.exec('run.events.find(e=>e.id===selectedId).contactTime'), initialTime + .5);
}

export function testLinkedReactionFollowsRefinedHitEvenOutsidePairingTolerance() {
  const hit = attack({ contactOutcome:'hit', targetActor:'boss', contactTime:1.8, contactEvidence:'精定位首次接触' });
  const reaction = attack({ id:'reaction', actor:'boss', type:'boss_hit_react', start:1.2, end:1.5,
    sourceAttackEventId:hit.id, contactTime:1.2 });
  const normalized=normalizeContactEvents([hit,reaction],4);
  assert.equal(normalized.filter(isTargetReactionEvent).length,1,'an explicit linked event must not become two impacts after refinement');
  assert.equal(normalized.find(e=>e.id==='reaction')?.start,1.8);
}

export function testDisprovedAttackCannotLeaveUnlinkedReceivingSound() {
  const miss=attack({contactOutcome:'miss',targetActor:'boss',contactTime:1.7,contactEvidence:'局部确认挥空'});
  const reaction=attack({id:'reaction',type:'boss_hit_react',actor:'boss',start:1.7,end:2,
    contactTime:1.7,contactEvidence:'初判受击'});
  assert.equal(normalizeContactEvents([miss,reaction],4).some(isTargetReactionEvent),false,
    'an unlinked coarse receiving event must not survive its attack being disproved');
}


