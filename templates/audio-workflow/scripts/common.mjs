import {readFile,writeFile,mkdir,realpath,stat,access} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import path from 'node:path';
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';

export const folder=path.dirname(fileURLToPath(import.meta.url));
export const readJSON=async f=>JSON.parse((await readFile(f,'utf8')).replace(/^\uFEFF/,''));
export const saveJSON=async (f,obj)=>writeFile(f,JSON.stringify(obj,null,2)+'\n','utf8');
export const exists=async f=>access(f).then(()=>true,()=>false);
export const isMain=url=>!!process.argv[1]&&url===pathToFileURL(path.resolve(process.argv[1])).href;
export const within=(root,file)=>{const p=path.relative(root,file);return p!==''&&!path.isAbsolute(p)&&p!=='..'&&!p.startsWith('..'+path.sep)};
export const safeText=(t,n=100)=>typeof t==='string'&&t.trim()&&t.length<=n&&!/[\u0000-\u001f"]/.test(t);
export const safeFile=v=>safeText(v)&&!/[<>:/\\|?*]|[. ]$|^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(v);
export function args(argv,flags=[],values=[]){
  const a={};for(let i=0;i<argv.length;i++){
    const key=argv[i];if(!key.startsWith('--'))throw Error('参数格式有误 '+key);
    const k=key.slice(2);if(flags.includes(k)||k==='help')a[k]=true;
    else if(values.includes(k)&&argv[i+1]&&!argv[i+1].startsWith('--'))a[k]=argv[++i];
    else throw Error('未知参数或未提供值 '+key);
  }return a;
}
export async function configFrom(file){
  const configPath=path.resolve(file), cfg=await readJSON(configPath), base=path.dirname(configPath);
  for(const [k,v] of Object.entries({sampleRate:48000,channels:2,originalMuted:true,musicEnabled:false,audioOutputMode:'sfx',workflowPreset:'reference-v6',autoMix:true,generateReaperProject:true})){
    if(k in cfg&&cfg[k]!==v)throw Error(`此工作流要求 ${k}=${v}`);cfg[k]=v;
  }
  assert(safeFile(cfg.name),'请提供不含路径或特殊字符的工程名');
  assert(typeof cfg.videoPath==='string'&&cfg.videoPath.trim()&&typeof cfg.outputDirectory==='string'&&cfg.outputDirectory.trim(),'需要 videoPath 和 outputDirectory');
  assert(Array.isArray(cfg.libraryPaths)&&cfg.libraryPaths.length>=1&&cfg.libraryPaths.length<=14&&cfg.libraryPaths.every(v=>typeof v==='string'&&v.trim()),'请指定 1–14 个素材库');
  const abs=v=>path.resolve(base,v);
  cfg.videoPath=abs(cfg.videoPath);cfg.libraryPaths=cfg.libraryPaths.map(abs);
  cfg.outputDirectory=abs(cfg.outputDirectory);cfg.timingScorePath=abs(cfg.timingScorePath||'timing-score.json');
  if(cfg.resourceRoot)cfg.resourceRoot=abs(cfg.resourceRoot);
  if(cfg.reaperPath)cfg.reaperPath=abs(cfg.reaperPath);
  cfg.stereoPolicy??='strict';assert(['strict','convert'].includes(cfg.stereoPolicy),'stereoPolicy 仅支持 strict 或 convert');
  for(const k of ['generateReviewPage','verifyNativeReaper','packageZip']){
    cfg[k]??=k!=='verifyNativeReaper';assert(typeof cfg[k]==='boolean',k+' 应为布尔值');
  }
  for(const k of ['actorLabels','groupLabels'])if(k in cfg)assert(cfg[k]&&typeof cfg[k]==='object'&&!Array.isArray(cfg[k]),k+' 应为对象');
  if('seriesLabels' in cfg)assert(Array.isArray(cfg.seriesLabels),'seriesLabels 应为数组');
  for(const k of ['videoDescription','soundRequirements','notes'])if(k in cfg)assert(typeof cfg[k]==='string'&&cfg[k].length<=4000,k+' 超过 4000 字或类型无效');
  cfg.preferredKeywords??=[];cfg.additionalKeywords??=[];
  assert(Array.isArray(cfg.preferredKeywords)&&Array.isArray(cfg.additionalKeywords),'关键词请用数组');
  cfg.keywords=[...cfg.preferredKeywords.map(p=>({scope:'boss',purpose:'material',...p})),...cfg.additionalKeywords.map(keyword=>({keyword,weight:5,scope:'all',purpose:'material'}))];
  assert(cfg.keywords.length<=12&&cfg.keywords.every(p=>safeText(p.keyword,120)&&/[\p{L}\p{N}]/u.test(p.keyword)&&Number.isFinite(p.weight)&&p.weight>=1&&p.weight<=10&&p.purpose==='material'&&['boss','all','player','ui','ambience'].includes(p.scope)),'最多 12 个有效关键词，权重为 1–10');
  return cfg;
}
export async function loadHost(hint){
  const roots=[hint||process.env.SPIELKISTE_RESOURCE_ROOT];
  if(!roots[0])for(let p of [process.cwd(),folder])for(;;){roots.push(p);if(path.dirname(p)===p)break;p=path.dirname(p)}
  for(const h of roots.filter(Boolean)){
    const root=path.resolve(h);if(!await exists(path.join(root,'dist/src/sfx/WorkflowPolicy.js')))continue;
    process.env.SPIELKISTE_RESOURCE_ROOT=root;
    const m={root,version:(await readJSON(path.join(root,'package.json'))).version};
    for(const name of ['AudioCandidateClips','AstraDirector','AutoMix','IndependentMix','models','AudioLibraryIndexer','ReaperExporter','ReaperNative','SfxRenderer','WorkflowPolicy','WorkflowReport','FfmpegBinaries'])
      m[name]=await import(pathToFileURL(path.join(root,'dist/src/sfx',name+'.js')).href);
    const policy=m.WorkflowPolicy.SFX_WORKFLOW;
    assert(policy.id==='reference-v6'&&policy.output.channels===2&&policy.output.sampleRate===48000&&policy.mix.preservePitch&&policy.mix.preserveSpeed&&!policy.mix.addedReverb,'宿主策略与双声道工作流不兼容');
    return m;
  }
  throw Error('找不到 Spielkiste 构建。请用 --resource-root 指向包含 dist、node_modules、templates 的工具根目录');
}
export async function ensureInputs(cfg){
  cfg.videoPath=await realpath(cfg.videoPath);assert((await stat(cfg.videoPath)).isFile());
  cfg.libraryPaths=await Promise.all(cfg.libraryPaths.map(p=>realpath(p)));
  for(const p of cfg.libraryPaths){assert((await stat(p)).isDirectory(),p+' 不是目录');assert(!within(p,cfg.outputDirectory)&&cfg.outputDirectory!==p,'请将输出放在音效库外，避免后续检索到成品')}
}
export function python(script,params=[],env={}){
  return new Promise((resolve,reject)=>{
    const child=spawn(process.env.PYTHON||'python',['-B','-X','utf8',path.join(folder,script),...params],{
      shell:false,windowsHide:true,env:{...process.env,PYTHONIOENCODING:'utf-8',...env},stdio:['ignore','inherit','inherit']});
    child.on('error',reject);child.on('close',(rc,sig)=>rc===0?resolve():reject(Error(`${script} 退出码 ${rc??sig}`)));
  });
}
export async function reserveOutput(dest,zip){
  if(await exists(dest)||zip&&await exists(dest+'.zip'))throw Error('输出目录或 ZIP 已存在，请选新目录或传 --out。未覆盖 '+dest);
  await mkdir(path.dirname(dest),{recursive:true});
}
