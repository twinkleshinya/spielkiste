import assert from 'node:assert/strict';
import path from 'node:path';
import {realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {safeText,within,exists,saveJSON,readJSON,python} from './common.mjs';

export function normalizeScore(input,v){
  const {frames,fps}=v;
  assert(!('frames' in input)||input.frames===frames,'点位帧数与视频不符');
  assert(!('fps' in input)||Number.isFinite(input.fps)&&Math.abs(input.fps-fps)<.0001,'点位帧率与视频不符');
  assert(!input.videoSha256||input.videoSha256===v.videoSha256,'视频哈希不匹配，请对照原片或重新核帧');
  const frame=f=>Number.isInteger(f)&&f>=0&&f<frames;
  assert(Array.isArray(input.cues)&&input.cues.length&&input.cues.length<=1000,'请提供 1 至 1000 个点位');
  const cues=input.cues.map((c,i)=>{
    const err=`点位 ${i+1} `;
    const f=c.frame??Math.round(c.at*fps);
    assert(['warning','prepare','charge','rush','swing','strike','receive','land','recover','voice','foley','ui','other'].includes(c.kind),err+'未知声音类型');
    assert(['near','mid','far','unknown'].includes(c.range??'unknown'),err+'距离无效');
    if(c.motif!=null)assert(safeText(c.motif,40),err+'motif 无效');
    if(c.file!=null)assert(typeof c.file==='string'&&c.file.trim()&&!path.isAbsolute(c.file)&&!c.file.split(/[\\/]/).includes('..')&&!c.file.includes(':'),err+'要求素材库相对路径');
    if(c.library!=null)assert(c.file,err+'library 需与 file 一同指定');
    if(c.sha256!=null)assert(c.file||c.assetId,err+'校验哈希需锁定文件或 ID');
    if(c.attackFrame!=null)assert(frame(c.attackFrame)&&c.kind==='receive',err+'仅受击层可关联命中帧');
    assert(frame(f)&&(!('at' in c)||Number.isFinite(c.at)&&c.at>=0&&c.at<v.duration&&Math.abs(c.at-f/fps)<=.5/fps+.000001),err+'帧号或秒数无效');
    for(const [k,n] of Object.entries({actor:100,query:160,sound:200,proof:400,kind:30}))assert(safeText(c[k],n),err+k+' 为空、过长或含引号/控制符');
    assert(Number.isFinite(c.db)&&c.db>=-60&&c.db<=0,err+'db 应在 -60 到 0 之间');
    if(c.kind==='strike')assert(['hit','uncertain','miss'].includes(c.outcome)&&(c.outcome!=='hit'||(safeText(c.target)&&c.target!==c.actor)),err+'缺少接触结果或有效目标');
    if(c.kind==='strike'&&c.outcome==='miss')throw Error(err+'挥空请改用 swing，避免落下命中声');
    const role=c.role??(c.actor==='environment'?'ambience':['land','receive','strike'].includes(c.kind)?'impact':['rush','swing'].includes(c.kind)?'whoosh':'foley');
    assert(['ambience','impact','tail','texture','foley','whoosh'].includes(role),err+'role 不支持');
    for(const k of ['lead','sync','src','pos','length','fade','tail','delta','library'])if(k in c)assert(Number.isSafeInteger(c[k])&&(k==='delta'||c[k]>=0),err+k+' 应为整数');
    const group=c.group??c.kind;assert(safeText(group),err+'分组无效');
    if(c.assetId!=null)assert(typeof c.assetId==='string'&&/^[a-zA-Z0-9_.-]{1,100}$/.test(c.assetId),err+'素材 ID 无效');
    if(c.sha256!=null)assert(typeof c.sha256==='string'&&/^[a-f0-9]{64}$/i.test(c.sha256),err+'源文件哈希无效');
    if(c.end!=null)assert(Number.isFinite(c.end)&&c.end>f/fps&&c.end<=v.duration+.001,err+'结束时间越界');
    if(c.eventType)assert(safeText(c.eventType),err+'eventType 无效');
    return {...c,frame:f,at:+(f/fps).toFixed(6),group,range:c.range??'unknown',role,delta:c.delta??0};
  });
  const markers=input.markers??[];assert(Array.isArray(markers)&&Array.isArray(input.cuts??[])&&Array.isArray(input.sections??[]),'标记、分镜和试听段应为数组');
  for(const m of markers)assert(frame(m.frame)&&safeText(m.name,160)&&(m.group==null||safeText(m.group)),'标记越界或名称无效');
  const cuts=input.cuts??[];assert(cuts.every((f,i)=>frame(f)&&f>(cuts[i-1]??0)),'分镜切点应递增且位于画面内');
  for(const s of input.sections??[])assert(safeText(s.title)&&frame(s.start)&&Number.isInteger(s.end)&&s.end>s.start&&s.end<=frames&&s.points?.length&&s.points.every(p=>frame(p.frame)&&p.frame>=s.start&&p.frame<s.end&&safeText(p.name)),'试听段的标记需在段内，结束帧为开区间');
  return {frames,fps,videoSha256:v.videoSha256,cues,markers,cuts,sections:input.sections??[]};
}

async function findFile(c,cfg){
  if(c.library!=null)assert(cfg.libraryPaths[c.library],'素材库编号越界');
  const paths=c.library!=null?[cfg.libraryPaths[c.library]]:cfg.libraryPaths;
  const files=new Set();for(const p of paths){const f=path.resolve(p,c.file);if(await exists(f))files.add(await realpath(f))}
  assert(files.size===1,`找不到文件或同路径存在多个库，请设置 library 编号 ${c.file}`);
  const [f]=files;assert(paths.some(p=>within(p,f)),`文件在库外 ${f}`);return f;
}
export async function prepare(score,config,host,work,env){
  const {AudioLibraryIndexer,isMusicAsset}=host.AudioLibraryIndexer;
  const indexer=new AudioLibraryIndexer(undefined,{probeMetadata:false});
  const index={assets:[],root:config.libraryPaths[0],audioOutputMode:'sfx',keywordPreferences:config.keywords};
  if(score.cues.some(c=>!c.file)){
    console.error('刷新本机索引，检索未锁定的点位');
    for(const root of config.libraryPaths){
      const part=await indexer.indexDirectory(root);index.assets.push(...part.assets.filter(a=>/\.wav$/i.test(a.fileName)&&!isMusicAsset(a)));
      for(const msg of part.warnings.slice(0,3))console.error(msg);
    }
  }
  const options=[],memo=new Map();
  for(const c of score.cues){
    const pinned=Boolean(c.file||c.assetId);let pool;
    if(c.file){pool=[{file:await findFile(c,config),id:c.assetId,reason:'点位指定文件'}]}
    else if(c.assetId){
      const hits=index.assets.filter(a=>a.id===c.assetId||a.fileName.includes(`[${c.assetId}.wem]`));
      assert(hits.length===1,`素材 ID 缺失或重复，请指定文件 ${c.assetId}`);
      pool=[{file:hits[0].path,id:c.assetId,reason:'点位指定 ID'}];
    }else{
      const ctx={actor:c.actor,type:c.kind==='warning'?'telegraph':c.kind,category:c.role,query:c.query,description:c.sound,direction:{kind:c.kind,db:c.db}};
      const key=JSON.stringify(ctx);
      if(!memo.has(key))memo.set(key,indexer.search(index,c.query,host.WorkflowPolicy.SFX_WORKFLOW.independent.searchLimit,ctx));
      pool=memo.get(key).filter(a=>a.score>.05).map(({asset,score,reason})=>({file:asset.path,id:asset.id,rank:score,reason}));
    }
    const choices=[];
    for(const p of pool){
      const file=await realpath(p.file),library=config.libraryPaths.findIndex(root=>within(root,file));assert(library>=0,'素材超出授权库');
      const relativePath=path.relative(config.libraryPaths[library],file).split(path.sep).join('/');
      if(!/\.wav$/i.test(file)||isMusicAsset({fileName:path.basename(file),relativePath})){
        assert(!pinned,'请指定音效 WAV，避免引入音乐 '+file);continue;
      }
      choices.push({...p,file,library,relativePath,id:p.id??createHash('sha256').update(file).digest('hex').slice(0,20)});
    }
    assert(choices.length,`没有可用的名称候选 F${c.frame} ${c.query}`);options.push({pinned,choices});
  }
  await saveJSON(path.join(work,'selection.json'),{score,config,options});
  await python('validate_score.py',[work],env);
  return readJSON(path.join(work,'resolved.json'));
}
