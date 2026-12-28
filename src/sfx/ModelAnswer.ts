export class ModelAnswerError extends Error {}
/** Pick the final assistant answer, ignoring reasoning and interim progress messages. */
export function modelAnswerText(body:any):string {
  if(body?.status==='incomplete')throw new ModelAnswerError('模型回复被截断，未使用不完整的分析结果。');
  const parts=(value:any):string=>typeof value==='string'?value:Array.isArray(value)?value.map(part=>parts(part)).join(''):typeof value?.text==='string'?value.text:typeof value?.output_text==='string'?value.output_text: value?.content!==undefined?parts(value.content): value?.delta!==undefined?parts(value.delta): value?.output!==undefined?parts(value.output):'';
  const messages=Array.isArray(body?.output)?body.output.filter((item:any)=>item && (!item.type||item.type==='message')&&(!item.role||item.role==='assistant')&&item.phase!=='commentary'):[];
  const final=messages.filter((item:any)=>item.phase==='final_answer').at(-1)??messages.at(-1);
  const text=parts(final?.content).trim()||parts(body?.output_text).trim()||parts(body?.choices?.[0]?.message?.content).trim()||parts(body?.output).trim();
  if(!text){
    const finish=body?.choices?.[0]?.finish_reason;
    if(finish==='length'||body?.status==='incomplete')throw new ModelAnswerError('模型输出达到上限，未返回完整分析结果。');
    throw new ModelAnswerError('模型未返回可解析的分析结果。');
  }
  return text;
}

/** Accept a single complete object embedded in prose. Never salvage nested fragments. */
export function parseModelObject(text:string):unknown {
  let depth=0,start=-1,quoted=false,escaped=false,answer:unknown;
  const invalid=()=>new ModelAnswerError('模型未返回唯一完整的 JSON 对象，已停止以免误用不完整的结果。');
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(quoted){
      if(escaped)escaped=false;
      else if(c==='\\')escaped=true;
      else if(c==='"')quoted=false;
    }else if(c==='"'&&depth)quoted=true;
    else if(c==='{'||c==='['){if(depth++===0)start=i;}
    else if(c==='}'||c===']'){
      if(--depth<0)throw invalid();
      if(!depth){
        if(answer!==undefined||text[start]!=='{')throw invalid();
        try{answer=JSON.parse(text.slice(start,i+1));}catch{throw invalid();}
      }
    }
  }
  if(depth||answer===undefined)throw invalid();
  return answer;
}
