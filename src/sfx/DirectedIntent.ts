import type {SoundEvent} from './models.js';

// Only fixed vocabulary from the visual score is ever shared with the selector.
const families:Record<string,RegExp>={shield:/shield|盾/i,axe:/axe|斧/i,sword:/sword|剑/i,blade:/blade|刀/i,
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
  recover:/recover|get.?up|stand.?up|foley.*end|起身|收势|复位/i,
  prepare:/raise|lift|ready|prepare|equip|举起|抬起|起手/i
};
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
    return (roleMatch?11:0)+(roleMatch&&material?14:5)*Math.min(2,material);
  };
}
