import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { test } from "node:test";

const rootPath = fileURLToPath(new URL("../", import.meta.url));

test("cache fidelity, credential routing, session integrity and attachment preflight", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mmcp-regressions-"));
  const requests = [];
  let releaseParallel;
  const mock = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const key = req.headers.authorization?.replace(/^Bearer /, "");
    requests.push({ ...body, key });
    const prompt = body.messages.at(-1)?.content || "";
    const error = (status, code, message) => {
      res.statusCode = status;
      res.end(JSON.stringify({ error: { code, message } }));
    };
    if (body.model === "credential-route" && key === "invalid-fixture-key") {
      error(401,"invalid_api_key","Invalid API key");
      return;
    }
    if (body.model === "limited-route") {
      error(429,"rate_limit","Rate limit");
      return;
    }
    if (body.model === "key-incompatible" && body.prompt_cache_key) {
      error(400,"bad_parameter","Unsupported parameter prompt_cache_key");
      return;
    }
    if (body.model === "limited-effort" && body.reasoning_effort === "medium") {
      error(400,"invalid_parameter","reasoning_effort must be one of low, high, max");
      return;
    }
    if (body.model === "switch-route" && prompt !== "seed") {
      error(403,"model_unavailable","Model unavailable");
      return;
    }
    const finish = () => {
      const usage = {prompt_tokens:1600,completion_tokens:3,prompt_tokens_details:{cached_tokens:0}};
      const usageMetadata = {promptTokenCount:1600,cachedContentTokenCount:1400};
      if (prompt === "mixed SSE") {
        res.setHeader("Content-Type","text/event-stream");
        const frames = [
          {usageMetadata:{...usageMetadata,cachedContentTokenCount:"1400"}},
          {usageMetadata:{...usageMetadata,cachedContentTokenCount:"0"}},
          {usage, choices:[{delta:{content:"answer"},finish_reason:"stop"}], model:body.model},
        ];
        res.end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")+"data: [DONE]\n\n");
        return;
      }
      res.setHeader("Content-Type","application/json");
      res.end(JSON.stringify({
        model:body.model,
        choices:[{message:{content:"answer"},finish_reason:"stop"}],
        ...(prompt === "unknown cache" ? {usage:{prompt_tokens:1600,completion_tokens:3}} :
          prompt === "cache only" ? {usage:{cached_tokens:1400}} : {usage,usageMetadata}),
      }));
    };
    if (prompt.startsWith("parallel-")) {
      if (!releaseParallel) releaseParallel=finish;
      else { releaseParallel(); finish(); }
      return;
    }
    finish();
  });
  await new Promise(resolve=>mock.listen(0,"127.0.0.1",resolve));
  const baseUrl=`http://127.0.0.1:${mock.address().port}/v1`;
  const at=(model,extra={})=>({baseUrl,model,apiKey:"default-fixture-key",contextWindow:64000,...extra});
  const configPath=path.join(root,"config.json"), sessions=path.join(root,"sessions");
  const env={...process.env,
    EXTERNAL_MODELS_CONFIG_PATH:configPath,
    EXTERNAL_MODELS_USAGE_FILE:path.join(root,"usage.jsonl"),
    EXTERNAL_MODELS_JOBS_DIR:path.join(root,"jobs"),
    EXTERNAL_MODELS_OUTPUTS_DIR:path.join(root,"outputs"),
    EXTERNAL_MODELS_SESSIONS_DIR:sessions,
    EXTERNAL_MODELS_AUTO_SESSION:"1",
  };
  await writeFile(configPath,JSON.stringify({defaultModel:"normal",defaultMaxTokens:2000,models:{
    normal:at("normal"), credentials:at("credential-route",{apiKey:"invalid-fixture-key"}),
    shared:at("normal",{apiKey:""}), limited:at("limited-route"),
    primary:at("switch-route",{fallbackModel:"fallback"}), fallback:at("normal"),
    rejects:at("key-incompatible",{promptCacheKey:true}), supports:at("normal",{promptCacheKey:true}),
    effort:at("limited-effort"),
  }}));
  function client() {
    const child=spawn(process.execPath,[path.join(rootPath,"dist/server.mjs")],{env,stdio:["pipe","pipe","inherit"]});
    let id=0;
    const pending=new Map();
    createInterface({input:child.stdout}).on("line",line=>{
      const response=JSON.parse(line);
      const resolve=pending.get(response.id);
      if (resolve) { pending.delete(response.id); resolve(response.result); }
    });
    return {child, async call(name,args={}) {
      const n=++id;
      return Promise.race([
        new Promise(resolve=>{
          pending.set(n,resolve);
          child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:n,method:"tools/call",params:{name,arguments:args}})+"\n");
        }),
        new Promise((_,reject)=>setTimeout(()=>reject(new Error("fixture response timeout")),12000).unref()),
      ]);
    }};
  }
  const a=client(), b=client();
  t.after(async()=>{
    for (const {child} of [a,b]) child.kill();
    mock.closeAllConnections();
    await new Promise(resolve=>mock.close(resolve));
    await rm(root,{recursive:true,force:true,maxRetries:4});
  });
  const ask=(client,args)=>client.call("ask_external_model",args);
  const readSession=async id=>JSON.parse(await readFile(path.join(sessions,id+".json"),"utf8"));
  const hook=(mode,args,cwd,conversationId)=>JSON.parse(spawnSync(process.execPath,[path.join(rootPath,"hooks/ask-guard.mjs"),mode],{
    env,encoding:"utf8",input:JSON.stringify({cwd,conversationId,tool_input:{model:"normal",prompt:"p".repeat(2200),...args}}),
  }).stdout);

  await t.test("shared credentials are masked, reused after 401 and never rotated on 429",async()=>{
    const result=await a.call("app_save_gateway_credentials",{baseUrl:baseUrl+"/",addKeys:["backup-fixture-key","backup-fixture-key"]});
    assert.ok(!result.isError, result.content[0].text);
    const listed=result.structuredContent.gatewayCredentials[baseUrl].keys;
    assert.equal(listed.length,1);
    assert.ok(listed[0].id);
    assert.ok(!JSON.stringify(result).includes("backup-fixture-key"));
    assert.ok(!(await ask(a,{model:"credentials",session_id:"credentials",prompt:"seed"})).isError);
    assert.deepEqual(requests.slice(-2).map(r=>r.key),["invalid-fixture-key","backup-fixture-key"]);
    assert.ok(!(await ask(a,{session_id:"credentials",prompt:"continue"})).isError);
    assert.equal(requests.at(-2).key,"backup-fixture-key");
    assert.equal(requests.at(-1).key,"backup-fixture-key");
    assert.ok(!(await ask(a,{model:"shared",prompt:"shared"})).isError);
    assert.equal(requests.at(-1).key,"backup-fixture-key");
    assert.ok((await ask(a,{model:"limited",prompt:"limited"})).isError);
    assert.ok(requests.filter(r=>r.model==="limited-route").every(r=>r.key==="default-fixture-key"));
    const removed=await a.call("app_save_gateway_credentials",{baseUrl,removeIds:[listed[0].id]});
    assert.ok(!removed.isError);
    assert.ok(!removed.structuredContent.gatewayCredentials[baseUrl]?.keys.length);
    const moved=await a.call("app_save_model",{alias:"credentials",baseUrl:baseUrl+"/other"});
    assert.equal(moved.structuredContent.models.credentials.hasApiKey,false);
  });
  await t.test("mixed and partial usage keeps cache evidence and denominators",async()=>{
    for (const prompt of ["mixed JSON","mixed SSE","unknown cache","cache only"]) await ask(a,{prompt});
    const rows=(await a.call("app_get_usage",{limit:4})).structuredContent.recent.reverse();
    assert.deepEqual(rows.map(r=>[r.promptTokens,r.cachedTokens,r.cacheStatus]),[
      [1600,1400,"hit"],[1600,1400,"hit"],[1600,0,"unknown"],[0,1400,"hit"],
    ]);
  });
  await t.test("continuations preserve successful fallback and model-specific options",async()=>{
    await ask(a,{model:"primary",session_id:"fallback-case",prompt:"seed"});
    let n=requests.length;
    await ask(a,{session_id:"fallback-case",prompt:"followup one"});
    await ask(a,{session_id:"fallback-case",prompt:"followup two"});
    assert.deepEqual(requests.slice(n).map(r=>r.model),["switch-route","normal","normal"]);
    await ask(a,{model:"rejects",session_id:"rejects-case",prompt:"reject key"});
    assert.ok(requests.at(-2).prompt_cache_key);
    assert.ok(!requests.at(-1).prompt_cache_key);
    await ask(a,{model:"supports",session_id:"supports-case",prompt:"separate model"});
    assert.ok(requests.at(-1).prompt_cache_key);
    n=requests.length;
    for (const prompt of ["first medium","second medium"]) {
      assert.ok(!(await ask(a,{model:"effort",prompt,reasoning_effort:"medium"})).isError);
    }
    assert.deepEqual(requests.slice(n).map(r=>r.reasoning_effort),["medium",undefined,undefined]);
    const file=path.join(root,"anchor.txt");
    await writeFile(file,"shared prefix fixture");
    await ask(a,{model:"supports",session_id:"anchor-A",file_paths:[file],prompt:"Question A quotes === END FILE ==="});
    const key=requests.at(-1).prompt_cache_key;
    await ask(a,{model:"supports",session_id:"anchor-B",file_paths:[file],prompt:"Different question B"});
    assert.match(key,/^pfx-/);
    assert.equal(requests.at(-1).prompt_cache_key,key);
  });
  await t.test("two workers cannot append answers from the same old history",async()=>{
    await ask(a,{model:"normal",session_id:"race-case",prompt:"seed"});
    const answers=await Promise.all([
      ask(a,{session_id:"race-case",prompt:"parallel-left"}),
      ask(b,{session_id:"race-case",prompt:"parallel-right"}),
    ]);
    assert.equal((await readSession("race-case")).messages.length,4);
    assert.equal(answers.filter(x=>JSON.stringify(x).match(/session history changed/i)).length,1);
  });
  await t.test("auto ID follows the chat and workspace and preflight skips secret files",async()=>{
    const repoA=path.join(root,"one","same-name"), repoB=path.join(root,"two","same-name");
    for (const repo of [repoA,repoB]) await mkdir(path.join(repo,".git"),{recursive:true});
    const other=path.join(repoB,"file.txt");
    await writeFile(other,"other fixture");
    const id=hook("async",{file_paths:[other]},repoA,"one-conversation").overwrite.session_id;
    assert.equal(id,hook("async",{},repoA,"one-conversation").overwrite.session_id);
    assert.notEqual(id,hook("async",{},repoB,"one-conversation").overwrite.session_id);
    assert.notEqual(id,hook("async",{},repoA,"other-conversation").overwrite.session_id);
    assert.ok(!hook("async",{},repoA).overwrite?.session_id);
    assert.equal(hook("async",{dry_run:true},repoA,"one-conversation").overwrite.session_id,id);
    assert.ok(!hook("async",{wait_seconds:0},repoA,"one-conversation").overwrite?.session_id);
    await writeFile(path.join(repoA,".env"),"FAKE_TEST_KEY=x");
    await writeFile(path.join(repoA,"app.js"),"export const fixture=1");
    await writeFile(path.join(repoA,"ignored.txt"),"ignored fixture");
    await writeFile(path.join(repoA,".gitignore"),"ignored.txt\n");
    spawnSync("git",["init","-q",repoA]);
    const preview=await ask(a,{prompt:"fixture",file_paths:[repoA],dry_run:true});
    const report=JSON.parse(preview.content[0].text);
    assert.ok(!report.attached_files.some(f=>/[\\/](\.env|ignored\.txt)$/.test(f.path)));
    assert.ok(report.attached_files.some(f=>f.path.endsWith("app.js")));
  });
});
