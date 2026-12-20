import type { AudioAsset, SoundEvent } from "./models.js";

type IntentEvent = Pick<SoundEvent, "type" | "phase" | "query" | "category"> & Partial<Pick<SoundEvent, "description" | "evidence">>;

const token = (text: string, words: string) => new RegExp(`(?:^|[^a-z])(?:${words})(?:[^a-z]|$)`, "i").test(text);
export function isChargeSustain(event: Pick<SoundEvent, "type" | "query" | "phase" | "actor">) {
  return event.actor !== "ui" && event.phase === "sustain" && /charge|charging|蓄力|充能/i.test(`${event.type} ${event.query}`);
}
export function isLoopAsset(asset: Pick<AudioAsset, "fileName">) { return token(asset.fileName, "loop|hold|sustain") || /循环|持续/.test(asset.fileName); }

/**
 * A recording with a `vo_` prefix is not automatically a foreground vocal.
 * Idle/breathing recordings stay in the detail hierarchy unless the event
 * explicitly describes a roar, growl, grunt or scream.
 */
export function isBreathingEvent(
  event: Pick<SoundEvent, "category"> & Partial<Pick<SoundEvent, "type" | "query" | "description" | "phase">>,
  asset?: Pick<AudioAsset, "fileName">
) {
  if (["music", "ambience"].includes(event.category)) return false;
  const text = [event.type, event.phase, event.query, event.description, asset?.fileName].filter(Boolean).join(" ");
  const actionText = [event.type, event.phase, event.description, asset?.fileName].filter(Boolean).join(" ");
  const breathing = /(?:^|[^a-z])(?:breath|breathing|inhale|exhale|idle)(?:[^a-z]|$)|呼吸|喘息|待机呼吸/i.test(text);
  // Query strings are retrieval hints and may contain a broad word such as
  // "grunt". Only visible event text or the selected recording can promote a
  // breathing cue to an explicit roar/growl/grunt/scream.
  const explicitVocal = /roar|growl|grunt|scream|吼叫|咆哮|怒吼|嘶吼/i.test(actionText);
  return breathing && !explicitVocal;
}

/** A held pose with no visible motion is not a foreground sound event by itself. */
export function isStaticIdleEvent(event: IntentEvent) {
  if (["music", "ambience"].includes(event.category)) return false;
  const text = `${event.type} ${event.phase} ${event.description || ""} ${event.query || ""}`;
  if (/recover|recovery|收势|收招/i.test(text)&&/放下|收回|下放|下置|落下|收刀|收剑|起身|put.?down|lower|sheathe|get.?up/i.test(text)&&!/(?:没有|未见|未|无).{0,8}(?:放下|收回|下放|下置|收刀|收剑|起身)/.test(text))return false;
  const deniesIdleMotion = /(?:没有|无|未|不|看不清).{0,12}(?:明显|清晰|可见|突出).{0,12}(?:动作|起伏|呼吸|摩擦|晃|铠甲|金属)/i.test(text);
  const clearIdleMotion = !deniesIdleMotion && /(?:明显|清晰|可见|突出|持续起伏|胸口起伏|身体起伏|呼吸动作|呼吸声|喘息|头发.*晃|衣物.*(?:摆动|摩擦)|breath(?:ing)?|chest.*(?:rise|fall)|visible.*(?:breath|idle))/i.test(text);
  return /idle|待机|站立|呼吸|呼吸微动|静止|原地保持/.test(text)
    && !clearIdleMotion
    && !/attack|cast|charge|warning|telegraph|hit|impact|step|foot|落地|命中|蓄力|施法|预警|攻击|挥|捶|砸|放下|收回|下放|下置|收刀|收剑|起身|put.?down|lower|sheathe|get.?up/i.test(text);
}

/** Body/limb motion before contact should be a restrained movement cue, not metal impact or armor clatter. */
export function isNonContactBodyMovement(event: IntentEvent) {
  if (["music", "ambience"].includes(event.category) || event.phase === "contact") return false;
  const text = `${event.type} ${event.phase} ${event.description || ""} ${event.query || ""}`;
  const movement = /move|motion|body|arm|limb|抬臂|手臂|移动|动作|身体|抬起|下摆|挥动|摆动|收回|调整姿态/i.test(text);
  const uncertain = /(?:不确定|看不清|是否|可能|疑似|unclear|uncertain|maybe)/i.test(text);
  const explicitNoContact = !uncertain && /(?:没有|未|无|尚未|还没)\s*(?:发生|完成)?\s*(?:contact|impact|hit|slam|stomp|land|接触|命中|捶地|砸地|踩踏|落地)/i.test(text);
  const contact = !uncertain && !explicitNoContact && /contact|impact|hit|slam|stomp|land|落地|接触|命中|捶地|砸地|踩踏/i.test(text);
  return movement && !contact;
}

function hasExplicitMaterialEvidence(event: IntentEvent) {
  // Query terms are retrieval hints and cannot count as visual proof. Only the
  // model's description/evidence can promote a material layer above detail.
  const text = `${event.description || ""} ${event.evidence || ""}`;
  if (/(?:没有|无|未|不|看不清|不确定|是否|可能|疑似).{0,16}(?:铠甲|护甲|金属|链条|铁链|叮当|碰撞|摩擦)|(?:铠甲|护甲|金属|链条|铁链).{0,16}(?:不确定|看不清|可能|疑似)/i.test(text)) return false;
  return /(?:明显|清晰|可见|突出|强烈|明确).{0,20}(?:铠甲|护甲|金属|链条|铁链|叮当|碰撞|摩擦)|(?:铠甲|护甲|金属|链条|铁链).{0,20}(?:摩擦|碰撞|叮当|清晰|明显|可见)|armor|armour|metal(?:lic)?|chain.*(?:clank|rattle)|clank|clang/i.test(text);
}

/** True when a material cue may remain, but should sit behind the main action. */
export function isDecorativeNonContactMaterialAsset(event: IntentEvent, asset: Pick<AudioAsset, "fileName">) {
  if (!isNonContactBodyMovement(event)) return false;
  const name = asset.fileName.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  const material = /armor|armour|metal|chain|clank|clang|rattle|碰撞|金属|链条|叮当/i.test(name)
    && !/cloth|fabric|soft|body|creature|whoosh|swoosh|air|风|布料|身体|挥/i.test(name);
  return material && !hasExplicitMaterialEvidence(event);
}

/** Kept as an advisory compatibility helper. Material candidates are no longer hard rejected. */
export function isUnsuitableNonContactMovementAsset(event: IntentEvent, asset: Pick<AudioAsset, "fileName">) {
  void event; void asset;
  return false;
}

/** The explicit visual phase outranks words mentioned incidentally in the description. */
export function actionNameStage(event: Pick<SoundEvent, "type" | "query" | "phase" | "description" | "category">) {
  if (["music", "ambience"].includes(event.category)) return "neutral";
  const phase = event.phase?.toLowerCase() || "";
  const type = event.type.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  if (/preparation|prepare|windup/.test(phase)) return "start";
  if (/sustain|hold/.test(phase)) return "sustain";
  if (token(type, "recover|recovery|end|finish|aftermath") || /收势|收招|攻击结束|施法结束|恢复待机|收刀/.test(event.description || "")) return "end";
  if (/contact|motion/.test(phase)) return "active";
  if (token(type, "cast|casting") || /施法/.test(event.description || "")) return "cast";
  // Aftermath alone can also be a reaction or debris; require evidence of actual recovery.
  return "neutral";
}

/** Advisory name compatibility; a false result is evidence for review, never a veto. */
export function fitsAssetIntent(event: Pick<SoundEvent, "type" | "query" | "phase" | "actor" | "category"> & Partial<Pick<SoundEvent, "description">>, role: string, asset: Pick<AudioAsset, "fileName" | "relativePath">) {
  const name = asset.fileName.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  if (isStaticIdleEvent(event)) return false;
  if (!["music", "ambience"].includes(event.category)) {
    const stage = actionNameStage({ ...event, description: event.description || "" });
    const starts = token(name, "start(?:\\d+)?|begin|windup|prepare|ready") || /开始|起手|起势|起音|准备/.test(name);
    const ends = token(name, "end(?:\\d+)?|finish|recover|recovery|stop") || /结束|收势|收招|停止/.test(name);
    if (stage === "end" && starts && !ends) return false;
    if ((stage === "start" || stage === "sustain") && ends && !starts) return false;
    const explicitCast = token(event.type, "cast|casting") || /(?:^|_)cast(?:_|$)/i.test(event.type) || /施法/.test(event.description || "");
    const warning = event.actor === "ui" || /^ui_|warning|telegraph|预警/.test(`${event.type} ${event.description || ""}`);
    if (explicitCast && !warning && !["texture", "tail"].includes(role) && !token(name, "cast|casting|spellcast") && !/施法/.test(name)) return false;
  }
  if (/^ui_(?:scroll|select|button_hide|appear|parry_prompt)$/.test(event.type) && /gold|loot|reward|item.?drop|coin|金币|掉落/.test(name)) return false;
  if (isChargeSustain(event)) {
    return /charge|charging|蓄力|充能/.test(name)
      && !/chargesuc|chargefail|chargeend|chargeatk|chargestrike|chargeattack|charge_attack|chargeshot|shieldcharge|recharge|staminacharge|tackle|spinningcharger/.test(name)
      && !token(name, "impact|hit|hits|guard|shot|shoot|cast|attack|atk|success|done|end|fail|jump|swish|whoosh|vo")
      && !/命中|格挡|挥舞|爆炸|子弹|发力|完成|结束|成功|失败/.test(name);
  }
  if (role === "impact" && /whoosh|swish|挥舞/.test(name) && !/impact|hit|smash|slam|命中|砸地/.test(name)) return false;
  if (role === "whoosh" && /impact|命中|砸地/.test(name) && !/whoosh|swish|挥舞/.test(name)) return false;
  return true;
}

/** Prefer action/stage names locally while leaving acoustic judgement free to override. */
export function assetNameAdvice(event: Parameters<typeof fitsAssetIntent>[0], role: string, asset: Parameters<typeof fitsAssetIntent>[2]) {
  const name = asset.fileName.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  const stage = actionNameStage({ ...event, description: event.description || "" });
  const warnings: string[] = [];
  let score = 0;
  if (!fitsAssetIntent(event, role, asset)) { score -= 18; warnings.push("名称可能与动作阶段或声音意图不符，可根据实际声音选择并说明理由"); }
  if (stage === "end" && (token(name, "end(?:\\d+)?|finish|recover|stop") || /结束|收势|收招/.test(name))) score += 5;
  if (stage === "start" && (token(name, "start(?:\\d+)?|begin|prepare|ready|windup") || /开始|准备|起手/.test(name))) score += 5;
  if ((token(event.type, "cast|casting") || /施法/.test(event.description || "")) && (token(name, "cast|casting|spellcast") || /施法/.test(name))) score += 5;
  if (isChargeSustain(event) && isLoopAsset(asset) && /charge|charging|蓄力|充能/i.test(name)) score += 8;
  if (event.category === "foley" && event.phase !== "contact" && (isNonContactBodyMovement(event) || !/land|foot|chest.?pound|chest.?beat|hit|impact|debris|rubble/.test(event.type))
    && (token(name, "impact|hit|smash|slam|land|chargesuc|chargeend") || /命中|落地|砸地/.test(name))) {
    score -= 15; warnings.push("普通动作拟音候选名称偏命中或落地，注意是否过重");
  }
  return { score, warnings, compatible: warnings.length === 0 };
}
