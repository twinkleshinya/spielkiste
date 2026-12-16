import {listenForTest} from './sfx-test-listener.js';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {StyleResearcher} from '../src/sfx/StyleResearch.js';
import {StyleProfileSchema,projectProcessingPolicy} from '../src/sfx/CreativeBrief.js';
import {SfxService} from '../src/sfx/SfxService.js';
import {handleSfxRequest} from '../src/ui/sfx-routes.js';
import {editorHarness} from './sfx-edit-preview-ui.test.js';

const privateProfile=()=>StyleProfileSchema.parse({version:1,style:'Private Fixture',researchedAt:'2026-12-12',model:'local-review',basis:'document-research',summary:'Synthetic private sound recipe',references:[{title:'Local fixture',url:'https://example.org',excerpt:'Synthetic local evidence'}],palette:['restrained'],avoid:[],actionGuidance:['Preserve main actions'],searchTerms:['cast'],limitations:'Manual audition required',projectPolicy:{id:'private-fixture',revision:'1',externalProcessing:'forbidden',audioProcessing:'forbidden',visualProcessing:'company-approved',visualInput:'frames-only',requireAudioReview:true,rules:[{scope:'all',domain:'baseline',requirement:'Keep private assets local',source:'Synthetic fixture'}]}});

// Catches workspace-only discovery: an EXE starts in a different cwd from the web server.
export async function testSharedPrivateStyleMigratesFromWebWorkspace(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-shared-style-'));
  let outbound=0;const forbidden=async()=>{outbound++;throw new Error('must stay local');};
  const profile=privateProfile(),webRoot=path.join(root,'web'),shared=path.join(root,'shared');
  try{
    await fs.mkdir(path.join(webRoot,'project-styles'),{recursive:true});
    await fs.writeFile(path.join(webRoot,'project-styles','private-fixture.json'),JSON.stringify(profile));
    const web=new (StyleResearcher as any)(webRoot,forbidden,forbidden,shared);
    assert.ok((await web.list()).some((p:any)=>p.style==='Private Fixture'));
    const desktop=new (StyleResearcher as any)(path.join(root,'desktop'),forbidden,forbidden,shared);
    const visible=(await desktop.list()).filter((p:any)=>p.style==='Private Fixture');
    assert.equal(visible.length,1,'a private style installed in the web workspace must be visible in a clean EXE workspace');
    assert.deepEqual(visible[0].projectPolicy,profile.projectPolicy,'sharing must retain audio, frame and internal-data boundaries');
    assert.deepEqual(await desktop.research('Private Fixture','unused','high',undefined,true),profile,'refresh must use the reviewed local recipe');
    assert.equal(outbound,0);
    const isolated=new (StyleResearcher as any)(path.join(root,'other-user'),forbidden,forbidden,path.join(root,'other-user-shared'));
    assert.equal((await isolated.list()).some((p:any)=>p.projectPolicy?.id==='private-fixture'),false,'another user must not inherit private styles');
  }finally{await fs.rm(root,{recursive:true,force:true});}
}

// Catches missing import route, invalid public profiles and stale workspace copies shadowing updates.
export async function testPrivateStyleImportApiAndSharedUpdates(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'sfx-style-import-')),shared=path.join(root,'shared');
  const service=new SfxService(path.join(root,'data'));
  service.styles=new (StyleResearcher as any)(path.join(root,'web'),undefined,undefined,shared);
  const server=http.createServer((req,res)=>{void handleSfxRequest(req,res,new URL(req.url!,'http://localhost'),service);});
  await listenForTest(server);
  const base=`http://127.0.0.1:${(server.address() as any).port}`;
  const send=(profile:unknown)=>fetch(base+'/api/sfx/styles/import',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(profile)});
  try{
    const profile=privateProfile();
    const invalid=await send({...profile,projectPolicy:undefined});
    assert.equal(invalid.status,400,'import must reject generic profiles without a private project policy');
    assert.equal((await service.styles.list()).some(p=>p.style===profile.style),false);
    const imported=await send(profile);assert.equal(imported.status,200,'a local private style can be imported without an AI connection');
    assert.deepEqual(await imported.json(),profile);
    const desktop=new (StyleResearcher as any)(path.join(root,'desktop'),undefined,undefined,shared);
    assert.deepEqual((await desktop.list()).find((p:any)=>p.style===profile.style),profile);
    assert.deepEqual(projectProcessingPolicy({styleProfile:profile}),{privateProject:true,audioAllowed:false,visualAllowed:true,internalDataAllowed:false,framesOnly:true,localAudio:true});
    const changed={...profile,projectPolicy:{...profile.projectPolicy!,revision:'2'}};
    assert.equal((await send(changed)).status,200);
    assert.equal((await desktop.list()).filter((p:any)=>p.style===profile.style).length,1);
    assert.equal((await desktop.research(profile.style,'unused')).projectPolicy.revision,'2','another running workspace sees imported updates');
    assert.ok((await fs.readdir(shared)).some(name=>name.endsWith('.bak')),'reimport preserves the previous private recipe');
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await fs.rm(root,{recursive:true,force:true});}
}

export async function testPrivateStyleImportImmediatelyUpdatesSelection(){
  const ui=await editorHarness(),profile=privateProfile(),before=ui.getRun();
  ui.$('sound-style').children=[{value:''},{value:'custom'}];
  let imported=false;const previousFetch=ui.context.fetch;
  ui.context.fetch=async(url:string,options:any)=>{
    if(url==='/api/sfx/styles/import'){assert.deepEqual(JSON.parse(options.body),profile);imported=true;return {ok:true,json:async()=>profile};}
    if(url==='/api/sfx/styles')return {ok:true,json:async()=>({profiles:imported?[profile]:[]})};
    return previousFetch(url,options);
  };
  ui.$('project-style-file').files=[{size:1000,text:async()=>JSON.stringify(profile)}];
  assert.equal(typeof ui.$('project-style-file').onchange,'function','the style file picker needs a working import handler');
  await ui.$('project-style-file').onchange();
  assert.equal(imported,true);
  assert.equal(ui.$('sound-style').value,'Private Fixture');
  assert.equal(ui.$('sound-style').children.filter((o:any)=>o.value==='Private Fixture').length,1);
  assert.deepEqual(ui.getRun(),before,'importing a style does not replace existing project audio');
  assert.equal(ui.calls.some(c=>c.url==='/api/sfx/runs'),false);
  ui.exec('setBusy(true)');assert.equal(ui.$('import-project-style').disabled,true);
  ui.exec('setBusy(false)');assert.equal(ui.$('import-project-style').disabled,false);
}
