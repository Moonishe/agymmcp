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
    assert.equal(hook("async",{wait_seconds:0},repoA,"one-conversation").overwrite?.session_id,id);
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

test("keepalive preserves reasoning effort & responses apiType, skips expired slow turns, stops on quota 429, and noCache fallback does not re-pin session", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mmcp-keepalive-fix-"));
  const hits = [];
  const mock = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    hits.push({ url: req.url, body });

    if (body.model === "resp-warm") {
      if (body.stream === false) {
        // Test SSE keepalive response parsing on Responses relays that always stream
        res.setHeader("Content-Type", "text/event-stream");
        const completed = {
          type: "response.completed",
          response: {
            model: "resp-warm",
            status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
            usage: { input_tokens: 1500, output_tokens: 4, input_tokens_details: { cached_tokens: 1400 } },
          },
        };
        res.end(`data: ${JSON.stringify(completed)}\n\n`);
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        model: "resp-warm",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
        usage: { input_tokens: 1500, output_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
      }));
      return;
    }
    if (body.model === "slow-turn") {
      await new Promise((r) => setTimeout(r, 290));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        model: "slow-turn",
        choices: [{ message: { content: "slow ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1500, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 0 } },
      }));
      return;
    }
    if (body.model === "quota-ka") {
      const last = body.messages.at(-1)?.content || "";
      if (last === ".") {
        res.statusCode = 429;
        res.end(JSON.stringify({ error: { message: "Your token-plan 1-month quota has been exhausted." } }));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        model: "quota-ka",
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1500, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 0 } },
      }));
      return;
    }
    if (body.model === "cacheable-primary") {
      const last = body.messages.at(-1)?.content || "";
      if (last !== "turn1") {
        res.statusCode = 429;
        res.end(JSON.stringify({ error: { message: "Your token-plan 1-month quota has been exhausted." } }));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        model: "cacheable-primary",
        choices: [{ message: { content: "p1" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1500, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 0 } },
      }));
      return;
    }
    if (body.model === "nocache-fb") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        model: "nocache-fb",
        choices: [{ message: { content: "fb ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1500, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 0 } },
      }));
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${mock.address().port}/v1`;
  const cfgPath = path.join(root, "gateways.json");
  const sessionsDir = path.join(root, "sessions");
  await writeFile(cfgPath, JSON.stringify({
    defaultModel: "resp-warm",
    defaultMaxTokens: 4000,
    models: {
      "resp-warm": { baseUrl, apiKey: "k-resp", model: "resp-warm", apiType: "responses", contextWindow: 64000 },
      "resp-nokey": { baseUrl, apiKey: "k-resp2", model: "resp-warm", apiType: "responses", promptCacheKey: false, contextWindow: 64000 },
      "slow-turn": { baseUrl, apiKey: "k-slow", model: "slow-turn", contextWindow: 64000 },
      "quota-ka": { baseUrl, apiKey: "k-quota", model: "quota-ka", contextWindow: 64000 },
      "cacheable-primary": { baseUrl, apiKey: "k-prim", model: "cacheable-primary", fallbackModel: ["nocache-fb"], contextWindow: 64000 },
      "nocache-fb": { baseUrl, apiKey: "k-fb", model: "nocache-fb", noCache: true, contextWindow: 64000 },
    },
  }));
  const child = spawn(process.execPath, [path.join(rootPath, "dist/server.mjs")], {
    env: {
      ...process.env,
      EXTERNAL_MODELS_CONFIG_PATH: cfgPath,
      EXTERNAL_MODELS_USAGE_FILE: path.join(root, "usage.jsonl"),
      EXTERNAL_MODELS_JOBS_DIR: path.join(root, "jobs"),
      EXTERNAL_MODELS_OUTPUTS_DIR: path.join(root, "outputs"),
      EXTERNAL_MODELS_SESSIONS_DIR: sessionsDir,
      EXTERNAL_MODELS_KEEPALIVE_INTERVAL_MS: "160",
      EXTERNAL_MODELS_KEEPALIVE_MAX_PINGS: "2",
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  let id = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    const resolve = pending.get(msg.id);
    if (resolve) { pending.delete(msg.id); resolve(msg.result); }
  });
  const call = (name, args) => new Promise((resolve, reject) => {
    const n = ++id;
    pending.set(n, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call", params: { name, arguments: args } }) + "\n");
    setTimeout(() => reject(new Error("timeout")), 8000).unref();
  });
  t.after(async () => {
    child.kill();
    mock.closeAllConnections();
    await new Promise((r) => mock.close(r));
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });

  const bigPrompt = "Cache test context block with repeated structured tokens. ".repeat(85);
  const waitFor = async (fn, ms = 2500) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };

  // 1. Responses apiType sends prompt_cache_key by default (unless promptCacheKey: false) AND keep_warm uses /v1/responses + last reasoning_effort
  const r1 = await call("ask_external_model", {
    model: "resp-warm", session_id: "resp-ka-1", prompt: bigPrompt, reasoning_effort: "high", keep_warm: true,
  });
  assert.ok(!r1.isError, r1.content[0].text);
  const gotRespPing = await waitFor(() => hits.some((h) => h.url === "/v1/responses" && h.body.stream === false));
  assert.ok(gotRespPing, "Responses model must receive keepalive ping on /v1/responses");
  const respTurn = hits.find((h) => h.url === "/v1/responses" && h.body.stream === true);
  const respPing = hits.find((h) => h.url === "/v1/responses" && h.body.stream === false);
  assert.equal(respTurn.body.prompt_cache_key, "resp-ka-1", "Responses must default prompt_cache_key on");
  assert.equal(respPing.body.prompt_cache_key, "resp-ka-1", "Responses keepalive must reuse prompt_cache_key");
  assert.equal(respPing.body.reasoning?.effort, "high", "Keepalive must preserve session reasoning_effort");

  // Explicit promptCacheKey: false still suppresses prompt_cache_key on responses
  const beforeNoKey = hits.length;
  await call("ask_external_model", { model: "resp-nokey", session_id: "resp-nokey-1", prompt: "short" });
  assert.equal(hits[beforeNoKey].body.prompt_cache_key, undefined);

  // 2. Slow turn exceeding 1.5 * KEEPALIVE_INTERVAL_MS (290ms >= 240ms) skips arming keepalive
  const beforeSlow = hits.length;
  await call("ask_external_model", { model: "slow-turn", session_id: "slow-1", prompt: bigPrompt, keep_warm: true });
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(
    hits.slice(beforeSlow).filter((h) => h.body.model === "slow-turn" && h.body.stream === false).length,
    0,
    "Slow turn exceeding TTL window must not arm keepalive"
  );

  // 3. Quota-exhausted 429 marks keepaliveDead immediately (exactly 1 ping, no retry)
  const beforeQuota = hits.length;
  await call("ask_external_model", { model: "quota-ka", session_id: "quota-1", prompt: bigPrompt, keep_warm: true });
  const gotQuotaPing = await waitFor(() => hits.slice(beforeQuota).some((h) => h.body.model === "quota-ka" && h.body.stream === false));
  assert.ok(gotQuotaPing);
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(
    hits.slice(beforeQuota).filter((h) => h.body.model === "quota-ka" && h.body.stream === false).length,
    1,
    "Quota-exhausted 429 must disable keepalive immediately without retrying"
  );

  // 4. Fallback to noCache: true model does not re-pin session.model or arm keepalive on it
  const beforeFb = hits.length;
  await call("ask_external_model", { model: "cacheable-primary", session_id: "fb-pin-1", prompt: "turn1" });
  const r2 = await call("ask_external_model", { session_id: "fb-pin-1", prompt: bigPrompt, keep_warm: true });
  assert.ok(!r2.isError, r2.content[0].text);
  assert.ok(r2.content[0].text.includes("fb ok"));
  const saved = JSON.parse(await readFile(path.join(sessionsDir, "fb-pin-1.json"), "utf8"));
  assert.equal(saved.model, "cacheable-primary", "noCache fallback must not permanently overwrite session.model");
  await new Promise((r) => setTimeout(r, 260));
  assert.equal(
    hits.slice(beforeFb).filter((h) => h.body.model === "nocache-fb" && h.body.stream === false).length,
    0,
    "noCache model must never arm keepalive"
  );

  // 5. Turn-1 fallback to noCache: true model ALSO keeps requested primary model
  const rT1Fb = await call("ask_external_model", { model: "cacheable-primary", session_id: "fb-pin-t1", prompt: "turn1-fail" });
  assert.ok(!rT1Fb.isError, rT1Fb.content[0].text);
  const savedT1 = JSON.parse(await readFile(path.join(sessionsDir, "fb-pin-t1.json"), "utf8"));
  assert.equal(savedT1.model, "cacheable-primary", "Turn-1 noCache fallback must preserve requestedModel");

  // 6. SSE keepalive logged cachedTokens=1400 and cacheKeyStatus='sent'
  const usageRecent = (await call("app_get_usage", { limit: 20 })).structuredContent.recent;
  const respKaRec = usageRecent.find((r) => r.source === "keepalive" && r.model === "resp-warm");
  assert.ok(respKaRec, "SSE keepalive must record usage");
  assert.equal(respKaRec.cachedTokens, 1400);
  assert.equal(respKaRec.cacheKeyStatus, "sent");

  // 7. app_save_model preserves prev.headers, prev.disabled, and noCache
  const rawCfg = JSON.parse(await readFile(cfgPath, "utf8"));
  rawCfg.models["header-model"] = {
    baseUrl, apiKey: "k-hdr", model: "resp-warm", apiType: "responses",
    disabled: true, headers: { "User-Agent": "codex_cli_rs/0.1.0" }, noCache: true,
  };
  await writeFile(cfgPath, JSON.stringify(rawCfg));
  const savedModelRes = await call("app_save_model", { alias: "header-model", baseUrl, description: "updated" });
  assert.ok(!savedModelRes.isError, savedModelRes.content[0].text);
  const savedCfg = JSON.parse(await readFile(cfgPath, "utf8"));
  assert.deepEqual(savedCfg.models["header-model"].headers, { "User-Agent": "codex_cli_rs/0.1.0" });
  assert.equal(savedCfg.models["header-model"].disabled, true);
  assert.equal(savedCfg.models["header-model"].noCache, true);

  // 8. ask-guard skips auto-session_id injection on noCache: true models
  const guardOut = JSON.parse(spawnSync(process.execPath, [path.join(rootPath, "hooks/ask-guard.mjs"), "async"], {
    env: { ...process.env, EXTERNAL_MODELS_CONFIG_PATH: cfgPath, EXTERNAL_MODELS_SESSIONS_DIR: sessionsDir, EXTERNAL_MODELS_AUTO_SESSION: "1" },
    encoding: "utf8",
    input: JSON.stringify({ cwd: root, conversationId: "conv-nocache", tool_input: { model: "nocache-fb", prompt: "x".repeat(3000) } }),
  }).stdout);
  assert.equal(guardOut.overwrite?.session_id, undefined, "noCache model must not get auto session_id");
});
