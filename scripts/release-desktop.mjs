import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

async function run(args,{capture=false}={}) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,args,{stdio:capture?['ignore','pipe','pipe']:'inherit',windowsHide:true});
    let output='';
    if(capture)for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{output+=chunk;process.stdout.write(chunk);});
    child.once('error',reject);
    child.once('exit',code=>code===0?resolve(output):reject(Object.assign(new Error(`Release step failed (${code}): ${args[0]}`),{output})));
  });
}

await run(['scripts/build-user-guide.mjs']);
await run(['node_modules/typescript/bin/tsc','-p','tsconfig.json']);
const checkDir=path.resolve('.output/release-checks');await fs.mkdir(checkDir,{recursive:true});
const testLog=path.join(checkDir,`npm-test-${Date.now()}.log`);
try {
  const output=await run(['dist/tests/run-tests.js'],{capture:true});
  await fs.writeFile(testLog,output);
  await fs.writeFile(path.join(checkDir,'latest.json'),JSON.stringify({generatedAt:new Date().toISOString(),codeBuild:'passed',regressionSuite:'passed',testLog},null,2));
} catch(error) {
  await fs.writeFile(testLog,error.output||String(error));
  await fs.writeFile(path.join(checkDir,'latest.json'),JSON.stringify({generatedAt:new Date().toISOString(),codeBuild:'passed',regressionSuite:'failed',testLog},null,2));
  throw error;
}
await run(['scripts/prepare-desktop.mjs']);
await run(['node_modules/electron-builder/cli.js','--config','electron-builder.cjs','--win',...(process.argv.includes('--dir')?['--dir']:[])]);
const {ToolCodeGit}=await import('./tool-git.mjs');
const result=await new ToolCodeGit(process.cwd()).checkpoint({message:`Spielkiste: desktop ${JSON.parse(await fs.readFile('package.json','utf8')).version} workflow and release checks`});
console.log('Tool source Git:',JSON.stringify(result));
if(result.status!=='synced')process.exitCode=2;
