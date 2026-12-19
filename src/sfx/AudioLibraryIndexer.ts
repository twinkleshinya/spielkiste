import {intentRanker} from './DirectedIntent.js';
import { projectRecipeSearchAdjustment } from "./ProjectStyleRecipe.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { AudioAsset, AudioLibraryIndex } from "./models.js";
import { runFfmpeg } from "./FfmpegBinaries.js";
import {keywordPreferenceResolver,pathPreferenceResolver,preferredSearchQuery,referenceStylesFor,type PreferenceContext} from "./LibraryPreferences.js";
import {SFX_WORKFLOW} from "./WorkflowPolicy.js";
import {assetExclusionReasonResolver} from "./AssetExclusions.js";
import {scanWindowsLibrary} from "./WindowsLibraryScan.js";

type AudioMetadata = { duration: number; channels?: number; sampleRate?: number };
export async function probeAudio(file: string): Promise<AudioMetadata> {
  const { stdout } = await runFfmpeg(["__ffprobe__", "-v", "error", "-show_format", "-show_streams", "-of", "json", file], { });
  const data = JSON.parse(stdout);
  const audio = data.streams?.find((s: { codec_type: string }) => s.codec_type === "audio");
  const duration = Number(audio?.duration ?? data.format?.duration);
  if (!audio || !Number.isFinite(duration) || duration <= 0) throw new Error("未检测到有效音频");
  return { duration, channels: Number(audio.channels), sampleRate: Number(audio.sample_rate) };
}
const aliases: Array<[string, string]> = [
  ["木门", "wood door"], ["开门", "door open"], ["关门", "door close"], ["打开", "open"], ["关闭", "close"],
  ["脚步", "footstep"], ["步行", "footstep"], ["奔跑", "run footstep"], ["碰撞", "impact hit"], ["落地", "land impact"],
  ["爆炸", "explosion"], ["雨", "rain"], ["风", "wind"], ["火焰", "fire"], ["水", "water"], ["街道", "street"],
  ["环境", "ambience"], ["氛围", "ambience"], ["室内", "room interior"], ["转场", "whoosh transition"], ["挥", "whoosh"],
  ["金属", "metal"], ["木", "wood"], ["玻璃", "glass"], ["汽车", "car"], ["机械", "machine"], ["枪", "gun"],
  ["施法", "cast spell magic"], ["法术", "cast spell magic"], ["释放", "cast release"], ["蓄力", "charge power up"], ["充能", "charge power up"],
  ["挥砍", "swing slash whoosh"], ["斩击", "slash sword"], ["挥刀", "sword swing"], ["挥拳", "fist swing punch"], ["破空", "whoosh swish"],
  ["命中", "hit impact strike"], ["击中", "hit impact strike"], ["重击", "heavy hit impact thud"], ["砸地", "ground smash impact"], ["碎石", "rock debris rubble"],
  ["投掷", "throw launch whoosh"], ["飞行", "fly flight whoosh"], ["吼叫", "roar growl grunt bellow vocal"], ["低吼", "growl grunt roar vocal"], ["叫声", "vocal cry roar grunt"], ["咆哮", "roar growl monster"], ["怒吼", "roar growl monster"], ["火花", "spark metal"],
  ["施放", "cast spell magic"], ["技能", "skill cast"], ["能量", "energy magic"], ["冲击", "impact hit blast"], ["爆发", "burst explosion blast"],
  ["spell", "cast magic"], ["magic", "cast spell"], ["channel", "cast charge"], ["charging", "charge"], ["swing", "whoosh slash"], ["slash", "swing hit"], ["strike", "hit impact"], ["thud", "impact hit"],
  ["body", "body movement foley"], ["shift", "body movement turn weight"], ["movement", "body movement foley"], ["move", "body movement foley"], ["limb", "arm movement foley"], ["lower", "arm movement down"], ["turn", "body turn movement"], ["prowl", "creature movement footstep"], ["stalk", "creature movement footstep"], ["step", "footstep movement"], ["walk", "footstep movement"], ["idle", "idle movement body foley"], ["heavy", "heavy movement foley"], ["monster", "creature movement foley"],
  ["environment", "ambience outdoor"], ["outdoor", "ambience wind"], ["wasteland", "ambience wind"], ["monster", "creature"], ["gorilla", "ape monster"], ["rock", "stone debris"],
  ["opening", "open"], ["closing", "close"], ["footsteps", "footstep"], ["wooden", "wood"], ["ambient", "ambience"], ["casting", "cast"], ["spellcasting", "cast spell"], ["sfx", "sound effect"]
];
const semanticAliases: Array<[string, string]> = [
  ["boulder", "rock stone debris throw"], ["stone", "rock debris"], ["giant", "heavy large"],
  ["flying", "fly throw projectile whoosh"], ["flight", "fly projectile whoosh"], ["projectile", "throw fly whoosh"],
  ["dash", "dodge body whoosh"], ["dodge", "evade body whoosh"], ["jump", "leap body whoosh"],
  ["spin", "swirl whoosh"], ["button", "ui click"], ["click", "ui interface"], ["roar", "monster creature vocal"],
  ["fire", "flame burn explosion"], ["flash", "energy magic spark"], ["energy", "magic power charge"],
  ["heavy", "large impact thud slam"], ["ground", "earth dirt impact"], ["slam", "smash impact hit"],
  ["sword", "blade slash swing"], ["slash", "sword blade swing hit"], ["swing", "whoosh swish"],
  ["throw", "launch projectile rock whoosh"], ["impact", "hit strike smash thud"], ["hit", "impact strike"],
  ["cast", "magic spell energy"], ["charge", "power energy magic build"], ["land", "landing footstep impact"],
  ["slide", "scrape dirt movement"]
];
export function tokens(text: string): string[] {
  const original = text.toLowerCase();
  let normalized = original;
  for (const [word, expansion] of [...aliases, ...semanticAliases]) if (original.includes(word)) normalized += ` ${expansion}`;
  return [...new Set(normalized.split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 1 && !["wav", "mp3", "flac", "ogg", "m4a"].includes(t)))];
}
export function isMusicAsset(asset: Pick<AudioAsset, "relativePath" | "fileName">) {
  return /(?:^|[^a-z])(?:bgm|music|mus|ost|soundtrack|score|theme|playlist|album)(?:[^a-z]|$)|背景音乐|配乐|音乐|原声带|主题曲/i.test(`${asset.relativePath} ${asset.fileName}`);
}

const searchGroups = [
  ["cast", "casting", "spellcasting", "施法", "施放"],
  ["charge", "charging", "蓄力", "充能"],
  ["swing", "whoosh", "swish", "slash", "throw", "flying", "flight", "projectile", "挥刀", "挥砍", "破空"],
  ["impact", "hit", "strike", "smash", "slam", "命中", "击中", "砸地", "冲击"],
  ["roar", "growl", "grunt", "bellow", "howl", "snarl", "vocal", "voice", "vocalization", "scream", "吼叫", "叫声", "低吼", "咆哮", "怒吼"], ["jump", "leap", "跳跃"], ["land", "landing", "落地"],
  ["footstep", "foot", "walk", "run", "脚步"], ["warning", "iconwarning", "预警", "危险提示"], ["ui", "click", "interface", "提示"],
  ["amb", "ambience", "ambient", "environment", "环境"], ["debris", "rubble", "碎石", "碎屑"],
  ["sword", "gsword", "blade", "大剑", "长剑", "刀"], ["ape", "gorilla", "猩猩", "巨猿"],
  ["rock", "stone", "boulder", "earth", "石", "地刺"], ["wind", "风"],
  ["boss", "battle", "combat", "战斗"], ["tension", "suspense", "紧张"], ["open", "opening", "开门"], ["close", "closing", "关门"]
];
const rawWords = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1 && !/^\d+$|^[a-f0-9]{8,}$|^(wav|wem|mp3|ogg|flac|m4a|aiff|sfx|efx|com|sound|effect)$/.test(w));
export const neutralTokens = (text: string) => text.toLowerCase().split(/[^\\p{L}\\p{N}]+/u).filter(w => w.length > 1 && !/^\\d+$|^[a-f0-9]{8,}$|^(wav|wem|mp3|ogg|flac|m4a|aiff|sfx|efx|com|sound|effect)$/.test(w));
const wordPatterns=new Map<string,RegExp>();
const contains = (text: string, word: string) => {
  if(/[\u4e00-\u9fff]/.test(word))return text.includes(word);
  let pattern=wordPatterns.get(word);
  if(!pattern){if(wordPatterns.size>=2048)wordPatterns.clear();pattern=new RegExp(`(?:^|[^a-z])${word}(?:[^a-z]|$)`,"i");wordPatterns.set(word,pattern);}
  return pattern.test(text)||word.length>5&&text.includes(word);
};
export class AudioLibraryIndexer {
  constructor(private probe = probeAudio, private options: { probeMetadata?: boolean; ioConcurrency?: number; fileSystem?: Pick<typeof fs, "stat" | "readdir"> } = {}) {}
  async indexDirectory(directory: string, previous?: AudioLibraryIndex, progress?: (count: number) => void, signal?: AbortSignal): Promise<AudioLibraryIndex> {
    signal?.throwIfAborted();
    const root = path.resolve(directory);
    const io=this.options.fileSystem || fs;
    if (!(await io.stat(root)).isDirectory()) throw new Error("音效库路径必须是文件夹");
    const prior = new Map(previous?.root === root ? previous.assets.map(a => [a.path, a]) : []);
    const assets: AudioAsset[] = []; const warnings: string[] = [];
    if(process.platform==="win32"&&!this.options.fileSystem&&!this.options.probeMetadata) {
      try {
        await scanWindowsLibrary(root,file=>{
          const old=prior.get(file.path);
          if(old?.usable&&old.size===file.size&&Math.abs(old.mtimeMs-file.mtimeMs)<1)assets.push(old);
          else {const relativePath=path.relative(root,file.path);assets.push({id:createHash("sha256").update(file.path).digest("hex").slice(0,20),...file,relativePath,fileName:path.basename(file.path),tags:tokens(relativePath),usable:true});}
          progress?.(assets.length);
        },warning=>warnings.push(warning),signal);
        assets.sort((a,b)=>a.relativePath.localeCompare(b.relativePath));
        return {version:1,root,generatedAt:new Date().toISOString(),assets,warnings};
      }catch(error){
        signal?.throwIfAborted();
        if((error as NodeJS.ErrnoException).code!=="EPERM"&&(error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
        assets.length=0;warnings.length=0;
      }
    }
    // Bound SMB metadata requests across both directories and files. A serial
    // stat per recording can spend minutes waiting on a large shared library.
    const concurrency=Math.max(1,Math.min(32,Math.floor(this.options.ioConcurrency || 16)));
    const queue:Array<{file:string;directory:boolean}>=[{file:root,directory:true}];
    let cursor=0;
    const inspect=async(job:{file:string;directory:boolean})=>{
      signal?.throwIfAborted();
      const file=job.file;
      if(job.directory) {
        let entries;
        try {entries=await io.readdir(file,{withFileTypes:true});}
        catch(error){if(file===root)throw error;warnings.push("无法读取目录："+file);return;}
        signal?.throwIfAborted();
        for(const entry of entries) {
          if(entry.isSymbolicLink())continue;
          if(entry.isDirectory())queue.push({file:path.join(file,entry.name),directory:true});
          else if(entry.isFile()&&!entry.name.startsWith("._")&&/\.(wav|mp3|flac|ogg|m4a|aif|aiff|opus)$/i.test(entry.name))queue.push({file:path.join(file,entry.name),directory:false});
        }
        return;
      }
      let stat;
      try {stat=await io.stat(file);}catch{signal?.throwIfAborted();warnings.push("无法读取文件："+file);return;}
      signal?.throwIfAborted();
      const old=prior.get(file);
      if(old?.usable&&(!this.options.probeMetadata||old.duration!==undefined)&&old.size===stat.size&&old.mtimeMs===stat.mtimeMs){assets.push(old);progress?.(assets.length);return;}
      const relativePath=path.relative(root,file);
      const asset:AudioAsset={id:createHash("sha256").update(file).digest("hex").slice(0,20),path:file,relativePath,fileName:path.basename(file),size:stat.size,mtimeMs:stat.mtimeMs,tags:tokens(relativePath),usable:false};
      if(this.options.probeMetadata) {
        try {Object.assign(asset,await this.probe(file),{usable:true});}
        catch(err){asset.warning=String(err instanceof Error?err.message:err).slice(0,240);warnings.push(`${relativePath}：${asset.warning}`);}
      }else asset.usable=true;
      signal?.throwIfAborted();assets.push(asset);progress?.(assets.length);
    };
    while(cursor<queue.length) {
      signal?.throwIfAborted();
      const batch=queue.slice(cursor,cursor+concurrency);cursor+=batch.length;
      const results=await Promise.allSettled(batch.map(inspect));
      const failed=results.find((r):r is PromiseRejectedResult=>r.status==="rejected");
      if(failed)throw failed.reason;
    }
    assets.sort((a,b)=>a.relativePath.localeCompare(b.relativePath));
    signal?.throwIfAborted();
    return { version: 1, root, generatedAt: new Date().toISOString(), assets, warnings };
  }
  /** Mechanical retrieval only: hard boundaries and lexical overlap. */
  searchNeutral(index: AudioLibraryIndex, query: string, limit = 24) {
    if (limit <= 0) return [];
    const excluded = assetExclusionReasonResolver(index);
    const words = neutralTokens(query);
    const queryText = query.toLowerCase();
    const music = /\bmusic\b|\bbgm\b|\b(?:ost|soundtrack|score|theme|playlist|album)\b|背景音乐|配乐|音乐|原声带|主题曲/i.test(query);
    if (index.audioOutputMode === "sfx" && music) return [];
    const rows: Array<{asset: AudioAsset; score: number; reason: string}> = [];
    for (const asset of index.assets) {
      const allowed = music
        ? index.musicLibraryConfigured === false ? asset.musicOnly === true
          : index.musicLibraryConfigured === true ? asset.musicOnly === true : isMusicAsset(asset)
        : index.audioOutputMode === "sfx" ? !asset.musicOnly && !isMusicAsset(asset) : !asset.musicOnly;
      if (!asset.usable || excluded(asset) || !allowed) continue;
      const file = asset.fileName.toLowerCase(), rel = asset.relativePath.toLowerCase();
      const fileHits = words.filter(word => file.includes(word)), pathHits = words.filter(word => rel.includes(word));
      const score = fileHits.length * 10 + pathHits.length * 2;
      if (score > 0 || !words.length) rows.push({asset, score, reason: score > 0 ? `硬约束通过；名称/路径包含：${[...new Set([...fileHits, ...pathHits])].join("、")}` : "硬约束通过；无名称命中，交由模型按匿名声学特征判断"});
    }
    rows.sort((a, b) => b.score - a.score || a.asset.relativePath.localeCompare(b.asset.relativePath));
    if (rows.length < limit) {
      const seen = new Set(rows.map(row => row.asset.id));
      for (const asset of index.assets) {
        const allowed = music
          ? index.musicLibraryConfigured === false ? asset.musicOnly === true : index.musicLibraryConfigured === true ? asset.musicOnly === true : isMusicAsset(asset)
          : index.audioOutputMode === "sfx" ? !asset.musicOnly && !isMusicAsset(asset) : !asset.musicOnly;
        if (!asset.usable || excluded(asset) || !allowed || seen.has(asset.id)) continue;
        rows.push({asset, score: 0, reason: "硬约束通过；补充候选，名称未证明声音用途"});
        seen.add(asset.id); if (rows.length >= limit) break;
      }
    }
    return rows.slice(0, limit);
  }
  search(index: AudioLibraryIndex, query: string, limit = 3, context?:PreferenceContext) {
    if(limit<=0)return [];
    const excluded=assetExclusionReasonResolver(index);
    query=preferredSearchQuery(query,context,index.keywordPreferences);
    const preferredPath=pathPreferenceResolver(index.libraryPreferences);
    const preferredKeyword=keywordPreferenceResolver(index.keywordPreferences,context);
    const profiles=[...(index.styleProfile?[{profile:index.styleProfile}]:[]),...referenceStylesFor(context,index.referenceStyles)];
    const directed=intentRanker(context||{});
    const words = rawWords(query);
    const expanded = tokens(query);
    const queryText = query.toLowerCase();
    const music = /\bmusic\b|\bbgm\b|\b(?:ost|soundtrack|score|theme|playlist|album)\b|背景音乐|配乐|音乐|原声带|主题曲/i.test(query);
    // "仅音效" is a hard retrieval boundary. Rendering already filters
    // music placements, but search must also refuse music queries and files so
    // the analysis log cannot claim to be looking for music in this mode.
    if(index.audioOutputMode === "sfx" && music)return [];
    const groups = searchGroups.filter(group => group.some(w => contains(queryText, w)));
    const primary = groups.find(g => searchGroups.indexOf(g) < 12);
    const musicLibraryConfigured = index.musicLibraryConfigured;
    type Result={asset:AudioAsset;score:number;reason:string};
    const results:Result[]=[];
    const compare=(a:Result,b:Result)=>b.score-a.score||a.asset.relativePath.localeCompare(b.asset.relativePath);
    for(const asset of index.assets) {
      const allowedForQuery = music
        ? musicLibraryConfigured === false ? asset.musicOnly === true : musicLibraryConfigured === true ? asset.musicOnly === true : isMusicAsset(asset)
        : index.audioOutputMode === "sfx" ? !asset.musicOnly && !isMusicAsset(asset) : !asset.musicOnly;
      if(!asset.usable||excluded(asset)||!allowedForQuery)continue;
      const filename = asset.fileName.toLowerCase();
      const pathText = asset.relativePath.toLowerCase();
      const hits = words.filter(w => contains(filename, w));
      const matchedGroups = groups.filter(g => g.some(w => contains(filename, w) || contains(pathText, w)));
      // Names guide ranking, including synonyms; they cannot prove what the recording sounds like.
      const stagePenalty = !music && primary && !primary.some(w => contains(filename, w) || contains(pathText, w)) ? 8 : 0;
      const uiPenalty = !music && /\bui\b/.test(queryText) && !/\bui\b|_ui_|ui_|界面|iconwarning/i.test(`${filename} ${pathText}`) ? 8 : 0;
      const focused = words.filter(w => /^(?:gsword|chestpound|countup|skilllevel|swish|land|charge|cast)$/.test(w));
      const focusBoost = focused.filter(w => contains(filename, w)).length * 7;
      const pathHits = words.filter(w => contains(pathText, w));
      const weakHits = expanded.filter(w => contains(filename, w));
      const score = hits.length * 2 + matchedGroups.length * 2.5 + pathHits.length * .3 + weakHits.length * .08 + focusBoost
        + (music && /(?:^|[_\s])(?:main|loop|battle|boss|combat)(?:[_\s.]|$)/i.test(filename) ? 2 : 0)
        - (music && /(?:_|\b)cin(?:_|\b)|cinematic/i.test(filename) ? 3 : 0)
        - (music && /stinger|jingle|victory|defeat|\bpre\b|_pre\b/i.test(filename) ? 1.5 : 0);
      const voicePenalty = !/roar|voice|vocal|pain|growl|咆哮|叫/.test(queryText) && /(?:^|[^a-z])vo_|\bvoice\b|吼叫/i.test(filename) ? 12 : 0;
      const combatMusicBoost = music && /boss|battle|combat/.test(queryText) && /(?:^|[_\s])(?:battle|boss|combat)(?:[_\s.]|$)/i.test(filename) ? 6 : 0;
      const recipeAdj = projectRecipeSearchAdjustment(asset, index, context);
      const relevant = hits.length || matchedGroups.length || pathHits.length || weakHits.length || recipeAdj.bonus > 0;
      if(!relevant)continue;
      const vocalGroup=groups.find(g=>g.includes("roar"));
      const vocalMatch=vocalGroup?.some(w=>contains(filename,w)||contains(pathText,w));
      // grunt/roar/growl are alternate vocal labels. Literal "grunt" or "light"
      // must not outweigh the user's actor/library preference for a real roar.
      const vocalLabel=/(?:^|[^a-z])(?:vo|voice|vocal)(?:[^a-z]|$)|吼叫|叫声|咆哮/.test(filename);
      const vocalScore=vocalMatch?12+hits.filter(w=>!vocalGroup!.includes(w)&&!['light','low','deep','heavy','short','long','soft'].includes(w)).length*2+(vocalLabel?3:0)-(/foley|拟音/.test(filename)?4:0):undefined;
      const relevance=relevant?Math.max(.01,vocalScore??score-voicePenalty-stagePenalty-uiPenalty+combatMusicBoost):0;
      const preference=preferredPath(asset.path);
      const keyword=preferredKeyword(asset);
      const preferenceSteps=(preference?preference.weight-1:0)+(keyword?keyword.weight-1:0);
      const preferenceBonus=Math.min(SFX_WORKFLOW.libraryPreference.maxBonus,relevance*SFX_WORKFLOW.libraryPreference.bonusPerStep*preferenceSteps);
      const text=`${filename} ${pathText}`.normalize('NFKC');
      const matches=profiles.map(p=>({...p,hits:[...new Set(p.profile.searchTerms.flatMap(term=>term.normalize('NFKC').toLowerCase().split(/[_\s/、,，]+/u)).filter(term=>term.length>1))].filter(term=>contains(text,term))}));
      const styleHits=[...new Set(matches.flatMap(p=>p.hits))];
      const styleBonus=relevance>0?Math.min(1.5,Math.max(0,...matches.map(p=>relevance*.12*p.hits.length))):0;
      const intentBonus=directed?.(filename)??0;
      if(!Number.isFinite(intentBonus))continue;
      const finalScore=Math.max(.005, intentBonus+relevance+preferenceBonus+styleBonus+recipeAdj.bonus-recipeAdj.penalty);
      const rank={asset,score:finalScore};
      if(finalScore<=0||results.length>=limit&&compare(rank as Result,results.at(-1)!)>=0)continue;
      const result={...rank,reason: `${recipeAdj.reasons.length?`${recipeAdj.reasons.join("、")}；`:""}${styleHits.length?`风格参考：${styleHits.join("、")}；`:""}名称/同义词：${hits.join("、") || matchedGroups.map(g => g[0]).join("、") || pathHits.join("、") || weakHits.join("、")}；${stagePenalty || uiPenalty ? "名称意图不完全一致，需听取判断" : "按声音意图优先排序"}${preference?`；路径优先 ×${preference.weight}：${preference.path}（相关性优先）`:""}${keyword?`；关键词优先 ×${keyword.weight}：${keyword.keyword}（${keyword.scope}，相关性优先）`:""}`};
      // Keep only the best requested matches; never allocate/sort an entire SMB library.
      let low=0,high=results.length;
      while(low<high){const middle=(low+high)>>>1;if(compare(result,results[middle])<0)high=middle;else low=middle+1;}
      results.splice(low,0,result);if(results.length>limit)results.pop();
    }
    return results;
  }
}


