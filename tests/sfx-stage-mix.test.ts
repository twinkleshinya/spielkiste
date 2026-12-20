import assert from "node:assert/strict";
import { fitsAssetIntent, isStaticIdleEvent, isNonContactBodyMovement, isDecorativeNonContactMaterialAsset } from "../src/sfx/AssetIntent.js";
import { planEventCandidates } from "../src/sfx/CandidatePlanner.js";
import { createPlacements } from "../src/sfx/PlacementEngine.js";
import { AudioAsset, EventSchema } from "../src/sfx/models.js";
import { planAutoMix, duckFilter, duckGainAt, isForeground, isPrimaryAction, isCharacterVocal, shouldReapplySavedMixRules } from "../src/sfx/AutoMix.js";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SfxService } from "../src/sfx/SfxService.js";
import { selectReviewEvents } from "../src/sfx/SelectionPolicy.js";
import { readConfig } from "../src/sfx/CcSwitchVisionProvider.js";
import { LayerPlanner } from "../src/sfx/LayerPlanner.js";
import { planAllEventCandidates } from "../src/sfx/CandidatePlanner.js";
import { buildWorkflowReport } from "../src/sfx/WorkflowReport.js";
import { mixImportance } from "../src/sfx/MixPerspective.js";
import { applyDirectorFocus } from "../src/sfx/SoundFocus.js";

const asset = (id: string, fileName: string, duration = 2): AudioAsset => ({ id, fileName, relativePath: fileName,
  path: fileName, size: 100, mtimeMs: 1, tags: [], usable: true, duration, onset: 0, rmsDb: -24, peakDb: -6 });
const cue = (value: Record<string, unknown>) => EventSchema.parse({ id: "recovery", start: 1, end: 1.1,
  type: "attack_end", phase: "aftermath", actor: "player", category: "foley", description: "攻击结束，收刀回到待机",
  query: "sword foley end", confidence: .9, source: "vision", requiresHumanReview: true, candidates: [], ...value });

export function testFilenameStageConstraints() {
  const end = cue({});
  assert.equal(fitsAssetIntent(end, "foley", asset("start", "sword_foley_start.wav")), false, "attack recovery should flag a start filename as a mismatch");
  assert.equal(fitsAssetIntent(end, "foley", asset("camel", "SwordFoleyStart01.wav")), false, "CamelCase stages must be recognized");
  assert.equal(fitsAssetIntent(end, "foley", asset("chinese", "拟音-剑-开始.wav")), false);
  assert.equal(fitsAssetIntent(end, "foley", asset("end", "sword_foley_end.wav")), true);
  assert.equal(fitsAssetIntent(cue({ phase: "motion", type: "weapon_handling" }), "foley", asset("start", "sword_foley_start.wav")), false, "explicit recovery evidence must still reject start when the model uses generic motion");
  const preparation = cue({ type: "player_guard_stance", phase: "preparation", description: "玩家收回太刀并调整站姿进入格挡防守准备", query: "armor foley stance" });
  assert.equal(fitsAssetIntent(preparation, "foley", asset("start", "armor_foley_start.wav")), true, "preparing a guard may use start even when the description mentions drawing the sword back");
  assert.equal(fitsAssetIntent(preparation, "foley", asset("end", "armor_foley_end.wav")), false);
  const cast = cue({ type: "spell_cast", phase: "motion", description: "施法释放法术", query: "magic cast" });
  assert.equal(fitsAssetIntent(cast, "foley", asset("generic", "magic_foley.wav")), false, "a generic magic filename gets a cast-intent review hint");
  assert.equal(fitsAssetIntent(cast, "foley", asset("cast", "efx_magic_cast_01.wav")), true);
  const music = cue({ category: "music", phase: "aftermath", type: "music_cue", query: "music battle", description: "音乐退出" });
  assert.equal(fitsAssetIntent(music, "music", asset("music", "bgm_battle_start.wav")), true, "continuous music file stage is independent of cue stage");
  const assets = [asset("start", "sword_foley_start.wav"), asset("end", "sword_foley_end.wav")];
  planEventCandidates(end, { version: 1, root: ".", generatedAt: "now", assets, warnings: [] });
  assert.ok(end.candidates.length > 0);
  assert.equal(end.candidates[0]?.assetId, "end", "local fallback should prefer the action-stage name");
  assert.ok(end.candidates.some(c => c.assetId === "start"), "mismatched names are retained for acoustic review");
  const stale = cue({ layers: [{ id: "main", role: "foley", query: "sword foley", offset: 0,
    candidates: [{ assetId: "start", score: 100, reason: "stale AI pick" }, { assetId: "end", score: 5, reason: "stage match" }] }] });
  assert.equal(createPlacements([stale], assets, 5)[0]?.assetId, "start", "an explicit prior or Gemini choice must not be silently discarded for its filename");
  const onlyStart = cue({ layers: undefined, candidates: [] });
  planEventCandidates(onlyStart, { version: 1, root: ".", generatedAt: "now", assets: [assets[0]], warnings: [] });
  assert.equal(onlyStart.candidates[0]?.assetId, "start", "name mismatch must remain available when it is the only related material");
  assert.ok(createPlacements([onlyStart], assets, 5).length, "name advice must not turn a usable action silent");
  const genericMagic = asset("magic", "magic_energy_release.wav");
  const castFallback = cue({ ...cast, layers: undefined, candidates: [] });
  planEventCandidates(castFallback, { version: 1, root: ".", generatedAt: "now", assets: [genericMagic], warnings: [] });
  assert.equal(castFallback.candidates[0]?.assetId, "magic", "cast intent must also retrieve semantic magic material without a literal cast token");
}

export function testStaticIdleAndBodyMovementAvoidMetallicFoley() {
  const idle = cue({ id: "idle", type: "player_idle", phase: "sustain", actor: "player", category: "foley",
    description: "玩家原地静止待机，画面没有明显身体动作", query: "idle", start: 0, end: 4 });
  assert.equal(isStaticIdleEvent(idle), true, "a static idle pose must not create a heavy foley cue");
  const movement = cue({ id: "movement", type: "boss_move", phase: "preparation", actor: "boss", category: "foley",
    description: "Boss抬起手臂但没有接触地面", query: "arm cloth rustle", start: .5, end: 1.5 });
  assert.equal(isNonContactBodyMovement(movement), true, "non-contact body movement needs a restrained movement cue");
  assert.equal(fitsAssetIntent(movement, "foley", asset("armor", "Play_PLYR_Movement_Armor_Rustle.wav")), true,
    "material candidates must remain available for visual/audio review when the frame does not explicitly rule them out");
  assert.equal(fitsAssetIntent(movement, "foley", asset("whoosh", "giant_body_movement_whoosh.wav")), true);
}

export function testIdleBreathingAndMaterialEvidenceAreLayered() {
  const visibleBreathing = cue({ id: "visible-breathing", type: "boss_idle", phase: "sustain", actor: "boss", category: "foley",
    description: "Boss待机时胸口明显起伏，呼吸动作清晰可见", query: "visible breathing body movement", importance: "support", start: 0, end: 3 });
  assert.equal(isStaticIdleEvent(visibleBreathing), false, "明显呼吸属于可表达的画面动作");
  const quietIdle = cue({ id: "quiet-idle", type: "boss_idle", phase: "sustain", actor: "boss", category: "foley",
    description: "Boss原地静止待机，没有明显身体动作", query: "idle", importance: "detail", start: 0, end: 3 });
  assert.equal(isStaticIdleEvent(quietIdle), true, "没有明显动作的静止待机仍不应生成前景拟音");
  const armorVisible = cue({ id: "armor-visible", type: "boss_move", phase: "preparation", actor: "boss", category: "foley",
    description: "Boss抬臂时肩甲与金属护甲明显摩擦，铠甲接触清晰可见", query: "armor metal movement", importance: "support" });
  const armor = asset("armor-visible", "Play_Boss_Armor_Clank.wav");
  assert.equal(fitsAssetIntent(armorVisible, "foley", armor), true, "画面明确出现铠甲摩擦时允许金属素材");
  assert.equal(isDecorativeNonContactMaterialAsset(armorVisible, armor), false, "有明确材质证据时不应把金属降为装饰");
  const ambiguousMetal = cue({ id: "ambiguous-metal", type: "boss_move", phase: "preparation", actor: "boss", category: "foley",
    description: "Boss抬臂但画面看不清是否有铠甲接触", query: "body movement", importance: "detail" });
  const clank = asset("clank", "metal_chain_clank.wav");
  assert.equal(fitsAssetIntent(ambiguousMetal, "foley", clank), true, "没有明确排除金属时不能把候选彻底删掉");
  assert.equal(isDecorativeNonContactMaterialAsset(ambiguousMetal, clank), true, "证据不足的金属候选应只作为低权重点缀");
  const decorativePlacement = { category: "foley" as const, role: "foley" as const } as any;
  assert.equal(mixImportance(ambiguousMetal, decorativePlacement, clank), "detail", "证据不足的金属层在混音中必须降为细节层");
  const breathingAssets = [asset("breath", "monster_breathing_loop.wav", 3), clank];
  const breathingIndex = { version: 1 as const, root: ".", generatedAt: "now", warnings: [], assets: breathingAssets };
  planEventCandidates(visibleBreathing, breathingIndex);
  assert.ok(visibleBreathing.candidates.some(c => c.assetId === "breath"), "明显呼吸事件必须保留可选素材");
  planEventCandidates(quietIdle, breathingIndex);
  assert.equal(quietIdle.candidates.length, 0, "没有明显动作的待机不应生成贴片候选");
}

export function testNonContactMovementWithUnknownLevelStaysSubtle() {
  const movement = cue({ id: "movement-level", type: "boss_move", phase: "preparation", actor: "boss", category: "foley",
    description: "Boss抬臂但尚未接触地面", query: "restrained body movement whoosh", importance: "support",
    start: .7, end: 1.4, candidates: [{ assetId: "move", score: 1, reason: "body movement" }] });
  const source = asset("move", "clo_arm_str.wav");
  delete source.rmsDb;
  delete source.peakDb;
  const placement = createPlacements([movement], [source], 4)[0];
  assert.ok(placement.gainDb <= -20, "unmeasured non-contact movement must use a restrained fallback gain");
  const mixed = planAutoMix({ duration: 4, events: [movement], assets: [source], placements: [placement] });
  assert.ok(mixed.placements[0].gainDb <= -20, "auto mix must keep unmeasured non-contact movement behind the action");
}

export function testNaturalOneShotTails() {
  const landing = cue({ type: "player_land", phase: "contact", description: "玩家落地", query: "footstep land",
    candidates: [{ assetId: "land", score: 10, reason: "filename" }] });
  const p = createPlacements([landing], [asset("land", "player_footstep_land.wav", 2)], 6)[0];
  assert.equal(p.duration, 2, "a 0.1 second visible contact must not crop a 2 second landing decay");
  assert.ok(p.fadeOut >= .08);
  const bounded = createPlacements([{ ...landing, start: 5.5, end: 5.6 }], [asset("land", "player_footstep_land.wav", 2)], 6)[0];
  assert.equal(bounded.duration, .5, "the video boundary still bounds the tail");
  const charge = cue({ type: "player_charge", phase: "sustain", description: "持续蓄力", query: "charge loop", start: 1, end: 3,
    candidates: [{ assetId: "charge", score: 1, reason: "name" }] });
  assert.equal(createPlacements([charge], [asset("charge", "charge_loop.wav", 8)], 6)[0].duration, 2, "a held charge follows the visible hold instead of playing its entire loop file");
}

export function testAutoMixHierarchy() {
  const hit = cue({ id: "hit", type: "ground_slam", phase: "contact", category: "impact", start: 2, end: 2.1,
    description: "Boss砸地", candidates: [{ assetId: "hit", score: 1, reason: "name" }] });
  const debris = cue({ id: "debris", type: "debris_fall", phase: "aftermath", start: 2.1, end: 2.4,
    description: "碎石落地", candidates: [{ assetId: "debris", score: 1, reason: "name" }] });
  const music = cue({ id: "music", type: "music_cue", phase: "sustain", category: "music", start: 0, end: 6,
    description: "音乐", candidates: [{ assetId: "music", score: 1, reason: "name" }] });
  const assets = [asset("hit", "boss_impact.wav"), asset("debris", "debris.wav"), asset("music", "bgm_battle_loop.wav", 10)];
  const placements = createPlacements([hit, debris, music], assets, 6);
  const result = planAutoMix({ duration: 6, events: [hit, debris, music], assets, placements });
  const hitClip = result.placements.find(p => p.eventId === "hit")!;
  const debrisClip = result.placements.find(p => p.eventId === "debris")!;
  const musicClip = result.placements.find(p => p.eventId === "music")!;
  assert.ok(hitClip.gainDb > debrisClip.gainDb + 5, "supporting debris stays below the main contact instead of normalizing all clips equally");
  assert.ok(hitClip.gainDb > musicClip.gainDb + 8, "music leaves room for the main contact");
  assert.equal(duckGainAt(musicClip, 2.1, result.ducks), .36, "overlapping contacts share one duck envelope rather than multiplying dips");
  assert.equal(duckGainAt(musicClip, 5, result.ducks), 1);
  const locked = { ...placements[0], locked: true, gainDb: -4, duration: .1 };
  const keep = planAutoMix({ duration: 6, events: [hit], assets, placements: [locked] });
  assert.equal(keep.placements[0].gainDb, -4, "locked manual edits survive automatic mixing");
  assert.equal(keep.placements[0].duration, .1);
  const eventLocked = planAutoMix({ duration: 6, events: [{ ...hit, locked: true }], assets, placements: [{ ...locked, locked: false }] });
  assert.equal(eventLocked.placements[0].gainDb, -4, "locking the whole event must also protect its clip levels");
  assert.equal(eventLocked.placements[0].duration, .1);
  assert.deepEqual(planAutoMix({ duration: 6, events: [hit, debris, music], assets, placements: result.placements }).placements, result.placements, "repeating a mix must not progressively reduce gains or extend clips");
  assert.deepEqual(placements, createPlacements([hit, debris, music], assets, 6).map((p,i) => ({...p,id:placements[i].id})), "the planner must not mutate its input timeline");
  const unknown = assets.map(a => { const copy = { ...a }; delete copy.rmsDb; return copy; });
  const first = planAutoMix({ duration: 6, events: [hit, debris, music], assets: unknown, placements });
  assert.deepEqual(planAutoMix({ duration: 6, events: [hit, debris, music], assets: unknown, placements: first.placements }).placements, first.placements, "missing source level measurements must not cause repeated attenuation");
}

export function testOrdinaryFootstepsStaySecondary() {
  const slam = cue({ id: "slam", type: "ground_slam", phase: "contact", category: "impact", actor: "boss", importance: "key",
    start: 2, end: 2.2, description: "Boss捶地", query: "boss ground slam", candidates: [{ assetId: "slam", score: 1, reason: "name" }] });
  const step = cue({ id: "step", type: "footstep", phase: "contact", category: "foley", actor: "player", importance: "key",
    start: 2.05, end: 2.2, description: "角色普通脚步落地", query: "player footstep", candidates: [{ assetId: "step", score: 1, reason: "name" }] });
  const assets = [asset("slam", "boss_ground_slam.wav"), asset("step", "player_footstep.wav")];
  const placements = createPlacements([slam, step], assets, 6);
  const mixed = planAutoMix({ duration: 6, events: [slam, step], assets, placements });
  const slamClip = mixed.placements.find(p => p.eventId === slam.id)!;
  const stepClip = mixed.placements.find(p => p.eventId === step.id)!;
  assert.equal(isForeground(step, stepClip, assets[1]), false, "ordinary footsteps must remain secondary even when a vision model overstates importance");
  assert.ok(slamClip.gainDb >= stepClip.gainDb + 8, "ordinary footsteps must sit clearly below the main contact");

  const genericStep = cue({ id: "generic-step", type: "player_move", phase: "motion", category: "foley", actor: "player", importance: "key",
    start: 3, end: 3.2, description: "角色普通移动，脚步落在地面", query: "body movement footstep", candidates: [{ assetId: "step", score: 1, reason: "name" }] });
  const genericPlacement = createPlacements([genericStep], assets, 6)[0];
  assert.equal(isForeground(genericStep, genericPlacement, assets[1]), false, "footstep cues hidden in a generic movement event must remain secondary");
  const nearStep = {...step, importance: "detail" as const, distance:{range:"near" as const,confidence:.9,evidence:"玩家在近景"}};
  const midSlam = {...slam,distance:{range:"mid" as const,confidence:.9,evidence:"Boss在玩家前方中景"}};
  const highCrest = assets.map(a=>({...a,rmsDb:-21.4,peakDb:-2.9}));
  const realistic=planAutoMix({duration:6,events:[midSlam,nearStep],assets:highCrest,placements:createPlacements([midSlam,nearStep],highCrest,6)});
  assert.ok(realistic.placements.find(p=>p.eventId==='slam')!.gainDb >= realistic.placements.find(p=>p.eventId==='step')!.gainDb+8,"a near ordinary step must not compete with a mid-distance main slam");
  const dryStep=createPlacements([nearStep],highCrest,6)[0];
  assert.ok(dryStep.gainDb + highCrest[1].peakDb <= -24,"initial placement must also bound footstep transients without waiting for automix");
  const withoutLevels=highCrest.map(({rmsDb,peakDb,...a})=>a);
  const fallback=planAutoMix({duration:6,events:[slam,step],assets:withoutLevels,placements});
  assert.ok(fallback.placements.find(p=>p.eventId==='slam')!.gainDb >= fallback.placements.find(p=>p.eventId==='step')!.gainDb+8,"fallback gains must retain hierarchy when source measurements are missing");
  const landing=cue({...step,id:'land',type:'player_land',description:'玩家跳下后重重落地',query:'footstep landing impact'});
  assert.equal(isForeground(landing,createPlacements([landing],assets,6)[0],assets[1]),true,"a genuine key landing remains eligible for foreground");
  const bossStep=cue({...step,id:'boss-step',type:'boss_footstep',description:'Boss普通迈步',query:'footstep'});
  assert.equal(isForeground(bossStep,createPlacements([bossStep],assets,6)[0],assets[1]),false,"actor prefixes must not bypass ordinary-footstep handling");
}

export function testFootstepGainFollowsMeasuredLoudness() {
  const step = cue({ id: "measured-step", type: "footstep", phase: "contact", category: "foley", actor: "player",
    importance: "detail", start: 1, end: 1.2, description: "角色普通脚步", query: "player footstep",
    candidates: [{ assetId: "step", score: 1, reason: "name" }] });
  const quiet = asset("step", "player_footstep_quiet.wav");
  quiet.rmsDb = -60; quiet.peakDb = -52;
  const quietPlacement = createPlacements([step], [quiet], 4)[0];
  assert.ok(quietPlacement.gainDb <= 3, "极低 RMS 的普通脚步不能被抬成前景声");
  assert.equal((quietPlacement as any).mixEvidence.maxBoostLimited, true, "应记录脚步最大提升限制");
  assert.ok((quietPlacement as any).mixEvidence.appliedRmsDb <= -57, "最大提升后仍应保持在细节层");

  const loud = asset("step", "player_footstep_loud.wav");
  loud.rmsDb = -30; loud.peakDb = -1;
  const loudPlacement = createPlacements([step], [loud], 4)[0];
  assert.ok(loudPlacement.gainDb <= -23, "本身很响的脚步必须被压低并满足峰值上限");
  assert.equal((loudPlacement as any).mixEvidence.peakLimited, true, "应记录脚步峰值限制");

  const unmeasured = asset("step", "player_footstep_unmeasured.wav");
  delete unmeasured.rmsDb; delete unmeasured.peakDb;
  const fallbackPlacement = createPlacements([step], [unmeasured], 4)[0];
  assert.ok(fallbackPlacement.gainDb <= -34, "没有测量数据时应使用保守回退增益");
  assert.equal((fallbackPlacement as any).mixEvidence.fallback, true, "应记录使用了回退增益");
}

export async function testAutoMixFork() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sfx-auto-mix-"));
  try {
    const service = new SfxService(root);
    const source = await service.store.createRun({ videoPath: "v.mp4", libraryPath: root });
    // This test exercises the saved-timeline compatibility path without a
    // live gateway response.
    source.workflow!.requestedModel = "legacy-fixture";
    source.duration = 6; source.status = "ready"; source.analysisMode = "ccswitch";
    source.analysisReport = { workflow: "temporal", model: "gemini-4-argon", windows: 1, refinedContacts: 1, timingNote: "Gemini timing" };
    source.assets = [asset("bad", "sword_foley_start.wav"), asset("good", "sword_foley_end.wav")];
    source.events = [cue({ candidates: [{ assetId: "bad", score: 100, reason: "old selection" }, { assetId: "good", score: 5, reason: "stage match" }] })];
    source.placements = [{ id: "old", eventId: "recovery", assetId: "bad", start: 1, duration: .1, sourceOffset: 0, gainDb: 0, fadeIn: 0, fadeOut: .01, category: "foley", enabled: true }];
    await service.store.save(source);
    const original = await fs.readFile(path.join(service.store.directory(source.id), "run.json"), "utf8");
    await assert.rejects(service.automix(source.id, { revision: 99, autoRender: false }), /更新/);
    const result = await service.automix(source.id, { revision: 0, autoRender: false });
    const next = await service.waitForIdle(result.runId);
    assert.equal(next.status, "ready");
    assert.notEqual(next.id, source.id);
    assert.equal(next.autoMix, true);
    assert.equal(next.placements[0].assetId, "bad", "mixing must preserve the user's actual asset choice even when the name needs review");
    assert.equal(next.placements[0].duration,.1,"mix-only keeps the existing source interval instead of making a new editing decision");
    assert.deepEqual(next.events.map(e => [e.start, e.end]), source.events.map(e => [e.start, e.end]), "auto mixing must preserve Gemini timing");
    assert.equal(await fs.readFile(path.join(service.store.directory(source.id), "run.json"), "utf8"), original);
    const usage = JSON.parse(await fs.readFile(path.join(service.store.directory(next.id), "usage-report.json"), "utf8"));
    assert.equal(usage.requests.length, 0, "mixing an existing Gemini timeline requires no new model tokens");
    assert.ok(usage.elapsedMs >= 0);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

export function testCharacterVocalPriority() {
  const roarAsset = asset("voice", "吼叫 [vo_apesstonehand_roar].wav", 3.1);
  roarAsset.rmsDb = -16.5; roarAsset.peakDb = 0;
  const reaction = cue({ id: "reaction", type: "boss_hit_react", category: "other", actor: "boss", start: 1, end: 1.7,
    phase: "aftermath", description: "巨猿受击后起身，张嘴咆哮", query: "ape roar", candidates: [{ assetId: "voice", score: 1, reason: "name" }] });
  const hit = cue({ id: "hit", type: "chest_pound", category: "impact", start: 1.1, end: 1.2, phase: "contact", description: "咆哮中捶胸", query: "chest impact", candidates: [{ assetId: "hit", score: 1, reason: "name" }] });
  const hit2 = { ...hit, id: "hit2", start: 1.3, end: 1.4 };
  const recovery = cue({ id: "recover", type: "boss_recover_stance", start: 4.2, end: 5.1, phase: "motion", description: "Boss咆哮后双臂下沉恢复俯身姿势", query: "armor movement", candidates: [{ assetId: "move", score: 1, reason: "name" }] });
  const music = cue({ id: "music", category: "music", type: "music_cue", start: 0, end: 6, query: "music", candidates: [{ assetId: "music", score: 1, reason: "name" }] });
  const assets = [roarAsset, asset("hit", "chest_impact.wav", .15), asset("move", "armor_movement.wav", .8), asset("music", "music_battle_loop.wav", 10)];
  const events = [reaction, hit, hit2, recovery, music];
  const placements = createPlacements(events, assets, 6);
  const before = structuredClone(placements);
  const mixed = planAutoMix({ events, assets, duration: 6, placements });
  const voice = mixed.placements.find(p => p.eventId === reaction.id)!;
  const move = mixed.placements.find(p => p.eventId === recovery.id)!;
  const musicClip = mixed.placements.find(p => p.eventId === music.id)!;
  assert.ok(voice.gainDb >= -8, "selected roar assets must not receive ordinary foley level plus crowding attenuation");
  assert.ok(voice.duration > .7 && voice.duration <= 1.05, "the roar preserves a brief release without an unrelated long continuation");
  assert.ok(voice.gainDb + roarAsset.rmsDb! > move.gainDb - 24 + 6, "a recovery that mentions a previous roar is still secondary movement");
  assert.ok(duckGainAt(musicClip, 1.8, mixed.ducks) <= .5, "background must leave room for the vocal phrase, not just its first half second");
  assert.deepEqual(placements, before);
  assert.deepEqual(planAutoMix({ events, assets, duration: 6, placements: mixed.placements }).placements, mixed.placements);
}

export function testAttackPriorityOverlappingVocal() {
  const attack = cue({ id: "attack", type: "sword_hit", category: "impact", actor: "player", phase: "contact",
    importance: "key", start: 1, end: 1.35, description: "太刀重劈命中猩猩", query: "heavy katana attack impact",
    candidates: [{ assetId: "attack", score: 1, reason: "test" }] });
  const roar = cue({ id: "roar", type: "boss_roar", category: "other", actor: "boss", phase: "aftermath",
    importance: "key", start: 1, end: 1.8, description: "猩猩受击后大声吼叫", query: "giant ape pain roar",
    candidates: [{ assetId: "roar", score: 1, reason: "test" }] });
  const attackAsset = asset("attack", "heavy_katana_impact.wav", 1);
  attackAsset.rmsDb = -12; attackAsset.peakDb = -1;
  const roarAsset = asset("roar", "vo_giant_ape_roar.wav", 2);
  roarAsset.rmsDb = -22; roarAsset.peakDb = -6;
  const events = [attack, roar];
  const placements = createPlacements(events, [attackAsset, roarAsset], 3);
  assert.equal(isPrimaryAction(attack, placements[0], attackAsset), true, "an attack impact must be the protected foreground action");
  assert.equal(isPrimaryAction(roar, placements[1], roarAsset), false, "a vocal reaction must yield to an overlapping attack");
  const mixed = planAutoMix({ duration: 3, events, assets: [attackAsset, roarAsset], placements });
  const attackClip = mixed.placements.find(p => p.eventId === attack.id)!;
  const roarClip = mixed.placements.find(p => p.eventId === roar.id)!;
  const attackRms = attackAsset.rmsDb! + attackClip.gainDb;
  const roarRms = roarAsset.rmsDb! + roarClip.gainDb;
  assert.ok(attackRms >= roarRms + 4, "an overlapping roar must be ducked below the attack's effective level");
  assert.ok((mixed as any).primaryDucks?.length, "primary attack windows must be available for dynamic vocal ducking");
  const vocalPlacement = mixed.placements.find(p => p.eventId === roar.id)!;
  vocalPlacement.role = "foley";
  assert.match(duckFilter(vocalPlacement, mixed.primaryDucks || [], false), /volume=/,
    "an overlapping vocal must receive a primary-action duck envelope during the attack");
}

export function testLegacyAutomaticMixIsReappliedAfterRuleUpgrade() {
  assert.equal(shouldReapplySavedMixRules({ mixReport: { workflow: "sound-aware-distance-priority-duck-v4" } } as never), true,
    "saved v4 automatic mixes must be recalculated with the attack-priority rules");
  assert.equal(shouldReapplySavedMixRules({ mixReport: { workflow: "sound-aware-distance-priority-duck-v5" } } as never), false,
    "current automatic mixes must remain stable when preview is refreshed");
  assert.equal(shouldReapplySavedMixRules({} as never), false,
    "runs without a mix report must keep the existing saved-mix behavior");
}

export function testBreathingDoesNotBecomeForegroundVocal() {
  const event = cue({ id: "breath", type: "boss_idle_breath", category: "other", actor: "boss", phase: "sustain",
    importance: "detail", start: 2, end: 3, description: "猩猩待机时轻微呼吸", query: "giant ape breathing idle",
    candidates: [{ assetId: "breath", score: 1, reason: "test" }] });
  const breath = asset("breath", "vo_apeshand_groggy_breath.wav", 2);
  breath.rmsDb = -38; breath.peakDb = -17;
  const placement = createPlacements([event], [breath], 4)[0];
  assert.equal(isCharacterVocal(event, placement, breath), false, "a breathing recording must not be classified as a foreground roar");
  assert.equal(isForeground(event, placement, breath), false, "idle breathing must remain a detail layer");
  const mixed = planAutoMix({ duration: 4, events: [event], assets: [breath], placements: [placement] });
  assert.ok(mixed.placements[0].gainDb <= -6, "idle breathing must keep a restrained detail gain");
}

export function testBossLayerBudgetAndDenseChain() {
  const bossImpact = cue({ id: "boss-impact", actor: "boss", type: "ground_slam", category: "impact", phase: "contact",
    start: 1, end: 1.2, intensity: .95, description: "巨猿砸地，地面产生重击和碎石", query: "ape ground slam rock impact" });
  const layers = new LayerPlanner().planLayers(bossImpact);
  assert.ok(layers.length <= 2, "a large Boss contact gets one primary layer and at most one meaningful secondary layer");
  assert.ok(layers.filter(layer => layer.role === "texture" || layer.role === "tail").length <= 1,
    "a Boss contact must not default to both texture and tail");

  const second = { ...bossImpact, id: "boss-impact-2", start: 1.65, end: 1.85, query: "ape ground slam rock impact" };
  const index = { version: 1 as const, root: ".", generatedAt: "now", warnings: [], assets: [] };
  planAllEventCandidates([bossImpact, second], index);
  assert.ok((second.layers || []).every(layer => layer.role !== "texture" && layer.role !== "tail"),
    "dense consecutive Boss contacts keep their primary impacts but drop repeated decorative layers");

  const preplanned = cue({ id: "preplanned", actor: "boss", type: "ground_slam", category: "impact", phase: "contact",
    start: 5, end: 5.2, description: "巨猿砸地", query: "ape ground slam", layers: [
      { id: "main", role: "impact", query: "ape ground slam impact", offset: 0, candidates: [] },
      { id: "texture", role: "texture", query: "stone debris", offset: .08, candidates: [] },
      { id: "tail", role: "tail", query: "rock tail", offset: .18, candidates: [] }
    ] });
  planAllEventCandidates([preplanned], index);
  assert.ok((preplanned.layers || []).length <= 2, "Gemini-provided Boss layers are normalized to the same layer budget");
}

export function testWorkflowDensityReview() {
  const run = {
    id: "density-fixture", revision: 0, runStatus: "ready", status: "ready", progress: "ready", createdAt: "now", name: "density",
    videoPath: "video.mp4", libraryPath: ".", duration: 4, originalGainDb: -60, originalMuted: true, analysisMode: "ccswitch", warnings: [],
    scenes: [], assets: [], events: [], placements: [], autoMix: true,
    analysisReport: { workflow: "temporal", model: "gemini-4-argon", windows: 1, refinedContacts: 1, timingNote: "fixture" },
    mixReport: { workflow: "mix", extendedTails: 0, naturalTailClips: 0, adjustedClips: 0, peakConcurrency: 7, duckWindows: 1, targetLufs: -20, truePeakDb: -1.5 }
  } as never;
  const report = buildWorkflowReport(run);
  const density = report.quality.checks.find(check => check.id === "mix-density");
  assert.equal(density?.status, "review", "crowded foreground concurrency must be visible in the quality report");
}

export function testSelectiveAudioPolicy() {
  const certain = cue({ id: "certain", type: "weapon_handling", category: "foley", candidates: [{ assetId: "a", score: 10, reason: "name" }, { assetId: "b", score: 3, reason: "name" }] });
  const ambiguous = { ...certain, id: "ambiguous", candidates: [{ assetId: "a", score: 10, reason: "name" }, { assetId: "b", score: 9, reason: "name" }] };
  const key = { ...certain, id: "key", type: "player_charge", phase: "sustain" };
  const locked = { ...key, id: "locked", locked: true };
  assert.deepEqual(selectReviewEvents([certain, ambiguous, key, locked], "selective").map(e => e.id), ["key", "ambiguous"]);
  assert.deepEqual(selectReviewEvents([certain, ambiguous, key, locked], "full").map(e => e.id), ["key", "certain", "ambiguous"]);
  assert.equal(certain.candidates.length, 2, "policy must leave rule candidates for unreviewed actions intact");
}

export async function testGeminiTimingRequired() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sfx-gemini-required-"));
  const previous = { cc: process.env.SFX_USE_CCSWITCH, gemini: process.env.SFX_USE_GEMINI, model: process.env.SFX_CCSWITCH_MODEL };
  try {
    process.env.SFX_USE_CCSWITCH = "0"; process.env.SFX_USE_GEMINI = "0";
    const video = path.join(root, "v.mp4"); await fs.writeFile(video, "unread video fixture");
    const service = new SfxService(path.join(root, "output"));
    await assert.rejects(
      service.create({ videoPath: video, libraryPath: root, analysisMode: "auto" }),
      (error: unknown) => error instanceof Error && (error as { status?: number }).status === 503 && /AI 连接未就绪/.test(error.message),
      "automatic generation must fail before creating a long-running scan when AI is unavailable"
    );
    assert.equal((await service.store.list()).length, 0, "preflight failure must not leave a partial run");
    const config = path.join(root, "gateway.toml");
    await fs.writeFile(config, '[model_providers.custom]\nbase_url = "http://127.0.0.1:15721/v1"\n');
    process.env.SFX_CCSWITCH_MODEL = "gpt-fixture";
    await assert.rejects(readConfig(config), /必须使用 Gemini/);
    process.env.SFX_CCSWITCH_MODEL = "gemini-fixture";
    assert.equal((await readConfig(config)).model, "gemini-fixture");
  } finally {
    for (const [key,value] of [["SFX_USE_CCSWITCH",previous.cc],["SFX_USE_GEMINI",previous.gemini],["SFX_CCSWITCH_MODEL",previous.model]]) { if (value === undefined) delete process.env[key!]; else process.env[key!] = value; }
    await fs.rm(root, { recursive: true, force: true });
  }
}

export function testDirectorFocusSeparatesVisibleMotionFromForeground() {
  const make = (id: string, type: string, start: number, category: "foley" | "whoosh", importance: "key" | "support" = "key") => EventSchema.parse({
    id, start, end: start + .18, type, phase: "motion", actor: "boss", category,
    description: type === "weapon_swing" ? "Boss连续挥动武器" : "Boss恢复姿态与装甲摩擦",
    query: type === "weapon_swing" ? "weapon swing" : "armor recovery foley",
    confidence: .9, source: "vision", candidates: [], requiresHumanReview: true, importance
  });
  const events = [
    make("s1", "weapon_swing", 1, "whoosh"),
    make("r1", "recover", 1.28, "foley"),
    make("r2", "recover", 1.56, "foley"),
    EventSchema.parse({ id: "hit", start: 1.8, end: 2, type: "weapon_hit", phase: "contact", actor: "boss", category: "impact", description: "Boss命中目标", query: "weapon hit", confidence: .9, source: "vision", candidates: [], requiresHumanReview: true, importance: "key", contactOutcome: "hit", contactTime: 1.9 })
  ];
  const result = applyDirectorFocus(events);
  assert.deepEqual(result.events.map(e => e.id), ['s1','r1','hit']);
  assert.equal(result.events[0].importance, 'key', '挥击不与回摆合并');
  assert.equal(result.events[1].importance, 'support');
  assert.equal(result.events[1].end, events[2].end);
  assert.equal(events[1].importance, 'key', '原始识别记录不被改写');
  const drag = {...events[1], description:'重甲持续拖擦', query:'plate crush armor', direction:{kind:'foley' as const,db:-5}, end:2.4};
  const next = {...drag,id:'drag2',start:1.88,end:3,description:'继续拖擦铠甲',query:'plate scrape armor'};
  const landing = {...events[3],id:'land',type:'land',contactOutcome:undefined,contactTime:undefined};
  const merged = applyDirectorFocus([drag,landing,next]);
  assert.deepEqual(merged.events.map(e => [e.id,e.end]),[['r1',3],['land',2]]);
  assert.equal(merged.events[0].importance,'key');
  assert.equal(applyDirectorFocus([drag,events[3],next]).events.length,3,'新的攻击中断前一段摩擦');
  for(const separate of [{actor:'other'},{locked:true},{source:'manual' as const},{descriptionRequirementIds:['keep']},
    {description:'再次拖擦铠甲'},{description:'持续摩擦布料',query:'cloth scrape'},{candidates:[{assetId:'chosen',score:1,reason:'已选'}]}]) {
    assert.equal(applyDirectorFocus([drag,{...next,...separate}]).events.length,2);
  }
  const extra = {...next,direction:{...next.direction,focus:'omit' as const},description:'衣甲轻响'};
  assert.deepEqual(applyDirectorFocus([extra]).omitted,[extra.id]);
  for (const keep of [{source:'manual' as const},{locked:true},{descriptionRequirementIds:['keep']},{evidence:'镜头主体'},
    {description:'主角挥击'},{category:'impact' as const},{sourceAttackEventId:'a'}]) {
    assert.equal(applyDirectorFocus([{...extra,...keep}]).events.length,1);
  }
  const chain = {...drag,description:'链节展开',query:'chain rattle'};
  const settle = {...next,description:'链节绷紧',query:'chain rattle'};
  assert.equal(applyDirectorFocus([chain,settle]).events.length,2,'材质相同但转折不同');
}
