import path from "node:path";
import type {SfxRun} from "./models.js";
import {isCharacterVocal} from "./ClipEdit.js";
import {similarRecordings} from "./CandidateDiversity.js";
import {isAstra,isModelDriven,isSupportedModel,SFX_WORKFLOW,WORKFLOW_STAGES} from "./WorkflowPolicy.js";
import {chargeContinuityAdvice} from "./SoundIntentReview.js";
import {hitTime, isConfirmedHit, isTargetReactionEvent, isUncertainContact} from "./ContactOutcome.js";

type Check={id:string;status:"pass"|"review"|"fail";detail:string;count?:number};
export function buildWorkflowReport(run:SfxRun,usage?:{elapsedMs?:number;totals?:unknown;requests?:{phase:string;requestedModel:string;returnedModel?:string;reasoningEffort?:string;returnedReasoningEffort?:string|null;status:number|null}[]}) {
  const assets=new Map(run.assets.map(a=>[a.id,a])),events=new Map(run.events.map(e=>[e.id,e]));
  const mutedEvents=run.events.filter(e=>e.muted);
  const enabled=run.placements.filter(p=>p.enabled&&!events.get(p.eventId)?.muted&&(p.category!=="music"||run.musicEnabled!==false));
  const roots=[run.libraryPath,...(run.libraryPaths||[]),...(run.musicLibraryPath?[run.musicLibraryPath]:[]),...(run.libraryPreferences||[]).map(p=>p.path)];
  const outside=enabled.filter(p=>{const a=assets.get(p.assetId);return !a||!roots.some(root=>{const relative=path.relative(path.resolve(root),path.resolve(a.path));return relative===""||relative!==".."&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative);});});
  const ranges=enabled.filter(p=>{const a=assets.get(p.assetId);return !a?.usable||a.duration===undefined||p.start+p.duration>run.duration+.001||(p.loop?p.sourceOffset>=a.duration:p.sourceOffset+p.duration>a.duration+.001);});
  const fades=enabled.filter(p=>p.fadeIn<=0||p.fadeOut<=0||p.fadeIn+p.fadeOut>p.duration+.001);
  let pairs=0,duplicates=0,unmeasured=0,alternativeCount=0,layers=0;
  for(const e of run.events)for(const layer of e.layers||[]) {
    layers++;alternativeCount+=Math.max(0,layer.candidates.length-1);
    const choices=layer.candidates.map(c=>assets.get(c.assetId));unmeasured+=choices.filter(a=>!a?.acoustics).length;
    for(let i=0;i<choices.length;i++)for(let j=i+1;j<choices.length;j++){pairs++;if(choices[i]&&choices[j]&&similarRecordings(choices[i]!,choices[j]!))duplicates++;}
  }
  const action=run.events.filter(e=>!e.muted&&!["music","ambience"].includes(e.category)),covered=new Set(enabled.map(p=>p.eventId));
  const gaps=action.filter(e=>!covered.has(e.id));
  const vocal=enabled.filter(p=>{const e=events.get(p.eventId);return (isCharacterVocal(e,p,assets.get(p.assetId))||Boolean(e?.category==='impact'&&e.phase==='contact'))&&!p.locked&&!e?.locked;});
  const plan=run.modelMixPlan?.model===run.workflow?.requestedModel?run.modelMixPlan:undefined;
  const sourcePlan=plan&&isAstra(plan.model);
  const plannedClips=new Map(plan?.placements.map(c=>[c.placementId,c]));
  const vocalPending=vocal.filter(p=>{
    if(!sourcePlan)return p.sourceEdit?.basis!=="gemini-audio";
    const item=plannedClips.get(p.id);
    return !item||item.sourceOffset!==p.sourceOffset||item.duration!==p.duration||!item.reason||!assets.get(p.assetId)?.acoustics;
  });
  const located=enabled.filter(p=>plannedClips.has(p.id)&&['near','mid','far'].includes(events.get(p.eventId)?.distance?.range||''));
  const mix=run.mixReport;
  const spatial=mix?.perspective;
  const usageModels=new Set((usage?.requests||[]).flatMap(r=>[r.requestedModel,r.returnedModel].filter(Boolean) as string[]));
  const requestedModel=run.workflow?.requestedModel;
  const modelRouteOk=Boolean(requestedModel&&isSupportedModel(requestedModel)&&(!usage?.requests?.length||usage.requests.every(r=>r.requestedModel===requestedModel&&(!r.returnedModel||r.returnedModel===requestedModel))));
  const timingOk=Boolean(run.analysisReport&&isSupportedModel(run.analysisReport.model)&&["ccswitch","gemini"].includes(run.analysisMode)&&(!requestedModel||run.analysisReport.model===requestedModel)&&modelRouteOk);
  const timingIssues=run.warnings.filter(w=>/动作查漏部分失败|角色局部复查失败|部分短窗复查失败|局部接触复核失败/.test(w));
  const selectionOk=run.selectionReport?.status==="complete"&&(!requestedModel||!run.selectionReport?.model||run.selectionReport.model===requestedModel)&&modelRouteOk;
  const localSelection=run.selectionReport?.processing==='local';
  const localSource=run.sourceReview?.model==='local-bounded';
  const soundConflicts=enabled.flatMap(p=>{
    const event=events.get(p.eventId),description=run.selectionReport?.audio.find(a=>a.assetId===p.assetId);
    if(!event||!description)return [];
    const layer=event.layers?.find(l=>l.id===p.layerId);
    const advice=chargeContinuityAdvice(event,layer?.query||"",description.summary,description.tags);
    return advice.warnings.length?[`${p.start.toFixed(3)}秒 ${assets.get(p.assetId)?.fileName}：${advice.warnings.join("；")}`]:[];
  });
  const fallbackEvents=[...new Set(run.selectionReport?.decisions.filter(d=>d.basis==="fallback").flatMap(d=>d.eventIds)||[])].map(id=>events.get(id)).filter((e):e is NonNullable<typeof e>=>Boolean(e));
  const described=run.analysisReport?.descriptionReview;
  const descriptionGaps=described?.requirements.filter(r=>r.status!=='located'||!r.eventIds.length||r.eventIds.some(id=>!covered.has(id)));
  const contactEvents=run.audioOutputMode==="music"?[]:run.events.filter(e=>!e.muted&&e.descriptionAllowed!==false);
  const confirmedHits=contactEvents.filter(isConfirmedHit);
  const uncertainContacts=contactEvents.filter(isUncertainContact);
  const targetReactions=contactEvents.filter(e=>isTargetReactionEvent(e)&&Boolean(e.sourceAttackEventId));
  const missingReactions=confirmedHits.filter(attack=>{
    return !targetReactions.some(candidate=>candidate.sourceAttackEventId===attack.id&&candidate.actor===attack.targetActor
      && enabled.some(p=>{
        if(p.eventId!==candidate.id)return false;
        const anchor=candidate.direction&&assets.get(p.assetId)?.acoustics?.attackTime;
        const lead=anchor==null?0:Math.max(0,anchor-p.sourceOffset);
        return lead<p.duration&&Math.abs(p.start+lead-hitTime(attack)!)<=.1001;
      }));
  });
  const reactionCandidateGaps=missingReactions.filter(attack=>!targetReactions.some(event=>event.sourceAttackEventId===attack.id
    && (event.layers?.length?event.layers.some(layer=>layer.candidates.length):event.candidates.length)));
  const delivery=run.render?.delivery?.runId===run.id&&run.render.revision===run.revision&&run.render.delivery.revision===run.revision?run.render.delivery:undefined;
  const needsArchive=run.workflow?.options.audioWorkflow==='1.0.0'&&run.audioOutputMode==='sfx'&&isAstra(run.workflow.requestedModel);
  const exactReference = run.workflow?.options.exactReference === true;
  const checks:Check[]=[
    ...(exactReference?[{id:'exact-reference',status:'pass' as const,detail:`已精确复用 Astra Max 参考版本 ${String(run.workflow?.options.exactReferenceRunId||'')}；点位、素材、源区间、增益、淡入淡出、让位和预览文件均继承，未重新请求模型。`}] : []),
    ...(needsArchive?[{id:'stereo-engineering',status:delivery?.status==='passed'?'pass' as const:delivery?.status==='failed'?'fail' as const:'review' as const,
      detail:delivery?.status==='passed'?'工程包校验通过，'+delivery.cues+' 个贴片，'+delivery.tracks+' 轨，转换 '+delivery.converted+' 份，重建残差 '+delivery.nullRmsDb?.toFixed(1)+' dBFS，'+(delivery.native?'REAPER 回渲通过':'未执行 REAPER 回渲'):delivery?.error||'当前版本尚未校验工程包'}]:[]),
    ...(described?[{id:'description-coverage',status:descriptionGaps?.length?'review' as const:'pass' as const,count:descriptionGaps?.length||0,detail:descriptionGaps?.length?`描述要求未完整配声：${descriptionGaps.map(r=>r.text).join('；')}`:`描述要求 ${described.requirements.length} 项均有对应点位和启用贴片；声音范围已复核，仍需试听确认`}]:[]),
    ...(run.status==="failed"?[{id:"execution",status:"fail" as const,detail:`生成失败：${run.error||run.progress||"任务未完成"}`}]:[]),
    {id:"sound-intent",status:soundConflicts.length||localSelection||isModelDriven(run.selectionReport?.model)?"review":"pass",count:soundConflicts.length,detail:isModelDriven(run.selectionReport?.model)?isAstra(run.selectionReport?.model)?`${run.selectionReport?.model} 根据素材名称和本机声学测量选材，未接收原音频；音色和衔接请试听确认`:`${run.selectionReport?.model} 根据候选试听与匿名声学特征完成选材，持续声、音色和衔接请试听确认`:localSelection?'素材未外发，当前为本地名称与声学测量匹配；持续声、音色及项目边界需人工试听':soundConflicts.length?soundConflicts.join("；"):"已有音频描述中未发现持续蓄力的脉冲冲突；片段描述不能代替完整试听"},
    {id:"content",status:run.events.length&&enabled.length?"pass":"review",detail:run.events.length&&enabled.length?`${run.events.length} 个点位、${enabled.length} 个启用贴片`:"尚未生成有效点位与贴片，不能视为已完成音效制作"},
    {id:"timing",status:timingOk&&!timingIssues.length?"pass":"review",count:timingIssues.length,detail:timingOk?timingIssues.length?`有 ${run.analysisReport?.model} 初次点位，${timingIssues.length} 项后续复核失败，需复核；不能视为全部完成`:`有 ${run.analysisReport?.model} 动作点位依据，采样帧率不等于准确率保证`:"缺少完整 AI 点位依据"},
    {id:"sources",status:outside.length?"fail":"pass",count:outside.length,detail:outside.length?"存在指定音效/音乐目录外的已用素材":"所有启用素材来自指定目录"},
    {id:"ranges",status:ranges.length?"fail":"pass",count:ranges.length,detail:ranges.length?"源音频/视频范围或素材时长需修正":"已用素材范围有效"},
    {id:"fades",status:fades.length?fades.every(p=>p.locked||events.get(p.eventId)?.locked)?"review":"fail":"pass",count:fades.length,detail:fades.length?"部分贴片无有效淡入淡出（锁定项保留人工设置）":"启用贴片均有有效淡入淡出"},
    {id:"diversity",status:duplicates||unmeasured?"review":"pass",count:duplicates,detail:`${layers} 层、${alternativeCount} 个额外备选；${duplicates} 对近似，${unmeasured} 份未完成声学测量`},
    {id:"coverage",status:gaps.length||!action.length?"review":"pass",count:gaps.length,detail:`${action.length-gaps.length}/${action.length} 个已列动作有贴片；覆盖不等于全部动作识别正确`},
    {id:"hit-reaction-coverage",status:missingReactions.length||uncertainContacts.length?"review":"pass",count:missingReactions.length+uncertainContacts.length,
      detail:run.audioOutputMode==="music"?"仅音乐模式，无角色受击制作要求":`${confirmedHits.length?`确认命中 ${confirmedHits.length} 次；已配目标受击 ${confirmedHits.length-missingReactions.length}/${confirmedHits.length} 次${missingReactions.length?`；缺少或未对齐受击贴片：${missingReactions.map(e=>e.description).join("；")}`:""}${reactionCandidateGaps.length?`；其中 ${reactionCandidateGaps.length} 次无可用受击候选`:""}`:"未确认角色命中；挥空不自动添加受击声"}${uncertainContacts.length?`；${uncertainContacts.length} 次接触不确定，需人工复核`:""}`},
    {id:"music-ambience",status:run.audioOutputMode === "sfx" ? "pass" : run.events.some(e=>!e.muted&&(e.category==="music"&&!covered.has(e.id)&&run.musicEnabled!==false||e.category==="ambience"&&!covered.has(e.id)))?"review":"pass",detail:run.audioOutputMode === "sfx" ? `仅音效模式：已跳过音乐分析、独立音乐目录扫描和音乐候选；环境 ${run.events.filter(e=>e.category==="ambience").length} 段按画面依据处理` : `已列音乐 ${run.events.filter(e=>e.category==="music").length} 段、环境 ${run.events.filter(e=>e.category==="ambience").length} 段；所列段落缺素材时保留复核，不强加没有画面依据的声音`},
    {id:"selection",status:selectionOk?"pass":"review",count:localSelection?run.selectionReport?.pendingAuditionLayers:run.selectionReport?.fallbackLayers,detail:localSelection?`本地选材 ${run.selectionReport?.selectedLayers||0} 层，未发送原音试听；保留差异备选，需人工试听确认`:isModelDriven(run.selectionReport?.model)?`${run.selectionReport?.model} 已完成模型候选判断 ${run.selectionReport?.selectedLayers||0} 层；未确认部分保留缺口，需试听确认`:selectionOk?`模型已完成候选判断`:`候选判断未完整完成${fallbackEvents.length?`：${fallbackEvents.slice(0,5).map(e=>`${e.start.toFixed(2)}秒 ${e.description}`).join("；")}`:"，请查看回退/缺失依据"}`},
    {id:"source-review",status:vocalPending.length||(!run.sourceReview&&vocal.length)?"review":"pass",count:vocalPending.length,detail:sourcePlan?`${plan.model} 根据声学测量指定了 ${vocal.length-vocalPending.length}/${vocal.length} 条发声或接触片段的源区间。未上传原音，请试听音色和裁剪边缘。`:!run.sourceReview&&vocal.length?"缺少源音频段落复核依据，不能视为完成":localSource?`源音频在本机有界裁剪 ${run.sourceReview?.reviewed||0} 条，带短淡入淡出；未提交云端试听，需复核完整声体与尾音`:vocal.length?`${vocal.length-vocalPending.length}/${vocal.length} 个未锁定发声或接触片段有 Gemini 源音频剪辑依据`:"无需要复核的未锁定发声或接触片段"},
    {id:"loudness",status:mix?.measuredLufs!=null&&mix.measuredTruePeakDb!=null?Math.abs(mix.measuredLufs-mix.targetLufs)<=1&&mix.measuredTruePeakDb<=mix.truePeakDb+.2?"pass":"review":"review",detail:mix?.measuredLufs!=null?`实测 ${mix.measuredLufs} LUFS / ${mix.measuredTruePeakDb} dBTP；有效目标 ${mix.targetLufs} LUFS${spatial?.energyReserveDb?`，含距离余量 ${spatial.energyReserveDb} dB`:""}${mix.footsteps?`；脚步实测 ${mix.footsteps.measured} 条，最大提升限制 ${mix.footsteps.maxBoostLimited} 条，峰值限制 ${mix.footsteps.peakLimited} 条，回退 ${mix.footsteps.fallback} 条`:""}`:"尚无实际混音响度测量"},
    {id:"mix-distance",status:spatial&&spatial.knownClips+spatial.exemptClips>0&&!spatial.unknownClips?"pass":"review",count:spatial?.unknownClips,
      detail:spatial?`按可靠画面距离处理 ${spatial.knownClips} 条，其中远近减益 ${spatial.attenuatedClips} 条；${spatial.unknownClips} 条距离缺失或不确定，保留中性电平；UI/音乐/环境底床豁免 ${spatial.exemptClips} 条，锁定人工设置 ${spatial.lockedClips} 条。距离为近/中/远判断，非米数测量。`:plan&&located.length?`模型混音有 ${located.length} 条贴片提供了景别依据，远近已交由模型统一判断，没有单独测得的距离衰减值。`:"缺少距离混音依据；历史点位保持原样，需要新分析时再判断远近"},
    ...(mix?.astraReview?[{id:'model-mix',status:mix.astraReview.pending?'review' as const:'pass' as const,count:mix.astraReview.pending,
      detail:`${run.workflow?.requestedModel || '所选模型'} 按初混电平复核 ${mix.astraReview.reviewed} 层，调整 ${mix.astraReview.adjusted} 层，未返回有效判断 ${mix.astraReview.pending} 层。仅用点位和电平数据复核，未上传音频。`}]:[]),
    ...(mix?.scoreReview?[{id:'score',status:mix.scoreReview.unresolved?'review' as const:'pass' as const,count:mix.scoreReview.unresolved,
      detail:`已复测 ${mix.scoreReview.contacts.length} 个主击的短时电平，混音 ${mix.scoreReview.passes} 轮，仍需核对强弱 ${mix.scoreReview.unresolved} 处。`}]:[]),
    {id:"mix-density",status:mix?.peakConcurrency==null||mix.peakConcurrency>SFX_WORKFLOW.mix.density.foregroundConcurrencyReview?"review":"pass",count:mix?.peakConcurrency,
      detail:mix?.peakConcurrency==null?"尚无实际密度报告":mix.peakConcurrency>SFX_WORKFLOW.mix.density.foregroundConcurrencyReview?`音效峰值并发 ${mix.peakConcurrency}，超过${SFX_WORKFLOW.mix.density.foregroundConcurrencyReview}层；请试听重叠处，确认辅助层未盖住主动作`:`音效峰值并发 ${mix.peakConcurrency}，未超过密度阈值`},
    {id:"render",status:run.render&&run.render.revision===run.revision?"pass":"review",detail:run.render&&run.render.revision===run.revision?"已有与保存清单一致的预览":"预览缺失或需重新生成"},
    {id:"original-audio",status:run.originalMuted||run.originalGainDb<=-60?"pass":"review",detail:run.originalMuted?"原视频音轨数字静音，仅使用素材库音频":`原视频音轨 ${run.originalGainDb} dB${run.originalGainDb<=-60?"（历史版本近似静音）":"，可能叠加原有效果"}`}
  ];
  const stageStatus=(id:string)=>id==="timing"?timingOk?timingIssues.length?"partial":run.workflow?.timing==="reused"||!run.workflow&&run.parentRunId?"reused":"complete":run.analysisReport?(timingIssues.length?"partial":"review"):"missing"
    :id==="selection"?run.selectionReport?run.workflow?.selection==="reused"||!run.workflow&&run.parentRunId?"reused":run.selectionReport.status:"missing"
    :id==="source"?run.sourceReview?run.workflow?.source==="reused"?"reused":run.sourceReview.status:(!vocal.length?"skipped":"missing")
    :id==="mix"?mix?"complete":"missing":id==="delivery"?needsArchive?(delivery?.status==="passed"?"complete":delivery?.status==="failed"?"partial":"pending"):run.render&&run.render.revision===run.revision?"complete":"pending":id==="diversity"?layers?unmeasured||duplicates?"partial":"complete":"missing":layers?"complete":"missing";
  return {version:1,runId:run.id,revision:run.revision,runStatus:run.status,error:run.error||null,progress:run.progress,generatedAt:new Date().toISOString(),profile:run.workflow||null,
    legacy:!run.workflow,baseline:run.id===SFX_WORKFLOW.referenceRunId?{reference:true,configurationReconstructed:true,note:"历史⑥版的现有报告与代码复盘，不代表重新执行新标准流程"}:undefined,
    effective:{analysisMode:run.analysisMode,timingModel:run.analysisReport?.model||null,selectionModel:run.selectionReport?.model||null,sourceModel:run.sourceReview?.model||plan?.model||null,reasoningEffort:run.workflow?.reasoningEffort||null,
      descriptionConstraints:run.descriptionConstraints,descriptionReview:described,style:run.style,referenceWorks:run.referenceWorks,styleProfile:run.styleProfile,styleCompatibility:run.styleCompatibility,referenceStyles:run.referenceStyles||[],libraryPath:run.libraryPath,libraryPaths:run.libraryPaths,delivery,libraryPreferences:run.libraryPreferences||[],keywordPreferences:run.keywordPreferences||[],excludedLibraryPaths:run.excludedLibraryPaths||[],excludedKeywords:run.excludedKeywords||[],originalGainDb:run.originalGainDb,originalMuted:run.originalMuted===true,musicEnabled:run.musicEnabled!==false,selectionScope:run.selectionReport?.scope||run.selectionScope||null,autoMix:run.autoMix===true,addedReverb:false,preservePitch:true,preserveSpeed:true},
    usage:usage?{elapsedMs:usage.elapsedMs,totals:usage.totals,models:usage.requests?.map(r=>({phase:r.phase,requested:r.requestedModel,returned:r.returnedModel||null,requestedEffort:r.reasoningEffort??null,returnedEffort:r.returnedReasoningEffort??null,status:r.status}))}:null,
    stages:WORKFLOW_STAGES.map(s=>({...s,status:stageStatus(s.id)})),
    quality:{status:checks.some(c=>c.status==="fail")?"failed":checks.some(c=>c.status==="review")?"needs-review":"checks-passed",checks,
      subjective:run.audioOutputMode === "sfx" ? "自动检查通过不代表最终听感已验收。需试听预警、蓄力、吼叫、接触、UI、环境以及裁剪边缘。" : "自动检查通过不代表最终听感已验收。需试听预警、蓄力、吼叫、接触、UI、音乐以及裁剪边缘。"},
    contactAnalysis:confirmedHits.map(attack=>({attackEventId:attack.id,actor:attack.actor,targetActor:attack.targetActor,contactTime:hitTime(attack),evidence:attack.contactEvidence||attack.evidence,reactionEventIds:targetReactions.filter(e=>e.sourceAttackEventId===attack.id).map(e=>e.id),covered:!missingReactions.includes(attack)})),
    counts:{events:run.events.length,mutedEvents:mutedEvents.length,placements:enabled.length,layers,alternativeCount,comparedPairs:pairs,confirmedHits:confirmedHits.length,coveredHitReactions:confirmedHits.length-missingReactions.length,uncertainContacts:uncertainContacts.length},
    artifacts:{video:"preview.mp4",audio:"preview.wav",editable:"placements.json",csv:"placements.csv",timing:"analysis-review.json",selection:"selection-report.json",source:"source-edit-report.json",mix:"mix-report.json",usage:"usage-report.json",dataBoundary:"data-boundary-report.json"}};
}
