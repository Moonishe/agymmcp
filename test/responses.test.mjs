import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp, writeFile, rm} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {createInterface} from "node:readline";
import {test} from "node:test";

test("Responses transport sends native parameters and handles SSE and JSON results", async t => {
  const temp=await mkdtemp(path.join(os.tmpdir(),"mmcp-responses-"));
  const events=[];
  const mock=http.createServer(async(req,res)=>{
    const chunks=[];
    for await(const part of req) chunks.push(part);
    const body=JSON.parse(Buffer.concat(chunks).toString("utf8"));
    events.push({path:req.url,body});
    if(req.url!=="/v1/responses"){
      res.statusCode=404;
      res.end(JSON.stringify({error:{message:"Wrong endpoint"}}));
      return;
    }
    const last=body.input.at(-1).content;
    if(last==="blocked"){
      res.statusCode=403;
      res.end(JSON.stringify({error:{code:"client_not_allowed",message:"Client is not permitted"}}));
      return;
    }
    const answer={
      model:"fixture-responses",status:"completed",
      output:[{type:"message",role:"assistant",content:[{type:"output_text",text:"OK"}]}],
      usage:{input_tokens:100,output_tokens:15,input_tokens_details:{cached_tokens:75},output_tokens_details:{reasoning_tokens:9}},
    };
    if(last==="JSON reply"){
      res.setHeader("Content-Type","application/json");
      res.end(JSON.stringify(answer));
    }else{
      res.setHeader("Content-Type","text/event-stream");
      const frames=[
        {type:"response.created",response:{model:answer.model,status:"in_progress"}},
        {type:"response.output_text.delta",delta:"O"},
        {type:"response.output_text.delta",delta:"K"},
        {type:"response.completed",response:answer},
      ];
      res.end(frames.map(frame=>`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""));
    }
  });
  await new Promise(resolve=>mock.listen(0,"127.0.0.1",resolve));
  const config=path.join(temp,"gateway.json"), usage=path.join(temp,"usage.jsonl");
  await writeFile(config,JSON.stringify({defaultModel:"native",models:{
    native:{baseUrl:`http://127.0.0.1:${mock.address().port}/v1`,model:"fixture-responses",apiType:"responses",
      apiKey:"fixture",contextWindow:128000,maxPromptTokens:32000,defaultMaxTokens:32768,promptCacheKey:true},
  }}));
  const child=spawn(process.execPath,[fileURLToPath(new URL("../dist/server.mjs",import.meta.url))],{
    stdio:["pipe","pipe","inherit"],env:{...process.env,EXTERNAL_MODELS_CONFIG_PATH:config,
      EXTERNAL_MODELS_USAGE_FILE:usage,EXTERNAL_MODELS_JOBS_DIR:path.join(temp,"jobs"),
      EXTERNAL_MODELS_OUTPUTS_DIR:path.join(temp,"outputs"),EXTERNAL_MODELS_SESSIONS_DIR:path.join(temp,"sessions")},
  });
  t.after(async()=>{
    child.kill();
    mock.closeAllConnections();
    await new Promise(resolve=>mock.close(resolve));
    await rm(temp,{recursive:true,force:true,maxRetries:4});
  });
  let id=0;
  const waiting=new Map();
  createInterface({input:child.stdout}).on("line",line=>{
    const response=JSON.parse(line);
    waiting.get(response.id)?.(response.result);
    waiting.delete(response.id);
  });
  function call(name,args){
    const number=++id;
    return Promise.race([
      new Promise(resolve=>{
        waiting.set(number,resolve);
        child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:number,method:"tools/call",params:{name,arguments:args}})+"\n");
      }),
      new Promise((_,reject)=>setTimeout(()=>reject(new Error("MCP fixture timed out")),5000).unref()),
    ]);
  }
  for(const prompt of ["SSE reply","JSON reply"]){
    const result=await call("ask_external_model",{prompt,system:"Fixture instructions",max_tokens:256,reasoning_effort:"low"});
    assert.ok(!result.isError,result.content[0].text);
    assert.match(result.content[0].text,/^OK\b/);
    assert.doesNotMatch(result.content[0].text,/^OKOK/);
  }
  assert.equal(events.length,2);
  assert.deepEqual(events[0].body,{
    model:"fixture-responses", input:[{role:"system",content:"Fixture instructions"},{role:"user",content:"SSE reply"}],
    max_output_tokens:256, stream:true, store:false, reasoning:{effort:"low"},
  });
  const result=await call("ask_external_model",{prompt:"blocked",max_tokens:256,reasoning_effort:"low"});
  assert.ok(result.isError);
  assert.match(result.content[0].text,/403/);
  assert.equal(events.length,3);
  const recent=(await call("app_get_usage",{limit:5})).structuredContent.recent;
  assert.equal(recent.length,2);
  for(const rec of recent) assert.deepEqual([rec.promptTokens,rec.completionTokens,rec.cachedTokens,rec.reasoningTokens],[100,15,75,9]);
  const preview=await call("ask_external_model",{prompt:"preview",dry_run:true,model:"native"});
  const report=JSON.parse(preview.content[0].text);
  assert.equal(report.api_type,"responses");
  assert.equal(report.effective_max_tokens,32768);
  assert.equal(events.length,3,"dry run must not contact the gateway");
});
