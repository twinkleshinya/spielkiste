import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {CreateRunSchema} from '../src/sfx/models.js';
import {SfxRunStore} from '../src/sfx/SfxRunStore.js';
import {SfxService} from '../src/sfx/SfxService.js';

export async function testCreativeBriefPersistence() {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'spielkiste-brief-'));
  try {
    const input={videoPath:'demo.mp4',libraryPath:'library',videoDescription:'角色释放剑气',soundRequirements:'突出蓄力，环境轻一些',style:'修仙'};
    const parsed=CreateRunSchema.parse(input) as any;
    assert.equal(parsed.style,'修仙');
    const store=new SfxRunStore(root),run=await store.createRun(input);
    const saved=await store.readRun(run.id) as any;
    assert.equal(saved.videoDescription,input.videoDescription);assert.equal(saved.soundRequirements,input.soundRequirements);assert.equal(saved.style,'修仙');
  }finally{await fs.rm(root,{recursive:true,force:true});}
}

export async function testReanalysisUsesNewBriefAndPreservesParent() {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'spielkiste-reanalysis-'));
  try {
    const video=path.join(root,'demo.mp4'), library=path.join(root,'library');
    await fs.mkdir(library); await fs.writeFile(video,'video');
    const service=new SfxService(path.join(root,'output'));
    const source=await service.store.createRun({projectId:'11111111-1111-4111-8111-111111111111',videoPath:video,libraryPath:library,name:'原始项目',videoDescription:'旧说明',soundRequirements:'旧要求',style:'修仙'});
    source.status='ready'; source.duration=1; source.scenes=[{start:0,end:1}];
    await service.store.save(source);
    let captured:any;
    (service as any).create=async (input:any)=>{captured=input;return {runId:'new-run'}};
    const result=await service.reanalyze(source.id,{mode:'brief',videoDescription:'新增：Boss在远处咆哮后砸地',soundRequirements:'突出砸地，压低细碎声',style:'暗黑奇幻'});
    assert.equal(result.runId,'new-run');
    assert.equal(captured.projectId,source.projectId);
    assert.equal(captured.parentRunId,source.id);
    assert.equal(captured.reusePreserved,false);
    assert.equal(captured.videoDescription,'新增：Boss在远处咆哮后砸地');
    assert.equal(captured.soundRequirements,'突出砸地，压低细碎声');
    assert.equal(captured.style,'暗黑奇幻');
    const visual=await service.reanalyze(source.id,{mode:'visual',videoDescription:'这段不应作为约束',soundRequirements:'保留关键动作',style:'修仙'});
    assert.equal(visual.runId,'new-run');
    assert.equal(captured.videoDescription,undefined);
    source.status='failed';source.error='文件扫描超过 10 分钟';await service.store.save(source);
    await service.reanalyze(source.id,{mode:'brief'});
    assert.equal(captured.parentRunId,source.id,'failed generation retries create a new version in the same project');
    assert.equal((await service.store.readRun(source.id)).error,source.error,'retry preserves the original failure evidence');
  }finally{await fs.rm(root,{recursive:true,force:true});}
}

export async function testReanalysisAcceptsFullInputOverrides() {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'spielkiste-reanalysis-inputs-'));
  try {
    const video=path.join(root,'old.mp4'),nextVideo=path.join(root,'next.mp4'),library=path.join(root,'library'),library2=path.join(root,'library2');
    await fs.mkdir(library);await fs.mkdir(library2);await fs.writeFile(video,'video');await fs.writeFile(nextVideo,'video');
    const service=new SfxService(path.join(root,'output'));
    const source=await service.store.createRun({projectId:'22222222-2222-4222-8222-222222222222',videoPath:video,libraryPath:library,libraryPaths:[library],name:'失败输入',soundRequirements:'旧要求'});
    source.status='failed';source.error='测试失败';await service.store.save(source);
    let captured:any; (service as any).create=async(input:any)=>{captured=input;return {runId:'new-run'}};
    const result=await service.reanalyze(source.id,{mode:'brief',videoPath:nextVideo,libraryPath:library2,libraryPaths:[library2],audioOutputMode:'sfx',musicLibraryPath:'',libraryPreferences:[],excludedKeywords:['bad'],videoDescription:'新描述',soundRequirements:'只要叫声',style:'暗黑奇幻',referenceWorks:['黑神话：悟空']});
    assert.equal(result.runId,'new-run');assert.equal(captured.parentRunId,source.id);assert.equal(captured.videoPath,nextVideo);assert.deepEqual(captured.libraryPaths,[library2]);assert.equal(captured.audioOutputMode,'sfx');assert.deepEqual(captured.excludedKeywords,['bad']);assert.equal(captured.soundRequirements,'只要叫声');
    for(const mode of ['visual','brief'] as const){
      const preferences=[{path:path.join(root,'preferred'),weight:8}],keywords=[{keyword:'roar',weight:7,scope:'boss'}];
      const exclusions=[path.join(root,'excluded')],before=await fs.readFile(path.join(service.store.directory(source.id),'run.json'),'utf8');
      await service.reanalyze(source.id,{mode,libraryPath:library2,libraryPaths:[library2,library],libraryPreferences:preferences,keywordPreferences:keywords,excludedLibraryPaths:exclusions,excludedKeywords:['chirp'],musicLibraryPath:'',audioOutputMode:'sfx',videoDescription:'怪物吼叫',soundRequirements:'只要叫声'});
      assert.deepEqual(captured.libraryPaths,[library2,library]);assert.deepEqual(captured.libraryPreferences,preferences);
      assert.deepEqual(captured.keywordPreferences,keywords);assert.deepEqual(captured.excludedLibraryPaths,exclusions);
      assert.deepEqual(captured.excludedKeywords,['chirp']);assert.equal(captured.musicLibraryPath,'');
      assert.equal(captured.videoDescription,mode==='brief'?'怪物吼叫':undefined);
      assert.equal(captured.soundRequirements,'只要叫声');assert.equal(captured.reusePreserved,false);
      const child=await service.store.createRun(captured);
      assert.deepEqual(child.libraryPreferences,preferences);assert.deepEqual(child.keywordPreferences,keywords);
      assert.deepEqual(child.excludedLibraryPaths,exclusions);assert.equal(child.audioOutputMode,'sfx');assert.equal(child.musicEnabled,false);
      assert.equal(await fs.readFile(path.join(service.store.directory(source.id),'run.json'),'utf8'),before,'reanalysis must preserve parent settings and failure evidence byte for byte');
    }
  } finally { await fs.rm(root,{recursive:true,force:true}); }
}
