import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CcSwitchVisionProvider } from "../src/sfx/CcSwitchVisionProvider.js";
import { CcSwitchAudioProvider } from "../src/sfx/CcSwitchAudioProvider.js";
import { requestModelPlan, selectModel } from "../src/sfx/AstraSelector.js";
import { ASTRA_MODEL } from "../src/sfx/WorkflowPolicy.js";
import type { AudioLibraryIndex, SoundEvent } from "../src/sfx/models.js";

function envWith(values: Record<string, string | undefined>) {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  };
}

function asset(id: string, fileName = "yetuga_roar.wav") {
  return {
    id, path: `D:/SfxLibrary/yetuga/${fileName}`, relativePath: `yetuga/${fileName}`, fileName,
    size: 10, mtimeMs: 1, tags: [], usable: true, duration: 2, channels: 2, sampleRate: 48000,
    onset: .02, peakDb: -3, rmsDb: -20,
    acoustics: { version: 1 as const, fingerprint: id, sampledStart: 0, sampledDuration: 2,
      energyEnd: .2, activeDuration: 1.2, centroid: 600, bands: [1, 2], envelope: [1, .2], label: "roar", attackTime: .02, rms90Db: -18 }
  };
}

function event(assetId: string): SoundEvent {
  return {
    id: "e1", start: 1, end: 1.6, type: "boss_roar", actor: "boss", phase: "vocal",
    category: "other", description: "猩猩吼叫", query: "roar vocal", confidence: .9, source: "vision",
    candidates: [{ assetId, score: 0, reason: "model manifest" }], requiresHumanReview: true,
    layers: [{ id: "main", role: "foley", query: "roar vocal", offset: 0,
      candidates: [{ assetId, score: 0, reason: "model manifest" }] }]
  } as SoundEvent;
}

export async function testSelectedModelOwnsEveryGatewayRequest() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "spielkiste-model-route-"));
  const thumbnail = path.join(root, "frame.jpg");
  await fs.writeFile(thumbnail, "fixture-frame");
  const restore = envWith({
    SFX_CCSWITCH_BASE_URL: "http://gateway.test/v1",
    SFX_CCSWITCH_BEARER: undefined,
    SFX_CCSWITCH_MODEL: "gemini-4-argon",
    SFX_CCSWITCH_WIRE_API: "chat_completions",
    SFX_CCSWITCH_REASONING_EFFORT: "max",
    SFX_AI_CONFIG_PATH: path.join(root, "missing-config.json")
  });
  const previousFetch = globalThis.fetch;
  const calls: any[] = [];
  let returnedModel: string | undefined;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    const content = body.messages?.[0]?.content || body.input?.[0]?.content || [];
    const hasAudio = Array.isArray(content) && content.some((part: any) => part.type === "input_audio");
    return Response.json({
      model: returnedModel || body.model,
      choices: [{ message: { content: JSON.stringify(hasAudio ? { assets: [] } : body.model === ASTRA_MODEL ? { picks: [] } : { events: [] }) } }]
    });
  };
  try {
    const vision = new CcSwitchVisionProvider("gemini-4-argon", "max");
    await vision.analyzeFrames([{ start: 0, end: 1, thumbnail }], "返回事件JSON");
    const audio = new CcSwitchAudioProvider("gemini-4-argon", "max");
    await audio.choose([], undefined, []);
    assert.deepEqual(calls.map(call => call.model), ["gemini-4-argon", "gemini-4-argon"], "Gemini 视觉和选材请求必须使用所选 Gemini");

    calls.length = 0;
    process.env.SFX_CCSWITCH_MODEL = ASTRA_MODEL;
    await requestModelPlan("返回空选材", ASTRA_MODEL, "max");
    assert.deepEqual(calls.map(call => call.model), [ASTRA_MODEL], "Astra 选材请求必须使用 Astra");

    calls.length = 0;
    process.env.SFX_CCSWITCH_MODEL = "gemini-4-argon";
    returnedModel = "gemini-4-argon";
    await assert.rejects(
      requestModelPlan("返回空选材", ASTRA_MODEL, "max"),
      /模型路由不一致|网关未返回所请求|网关未确认模型路由一致/,
      "网关返回错误型号时必须失败，不能静默切换"
    );
  } finally {
    globalThis.fetch = previousFetch;
    restore();
    await fs.rm(root, { recursive: true, force: true });
  }
}

export async function testSelectedModelReceivesFullUserBriefAndCandidatePreferences() {
  const a = asset("a");
  const e = event(a.id);
  const index = {
    version: 1 as const, root: "D:/SfxLibrary", generatedAt: "now", assets: [a], warnings: [],
    audioOutputMode: "sfx" as const, videoDescription: "猩猩抬手后吼叫", soundRequirements: "只要吼叫，声音要远且低沉",
    style: "暗黑奇幻", referenceWorks: ["第一狂战士：卡赞"], libraryRootNames: ["SfxLibrary"],
    libraryPreferences: [{ path: "D:/SfxLibrary/yetuga", weight: 5 }],
    keywordPreferences: [{ keyword: "yetuga", weight: 4, scope: "boss" as const }],
    excludedKeywords: ["metal"], excludedLibraryPaths: [], libraryCount: 1, libraryPathCount: 1,
    excludedLibraryCount: 0
  } as unknown as AudioLibraryIndex;
  let prompt = "";
  const report = await selectModel([e], index, {
    brief: index, outputDir: await fs.mkdtemp(path.join(os.tmpdir(), "spielkiste-model-brief-")),
    cacheDir: await fs.mkdtemp(path.join(os.tmpdir(), "spielkiste-model-brief-cache-"))
  }, "gemini-4-argon", "max", async value => {
    prompt = value;
    return { picks: [{ task: 0, pick: 0, trimDb: -2 }] };
  });
  assert.match(prompt, /猩猩抬手后吼叫/);
  assert.match(prompt, /只要吼叫，声音要远且低沉/);
  assert.match(prompt, /暗黑奇幻/);
  assert.match(prompt, /第一狂战士/);
  assert.match(prompt, /yetuga/);
  assert.match(prompt, /priority-1/);
  assert.match(prompt, /sfx/);
  assert.equal(report.model, "gemini-4-argon");
  assert.equal(report.selectedLayers, 1, "最终素材应由模型决定");
  assert.equal(report.decisions[0].basis, "model-decision");
}

export async function testAstraAudioProviderCannotSilentlyUploadOrSwitch() {
  const previousFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; return Response.json({ model: "gemini-4-argon", choices: [{ message: { content: "{}" } }] }); };
  try {
    const provider = new CcSwitchAudioProvider(ASTRA_MODEL, "max");
    await assert.rejects(() => provider.choose([], undefined, []), /Astra 不接受素材音频或名称/);
    assert.equal(requests, 0, "Astra 不能偷偷走 Gemini 音频上传选材");
  } finally {
    globalThis.fetch = previousFetch;
  }
}



