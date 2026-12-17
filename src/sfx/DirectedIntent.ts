import type {SoundEvent} from './models.js';

// Only fixed vocabulary from the visual score is ever shared with the selector.
const families:Record<string,RegExp>={shield:/shield|盾/i,axe:/axe|斧/i,sword:/sword|剑/i,blade:/blade|刀/i,
  chain:/chain|锁链|铁链|链条|链节|链斧/i,armor:/armou?r|铠甲|盔甲|护甲|甲片/i,scrape:/scrap|drag|slid|拖擦|滚擦|摩擦|拖行/i,
  fist:/punch|fist|拳/i,blunt:/blunt|钝击/i,flesh:/flesh|肉体/i,metal:/metal|金属/i,cloth:/cloth|衣物|布料/i,
  stone:/stone|rock|岩石/i,wood:/wood|木质/i,magic:/magic|spell|法术/i,wind:/wind|风声/i,
  horizontal:/horizontal|横扫|横斩/i,vertical:/vertical|纵劈|下劈/i,heavy:/heavy|重击|重劈/i,light:/light|轻击/i,
  getup:/get.?up|起身/i,fall:/body.?fall|倒地/i,roar:/roar|咆哮|吼叫/i};
export function palette(event:Pick<SoundEvent,'query'|'description'>){
  return Object.keys(families).filter(k=>families[k].test(`${event.query} ${event.description}`));
}
const roles:Record<string,RegExp>={
  warning:/warning|alert|telegraph|signal|ui.*(?:select|ping|notice|beep)|预警|警告|提示音/i,
  land:/body[ _-]?fall|fall[ _-]?body|落地|倒地|landing|(?:^|[ _-])land(?:[ _.-]|$)/i,
  strike:/impact|hit|slam|smash|crash|命中|撞击|砸地/i,
  receive:/hit.*(?:body|flesh|hurt)|(?:body|flesh|hurt).*hit|受击|肉体|hitreact/i,
  swing:/swing|swish|whoosh|挥舞|挥砍|破空/i,
  rush:/rush|dash|shieldcharge|tackle|冲刺|突进/i,
  recover:/recover|get.?up|stand.?up|foley.*end|put.?down|lower|settle|sheathe|放下|起身|收势|复位/i,
  prepare:/raise|lift|ready|prepare|equip|举起|抬起|起手/i
};
function actionMaterial(action:string){
  const key=/(?:^|[^a-z])(shield|axe|sword|blade|fist|shieldcharge|shieldbash|2haxe)[ _-]*(?:impact|hit|smash|swish|rush|whoosh|bash)/i.exec(action)?.[1];
  return key?.includes('shield')?'shield':key?.includes('axe')?'axe':key;
}
export function intentRanker(event:Partial<Pick<SoundEvent,'direction'|'query'|'description'>>){
  if(!event.direction)return;
  const kind=event.direction.kind,role=roles[kind];
  const materials=palette({query:event.query||'',description:event.description||''}).filter(k=>!['heavy','light','horizontal','vertical'].includes(k));
  return (name:string)=>{
    const roleMatch=role?.test(name);
    if(kind==='land'&&/whoosh|swish|swing|挥舞|破空/i.test(name))return -Infinity;
    if((kind==='land'||kind==='strike'||kind==='receive')&&/swish|swing|whoosh|挥舞|破空/i.test(name)&&!roleMatch)return -Infinity;
    if(kind==='land'&&!roleMatch&&/attack|hit|weapon|impact|挥刀|命中/i.test(name))return -Infinity;
    const material=materials.filter(k=>families[k].test(name)).length;
    // Prefer the named action over a substring in an actor or a collection prefix.
    const action=name.replace(/([a-z])([A-Z])/g,'$1_$2').toLowerCase();
    const explicit=actionMaterial(action);
    let specificity=0;
    if(explicit&&materials.some(k=>['shield','axe','sword','blade','fist'].includes(k)))
      specificity=materials.some(k=>explicit.includes(k))?9:-23;
    if(kind==='receive'){
      if(/flesh|肉体/.test(action))specificity+=6;
      if(materials.includes('blunt'))specificity+=/blunt|钝击/.test(action)?12:/slash|cut|斩/.test(action)?-9:0;
      if(/slash|cut|斩|劈/.test(`${event.query} ${event.description}`))specificity+=/blunt|钝击/.test(action)?-11:/slash|cut|刃|斩/.test(action)?5:0;
      const heavy=(event.direction?.db??-8)>=-6;
      if(/heavy|重击/.test(action))specificity+=heavy?7:-3;
      if(/middle|medium|中等/.test(action))specificity+=heavy?-2:7;
    }
    if(kind==='recover'&&/cast|spell|施法/.test(action)&&!materials.includes('magic'))specificity-=14;
    if(kind==='rush'&&/rush|dash|冲刺/.test(action))specificity+=9;
    if(kind==='warning'&&/menu|inventory|shop|reward|challenge|loot/.test(action))specificity-=9;
    if(kind==='warning'&&/ui.{0,6}select|ping|beep/.test(action))specificity+=6;
    if(kind==='land'&&/body.?fall|身体倒地/i.test(action))specificity+=6;
    return specificity+(roleMatch?11:0)+(roleMatch&&material?14:5)*Math.min(2,material);
  };
}

// Only these fixed labels can leave the workstation. Ignore character/folder names.
const nameTokens:Record<string,RegExp>={
  ...roles,cut:/slash|cut|斩|切割/i,blunt:/blunt|钝击/i,heavy:/heavy|hard|large|重击|重型/i,
  medium:/middle|medium|中等/i,light:/light|small|轻击/i,cast:/cast|施法/i,
  start:/start|begin|开始/i,end:/end|stop|结束/i,select:/select|ping|提示/i,
  charge:/charging|charge|蓄力/i,voice:/voice|roar|growl|vocal|吼叫/i,
  chain:/chain|链条/i,cloth:/cloth|衣物/i,footstep:/footstep|脚步/i
};
export function nameLabels(fileName:string){
  const name=fileName.replace(/([a-z])([A-Z])/g,'$1_$2').toLowerCase();
  const tags=Object.keys(nameTokens).filter(k=>nameTokens[k].test(name));
  for(const k of Object.keys(families))if(families[k].test(name)&&!tags.includes(k))tags.push(k);
  const primary=actionMaterial(name);
  return primary?tags.filter(tag=>!['shield','axe','sword','blade','fist'].includes(tag)||tag===primary):tags;
}
// First retrieve exact action names. A second pass admits related recordings
// even when generic search terms would push them below the top results.
export function relatedNames(event:SoundEvent){
  const kind=event.direction?.kind;
  if(!kind)return;
  const materials=palette(event).filter(t=>['shield','axe','sword','blade','fist','metal','cloth','stone','wood','magic'].includes(t));
  const role=roles[kind];
  if(!role)return;
  return (name:string)=>{
    if(kind==='warning')return /warning|alert|预警|ui.*(?:select|ping|notice|beep)/i.test(name);
    if(kind==='receive')return /flesh|hurt|肉体|受击|hitbody/i.test(name)&&/hit|impact|blunt|slash|cut|命中|受击|击中/i.test(name);
    if(kind==='land')return /body.?fall|fall.?body|倒地|落地/i.test(name);
    if(kind==='recover'&&/put.?down|lower|settle|sheathe|放下|收回/i.test(event.query+event.description))return materials.some(m=>families[m].test(name))&&/end|foley|lower|put.?down|settle|sheathe|recover|收势|放下/i.test(name);
    if(kind==='recover'&&/起身|get.?up/i.test(event.query+event.description))return /起身|get.?up|stand.?up/i.test(name);
    return materials.some(m=>families[m].test(name))&&(role.test(name)||kind==='prepare'&&roles.swing.test(name));
  };
}
