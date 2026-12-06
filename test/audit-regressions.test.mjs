import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.resolve(__dirname, "..", "dist", "server.mjs");

function startMcpServer(env) {
  const proc = spawn(process.execPath, [serverScript], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const pending = new Map();
  let nextId = 1;
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve } = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {
        // ignore
      }
    }
  });
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const close = () => {
    try { proc.kill(); } catch {}
  };
  return { proc, rpc, close };
}

test("mmcp audit regressions: SSE framing/EOF/keep-open, Responses reasoning, 429 quota fast-failover, disabled-chain fallback, tight headroom, live sibling loadJob", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "mmcp-audit-reg-"));
  const hits = [];
  let eofAttempts = 0;

  const mockGateway = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      hits.push({ url: req.url, model: body.model });

      // 1. Multi-line SSE event + array delta.content + keep-open connection after [DONE]
      if (body.model === "m-multiline-keepopen") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: {"choices":[{"delta":{"content":"A"}}]}\n\n`);
        res.write(`data: {"choices":[{"delta":\n`);
        res.write(`data: {"content":[{"text":"B"},{"text":"C"}]}}]}\n\n`);
        res.write(`data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n`);
        res.write(`data: [DONE]\n\n`);
        // Intentionally leave HTTP connection open to verify client exits at [DONE]!
        const keep = setTimeout(() => { try { res.end(); } catch {} }, 15000);
        res.on("close", () => clearTimeout(keep));
        return;
      }

      // 2. Premature SSE EOF on attempt 1 -> must retry and succeed on attempt 2
      if (body.model === "m-premature-eof") {
        eofAttempts += 1;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        if (eofAttempts === 1) {
          res.write(`data: {"choices":[{"delta":{"content":"TRUNCATED_HALF"}}]}\n\n`);
          res.end(); // Clean EOF without finish_reason or [DONE]!
          return;
        }
        res.write(`data: {"choices":[{"delta":{"content":"COMPLETE_ANSWER"}}]}\n\n`);
        res.write(`data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n`);
        res.write(`data: [DONE]\n\n`);
        res.end();
        return;
      }

      // 3. Responses API reasoning_summary_text.delta + keep-open after response.completed
      if (req.url === "/v1/responses" && body.model === "m-responses-reason") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: {"type":"response.reasoning_summary_text.delta","delta":"Step 1: think."}\n\n`);
        res.write(`data: {"type":"response.output_text.delta","delta":"Final answer."}\n\n`);
        res.write(`data: {"type":"response.completed","response":{"status":"completed","model":"m-responses-reason","usage":{"input_tokens":10,"output_tokens":5}}}\n\n`);
        const keep = setTimeout(() => { try { res.end(); } catch {} }, 15000);
        res.on("close", () => clearTimeout(keep));
        return;
      }

      // 4. Quota-exhausted 429 on provider 1 (primary + sibling share apiKey) -> must skip sibling!
      if (body.model === "m-quota-primary" || body.model === "m-quota-sibling") {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Your token-plan 1-month quota has been exhausted." } }));
        return;
      }

      // 5. Healthy fallback on provider 2 (reached both via 429 quota skip AND via disabled intermediate)
      if (body.model === "m-healthy-fallback") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          model: "m-healthy-fallback",
          choices: [{ message: { content: "HEALTHY_OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }));
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });
  });

  await new Promise((resolve) => mockGateway.listen(0, "127.0.0.1", resolve));
  const port = mockGateway.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  const cfgPath = path.join(tmp, "gateways.json");
  const jobsDir = path.join(tmp, "jobs");
  const sessionsDir = path.join(tmp, "sessions");
  const usageFile = path.join(tmp, "usage.jsonl");
  await fsp.mkdir(jobsDir, { recursive: true });
  await fsp.mkdir(sessionsDir, { recursive: true });

  await fsp.writeFile(
    cfgPath,
    JSON.stringify({
      defaultModel: "m-multiline-keepopen",
      models: {
        "m-multiline-keepopen": { baseUrl, apiKey: "k1", model: "m-multiline-keepopen" },
        "m-premature-eof": { baseUrl, apiKey: "k1", model: "m-premature-eof" },
        "m-responses-reason": { baseUrl, apiKey: "k1", model: "m-responses-reason", apiType: "responses" },
        "m-quota-primary": {
          baseUrl,
          apiKey: "k-exhausted",
          model: "m-quota-primary",
          fallbackModel: ["m-quota-sibling", "m-healthy-fallback"],
        },
        "m-quota-sibling": { baseUrl, apiKey: "k-exhausted", model: "m-quota-sibling" },
        "m-disabled-mid": {
          baseUrl,
          apiKey: "k2",
          model: "m-disabled-mid",
          disabled: true,
          fallbackModel: ["m-healthy-fallback"],
        },
        "m-via-disabled": {
          baseUrl,
          apiKey: "k-exhausted",
          model: "m-quota-primary",
          fallbackModel: ["m-disabled-mid"],
        },
        "m-healthy-fallback": { baseUrl, apiKey: "k-healthy", model: "m-healthy-fallback" },
        "m-tight-headroom": { baseUrl, apiKey: "k1", model: "m-healthy-fallback", contextWindow: 8192 },
      },
    }),
    "utf8"
  );

  // Pre-seed a running job owned by a LIVE sibling PID (this test runner's own PID !== child MCP server PID)
  const siblingJobPath = path.join(jobsDir, "deadbeef.json");
  await fsp.writeFile(
    siblingJobPath,
    JSON.stringify({
      id: "deadbeef",
      ownerPid: process.pid,
      status: "running",
      startedAt: new Date().toISOString(),
      model: "m-healthy-fallback",
    }),
    "utf8"
  );

  const srv = startMcpServer({
    EXTERNAL_MODELS_CONFIG_PATH: cfgPath,
    EXTERNAL_MODELS_JOBS_DIR: jobsDir,
    EXTERNAL_MODELS_SESSIONS_DIR: sessionsDir,
    EXTERNAL_MODELS_USAGE_FILE: usageFile,
  });

  try {
    await srv.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });

    // 1. Multi-line SSE + array delta.content + keep-open connection returns immediately at [DONE]
    const t0 = Date.now();
    const r1 = await srv.rpc("tools/call", {
      name: "ask_external_model",
      arguments: { model: "m-multiline-keepopen", prompt: "hi" },
    });
    assert.ok(Date.now() - t0 < 5000, "must finish immediately on [DONE] without waiting for keep-open connection");
    assert.ok(r1.result.content[0].text.includes("ABC"), `expected ABC, got: ${r1.result.content[0].text}`);

    // 2. Premature SSE EOF is retried and never returns TRUNCATED_HALF
    const r2 = await srv.rpc("tools/call", {
      name: "ask_external_model",
      arguments: { model: "m-premature-eof", prompt: "hi" },
    });
    assert.equal(eofAttempts, 2, "premature SSE EOF must trigger retry");
    assert.ok(r2.result.content[0].text.includes("COMPLETE_ANSWER"));
    assert.ok(!r2.result.content[0].text.includes("TRUNCATED_HALF"));

    // 3. Responses API reasoning delta captured with include_reasoning: true + exits at response.completed
    const t3 = Date.now();
    const r3 = await srv.rpc("tools/call", {
      name: "ask_external_model",
      arguments: { model: "m-responses-reason", prompt: "hi", include_reasoning: true },
    });
    assert.ok(Date.now() - t3 < 5000, "must exit immediately at response.completed");
    assert.ok(r3.result.content[0].text.includes("<reasoning>\nStep 1: think.\n</reasoning>"));
    assert.ok(r3.result.content[0].text.includes("Final answer."));

    // 4. Quota-exhausted 429 skips sibling on same exhausted provider immediately (0 hits on m-quota-sibling!)
    hits.length = 0;
    const r4 = await srv.rpc("tools/call", {
      name: "ask_external_model",
      arguments: { model: "m-quota-primary", prompt: "hi" },
    });
    assert.ok(r4.result.content[0].text.includes("HEALTHY_OK"));
    assert.equal(hits.filter((h) => h.model === "m-quota-primary").length, 1, "quota-exhausted 429 must not retry primary");
    assert.equal(hits.filter((h) => h.model === "m-quota-sibling").length, 0, "quota-exhausted 429 must skip sibling on same provider");

    // 5. Disabled intermediate model still traverses its fallbackModel chain to m-healthy-fallback
    const r5 = await srv.rpc("tools/call", {
      name: "ask_external_model",
      arguments: { model: "m-via-disabled", prompt: "hi" },
    });
    assert.ok(r5.result.content[0].text.includes("HEALTHY_OK"));

    // 6. Tight headroom (contextWindow=8192, prompt~3000 tok -> headroom~3144) must NOT collapse to 256
    const r6 = await srv.rpc("tools/call", {
      name: "ask_external_model",
      arguments: { model: "m-tight-headroom", prompt: "a".repeat(12000), dry_run: true },
    });
    const plan6 = JSON.parse(r6.result.content[0].text);
    assert.ok(plan6.effective_max_tokens > 2000 && plan6.effective_max_tokens < 4096, `expected ~3144, got ${plan6.effective_max_tokens}`);

    // 7. Live sibling ownerPid job is NOT overwritten with fake restart error
    const r7 = await srv.rpc("tools/call", {
      name: "get_external_task",
      arguments: { job_id: "deadbeef", wait_seconds: 0 },
    });
    const job7 = JSON.parse(r7.result.content[0].text);
    assert.equal(job7.status, "running", "must preserve running status for live sibling ownerPid");
    const onDisk = JSON.parse(await fsp.readFile(siblingJobPath, "utf8"));
    assert.equal(onDisk.status, "running", "must not overwrite live sibling job file on disk");
  } finally {
    srv.close();
    mockGateway.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
