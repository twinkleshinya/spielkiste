import type { AudioAsset, AudioLibraryIndex, SoundEvent, SoundPlacement } from "./models.js";
import { scopeProjectStyleProfile, type ProjectStyleRecipe, type StyleProfile } from "./CreativeBrief.js";

const SKILL_SCENE_PATTERN = /(?:技能|普攻|攻击|施法|受击|命中|大招|连招|战斗|交战|cast|dmg|atk|skill_)/i;
function hasTerm(text:string,terms:string[]|undefined){const normalized=text.normalize("NFKC").toLowerCase();return Boolean(terms?.some(term=>normalized.includes(term.normalize("NFKC").toLowerCase())));}
const NON_SKILL_SCENE_PATTERN = /(?:主城|城镇|创角|登录|养成|UI|界面|弹窗|点击|卷轴|日常交互)/i;

export function resolveProjectRecipe(input?: { styleProfile?: StyleProfile; referenceStyles?: { profile: StyleProfile }[] }): ProjectStyleRecipe | undefined {
  if (input?.styleProfile?.projectPolicy?.recipe) return input.styleProfile.projectPolicy.recipe;
  return input?.referenceStyles?.map(r => r.profile.projectPolicy?.recipe).find(Boolean);
}

export function isNonSkillSceneContext(input: { videoDescription?: string; soundRequirements?: string; events?: Pick<SoundEvent, "category" | "type" | "description" | "query" | "actor">[]; styleProfile?:StyleProfile; referenceStyles?:{profile:StyleProfile}[] }): boolean {
  const text = [input.videoDescription, input.soundRequirements].filter(Boolean).join(" ");
  const context=resolveProjectRecipe(input)?.context;
  if (text && (SKILL_SCENE_PATTERN.test(text)||hasTerm(text,context?.skillTerms))) return false;
  if (text && (NON_SKILL_SCENE_PATTERN.test(text)||hasTerm(text,context?.nonSkillTerms))) return true;
  const events = input.events || [];
  if (!events.length) return false;
  const skillEvents = events.filter(e => {
    const evText = `${e.type} ${e.description || ""} ${e.query || ""} ${e.actor || ""}`;
    return (e.category === "impact" || e.category === "whoosh" || /cast|attack|slash|hit|slam|skill/i.test(e.type))
      && !(/^ui_|^amb|突破|修炼|弹窗|点击/i.test(evText)||hasTerm(evText,context?.nonSkillEventTerms));
  });
  return skillEvents.length === 0;
}

export function projectRecipeSearchAdjustment(
  asset: Pick<AudioAsset, "fileName" | "relativePath" | "acoustics">,
  index: Pick<AudioLibraryIndex, "styleProfile" | "referenceStyles" | "videoDescription" | "soundRequirements" | "audioOutputMode">,
  context?: Partial<Pick<SoundEvent, "actor" | "category" | "type" | "description" | "query" | "phase" | "evidence">>,
  role?: string
): { bonus: number; penalty: number; reasons: string[] } {
  const baseProfile = index.styleProfile?.projectPolicy ? index.styleProfile : index.referenceStyles?.find(r => r.profile.projectPolicy)?.profile;
  const recipe = baseProfile?.projectPolicy?.recipe;
  if (!baseProfile?.projectPolicy || !recipe) return { bonus: 0, penalty: 0, reasons: [] };

  const scoped = scopeProjectStyleProfile(baseProfile, {
    videoDescription: index.videoDescription,
    soundRequirements: index.soundRequirements,
    audioOutputMode: index.audioOutputMode,
    event: context
  });
  const fileText = `${asset.fileName} ${asset.relativePath}`.normalize("NFKC").toLowerCase();
  const evText = `${context?.type || ""} ${context?.description || ""} ${context?.query || ""} ${context?.evidence || ""}`.normalize("NFKC").toLowerCase();
  let bonus = 0, penalty = 0;
  const reasons: string[] = [];

  const isEventNonSkill = Boolean(
    context && (
      context.actor === "ui" ||
      context.category === "ambience" ||
      context.category === "music" ||
      /^ui_|^amb|突破|修炼|弹窗|点击/i.test(evText)||hasTerm(evText,recipe.context?.nonSkillEventTerms)
    ) && !(SKILL_SCENE_PATTERN.test(`${index.videoDescription || ""} ${index.soundRequirements || ""} ${evText}`)||hasTerm(`${index.videoDescription || ""} ${index.soundRequirements || ""} ${evText}`,recipe.context?.skillTerms))
  );

  // 1. Non-skill isolation: penalize combat skill assets (skill_*, kill_*, weapon_*) in non-skill scenes/events
  if (isEventNonSkill && (/(?:^|[\\/_\s-])(?:k?ill|skill|weapon)_[a-z0-9_]+/i.test(fileText)||hasTerm(fileText,recipe.context?.combatAssetPrefixes))) {
    penalty += 18;
    reasons.push("项目配方：非技能场景隔离战斗技能资产");
  }

  // 2. Per-skill exact cue and branch prefix boost when in a skill scene
  const matchedSkills = scoped?.projectPolicy?.skills || [];
  if (matchedSkills.length) {
    const exactCue = matchedSkills.flatMap(s => s.cues).find(cue => fileText.includes(cue.toLowerCase()));
    if (exactCue) {
      bonus += 14;
      reasons.push(`项目单技能配方命中：${exactCue}`);
    }
  }
  const activeBranches = new Set([
    ...(scoped?.projectPolicy?.rules || []).map(r => r.branch).filter((b): b is string => Boolean(b)),
    ...matchedSkills.map(s => s.branch)
  ]);
  for (const branch of activeBranches) {
    const prefixes = recipe.branchPrefixes[branch] || [];
    const matchedPrefix = prefixes.find(p => fileText.includes(p.toLowerCase()));
    if (matchedPrefix) {
      bonus += 6;
      reasons.push(`项目分支配方(${branch})：${matchedPrefix}`);
      break;
    }
  }
  // Penalize cross-branch skill prefixes when a specific branch is active
  if (activeBranches.size > 0 && !activeBranches.has("resident")) {
    for (const [branch, prefixes] of Object.entries(recipe.branchPrefixes)) {
      if (activeBranches.has(branch)) continue;
      if (prefixes.some(p => fileText.includes(p.toLowerCase()))) {
        penalty += 10;
        reasons.push(`项目分支隔离：排除其他职业前缀(${branch})`);
        break;
      }
    }
  }

  // 3. 项目 phase suffix alignment (_cast / _rls / _dmg / _hit / _buff)
  if (context && context.category !== "music" && context.category !== "ambience" && !isEventNonSkill) {
    const phase = (context.phase || "").toLowerCase();
    const wantedPhase =
      phase === "contact" || role === "impact" || /命中|受击|击中|砸|锤|hit|impact|dmg/i.test(evText) ? "contact"
      : /buff|增益|护盾|盾|状态|加持/i.test(evText) ? "buff"
      : phase === "preparation" || /施法|起手|启动|释放|蓄力|召唤|cast|rls/i.test(evText) ? "preparation"
      : undefined;
    if (wantedPhase && recipe.phaseSuffixes[wantedPhase]?.some(s => fileText.includes(s.toLowerCase()))) {
      bonus += 4.5;
      reasons.push(`项目阶段后缀对齐(${wantedPhase})`);
    }
    if (wantedPhase === "contact" && /(?:_cast|_buff)(?:\b|_)/i.test(fileText) && !/(?:_dmg|_hit)(?:\b|_)/i.test(fileText)) {
      penalty += 9;
      reasons.push("项目阶段校验：受击点避免纯施法/增益后缀");
    } else if (wantedPhase === "preparation" && /(?:_dmg|_hit)(?:\b|_)/i.test(fileText) && !/(?:_cast|_rls)(?:\b|_)/i.test(fileText)) {
      penalty += 9;
      reasons.push("项目阶段校验：起手施法点避免纯受击后缀");
    }
  }

  // Project-specific words and cue mappings stay in the private recipe.
  for(const rule of recipe.searchRules||[]){
    if(rule.eventTerms?.length&&!hasTerm(evText,rule.eventTerms))continue;
    if(!hasTerm(fileText,rule.assetTerms)||hasTerm(fileText,rule.assetExcludeTerms))continue;
    bonus+=rule.bonus;penalty+=rule.penalty;reasons.push(rule.reason);
  }

  // 5. Measured acoustic spectral preference (warm low-mid/mid, penalize harsh high-frequency clutter in resident/UI/ambience)
  if (asset.acoustics && (isEventNonSkill || context?.category === "ambience" || context?.actor === "ui")) {
    if (asset.acoustics.centroid > recipe.acoustics.maxCentroidHz) {
      penalty += 6;
      reasons.push(`项目频谱配方：质心 ${asset.acoustics.centroid}Hz 偏亮刺，优先温润中低频`);
    } else if (
      asset.acoustics.centroid >= recipe.acoustics.preferredCentroidRangeHz[0] &&
      asset.acoustics.centroid <= recipe.acoustics.preferredCentroidRangeHz[1]
    ) {
      bonus += 2.5;
      reasons.push(`项目频谱配方：温润频段(${asset.acoustics.centroid}Hz)`);
    }
  }

  return { bonus, penalty, reasons };
}

export function projectRecipeTargetLevel(
  recipe: ProjectStyleRecipe,
  event: SoundEvent | undefined,
  placement: SoundPlacement,
  asset?: Pick<AudioAsset, "fileName" | "relativePath">
): { targetRmsDb: number; tier: string } | undefined {
  const evText = `${event?.type || ""} ${event?.description || ""} ${event?.query || ""} ${asset?.fileName || ""}`.toLowerCase();
  if (placement.category === "music") {
    return { targetRmsDb: recipe.inGameMix.bgmPadBedRmsDb + (event?.intensity ?? 0.5) * 2.5, tier: "project-bgm-pad-bed" };
  }
  if (placement.category === "ambience") {
    return { targetRmsDb: recipe.inGameMix.ambientBedRmsDb, tier: "project-ambient-bed" };
  }
  for(const rule of recipe.levelRules||[]){
    if(rule.terms?.length&&!hasTerm(evText,rule.terms))continue;
    if(rule.actors?.length&&!rule.actors.includes(event?.actor||''))continue;
    return {targetRmsDb:recipe.inGameMix[rule.target],tier:rule.tier};
  }
  if(event?.actor==='ui'||/^ui_/.test(event?.type||''))return {targetRmsDb:recipe.inGameMix.ordinaryUiClickRmsDb,tier:'project-ordinary-ui-click'};
  return undefined;
}
