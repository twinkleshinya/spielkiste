import {listenForTest} from './sfx-test-listener.js';
import {modelAnswerText,parseModelObject} from '../src/sfx/ModelAnswer.js';
import {TaskControl} from '../src/sfx/TaskControl.js';
import {ASTRA_MODEL} from '../src/sfx/WorkflowPolicy.js';
import assert from "node:assert/strict";
import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { astraCompletionTokens, modelJson, withModelUsage } from "../src/sfx/ModelUsage.js";

export async function testSfxUsageIsolation() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sfx-usage-"));
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.setHeader("x-request-id", "request-fixture");
    res.end(JSON.stringify(req.url === "/known" ? { model: "gemini-fixture", usage: { prompt_tokens: 100, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 40 } } } : { model: "gemini-fixture", choices: [] }));
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await Promise.all([
      withModelUsage("first", path.join(root, "first"), "analysis", async () => { await modelJson(base + "/known", { headers: { authorization: "secret-must-never-be-recorded" } }, "video-timing", "gemini-fixture"); }),
      withModelUsage("second", path.join(root, "second"), "selection", async () => { await modelJson(base + "/missing", {}, "audio-choose", "gemini-fixture"); })
    ]);
    const firstText = await fs.readFile(path.join(root, "first", "usage-report.json"), "utf8");
    const first = JSON.parse(firstText), second = JSON.parse(await fs.readFile(path.join(root, "second", "usage-report.json"), "utf8"));
    assert.equal(first.totals.requests, 1);
    assert.equal(first.totals.inputTokens, 100);
    assert.equal(first.totals.outputTokens, 12);
    assert.equal(first.totals.cachedInputTokens, 40);
    assert.equal(first.requests[0].requestId, "request-fixture");
    assert.equal(first.totals.requestsMissingUsage, 0);
    assert.equal(second.totals.requestsMissingUsage, 1, "missing usage must not be presented as a measured zero-token request");
    assert.equal(second.requests[0].inputTokens, null);
    assert.equal(second.requests[0].phase, "audio-choose");
    assert.equal(firstText.includes("secret-must-never-be-recorded"), false);
    await withModelUsage("first", path.join(root, "first"), "render", async () => {});
    assert.equal((await fs.readdir(path.join(root, "first", "usage-history"))).length, 2, "rerendering must keep the original model usage history");
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await fs.rm(root, { recursive: true, force: true }); }
}
import { generationFetch } from "../src/sfx/ModelUsage.js";
export async function testGenerationHttpKeepsCallerCancellation() {
  const server=http.createServer((_req,res)=>{res.writeHead(200,{'content-type':'application/json'});res.write('{');});
  await listenForTest(server);
  try {
    const controller=new AbortController();
    const response=await generationFetch(`http://127.0.0.1:${(server.address() as {port:number}).port}`,{signal:controller.signal});
    const body=response.text();
    controller.abort(new Error('user cancelled'));
    await assert.rejects(body);
  } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
}

export async function testAstraGatewayRecovery(){
  const expected={events:[{description:'括号 } 和引号 "',start:1}]};
  const reply=modelAnswerText({output_text:'进度与结果的合并内容',output:[
    {type:'message',phase:'commentary',content:[{text:'已核对两轮连击。'}]},
    {type:'message',phase:'final_answer',content:[{text:'结果如下'} ,{text:JSON.stringify(expected)}]}
  ]});
  assert.deepEqual(parseModelObject(reply),expected);
  assert.deepEqual(parseModelObject('已核对全片。```json\n'+JSON.stringify(expected)+'\n```'),expected);
  assert.throws(()=>parseModelObject('无结果'));
  assert.throws(()=>parseModelObject('{"events":[{"id":42}'));
  assert.throws(()=>parseModelObject('{"events":[]} {"events":[]}'));
  assert.throws(()=>modelAnswerText({status:'incomplete',output_text:'{"events":[]}'},),/模型回复被截断/);
  assert.throws(()=>modelAnswerText({choices:[{message:{content:null},finish_reason:'length'}]}),/输出达到上限/);
  assert.equal(astraCompletionTokens('全片独立声音编排'),65536,'full-film Astra plans need room for reasoning plus final JSON');
  assert.equal(astraCompletionTokens('全片独立声音编排 长片'),65536,'long films use the full-film budget without segment budgets');
  assert.equal(astraCompletionTokens('普通局部复核'),12000);
  const sseServer=http.createServer((req,res)=>{
    res.writeHead(200,{'content-type':'text/event-stream','x-request-id':'sse-fixture'});
    if(req.url==='/chat-stream'){
      res.write('data: '+JSON.stringify({id:'chat-1',model:ASTRA_MODEL,choices:[{delta:{content:'{"events":'}}]})+'\n\n');
      res.write('data: '+JSON.stringify({choices:[{delta:{content:'[]}'}}]})+'\n\n');
      res.end('data: [DONE]\n\n');
    }else{
      res.write('data: '+JSON.stringify({type:'response.output_text.delta',delta:'{"events":'})+'\n\n');
      res.write('data: '+JSON.stringify({type:'response.output_text.delta',delta:'[]}'})+'\n\n');
      res.end('data: '+JSON.stringify({type:'response.completed',response:{id:'resp-1',model:ASTRA_MODEL,status:'completed',output:[],usage:{completion_tokens:2}}})+'\n\n');
    }
  });
  await listenForTest(sseServer);
  try{
    const sseBase=`http://127.0.0.1:${(sseServer.address() as {port:number}).port}`;
    const chat=await modelJson(sseBase+'/chat-stream',{method:'POST'},'video-timing',ASTRA_MODEL,true);
    assert.deepEqual(parseModelObject(modelAnswerText(chat.body)),{events:[]});
    const responses=await modelJson(sseBase+'/responses-stream',{method:'POST'},'video-timing',ASTRA_MODEL,true);
    assert.deepEqual(parseModelObject(modelAnswerText(responses.body)),{events:[]});
  } finally { await new Promise<void>(resolve=>sseServer.close(()=>resolve())); }
  const original=globalThis.fetch,now=Date.now;
  const task=new TaskControl(async()=>{});
  try{
    let calls=0;
    globalThis.fetch=async()=>{
      calls++;
      Date.now=()=>now()+240_000;
      assert.match(task.requestProgress(),/等待模型返回 4分/);
      return Response.json({error:{}},{status:503});
    };
    const result=await task.run(()=>modelJson('http://localhost',{},'video-timing',ASTRA_MODEL));
    assert.equal(result.response.status,503);assert.equal(calls,1);assert.equal(task.requestProgress(),'');
    Date.now=now;
    calls=0;
    globalThis.fetch=async()=>{
      if(++calls===1)return Response.json({error:{}},{status:503});
      assert.match(task.requestProgress(),/网关重试中/);
      return Response.json({model:ASTRA_MODEL});
    };
    const recovered=await task.run(()=>modelJson('http://localhost',{},'video-timing',ASTRA_MODEL));
    assert.equal(recovered.response.status,200);assert.equal(calls,2);
    calls=0;
    globalThis.fetch=async()=>{calls++;return Response.json({error:{message:'Our servers are currently overloaded'}},{status:503});};
    await task.run(()=>modelJson('http://localhost',{},'video-timing',ASTRA_MODEL));
    assert.equal(calls,1,'do not add load when the gateway explicitly reports overload');
  }finally{globalThis.fetch=original;Date.now=now;}
}

