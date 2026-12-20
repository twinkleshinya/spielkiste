import { AudioLibraryIndexer, isMusicAsset } from "./AudioLibraryIndexer.js";
import { AudioLibraryIndex, SoundEvent } from "./models.js";
import { LayerPlanner } from "./LayerPlanner.js";
import { assetNameAdvice, isChargeSustain, isLoopAsset, isStaticIdleEvent, isNonContactBodyMovement, isDecorativeNonContactMaterialAsset } from "./AssetIntent.js";
import { diverseCandidates } from "./CandidateDiversity.js";
import { SFX_WORKFLOW } from "./WorkflowPolicy.js";
import {keywordPreferencesFor,preferredSearchQuery,pathPreference,keywordPreferenceResolver} from "./LibraryPreferences.js";
import {eligibleAssets} from "./AssetExclusions.js";
import {taskCheckpoint} from './TaskControl.js';
import {isTargetReactionEvent} from './ContactOutcome.js';
import { isIncidentalDebris } from './SoundFocus.js';

/** Populate semantic candidates for every event while keeping ambience as its own layer. */
/**
 * Build only a mechanically bounded manifest for Astra. The model receives
 * lexical hints, but this function never picks a winner or drops a sound role.
 */
export function planModelCandidateManifest(event: SoundEvent, index: AudioLibraryIndex, limit = SFX_WORKFLOW.independent.searchLimit) {
  if (event.descriptionAllowed === false) { event.layers = []; event.candidates = []; return event; }
  // Model-driven runs receive one neutral layer per model event. Layer meaning,
  // coverage and whether the layer is needed remain model decisions.
  if (!event.layers?.length) {
    event.layers = [{
      id: `model-${event.id}`,
      role: event.category === "music" ? "music" : "foley",
      query: event.query || event.description,
      offset: 0,
      candidates: []
    }];
  }

  // This stage is deliberately mechanical. It applies only hard exclusions and
  // the selected output boundary, then builds a stable coverage manifest. It
  // does not search by action words, expand synonyms, score filenames, rank
  // priority directories, or decide which recording fits the picture. Positive
  // keywords and priority paths are passed to the model as preferences; matching
  // files are included to make those preferences visible without selecting them.
  const music = (asset: AudioLibraryIndex["assets"][number]) => asset.musicOnly === true || isMusicAsset(asset);
  const allowed = eligibleAssets(index.assets, index)
    .filter(asset => asset.usable)
    .filter(asset => event.category === "music"
      ? music(asset)
      : index.audioOutputMode === "sfx" ? !music(asset) : true);
  const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
  const literalPathMatch = (asset: AudioLibraryIndex["assets"][number], raw: string) => {
    const wanted = normalize(raw).replace(/[\\/]+$/, "");
    if (!wanted) return false;
    const full = normalize(asset.path);
    const relative = normalize(asset.relativePath);
    const base = normalize(raw.split(/[\\/]/).at(-1) || raw);
    return full === wanted || full.startsWith(wanted + "\\") || full.startsWith(wanted + "/") || relative.startsWith(base + "\\") || relative.startsWith(base + "/") || relative.includes("/" + base + "/");
  };
  const literalKeywordMatch = (asset: AudioLibraryIndex["assets"][number], raw: string) => {
    const keyword = normalize(raw).trim();
    return keyword.length > 0 && normalize(`${asset.fileName} ${asset.relativePath}`).includes(keyword);
  };
  const pathPreferences = (index.libraryPreferences || []).filter(item => item.weight > 1);
  const keywordPreferences = (index.keywordPreferences || []).filter(item => item.purpose !== "reference" && item.weight > 1);
  const pathMatches = (asset: AudioLibraryIndex["assets"][number]) =>
    pathPreferences.filter(item => literalPathMatch(asset, item.path)).sort((a, b) => b.weight - a.weight || a.path.localeCompare(b.path));
  const keywordMatches = (asset: AudioLibraryIndex["assets"][number]) =>
    keywordPreferences.filter(item => literalKeywordMatch(asset, item.keyword)).sort((a, b) => b.weight - a.weight || a.keyword.localeCompare(b.keyword));
  const ordered = [...allowed].sort((a, b) => a.id.localeCompare(b.id) || a.relativePath.localeCompare(b.relativePath));
  // Explicit user preferences must be visible to the selected model even when
  // the library is much larger than the bounded manifest. This is mechanical
  // candidate injection only; the model still makes the final choice.
  const preferred = [...allowed]
    .map(asset => ({ asset, paths: pathMatches(asset), keywords: keywordMatches(asset) }))
    .filter(item => item.paths.length || item.keywords.length)
    .sort((a, b) => {
      const aWeight = Math.max(a.paths[0]?.weight || 0, a.keywords[0]?.weight || 0);
      const bWeight = Math.max(b.paths[0]?.weight || 0, b.keywords[0]?.weight || 0);
      return bWeight - aWeight || a.asset.id.localeCompare(b.asset.id);
    });
  const selected: AudioLibraryIndex["assets"] = [];
  const seen = new Set<string>();
  const add = (asset: AudioLibraryIndex["assets"][number]) => {
    if (selected.length >= Math.max(1, limit) || seen.has(asset.id)) return;
    seen.add(asset.id); selected.push(asset);
  };
  // The tool only builds a mechanically bounded manifest. Positive paths and
  // keywords are sent to the selected model; they never locally rank or select
  // a winner. Fill the rest by deterministic uniform coverage.
  for (const item of preferred) add(item.asset);
  if (selected.length < Math.max(1, limit) && ordered.length) {
    const remaining = Math.max(1, limit) - selected.length;
    const stride = Math.max(1, Math.ceil(ordered.length / remaining));
    for (let i = 0; i < ordered.length && selected.length < Math.max(1, limit); i += stride) add(ordered[i]);
    for (const asset of ordered) add(asset);
  }
  const candidates = selected.slice(0, Math.max(1, limit));
  for (const layer of event.layers || []) {
    layer.candidates = candidates.map((asset, position) => ({
      assetId: asset.id,
      score: 0,
      reason: (() => {
        const paths = pathMatches(asset), keywords = keywordMatches(asset);
        const preference = [
          ...paths.map(item => `优先目录 ${item.path}（权重${item.weight}）`),
          ...keywords.map(item => `关键词 ${item.keyword}（权重${item.weight}）`)
        ];
        return `模型候选 ${position + 1}；仅通过输出模式、排除项和可用性硬约束${preference.length ? `；${preference.join("、")}已注入候选` : ""}；名称与声学特征交由所选模型判断`;
      })()
    }));
  }
  event.candidates = (event.layers || []).flatMap(layer => layer.candidates).slice(0, limit);
  return event;
}

export function planEventCandidates(event: SoundEvent, index: AudioLibraryIndex) {
  if(event.descriptionAllowed===false){event.layers=[];event.candidates=[];return event;}
  if (!event.direction && isTargetReactionEvent(event) && !/\bbody hit impact\b/.test(event.query)) {
    event.query = `${event.query || event.description} body hit impact`;
  }
  // A static idle pose with no visible motion is context only. Clear breathing,
  // chest movement, hair or cloth motion remains eligible and is mixed as detail
  // or support according to the visual importance returned by Gemini.
  if (isStaticIdleEvent(event)) { event.layers=[]; event.candidates=[]; return event; }
  const idleText = `${event.type} ${event.description || ""} ${event.query || ""}`;
  if (/(呼吸|喘息|breath|breathing|chest.*(?:rise|fall))/i.test(idleText)) {
    event.query = `breathing body idle ${event.query || event.description || ""}`;
  }
  if (!event.direction && isNonContactBodyMovement(event)) {
    event.query = `restrained body movement whoosh ${event.query || event.description || ""}`;
  }
  if (event.evidence?.startsWith("密集帧未确认接触") && (event.category === "impact" || event.phase === "contact")) { event.layers = []; event.candidates = []; return event; }
  const indexer = new AudioLibraryIndexer();
  const planner = new LayerPlanner();
  event.layers = planner.planLayers(event);
  if (event.source !== 'manual' && !event.locked && !event.descriptionRequirementIds?.length
    && event.layers.length > 1 && event.layers.some(layer => !['texture', 'tail'].includes(layer.role))) {
    event.layers = event.layers.filter(layer => !['texture', 'tail'].includes(layer.role)
      || !isIncidentalDebris({ ...event, type: layer.query, description: layer.query, query: layer.query }));
  }
  for (const layer of event.layers) {
    const ui = event.actor === "ui" || /^ui_|warning|telegraph/.test(event.type);
    if (ui && !/\bui\b/.test(layer.query)) layer.query = `ui ${layer.query}`;
    if (/warning|telegraph|预警/.test(`${event.type} ${event.description}`)) layer.query = "ui warning";
    if (ui && /charge.*(?:tier|level)|(?:tier|level).*charge/.test(event.type)) layer.query = "ui skilllevel countup";
    if (event.actor === "player" && /charge/.test(event.type) && !ui) layer.query = `gsword charge ${layer.query}`;
    if (event.actor === "player" && /jump|sword|slash|swing/.test(event.type) && layer.role !== "texture" && layer.role !== "tail") layer.query = `gsword ${layer.query}`;
    if(event.direction)layer.query=event.direction.kind==='warning'?`ui warning ${event.query}`:event.query;
    const explicitKeyword=keywordPreferencesFor(event,index.keywordPreferences).length>0;
    layer.query=preferredSearchQuery(layer.query,event,index.keywordPreferences);
    if (/chest.?pound|chest.?beat/.test(event.type) && event.actor === "boss" && layer.role === "impact") layer.query = "chestpound";
    const eligible = index.assets;
    const rank = (results: ReturnType<AudioLibraryIndexer["search"]>) => results.map(r => {
      const advice = assetNameAdvice(event, layer.role, r.asset);
      const decorativePenalty = isDecorativeNonContactMaterialAsset(event, r.asset) ? -14 : 0;
      return { ...r, score: Math.max(.001, r.score + advice.score + decorativePenalty), reason: `${r.reason}${decorativePenalty ? "；材质证据不足，仅作低权重点缀" : ""}${advice.warnings.length ? `；${advice.warnings.join("；")}` : ""}` };
    }).sort((a,b) => b.score-a.score);
    let results = rank(indexer.search(index, layer.query, 30,event));
    if (isChargeSustain(event)) {
      results.sort((a, b) => {
        const quality = (name: string, loop: boolean) => (loop ? 16 : 0) + (!explicitKeyword && /common|_com_|katana/.test(name) ? 8 : 0);
        return quality(b.asset.fileName, isLoopAsset(b.asset)) - quality(a.asset.fileName, isLoopAsset(a.asset)) || b.score - a.score;
      });
      const beds = rank(indexer.search({ ...index, assets: eligible.filter(isLoopAsset) }, "charge loop", 30,event));
      const full = explicitKeyword ? [] : rank(indexer.search(index, "gsword com charge", 15,event)).filter(r => /_com_charge(?:\W|_)/.test(r.asset.fileName));
      results = [...new Map([...full.slice(0, 1), ...beds.slice(0, 2), ...results].map(r => [r.asset.id, r])).values()].slice(0, 5);
    }
    layer.candidates = diverseCandidates(results, 5).map(c => ({
      assetId: c.asset.id,
      score: c.score,
      reason: c.reason
    }));
  }
  // A decorative layer needs its own material, never three copies of one hit.
  const used = new Set<string>();
  for (const layer of event.layers) {
    layer.candidates = layer.candidates.filter(c => !used.has(c.assetId));
    if (layer.candidates[0]) used.add(layer.candidates[0].assetId);
  }
  event.candidates = event.layers.flatMap(layer => layer.candidates).slice(0, 5);
  return event;
}

export function planAllEventCandidates(events: SoundEvent[], index: AudioLibraryIndex) {
  const planned = events.map(event => planEventCandidates(event, index));
  return applyDensityBudget(planned);
}

/** Yield between events so large-library ranking cannot freeze status requests. */
export async function planAllEventCandidatesResponsive(events:SoundEvent[],index:AudioLibraryIndex,signal?:AbortSignal,progress?:(message:string)=>void) {
  for(let i=0;i<events.length;i++) {
    await taskCheckpoint();
    signal?.throwIfAborted();
    progress?.(`匹配本地素材：${i+1}/${events.length} · ${events[i].description}`);
    await new Promise<void>(resolve=>setImmediate(resolve));
    planEventCandidates(events[i],index);
  }
  return applyDensityBudget(events);
}

function applyDensityBudget(planned:SoundEvent[]) {
  const denseBossContacts = planned.filter(event => {
    const text = `${event.actor || ""} ${event.type} ${event.description} ${event.query}`;
    return event.category === "impact" && (event.actor === "boss" || /ape|gorilla|猩猩|巨猿|boss/i.test(text)) && (event.phase === "contact" || /impact|slam|pound|hit|砸|捶|命中/i.test(text));
  }).sort((a, b) => a.start - b.start);
  for (const event of denseBossContacts) {
    if (!event.layers?.length) continue;
    const primary = event.layers.find(layer => layer.role === "impact") || event.layers[0];
    const secondary = event.layers.find(layer => layer !== primary && (layer.role === "tail" || layer.role === "texture"));
    event.layers = [primary, ...(secondary ? [secondary] : [])].slice(0, 1 + SFX_WORKFLOW.mix.density.bossSecondaryLayers);
    event.candidates = event.layers.flatMap(layer => layer.candidates).slice(0, 8);
  }
  for (let i = 1; i < denseBossContacts.length; i++) {
    const previous = denseBossContacts[i - 1], current = denseBossContacts[i];
    if (current.start - previous.start < SFX_WORKFLOW.mix.density.consecutiveBossGapSeconds && current.layers?.length) {
      current.layers = current.layers.filter(layer => layer.role !== "texture" && layer.role !== "tail");
      current.candidates = current.layers.flatMap(layer => layer.candidates).slice(0, 8);
    }
  }
  return planned;
}

/** Revalidate persisted picks without discarding valid previous material choices. */
export function repairEventCandidates(event: SoundEvent, index: AudioLibraryIndex) {
  if (event.locked) return;
  if (!event.layers?.length) { planEventCandidates(event, index); return; }
  const assets = new Map(eligibleAssets(index.assets,index).map(a => [a.id, a]));
  for (const layer of event.layers) layer.candidates = layer.candidates.filter(c => {
    const asset = assets.get(c.assetId);
    return asset?.usable;
  });
  if (event.layers.some(l => !l.candidates.length)) {
    const replenished = structuredClone(event);
    planEventCandidates(replenished, index);
    // Replanning creates fresh layer ids. Match by stable semantics first and
    // fall back to the layer position; using the old id here silently kept an
    // empty persisted layer forever (especially after an earlier run rejected
    // all candidates for a visible action).
    for (let i = 0; i < event.layers.length; i++) {
      const layer = event.layers[i];
      if (layer.candidates.length) continue;
      const replacement = replenished.layers?.find(candidate =>
        candidate.role === layer.role && candidate.query === layer.query
      ) || replenished.layers?.[i];
      layer.candidates = replacement?.candidates ? structuredClone(replacement.candidates) : [];
    }
  }
  event.candidates = event.layers.flatMap(l => l.candidates).slice(0, 8);
}
