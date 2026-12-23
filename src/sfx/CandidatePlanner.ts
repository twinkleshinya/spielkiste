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

/** Literal retrieval only. The director supplies the search terms; the index
 * cannot create synonyms, infer actions, assign relevance or choose a winner. */
export function modelSearch(index:AudioLibraryIndex) {
  const normalize=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/\\/g,'/');
  const paths=(index.libraryPreferences||[]).map(p=>({...p,key:normalize(p.path).replace(/\/+$/,'')+'/'}));
  const catalog=eligibleAssets(index.assets,index).filter(a=>a.usable).map(a=>{
    const key=normalize(a.relativePath), full=normalize(a.path);
    const priority=paths.filter(p=>full.startsWith(p.key));
    const family=normalize(a.fileName).replace(/\s*\[[\da-f]{6,}(?:\.wem)?\]/g,'').replace(/\.[^.]+$/,'').replace(/(?:[_ .-]+(?:\d+|[a-z]))+$/,'');
    const tokenLine=' '+normalize(a.fileName).replace(/[^\p{L}\p{N}]+/gu,' ')+' ';
    return {a,key,family,tokenLine,music:!!a.musicOnly||isMusicAsset(a),priority};
  });
  return (event:SoundEvent,limit:number=SFX_WORKFLOW.independent.searchLimit)=>{
    if(event.descriptionAllowed===false){event.layers=[];event.candidates=[];return event;}
    if(!event.layers?.length)event.layers=[{id:`model-${event.id}`,role:event.category==='music'?'music':event.category==='ambience'?'ambience':event.category==='impact'?'impact':event.category==='whoosh'?'whoosh':'foley',query:event.query||event.description,offset:0,candidates:[]}];
    const keywords=keywordPreferencesFor(event,index.keywordPreferences||[]).map(p=>({...p,key:normalize(p.keyword)}));
    for(const layer of event.layers){
      const existing=new Map(layer.candidates.map(c=>[c.assetId,c]));
      // Search the model's independent phrases separately. Counting all words
      // together lets a ubiquitous material drown out specific functional names.
      const phrases=[...new Set(normalize(layer.query||event.query).split('|').map(q=>q.trim()).filter(Boolean))].slice(0,2);
      const pools=phrases.map(phrase=>{
        const terms=[...new Set(phrase.match(/[\p{L}\p{N}]+/gu)||[])].slice(0,12);
        const rows=Array.from({length:terms.length+1},()=>({all:[] as typeof catalog,preferred:[] as typeof catalog,keywords:[] as typeof catalog}));
        for(const row of catalog){
          if((event.category==='music')!==row.music||!row.a.usable)continue;
          const count=terms.reduce((n,t)=>n+Number(row.key.includes(t)),0);
          if(!count)continue;
          const bucket=rows[count];
          bucket.all.push(row);
          if(row.priority.length)bucket.preferred.push(row);
          if(keywords.some(k=>row.key.includes(k.key)))bucket.keywords.push(row);
        }
        const seen=new Set<string>(); const picks:typeof layer.candidates=[];
        const families=new Set<string>();
        const take=(group:typeof catalog,capacity:number,distinct=false)=>{
          let added=0;
          const add=(item:typeof catalog[number])=>{
            if(seen.has(item.a.id)||(distinct&&families.has(item.family))||picks.length>=limit||added>=capacity)return;
            seen.add(item.a.id);families.add(item.family);added++;
            const matches=terms.filter(t=>item.key.includes(t)),prefs=[...item.priority.map(p=>`优先目录（权重${p.weight}）`),...keywords.filter(k=>item.key.includes(k.key)).map(k=>`关键词 ${k.keyword}（权重${k.weight}）`)];
            picks.push({assetId:item.a.id,score:0,reason:`模型检索 ${matches.join(' ')}；${prefs.join('、')}；备选，等待模型判断`});
          };
          if(!group.length||capacity<=0||picks.length>=limit)return;
          for(let i=0;i<Math.min(capacity,group.length);i++)add(group[Math.floor(i*group.length/Math.min(capacity,group.length))]);
          for(const row of group){if(added>=capacity||picks.length>=limit)break;add(row);}
        };
        const quota=Math.max(1,Math.floor(limit/4));
        const positive=rows.slice(1).reverse();
        // Give the model different filename families before the numbered takes of
        // the same recording. Reserve literal matches for individual terms too:
        // otherwise one frequent compound can occupy the entire measured window.
        const window=Math.ceil(Math.min(limit,SFX_WORKFLOW.independent.manifestSize)/phrases.length);
        // Exact tokens in the filename must get a chance alongside substrings
        // (which are still useful for concatenated game asset identifiers).
        const exact=rows[terms.length].all.filter(r=>terms.every(t=>r.tokenLine.includes(' '+t+' ')));
        take(exact,Math.ceil(window/4),true);
        const reserve=(key:'preferred'|'keywords',n:number)=>{
          const until=picks.length+n;
          for(const r of positive){take(r[key],until-picks.length,true);if(picks.length>=until)break;}
        };
        if(keywords.length)reserve('keywords',Math.ceil(window/4));
        if(paths.length)reserve('preferred',Math.ceil(window/4));
        for(const r of positive){take(r.all,Math.ceil(window*.65)-picks.length,true);if(picks.length>=window*.65)break;}
        const perTerm=Math.max(1,Math.ceil((window-picks.length)/Math.max(1,terms.length)));
        for(const term of terms)take(rows[1].all.filter(r=>r.key.includes(term)),perTerm,true);
        for(const r of positive)take(r.all,Math.min(quota,limit-picks.length),true);
        // Only after distinct names are exhausted, allow alternate takes.
        for(const r of positive){take(r.keywords,quota);take(r.preferred,quota);if(picks.length>=Math.ceil(limit/2))break;}
        for(const r of positive){take(r.all,Math.ceil(limit/2));if(picks.length>=limit)break;}
        for(const r of positive)take(r.all,limit-picks.length);
        return picks;
      });
      const merged=new Map<string,(typeof layer.candidates)[number]>();
      for(let n=0;n<limit&&merged.size<limit;n++){
        for(const pool of pools){
          const hit=pool[n];
          if(hit&&!merged.has(hit.assetId)&&merged.size<limit)merged.set(hit.assetId,hit);
        }
      }
      const picks=[...merged.values()];
      // An empty literal result requires another model query, not unrelated random files.
      if(existing.size){
        const allowed=new Set(catalog.filter(r=>r.a.usable&&r.music===(event.category==='music')).map(r=>r.a.id));
        layer.candidates=[...new Map([...existing.values(),...picks].filter(c=>allowed.has(c.assetId)).map(c=>[c.assetId,c])).values()].slice(0,limit);
      }else layer.candidates=picks;
      layer.alternatives=undefined;
    }
    event.candidates=event.layers.flatMap(l=>l.candidates).slice(0,limit);return event;
  };
}
export function planModelCandidateManifest(event:SoundEvent,index:AudioLibraryIndex,limit:number=SFX_WORKFLOW.independent.searchLimit){return modelSearch(index)(event,limit);}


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
