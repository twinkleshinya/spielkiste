import { isAstra, isModelDriven, ASTRA_MODEL } from './WorkflowPolicy.js';
import { requestModelPlan } from './AstraSelector.js';
import { taskSignal } from './TaskControl.js';
import { z } from 'zod';
import { creativeContext } from './CreativeBrief.js';
import {MODEL_SOUND_DESIGN_CONTRACT,TOOL_EXECUTION_CONTRACT} from './ModelSoundDesign.js';
import {edgeFades} from './ClipEdit.js';
import { ModelMixPlanSchema, round, type ModelMixPlan, type SfxRun } from './models.js';
import type { AiReasoningEffort } from './SfxAiConfig.js';

/**
 * The selected model is the only authority for source ranges and mix decisions. This module
 * validates and applies that answer; it never invents a gain, crop, layer or
 * duck relationship.
 */
const executionPlacement = ModelMixPlanSchema.shape.placements.element.extend({
  start: z.number().finite().nonnegative(),
  sourceOffset: z.number().finite().nonnegative(),
  duration: z.number().finite().positive(),
  loop: z.boolean().optional()
});
const executionPlan = ModelMixPlanSchema.extend({
  placements: z.array(executionPlacement).min(1).max(1000)
}).superRefine((value, ctx) => {
  const ids = new Set(value.placements.map(item => item.placementId));
  if (ids.size !== value.placements.length) ctx.addIssue({ code: 'custom', message: '混音方案包含重复贴片编号' });
});

function anonymousPlacement(run: SfxRun, p: SfxRun['placements'][number], index: number) {
  const event = run.events.find(e => e.id === p.eventId);
  const asset = run.assets.find(a => a.id === p.assetId);
  if (!event || !asset) throw new Error(`贴片 ${p.id} 缺少事件或素材`);
  return {
    id: p.id, index,
    // Local shell timing is intentionally omitted; Astra must choose it.
    category: p.category, role: p.role || event.category, enabled: p.enabled,
    event: {
      start: event.start, end: event.end, type: event.type, description: event.description,
      actor: event.actor || '', phase: event.phase || '', category: event.category,
      importance: event.importance || 'detail', direction: event.direction?.kind || 'other',
      designDb: event.direction?.db ?? null, focus: event.direction?.focus || null,
      distance: event.distance?.range || 'unknown', distanceDb: p.perspective?.distanceGainDb ?? 0,
      contactOutcome: event.contactOutcome || null, targetActor: event.targetActor || null
    },
    asset: {
      duration: asset.duration ?? null, onset: asset.onset ?? null, peakDb: asset.peakDb ?? null,
      rmsDb: asset.rmsDb ?? null, attackTime: asset.acoustics?.attackTime ?? null,
      energyEnd: asset.acoustics?.energyEnd ?? null, rms90Db: asset.acoustics?.rms90Db ?? null,
      centroid: asset.acoustics?.centroid ?? null, bands: asset.acoustics?.bands ?? null,
      envelope: asset.acoustics?.envelope ?? null
    }
  };
}

const planPrompt = `${MODEL_SOUND_DESIGN_CONTRACT}
${TOOL_EXECUTION_CONTRACT}
你是本片唯一的声音设计与混音决策者。工具不会替你判断、补层、改点位、改素材或推断响度。
请根据整片动作关系和每个贴片的匿名声学特征，返回可直接执行的完整混音方案：
1. 每个未锁定贴片必须返回且只能返回一次；placementId 必须原样复制。
2. 你决定 start、sourceOffset、duration、是否 loop、gainDb 和 highPassHz。start 是贴片真正开始播放的绝对秒数，不要用工具默认值；fadeIn/fadeOut 只作为建议字段返回，最终由工具按固定 5ms/80ms 边缘规则执行。
3. sourceOffset/duration 必须来自该素材时长和声学特征；不要把整段长文件当作尾音，也不要截断主体声体。所有区间必须落在视频和素材范围内。
4. 你决定所有让位关系 ducks。sourcePlacementId 是前景声，targetPlacementIds 是需要让位的贴片；没有依据就返回空数组。
5. 主击/命中/受击/吼叫/蓄力/预警按画面重要性和距离分层；可见接触和物理碎裂要有扎实主体，临界点前后保留短暂抽静与低频核心；普通脚步、衣甲、碎屑、链条轻响和尾音只能在画面有独立价值时保留并压低，否则删除或禁用。不要增加混响、变速或变调。
6. targetLufs 和 truePeakDb 只给总线技术目标，不改变相对层级。重音对齐关系为 start+attackTime-sourceOffset=画面同步点，尽量在一帧内。按实测rms90Db和峰值估算各贴片响度，避免弱声被吞。约束中指定的声音必须 enabled=true，禁用内容不得混入。每段只用一次明确起音，保留自然尾部。所有时间用秒，至多3位小数，gainDb为-60到12；fadeIn/fadeOut不要用来改变固定工具淡化规范。ducks只允许使用形如 {"sourcePlacementId":"前景id","targetPlacementIds":["背景id"],"floor":0.6,"attackSeconds":0.04,"holdSeconds":0.08,"releaseSeconds":0.2,"reason":"理由"} 的条目。
只返回 JSON：{"placements":[{"placementId":"原编号","start":0,"sourceOffset":0,"duration":0.2,"loop":false,"enabled":true,"gainDb":-6,"fadeIn":0.005,"fadeOut":0.08,"highPassHz":40,"reason":"依据"}],"ducks":[],"targetLufs":-20,"truePeakDb":-1.5,"reason":"全片混音依据"}。`;

export async function requestModelMixPlan(run: SfxRun, signal?: AbortSignal, preservePlacementIds?: ReadonlySet<string>): Promise<ModelMixPlan | undefined> {
  const preserved = preservePlacementIds || new Set<string>();
  const executable = run.placements.filter(p => !p.locked && !preserved.has(p.id));
  if (!isModelDriven(run.workflow?.requestedModel) || !executable.length) return undefined;
  const effort = (run.workflow?.reasoningEffort || 'high') as AiReasoningEffort;
  const model = run.workflow?.requestedModel || ASTRA_MODEL;
  const userBrief = {
    videoDescription: run.videoDescription,
    soundRequirements: run.soundRequirements,
    style: run.style,
    referenceWorks: run.referenceWorks,
    creativeBrief: creativeContext(run),
    descriptionConstraints: run.descriptionConstraints,
    audioOutputMode: run.audioOutputMode,
    libraryRootNames: run.libraryRootNames || run.libraryPaths?.map(value => value.split(/[\\/]/).at(-1)).filter(Boolean),
    libraryPreferences: (run.libraryPreferences || []).map((item, index) => ({ path: `priority-${index + 1}`, directory: item.path.split(/[\\/]/).at(-1), weight: item.weight })),
    keywordPreferences: run.keywordPreferences || [],
    excludedKeywords: run.excludedKeywords || [],
    excludedLibraryPathNames: (run.excludedLibraryPaths || []).map(value => value.split(/[\\/]/).at(-1)),
    libraryCount: run.assets.length,
    libraryPathCount: run.libraryPaths?.length || 1,
    excludedLibraryCount: run.excludedLibraryPaths?.length || 0
  };
  const batchSize = executable.length > 6 ? 6 : executable.length;
  const sceneTimeline = run.events.map(event => ({
    id: event.id, start: event.start, end: event.end, type: event.type,
    description: event.description, actor: event.actor || '', phase: event.phase || '',
    category: event.category, importance: event.importance || 'detail',
    distance: event.distance?.range || 'unknown', contactOutcome: event.contactOutcome || null
  }));
  const plans: z.infer<typeof executionPlan>[] = [];
  for (let offset = 0; offset < executable.length; offset += batchSize) {
    signal?.throwIfAborted();
    const batch = executable.slice(offset, offset + batchSize);
    const payload = batch.map((p, index) => anonymousPlacement(run, p, offset + index));
    const batchPrompt = [
      '你是本片唯一的声音设计与混音决策模型。当前模型：' + model + '；思考强度：' + effort + '。',
      '工具不替你判断动作、替换素材、补点位、推断响度或裁剪；你必须自己根据全片事件关系决定本批贴片的 start、sourceOffset、duration、loop、enabled、gainDb、highPassHz。',
      '优先保证可见接触、攻击、命中、受击、预警、蓄力、释放、主要落地和明确发声；没有独立画面价值的脚步、碎石、衣甲、链条、重复尾声要禁用或压低。',
      '不增加混响、变速、变调；关键接触前后保留短暂抽静和扎实低频主体。仅环境/音乐允许 loop，所有区间必须在视频和素材范围内；每个 placementId 只返回一次，不得增加或遗漏。',
      '用户要求与输出模式优先级最高：' + JSON.stringify(userBrief),
      '视频总时长：' + run.duration + ' 秒；输出模式：' + (run.audioOutputMode || 'all') + '。',
      '全片事件时间线：' + JSON.stringify(sceneTimeline),
      '当前只处理第 ' + (Math.floor(offset / batchSize) + 1) + ' 批，共 ' + Math.ceil(executable.length / batchSize) + ' 批；只返回本批次贴片。',
      '本批贴片与素材声学特征：' + JSON.stringify(payload),
      '只返回 JSON：{"placements":[{"placementId":"原编号","start":0,"sourceOffset":0,"duration":0.2,"loop":false,"enabled":true,"gainDb":-6,"fadeIn":0.005,"fadeOut":0.08,"highPassHz":40,"reason":"依据"}],"ducks":[],"targetLufs":-20,"truePeakDb":-1.5,"reason":"批次依据"}'
    ].join('\n');

    const raw = await requestModelPlan(batchPrompt, model, effort, signal || taskSignal(), 'model-mix');
    const parsed = executionPlan.parse(raw);
    const expected = new Set(payload.map(item => item.id));
    const returned = new Set(parsed.placements.map(item => item.placementId));
    if (returned.size !== expected.size || [...expected].some(id => !returned.has(id))) {
      throw new Error(`${model} 未返回当前混音批次的完整方案（${offset + 1}–${offset + batch.length}/${executable.length}）`);
    }
    plans.push(parsed);
  }
  const placements = plans.flatMap(plan => plan.placements);
  if (placements.length !== executable.length || placements.length !== new Set(placements.map(item => item.placementId)).size) {
    throw new Error(`${model} 分批混音方案合并后贴片数量不一致`);
  }
  const ducks = [...new Map(plans.flatMap(plan => plan.ducks).map(duck => [JSON.stringify(duck), duck])).values()];
  return {
    placements,
    ducks,
    targetLufs: plans.find(plan => plan.targetLufs !== undefined)?.targetLufs,
    truePeakDb: plans.find(plan => plan.truePeakDb !== undefined)?.truePeakDb,
    reason: plans.map(plan => plan.reason).filter(Boolean).join('；').slice(0, 4000),
    model,
    status: 'complete'
  };
}

export const requestAstraMixPlan = requestModelMixPlan;

export function buildAstraExecutionPlan(run: SfxRun): ModelMixPlan {
  if (!run.modelMixPlan) throw new Error(`${run.workflow?.requestedModel || '所选模型'} 尚未返回混音方案`);
  return run.modelMixPlan;
}

export function applyAstraExecutionPlan(run: SfxRun, plan: ModelMixPlan, preservePlacementIds?: ReadonlySet<string>, options: { preserveSource?: boolean } = {}) {
  const preserved = preservePlacementIds || new Set<string>();
  if (!isModelDriven(run.workflow?.requestedModel) || plan.model !== run.workflow?.requestedModel) throw new Error('混音执行方案与当前选择的模型不一致');
  const events = new Map(run.events.map(event => [event.id, event]));
  const assets = new Map(run.assets.map(asset => [asset.id, asset]));
  const rows = new Map(plan.placements.map(item => [item.placementId, item]));
  for (const p of run.placements) {
    if (p.locked || events.get(p.eventId)?.locked || preserved.has(p.id)) continue;
    const item = rows.get(p.id);
    const asset = assets.get(p.assetId);
    if (!item || !asset) throw new Error(`${run.workflow?.requestedModel || '所选模型'} 混音方案缺少贴片或素材：${p.id}`);
    const loop = item.loop === true;
    const start = item.start, sourceOffset = item.sourceOffset, duration = item.duration;
    if (start === undefined || sourceOffset === undefined || duration === undefined) throw new Error(`${run.workflow?.requestedModel || '所选模型'} 混音方案缺少源区间：${p.id}`);
    if (start + duration > run.duration + 0.001) throw new Error(`${run.workflow?.requestedModel || '所选模型'} 贴片超出视频时长：${p.id}`);
    if (!loop && asset.duration !== undefined && sourceOffset + duration > asset.duration + 0.001) throw new Error(`${run.workflow?.requestedModel || '所选模型'} 源区间超出素材时长：${p.id}`);
    if (item.fadeIn + item.fadeOut > duration + 0.001) throw new Error(`${run.workflow?.requestedModel || '所选模型'} 淡入淡出超过贴片时长：${p.id}`);
    Object.assign(p, {
      // The model owns semantic timing, source range, level and enable state.
      // Edge fades remain a fixed Spielkiste execution rule so every render has
      // the same click-free boundary treatment regardless of model output.
      ...(options.preserveSource ? {} : {
        start: round(start), sourceOffset: round(sourceOffset), duration: round(duration), loop,
        ...edgeFades(duration, !loop && asset.duration !== undefined && sourceOffset + duration < asset.duration - .001)
      }),
      enabled: item.enabled,
      gainDb: round(item.gainDb)
    });
  }
  return run;
}

export function modelDuckFilter(placementId: string, placementStart: number, placementDuration: number, plan: ModelMixPlan) {
  const windows = plan.ducks.flatMap(duck => duck.targetPlacementIds.includes(placementId) ? [{
    start: duck.sourcePlacementId,
    floor: duck.floor,
    attack: duck.attackSeconds,
    hold: duck.holdSeconds,
    release: duck.releaseSeconds
  }] : []);
  if (!windows.length) return '';
  const source = new Map(plan.placements.map(p => [p.placementId, p]));
  const ramps = windows.flatMap(item => {
    const sourcePlacement = source.get(item.start);
    if (!sourcePlacement) return [];
    const full = sourcePlacement.start;
    if (full === undefined) return [];
    const start = Math.max(0, full - item.attack);
    const hold = Math.min(full + Math.max(0, sourcePlacement.duration ?? 0) + item.hold, placementStart + placementDuration + 10);
    const end = hold + item.release;
    if (start >= placementStart + placementDuration || end <= placementStart) return [];
    const [a, f, h, e] = [start, full, hold, end].map(v => round(v - placementStart));
    return [`if(lt(t,${a}),1,if(lt(t,${f}),1-(1-${item.floor})*(t-(${a}))/${Math.max(.001, f-a)},if(lte(t,${h}),${item.floor},if(lt(t,${e}),${item.floor}+(1-${item.floor})*(t-(${h}))/${Math.max(.001,e-h)},1))))`];
  });
  return ramps.length ? `volume='${ramps.reduce((a,b) => `min(${a},${b})`)}':eval=frame` : '';
}



