import {args} from './common.mjs';
import {runOffline} from './workflow-engine.mjs';
try{
  const a=args(process.argv.slice(2),['keep-work','analyze-only','no-native'],['config','resource-root','out']);
  if(a.help||!a.config){
    console.log('node scripts/run-offline.mjs --config config.json [--resource-root <Spielkiste>] [--out <新目录>] [--keep-work] [--analyze-only] [--no-native]');
    if(!a.help)process.exitCode=2;
  }else{
    const result=await runOffline(a.config,{out:a.out,resourceRoot:a['resource-root'],analyzeOnly:a['analyze-only'],keepWork:a['keep-work'],noNative:a['no-native']});
    console.log(JSON.stringify(result));
  }
}catch(e){console.error(e.stack||e);process.exitCode=1}
