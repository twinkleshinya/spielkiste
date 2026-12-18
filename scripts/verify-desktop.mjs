import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {SFX_WORKFLOW} from '../dist/src/sfx/WorkflowPolicy.js';
import {SFX_REQUIRED_CAPABILITIES} from '../dist/src/ui/SfxServerCompatibility.js';
const exec=promisify(execFile);
const root=path.resolve('.output/desktop-acceptance',String(Date.now())),workspace=path.join(root,'workspace'),release=process.env.SPIELKISTE_TEST_EXE?path.dirname(path.resolve(process.env.SPIELKISTE_TEST_EXE)):path.resolve('.output/desktop-release/win-unpacked');
await fs.mkdir(workspace,{recursive:true});await fs.rm(path.join(workspace,'desktop-smoke.json'),{force:true});
const launchEnv={...process.env,SPIELKISTE_DATA_DIR:workspace,SPIELKISTE_PROJECT_STYLES_DIR:path.join(workspace,'private-project-styles'),SPIELKISTE_SMOKE_HOLD:'1'};
if(process.argv.includes('--ai')) {
 const original=process.env.SFX_AI_CONFIG_PATH||(process.env.LOCALAPPDATA?path.join(process.env.LOCALAPPDATA,'Spielkiste','ai-config.json'):path.join(process.env.USERPROFILE||'','.spielkiste','ai-config.json'));
 const isolated=path.join(workspace,'isolated-ai','ai-config.json');
 await fs.mkdir(path.dirname(isolated),{recursive:true});
 try{await fs.copyFile(original,isolated);}catch(error){if(error.code!=='ENOENT')throw error;}
 launchEnv.SFX_AI_CONFIG_PATH=isolated;
}
if(!process.argv.includes('--ai')) {
 for(const key of Object.keys(launchEnv))if(key.startsWith('SFX_CCSWITCH_')||key==='SFX_USE_CCSWITCH')delete launchEnv[key];
 launchEnv.SFX_AI_CONFIG_PATH=path.join(workspace,'clean-user','ai-config.json');
 launchEnv.CODEX_HOME=path.join(workspace,'clean-user','.codex');
}
const executable=process.env.SPIELKISTE_TEST_EXE||path.join(release,'Spielkiste.exe');
const child=spawn(executable,['--spielkiste-smoke','--remote-debugging-port=0',...(process.argv.includes('--multiwindow')?['--spielkiste-smoke-visible']:[])],{windowsHide:true,stdio:'ignore',env:launchEnv});
const report={started:new Date().toISOString(),checks:[]};
let launchError,exitCode;child.on('error',error=>{launchError=error;});child.on('exit',code=>{exitCode=code;});
let boot;
try{
 for(let i=0;i<240;i++){if(launchError)throw launchError;if(exitCode!==undefined)throw new Error(`Packaged app exited before ready (${exitCode})`);try{boot=JSON.parse(await fs.readFile(path.join(workspace,'desktop-smoke.json'),'utf8'));break;}catch{await new Promise(resolve=>setTimeout(resolve,500));}}
 assert.ok(boot?.ready,'packaged desktop UI starts');assert.equal(boot.packaged,true);assert.equal(boot.nativeFolderPicker,true,'native folder picker is exposed by the sandboxed preload');report.checks.push('packaged UI, backend startup and native folder picker bridge');report.port=boot.port;
 const base=`http://127.0.0.1:${boot.port}`;
 const resourceRoot=path.join(path.dirname(boot.runtime),'app');
 const expectedPackage=JSON.parse(await fs.readFile('package.json','utf8'));
 const packagedPackage=JSON.parse(await fs.readFile(path.join(resourceRoot,'package.json'),'utf8'));
 assert.equal(packagedPackage.version,expectedPackage.version,'desktop package must use the current application version');
 const landing=await fetch(base+'/');assert.equal(landing.url,base+'/sfx?new=1');
 const html=await landing.text();assert.match(html,/id="create-form"/);assert.doesNotMatch(html,/外包文档/);
 for(const route of ['/index.html','/app.js','/styles.css','/api/runs','/api/jobs/test','/api/path-preview','/api/run'])assert.equal((await fetch(base+route,{method:route==='/api/run'?'POST':'GET'})).status,404,route);
 for(const file of ['dist/src/cli.js','dist/src/orchestrator','dist/src/agents','src/templates','src/ui/public/index.html','src/ui/public/app.js'])await assert.rejects(fs.access(path.join(resourceRoot,file)),{code:'ENOENT'});
 const session=await (await fetch(base+'/api/upload-session',{method:'POST',body:'{}'})).json();
 const uploaded=await fetch(base+'/api/upload?kind=videos&sessionId='+session.sessionId,{method:'POST',headers:{'x-file-name':encodeURIComponent('测试.mp4')},body:'fixture'});
 assert.equal(uploaded.status,201);assert.equal(await fs.readFile((await uploaded.json()).path,'utf8'),'fixture');
 report.checks.push('SFX-only home, legacy routes and resources removed, local video import working');
 const privatePages=new Set(['spielkiste-design-preview.html','sfx-three-compare.html','sfx-method-review.html']);
 const buildHash=createHash('sha256');let comparedFiles=0;
 async function compareResources(relative) {
  for(const item of await fs.readdir(path.resolve(relative),{withFileTypes:true})) {
   const file=path.posix.join(relative,item.name);
   if(item.isDirectory())await compareResources(file);
   else if(item.isFile()&&!(relative==='src/ui/public'&&privatePages.has(item.name))) {
    const expected=await fs.readFile(path.resolve(file));
    const actual=await fs.readFile(path.join(resourceRoot,file));
    assert.equal(createHash('sha256').update(actual).digest('hex'),createHash('sha256').update(expected).digest('hex'),`desktop and current web build differ: ${file}`);
    buildHash.update(file).update(expected);comparedFiles++;
   }
  }
 }
 for(const relative of ['dist/src/sfx','dist/src/ui','src/ui/public','desktop','templates/audio-workflow','.agents/skills/video-sfx-workflow','.agents/skills/video-sfx-timing','.agents/skills/video-sfx-selection','.agents/skills/video-sfx-mix-review'])await compareResources(relative);
 report.buildAlignment={appVersion:packagedPackage.version,workflowVersion:SFX_WORKFLOW.version,comparedFiles,sha256:buildHash.digest('hex')};
 report.checks.push('packaged analysis, selection, mixing, UI and workflow resources match the current web build byte for byte');
 async function api(url,body){const response=await fetch(base+url,body===undefined?{}:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const value=await response.json();if(!response.ok)throw new Error(`${url}: ${JSON.stringify(value)}`);return value;}
 async function wait(id){for(let i=0;i<360;i++){const status=await api(`/api/sfx/runs/${id}/status`);if(status.status==='failed')throw new Error(status.error);if(status.status==='ready')return api(`/api/sfx/runs/${id}`);await new Promise(resolve=>setTimeout(resolve,500));}throw new Error('render timeout');}
 const health=await api('/api/sfx/health');for(const capability of SFX_REQUIRED_CAPABILITIES)assert.ok(health.capabilities.includes(capability),capability);report.checks.push('all current web API capabilities are present in the packaged backend');
 for(const route of ['/sfx','/sfx.js','/sfx-library-history.js','/sfx-git.js','/sfx-clip-edit.js','/sfx-asset-exclusions.js','/AssetIntent.js','/WorkflowPolicy.js','/assets/spielkiste.ico','/api/sfx/workflow/guide','/api/sfx/workflow/bundle'])assert.equal((await fetch(base+route)).status,200,route);
 report.checks.push('static resources, icon, internal workflow resources');
 for(const route of ['/sfx-three-compare.html','/sfx-method-review.html','/spielkiste-design-preview.html'])assert.equal((await fetch(base+route)).status,404,`private development page omitted: ${route}`);
 const workflow=await api('/api/sfx/workflow');report.workflowVersion=workflow.profile.version;
 assert.deepEqual(workflow.profile,SFX_WORKFLOW,'desktop executes the same complete workflow policy as the web build');assert.equal('maxVideoSeconds' in workflow.profile.timing,false);
 report.checks.push('current workflow, no fixed video duration cap, private historical pages excluded');
 assert.deepEqual(await api('/api/sfx/projects'),[]);assert.equal((await api('/api/sfx/git-config')).configured,false);report.checks.push('fresh user contains no private projects or Git settings');
 const historyEndpoint='/api/sfx/library-history';
 assert.deepEqual((await api(historyEndpoint)).paths,[],'fresh user has no previous path history');
 const share='\\\\fixture-server\\shared\\音频库', drive='Z:\\Library\\金属';
 await Promise.all([share,drive].map(value=>api(historyEndpoint,{path:value})));
 assert.deepEqual((await api(historyEndpoint)).paths.sort(),[share,drive].sort());
 assert.equal((await api(historyEndpoint,{path:'z:/library/金属/'})).paths.length,2);
 assert.deepEqual((await api(historyEndpoint,{path:drive,forget:true})).paths,[share]);
 await assert.rejects(api(historyEndpoint,{path:'金属'}));
 assert.deepEqual((await api(historyEndpoint)).paths,[share]);
 report.checks.push('local path history: clean profile, drive and UNC, concurrent saves, dedupe, forget, keyword rejection');
 const initialStyles=await api('/api/sfx/styles');
 assert.equal(initialStyles.profiles.some(profile=>profile.projectPolicy),false,'the generic EXE must not bundle private project styles');
 const privateStyle=process.env.SPIELKISTE_TEST_PROJECT_STYLE?JSON.parse(await fs.readFile(process.env.SPIELKISTE_TEST_PROJECT_STYLE,'utf8')):{version:1,style:'Private Acceptance Fixture',researchedAt:'2026-12-12',model:'local-fixture',basis:'document-research',summary:'Synthetic private profile',references:[{title:'Synthetic fixture',url:'https://example.org',excerpt:'Synthetic local evidence'}],palette:[],avoid:[],actionGuidance:[],searchTerms:[],limitations:'Manual audition required',projectPolicy:{id:'private-acceptance-fixture',revision:'1',externalProcessing:'forbidden',audioProcessing:'forbidden',visualProcessing:'company-approved',visualInput:'frames-only',requireAudioReview:true,rules:[{scope:'all',domain:'baseline',requirement:'Local assets only',source:'Fixture'}]}};
 const installedStyle=await api('/api/sfx/styles/import',privateStyle);
 assert.deepEqual(installedStyle.projectPolicy,privateStyle.projectPolicy,'import preserves privacy and the complete project recipe');
 assert.ok((await api('/api/sfx/styles')).profiles.some(profile=>profile.style===privateStyle.style));
 const {StyleResearcher}=await import('../dist/src/sfx/StyleResearch.js');
 const webStyles=new StyleResearcher(path.join(root,'separate-web-style-cache'),undefined,undefined,launchEnv.SPIELKISTE_PROJECT_STYLES_DIR);
 assert.deepEqual((await webStyles.list()).find(profile=>profile.style===privateStyle.style)?.projectPolicy,privateStyle.projectPolicy,'web and EXE read the identical private project recipe');
 report.privateStyle={style:privateStyle.style,revision:privateStyle.projectPolicy.revision,audioProcessing:privateStyle.projectPolicy.audioProcessing,externalProcessing:privateStyle.projectPolicy.externalProcessing};
 report.checks.push('generic package excludes private styles; local import and cross-workspace recipe parity preserve privacy');
 const runtime=boot.runtime,ffmpeg=path.join(runtime,'ffmpeg.exe'),ffprobe=path.join(runtime,'ffprobe.exe'),git=path.join(runtime,'git/cmd/git.exe');
 assert.match((await exec(path.join(runtime,'audio-workflow/audio-workflow.exe'),['version'],{windowsHide:true})).stdout,/spielkiste-audio-workflow 1\.0\.0/);
 assert.equal((await api('/api/sfx/workflow')).audioWorkflow.workflow.model,'gpt-6.3-astra');
 report.checks.push('offline native audio worker and Astra delivery resources');
 const tools={};for(const [name,binary,args] of [['ffmpeg',ffmpeg,['-version']],['ffprobe',ffprobe,['-version']],['git',git,['--version']]])tools[name]=(await exec(binary,args,{windowsHide:true})).stdout.split(/\r?\n/)[0];report.tools=tools;report.checks.push('bundled FFmpeg, FFprobe, Git execute');
 const library=path.join(root,'中文音效库');await fs.mkdir(library,{recursive:true});const video=path.join(root,'中文测试视频.mp4'),audio=path.join(library,'boss_charge_cast.wav');
 await exec(ffmpeg,['-y','-f','lavfi','-i','color=c=0x536353:s=640x360:r=24:d=3','-f','lavfi','-i','sine=frequency=220:duration=3','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest',video],{windowsHide:true});
 await exec(ffmpeg,['-y','-f','lavfi','-i','sine=frequency=110:duration=1.4','-ac','2','-ar','48000','-c:a','pcm_s24le',audio],{windowsHide:true});
 const extraLibrary=path.join(root,'额外音效库');await fs.mkdir(extraLibrary);await fs.copyFile(audio,path.join(extraLibrary,'second_roar.wav'));
 const indexJob=await api('/api/sfx/library-index',{paths:[library,extraLibrary]});let indexStatus;
 for(let i=0;i<90;i++){indexStatus=await api(`/api/sfx/library-index/${indexJob.id}`);if(indexStatus.status!=='indexing')break;await new Promise(resolve=>setTimeout(resolve,500));}
 assert.equal(indexStatus.status,'ready',indexStatus.error);assert.equal(indexStatus.libraries[0].count,1);assert.equal(indexStatus.libraries[1].count,1);
 const indexes=await fs.readdir(path.join(workspace,'.output/sfx/indexes'));assert.ok(indexes.some(file=>file.endsWith('.json')));report.checks.push('persistent library scan index and manual refresh API');
 const created=await api('/api/sfx/runs',{name:'',videoPath:video,libraryPath:library,libraryPaths:[library,extraLibrary,library],analysisMode:'scene',workflowPreset:'custom',aiSelection:false,autoMix:false,autoRender:false,musicEnabled:false,reusePreserved:false});
 await wait(created.runId);const run=JSON.parse(await fs.readFile(path.join(workspace,'.output/sfx/runs',created.runId,'run.json'),'utf8'));assert.equal(run.assets.length,2);assert.equal(run.libraryPaths.length,2);assert.equal(run.name,'中文测试视频');assert.equal((await api('/api/sfx/projects')).find(project=>project.projectId===run.projectId)?.name,'中文测试视频');report.checks.push('multiple library indexes merge and deduplicate; blank project name uses Unicode video filename in saved projects, analysis API');
 const event={id:'charge',start:0.5,end:1.8,type:'charge',description:'Boss 蓄力',query:'charge cast',actor:'boss',category:'foley',confidence:1,source:'manual',candidates:[],requiresHumanReview:false};
 const placement={id:'charge-sound',eventId:'charge',assetId:run.assets[0].id,start:0.5,duration:1.25,sourceOffset:0.05,gainDb:-12,fadeIn:0.02,fadeOut:0.1,category:'foley',enabled:true};
 const edited=await api(`/api/sfx/runs/${run.id}/edit-preview`,{revision:run.revision,events:[event],placements:[placement],originalGainDb:-60,originalMuted:true,musicEnabled:false});
 const preview=await wait(edited.runId);assert.ok(preview.render);for(const [key,value] of Object.entries(placement))assert.deepEqual(preview.placements[0][key],value,key);report.checks.push('explicit edit preview renders with saved placement and fades');
 if(process.argv.includes('--multiwindow')) {
  assert.equal(boot.newProjectWindow,true);
  const debugPort=Number((await fs.readFile(path.join(workspace,'.desktop-state/DevToolsActivePort'),'utf8')).split('\n')[0]);
  const targets=()=>fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r=>r.json()).then(rows=>rows.filter(t=>t.type==='page'&&t.url.startsWith(base+'/sfx')));
  const target=(await targets())[0],socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  let sequence=0;const waiting=new Map();
  socket.addEventListener('message',event=>{const message=JSON.parse(event.data);const call=waiting.get(message.id);if(call){waiting.delete(message.id);message.error?call.reject(new Error(JSON.stringify(message.error))):call.resolve(message.result);}});
  const cdp=(method,params={})=>new Promise((resolve,reject)=>{const id=++sequence;waiting.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});
  const evaluate=async expression=>{const result=await cdp('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(result.exceptionDetails)throw new Error(JSON.stringify(result.exceptionDetails));return result.result?.value;};
  try {
   await cdp('Page.navigate',{url:base+'/sfx?new=1'});
   let styleAvailable=false;for(let n=0;n<120;n++){styleAvailable=await evaluate(`Array.from(document.getElementById('sound-style')?.options||[]).some(option=>option.value===${JSON.stringify(privateStyle.style)})`);if(styleAvailable)break;await new Promise(r=>setTimeout(r,100));}
   assert.ok(styleAvailable,'the imported private project style is selectable in the actual Electron dropdown');
   assert.deepEqual(await evaluate("[document.getElementById('audio-output-mode').value,document.getElementById('stereo-policy').value,typeof document.getElementById('native-workflow-delivery').onclick]"),['sfx','strict','function']);
   report.checks.push('Astra workflow defaults and REAPER readback control in Electron');
   assert.deepEqual(await evaluate(`Array.from(document.getElementById('ai-config-reasoning').options, o => [o.value,o.text])`),[['high','High'],['xhigh','Extreme High'],['max','Max']]);
   report.checks.push('actual Electron AI settings offer High, Extreme High and Max');
   const importVisible=await evaluate(`typeof document.getElementById('project-style-file').onchange==='function'&&!!document.getElementById('import-project-style')`);
   assert.ok(importVisible,'the packaged style import control is wired');report.checks.push('actual Electron style selector lists the locally installed project recipe');
   await cdp('Page.navigate',{url:base+`/sfx?run=${preview.id}`});
   let opened=false;for(let n=0;n<120;n++){opened=await evaluate(`document.getElementById('project-title')?.textContent?.length>0`);if(opened)break;await new Promise(r=>setTimeout(r,250));}assert.ok(opened,'actual project editor loads');
   const playback=await evaluate(`(async()=>{document.getElementById('show-preview').click();const v=document.getElementById('video');v.muted=true;await new Promise((resolve,reject)=>{if(v.readyState>=2)return resolve();v.addEventListener('loadeddata',resolve,{once:true});v.addEventListener('error',()=>reject(new Error('media error '+v.error?.code)),{once:true});setTimeout(()=>reject(new Error('video load timeout')),15000);});v.currentTime=.5;await v.play();await new Promise(r=>setTimeout(r,650));const result={error:v.error?.code||null,time:v.currentTime,width:v.videoWidth,height:v.videoHeight,readyState:v.readyState};v.pause();return result;})()`);
   assert.equal(playback.error,null);assert.ok(playback.time>.8&&playback.width>0&&playback.height>0,'actual preview decodes and playback clock advances');report.playback=playback;report.checks.push('actual Electron preview decode and playback, including audio track');
   const candidatePlayback=await evaluate(`(async()=>{const button=Array.from(document.querySelectorAll('#candidates button')).find(b=>b.textContent.includes('试听'));if(!button)throw new Error('candidate audition button missing');const a=document.getElementById('audition');const ready=new Promise((resolve,reject)=>{const timer=setTimeout(()=>{cleanup();reject(new Error('candidate playback timeout'));},15000);const cleanup=()=>{clearTimeout(timer);a.removeEventListener('playing',playing);a.removeEventListener('error',failed);};const playing=()=>{cleanup();resolve();};const failed=()=>{cleanup();reject(new Error('candidate playback error '+a.error?.code));};a.addEventListener('playing',playing);a.addEventListener('error',failed);});button.click();await ready;await new Promise(r=>setTimeout(r,350));const result={error:a.error?.code||null,time:a.currentTime,readyState:a.readyState,button:button.textContent,hidden:a.hidden,videoPaused:document.getElementById('video').paused};a.pause();return result;})()`);
   assert.equal(candidatePlayback.error,null);assert.ok(candidatePlayback.time>.1&&candidatePlayback.readyState>=2&&!candidatePlayback.hidden&&candidatePlayback.videoPaused,'candidate audition button must decode local audio, advance its clock and pause video');assert.equal(candidatePlayback.button,'正在播放');report.candidatePlayback=candidatePlayback;report.checks.push('actual candidate audition button starts audio playback and shows playback feedback');
   if(process.env.SPIELKISTE_TEST_REAL_RUN) {
    const id='00000000-0000-4000-8000-000000000001',directory=path.join(workspace,'.output/sfx/runs',id);
    await fs.mkdir(directory,{recursive:true});
    // Copy only metadata into the isolated test workspace; original media stay read-only.
    const raw=JSON.parse(await fs.readFile(process.env.SPIELKISTE_TEST_REAL_RUN,'utf8'));
    raw.id=id;await fs.writeFile(path.join(directory,'run.json'),JSON.stringify(raw));
    const assetCount=raw.assets.length;raw.assets=[];
    const responses=await Promise.all(Array.from({length:8},()=>fetch(base+`/api/sfx/runs/${id}/media/preview`,{method:'HEAD'})));
    assert.ok(responses.every(r=>r.status===200),'concurrent real preview requests succeed');
    const realPlayback=await evaluate(`(async()=>{const v=document.getElementById('video');v.src=${JSON.stringify(base+`/api/sfx/runs/${id}/media/preview`)};v.muted=true;await new Promise((resolve,reject)=>{v.addEventListener('loadeddata',resolve,{once:true});v.addEventListener('error',()=>reject(new Error('real media error '+v.error?.code)),{once:true});setTimeout(()=>reject(new Error('real video timeout')),30000);});v.currentTime=.5;await v.play();await new Promise(r=>setTimeout(r,700));const result={error:v.error?.code||null,time:v.currentTime,width:v.videoWidth,height:v.videoHeight};v.pause();return result;})()`);
    assert.equal(realPlayback.error,null);assert.ok(realPlayback.time>.8&&realPlayback.width>0);assert.equal((await api('/api/sfx/health')).ok,true);report.realPlayback={...realPlayback,assetCount};report.checks.push('actual user preview with large library: eight concurrent media requests and Electron playback, original untouched');
    if(process.argv.includes('--real-edit')) {
     const timeline=await api(`/api/sfx/runs/${id}`),placements=structuredClone(timeline.placements);
     assert.ok(placements.length,'real project contains placements');placements[0].gainDb=Math.max(-60,placements[0].gainDb-1);
     const updated=await api(`/api/sfx/runs/${id}/edit-preview`,{revision:timeline.revision,events:timeline.events,placements,originalGainDb:timeline.originalGainDb,originalMuted:timeline.originalMuted,musicEnabled:timeline.musicEnabled,audioOutputMode:timeline.audioOutputMode});
     const result=await wait(updated.runId);assert.deepEqual(result.placements,placements,'updated preview preserves requested timeline');
     const decoded=await evaluate(`(async()=>{const v=document.getElementById('video');v.src=${JSON.stringify(base+`/api/sfx/runs/${updated.runId}/media/preview`)};await new Promise((resolve,reject)=>{v.addEventListener('loadeddata',resolve,{once:true});v.addEventListener('error',()=>reject(new Error('updated real media error '+v.error?.code)),{once:true});setTimeout(()=>reject(new Error('updated real video timeout')),30000);});await v.play();await new Promise(r=>setTimeout(r,500));v.pause();return {time:v.currentTime,error:v.error?.code||null};})()`);
     assert.equal(decoded.error,null);assert.ok(decoded.time>.2);report.realEdit=decoded;report.checks.push('real large-library project edit preview renders and plays with exact saved placements');
    }
   }
   const layout=await evaluate(`(async()=>{const list=document.getElementById('event-list'),editor=document.getElementById('event-editor'),panel=document.querySelector('.inspector');for(let n=0;n<40;n++){const row=document.createElement('div');row.style.height='65px';row.textContent='滚动检查';list.append(row);}const spacer=document.createElement('div');spacer.style.height='1600px';editor.append(spacer);document.querySelector('.workspace-grid').scrollIntoView({block:'start'});await new Promise(r=>requestAnimationFrame(r));list.scrollTop=120;editor.scrollTop=0;const before={left:list.scrollTop,page:scrollY};editor.scrollTop=200;await new Promise(r=>requestAnimationFrame(r));const right={left:list.scrollTop,page:scrollY,editor:editor.scrollTop};list.scrollTop=240;await new Promise(r=>requestAnimationFrame(r));const after={left:list.scrollTop,page:scrollY,editor:editor.scrollTop};return {before,right,after,contain:getComputedStyle(editor).overscrollBehaviorY,height:editor.clientHeight,overflow:editor.scrollHeight,panelHeight:panel.clientHeight};})()`);
   assert.ok(layout.right.editor>0,'right editor actually scrolls');assert.equal(layout.right.left,layout.before.left,'right scroll leaves sound list fixed');assert.equal(layout.right.page,layout.before.page,'right scroll leaves page fixed');assert.ok(layout.after.left>layout.right.left);assert.equal(layout.after.editor,layout.right.editor,'sound list scroll leaves editor fixed');assert.equal(layout.contain,'contain');report.layout=layout;report.checks.push('real Chromium layout: independent sound list and placement editor scrolling');
   const wheel=async expression=>{
    const before=await evaluate(expression);
    await cdp('Page.bringToFront');
    await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',x:before.x,y:before.y});
    await cdp('Input.dispatchMouseEvent',{type:'mouseWheel',x:before.x,y:before.y,deltaX:0,deltaY:310});
    await new Promise(r=>setTimeout(r,250));
    return {before,after:await evaluate(`({page:scrollY,list:document.getElementById('event-list').scrollTop,editor:document.getElementById('event-editor').scrollTop})`)};
   };
   const listWheel=await wheel(`(()=>{const e=document.getElementById('event-list');e.scrollTop=0;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:Math.max(25,r.y)+60,page:scrollY,list:e.scrollTop,editor:document.getElementById('event-editor').scrollTop}})()`);
   report.wheelList=listWheel;
   assert.ok(listWheel.after.list>listWheel.before.list,'mouse wheel scrolls the event list');assert.equal(listWheel.after.editor,listWheel.before.editor);
   const editorWheel=await wheel(`(()=>{const e=document.getElementById('event-editor');e.scrollTop=0;const r=e.getBoundingClientRect();return {x:r.x+25,y:Math.max(25,r.y)+65,page:scrollY,list:document.getElementById('event-list').scrollTop,editor:e.scrollTop}})()`);
   assert.ok(editorWheel.after.editor>editorWheel.before.editor,'mouse wheel scrolls placements');assert.equal(editorWheel.after.list,editorWheel.before.list);
   await evaluate(`document.getElementById('open-new-project').click();scrollTo(0,0)`);
   const pageWheel=await wheel(`({x:35,y:350,page:scrollY,list:0,editor:0})`);
   assert.ok(pageWheel.after.page>pageWheel.before.page,'mouse wheel scrolls new-project settings');
   await evaluate(`document.getElementById('add-library-path').click();document.querySelector('#library-paths .library-path-extra').value='D:/ExtraSounds'`);
   const extraPaths=await evaluate(`({count:document.querySelectorAll('#library-paths .library-path-extra').length,value:document.querySelector('#library-paths .library-path-extra').value})`);
   assert.equal(extraPaths.count,1);assert.equal(extraPaths.value,'D:/ExtraSounds');
   report.wheel={listWheel,editorWheel,pageWheel};report.checks.push('actual mouse wheel input scrolls settings, events and placements; multiple library path rows editable');
   const invalidVideo=path.join(root,'失败测试.mp4');await fs.writeFile(invalidVideo,'invalid video fixture');
   const failed=await api('/api/sfx/runs',{videoPath:invalidVideo,libraryPath:library,libraryPaths:[library,extraLibrary],libraryPreferences:[{path:extraLibrary,weight:3}],soundRequirements:'突出吼叫',audioOutputMode:'all',analysisMode:'scene',workflowPreset:'custom',aiSelection:false,autoRender:false,reusePreserved:false});
   await assert.rejects(wait(failed.runId));
   await cdp('Page.navigate',{url:base+`/sfx?run=${failed.runId}`});
   let canReconfigure=false;for(let n=0;n<120;n++){canReconfigure=await evaluate(`document.getElementById('reconfigure-task')?.hidden===false`);if(canReconfigure)break;await new Promise(r=>setTimeout(r,100));}
   assert.ok(canReconfigure,'failed project exposes reconfigure action');
   const reconfigured=await evaluate(`(()=>{document.getElementById('reconfigure-task').click();return {visible:!document.getElementById('new-project-setup').hidden,paths:[document.getElementById('library-path').value,...Array.from(document.querySelectorAll('#library-paths .library-path-extra')).map(e=>e.value)],requirements:document.getElementById('sound-requirements').value,priorities:document.querySelectorAll('#library-preferences .preference-path').length,enabled:!document.getElementById('audio-output-mode').disabled}})()`);
   assert.ok(reconfigured.visible&&reconfigured.enabled);assert.deepEqual(reconfigured.paths,[library,extraLibrary]);assert.equal(reconfigured.requirements,'突出吼叫');assert.equal(reconfigured.priorities,1);
   report.checks.push('failed real media analysis opens complete editable inputs with multiple libraries and priority path');
   await evaluate('window.spielkisteDesktop.newWindow()');assert.equal((await targets()).length,2,'button opens another project window');
   const second=spawn(executable,['--spielkiste-smoke'],{windowsHide:true,stdio:'ignore',env:launchEnv});second.on('error',()=>{});
   // Portable launchers unpack their bundled runtime before delivering the
   // second-instance event; allow that startup work on slower Windows disks.
   let count=0;for(let n=0;n<480;n++){count=(await targets()).length;if(count===3)break;await new Promise(r=>setTimeout(r,250));}assert.equal(count,3,'relaunching EXE opens a third window');
   const pages=await targets();assert.ok(pages.every(p=>new URL(p.url).origin===base),'all windows share one backend');
   await cdp('Page.close');assert.equal((await api('/api/sfx/health')).ok,true,'closing first editor keeps backend alive');
   let remaining=3;for(let n=0;n<80;n++){remaining=(await targets()).length;if(remaining===2)break;await new Promise(r=>setTimeout(r,100));}
   assert.equal(remaining,2,'other editors remain open');report.checks.push('EXE relaunch and new-window button share backend; closing one editor preserves other windows');
  }finally{socket.close();}
 }
 const probe=JSON.parse((await exec(ffprobe,['-v','error','-show_format','-show_streams','-of','json',preview.render.video],{windowsHide:true})).stdout);assert.ok(probe.streams.some(s=>s.codec_type==='video'));assert.ok(probe.streams.some(s=>s.codec_type==='audio'));report.preview={duration:probe.format.duration,video:preview.render.video};
 const ranged=await fetch(base+`/api/sfx/runs/${preview.id}/media/preview`,{headers:{range:'bytes=0-1023'}});assert.equal(ranged.status,206);report.rangeStatus=ranged.status;
 const projectId=preview.projectId;
 const namedVersion=await api(`/api/sfx/projects/${projectId}/save-version`,{name:'验收命名版本',runId:preview.id});
 assert.notEqual(namedVersion.runId,preview.id);
 const namedRun=await api(`/api/sfx/runs/${namedVersion.runId}`);
 assert.deepEqual(namedRun.placements,preview.placements);assert.deepEqual(namedRun.events,preview.events);
 assert.deepEqual(await fs.readFile(namedRun.render.video),await fs.readFile(preview.render.video));
 const versions=await api(`/api/sfx/projects/${projectId}/versions`);
 assert.equal(versions.find(version=>version.runId===namedRun.id)?.name,'验收命名版本');
 report.checks.push('named local version saves placements, events and identical preview without overwriting parent');
 await api(`/api/sfx/projects/${projectId}/rename`,{name:'验收已重命名'});
 const saved=await api(`/api/sfx/projects/${projectId}/save-as`,{name:'验收副本'});assert.notEqual(saved.projectId,projectId);
 const restored=await api(`/api/sfx/projects/${projectId}/restore`,{runId:run.id});assert.equal((await wait(restored.runId)).placements.length,0);report.checks.push('local rename, save-as and historical rollback without remote');
 const muted=await api(`/api/sfx/runs/${preview.id}/edit-preview`,{revision:preview.revision,events:[{...event,muted:true}],placements:[placement],originalGainDb:-60,originalMuted:true,musicEnabled:false});assert.ok((await wait(muted.runId)).render);report.checks.push('muted event creates valid silent preview');
 const exported=await api(`/api/sfx/runs/${preview.id}/export/reaper`,{outputPath:path.join(root,'REAPER验收','Boss'),channelMode:'preserve',audioFormat:'preserve',sampleRate:0});assert.match(exported.outputPath,/\.rpp$/i);const rpp=await fs.readFile(exported.outputPath,'utf8');const references=[...rpp.matchAll(/^\s*FILE "([^"]+)"/gm)].map(m=>m[1]);assert.ok(references.length>=2);for(const ref of references){assert.equal(path.isAbsolute(ref),false);await fs.access(path.join(path.dirname(exported.outputPath),ref));}report.checks.push('portable REAPER video and audio tracks, .rpp extension and bundled template');
 if(process.argv.includes('--native-reaper'))for(const channelMode of ['stereo','mono']){
  const native=await api(`/api/sfx/runs/${preview.id}/export/reaper`,{outputPath:path.join(root,`REAPER-${channelMode}`,'Boss'),channelMode,audioFormat:'wav24',sampleRate:44100});
  const audioFiles=native.manifest.media.filter(file=>file.kind==='audio');assert.ok(audioFiles.length);
  for(const file of audioFiles){const meta=JSON.parse((await exec(ffprobe,['-v','error','-show_streams','-of','json',path.join(path.dirname(native.outputPath),file.relativePath)],{windowsHide:true})).stdout).streams[0];assert.equal(meta.channels,channelMode==='mono'?1:2);assert.equal(Number(meta.sample_rate),44100);assert.equal(meta.bits_per_sample,24);}
  report.checks.push(`native REAPER ${channelMode}, WAV 24-bit 44100 Hz verified by FFprobe`);
 }
 const ai=await api('/api/sfx/ai-config');report.ai={configured:ai.configured,ready:ai.ready,model:ai.model,source:ai.source};
 if(!process.argv.includes('--ai')){assert.equal(ai.configured,false);assert.equal(ai.ready,false);report.checks.push('clean user has no AI credentials or inherited connection readiness');}
 if(process.argv.includes('--ai')){const test=await api('/api/sfx/ai-config/test',{});assert.equal(test.ok,true);assert.equal(test.model,ai.model);report.ai.test={ok:test.ok,model:test.model,capabilities:test.capabilities,elapsedMs:test.elapsedMs};report.checks.push(`actual configured ${test.model} connection`);}
 report.ok=true;
}catch(error){report.ok=false;report.error=error.stack;throw error;}
finally{report.finished=new Date().toISOString();await fs.writeFile(path.join(root,'report.json'),JSON.stringify(report,null,2));await fs.writeFile(path.resolve('.output/desktop-acceptance/latest.json'),JSON.stringify({...report,root},null,2));if(process.platform==='win32'){for(const pid of new Set([boot?.processId,child.pid].filter(Boolean))){try{await exec('taskkill.exe',['/PID',String(pid),'/T','/F'],{windowsHide:true});}catch{}}}else child.kill();console.log(JSON.stringify(report,null,2));}
