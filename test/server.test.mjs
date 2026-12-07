import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_START_WAIT_SECONDS, fetchWithRetries, getAsyncDispatcher } from "../dist/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SERVER_PATH = path.join(ROOT, "dist", "server.mjs");

class McpClient {
  constructor(env) {
    this.proc = spawn(process.execPath, [SERVER_PATH], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
    this.proc.stderr.on("data", (d) => {
      this.stderr += d.toString("utf8");
    });
    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed);
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (id=${id}); stderr=${this.stderr}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  callTool(name, args = {}) {
    return this.request("tools/call", { name, arguments: args });
  }

  async close() {
    if (!this.proc.killed) {
      this.proc.stdin.end();
      this.proc.kill();
    }
  }
}

describe("external-models MCP server (P1–P5)", () => {
  let tmpDir;
  let jobsDir;
  let outputsDir;
  let usageFile;
  let configPath;
  let fixturesDir;
  let mockServer;
  let mockPort;
  let client;
  const mockHits = [];

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ext-models-test-"));
    jobsDir = path.join(tmpDir, "jobs");
    outputsDir = path.join(tmpDir, "outputs");
    usageFile = path.join(tmpDir, "usage.jsonl");
    configPath = path.join(tmpDir, "gateways.json");
    fixturesDir = path.join(tmpDir, "repo");

    // Create test repo fixture with valid files, ignored dirs, lockfiles, and binaries
    await fsp.mkdir(path.join(fixturesDir, "src"), { recursive: true });
    await fsp.mkdir(path.join(fixturesDir, "node_modules", "pkg"), { recursive: true });
    await fsp.mkdir(path.join(fixturesDir, "target", "debug"), { recursive: true });
    await fsp.mkdir(path.join(fixturesDir, ".git"), { recursive: true });

    await fsp.writeFile(path.join(fixturesDir, "src", "app.ts"), "export const x = 42;\nexport const y = 99;\n");
    await fsp.writeFile(path.join(fixturesDir, "src", "readme.md"), "# Hello\nWorld\n");
    await fsp.writeFile(path.join(fixturesDir, "src", "bundle.min.js"), "var a=1;");
    await fsp.writeFile(path.join(fixturesDir, "src", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    await fsp.writeFile(path.join(fixturesDir, "src", "raw.txt"), Buffer.from([0x41, 0x00, 0x42, 0x43]));
    await fsp.writeFile(path.join(fixturesDir, "package-lock.json"), '{"name":"demo","lockfileVersion":3}\nline2\nline3\n');
    await fsp.writeFile(path.join(fixturesDir, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    await fsp.writeFile(path.join(fixturesDir, "target", "debug", "build.rs"), "fn main() {}\n");
    await fsp.writeFile(path.join(fixturesDir, ".git", "HEAD"), "ref: refs/heads/main\n");

    // Local mock OpenAI-compatible SSE gateway
    const promptAttemptCounts = new Map();
    mockServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", async () => {
        const parsed = JSON.parse(body || "{}");
        mockHits.push({
          url: req.url,
          model: parsed.model,
          hasStreamOpts: Boolean(parsed.stream_options),
          prompt_cache_key: parsed.prompt_cache_key,
          reasoning_effort: parsed.reasoning_effort,
          stream: parsed.stream,
          max_tokens: parsed.max_tokens,
          messages: parsed.messages || [],
        });
        const promptText = String(parsed.messages?.[parsed.messages.length - 1]?.content || "");
        const hitKey = `${parsed.model}|${promptText.slice(0, 64)}`;
        const attemptNum = (promptAttemptCounts.get(hitKey) || 0) + 1;
        promptAttemptCounts.set(hitKey, attemptNum);

        // Simulate stream_options rejection on "no-stream-opts" model
        if (parsed.model === "no-stream-opts" && parsed.stream_options) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Unknown field: stream_options" } }));
          return;
        }
        // Simulate prompt_cache_key rejection for strip-and-retry test
        if (parsed.prompt_cache_key && promptText.includes("__REJECT_CACHE_KEY__")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Unknown field: prompt_cache_key" } }));
          return;
        }

        // Simulate slow empty SSE for catch-path retry cap test
        if (req.url === "/slow-empty-sse") {
          await new Promise((r) => setTimeout(r, 80));
          res.writeHead(200, { "Content-Type": "TEXT/EVENT-STREAM" });
          res.end("data: [DONE]\n");
          return;
        }

        // Simulate multi-hop BFS sibling fallback: bfs-a -> ["bfs-b", "bfs-c"], bfs-b -> ["bfs-d"]; a/b/d fail, c succeeds
        if (promptText.includes("__BFS_SIBLING__") && ["bfs-a", "bfs-b", "bfs-d"].includes(parsed.model)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: `${parsed.model} unavailable` } }));
          return;
        }

        // Simulate Cloudflare 524 once then succeed
        if (promptText.includes("__524_ONCE__") && attemptNum === 1) {
          res.writeHead(524, { "Content-Type": "text/html" });
          res.end("<html><head><title>524: A timeout occurred</title></head><body>cf 524</body></html>");
          return;
        }

        // Simulate always 524 on chain-primary
        if (parsed.model === "chain-primary" && promptText.includes("__524_ALWAYS__")) {
          res.writeHead(524, { "Content-Type": "text/html" });
          res.end("<html><head><title>524: A timeout occurred</title></head><body>cf 524</body></html>");
          return;
        }

        // Simulate empty SSE stream (0 content, no finish_reason) once then succeed
        if (promptText.includes("__EMPTY_SSE_ONCE__") && attemptNum === 1) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end("data: [DONE]\n");
          return;
        }

        // Simulate non-transient 4xx in-band SSE chunk.error
        if (promptText.includes("__SSE_400_ERR__")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(
            `data: ${JSON.stringify({
              error: { code: 400, type: "invalid_request_error", message: "Invalid prompt format" },
            })}\n`
          );
          return;
        }

        // Simulate HTTP 402/401/403 provider-level auth/billing failures for deadProviders skip tests
        if (
          (parsed.model === "p8-primary" || parsed.model === "p8-diffkey-1") &&
          promptText.includes("__FORCE_402__")
        ) {
          res.writeHead(402, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Insufficient balance" } }));
          return;
        }
        if (parsed.model === "p8-chain-1" && promptText.includes("__FORCE_401__")) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
          return;
        }
        if (parsed.model === "p8-dead-only" && promptText.includes("__FORCE_403__")) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Account forbidden" } }));
          return;
        }

        // Simulate failing model
        if (parsed.model === "broken-model" || promptText.includes("__FORCE_500__")) {
          res.writeHead(500, { "Content-Type": "text/html" });
          res.end("<html><head><title>500 Internal Server Error</title></head><body>boom</body></html>");
          return;
        }

        // Simulate Cloudflare 524 origin timeout
        if (promptText.includes("__FORCE_524__")) {
          res.writeHead(524, { "Content-Type": "text/html" });
          res.end("<!DOCTYPE html><html><head><title>524: A timeout occurred</title></head><body>cf</body></html>");
          return;
        }

        // Simulate slow task
        if (promptText.includes("__SLOW__")) {
          await new Promise((r) => setTimeout(r, 1400));
        }

        // Simulate SSE response WITHOUT trailing newline on final usage chunk
        if (promptText.includes("__NO_TRAILING_NL__")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              model: parsed.model,
              choices: [{ delta: { content: "EOF-flushed" }, finish_reason: "stop" }],
            })}\n`
          );
          res.end(
            `data: ${JSON.stringify({
              model: parsed.model,
              choices: [],
              usage: { prompt_tokens: 1000, completion_tokens: 500 },
            })}`
          );
          return;
        }

        // Simulate multi-chunk SSE usage where final chunk zeroes prompt/cached tokens
        if (promptText.includes("__SPLIT_SSE_USAGE__")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              model: "upstream-provider-model-v9",
              choices: [{ delta: { content: "Split usage " } }],
              usage: {
                prompt_tokens: 5000,
                completion_tokens: 10,
                prompt_tokens_details: { cached_tokens: 4000 },
              },
            })}\n\n`
          );
          res.end(
            `data: ${JSON.stringify({
              model: "upstream-provider-model-v9",
              choices: [{ delta: { content: "merged." }, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 0,
                completion_tokens: 120,
                prompt_tokens_details: { cached_tokens: 0 },
              },
            })}\n\n`
          );
          return;
        }

        // Simulate missing usage response
        if (promptText.includes("__NO_USAGE__")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(
            `data: ${JSON.stringify({
              model: parsed.model,
              choices: [{ delta: { content: "No usage" }, finish_reason: "stop" }],
            })}\n`
          );
          return;
        }

        // Simulate large > 10 KB response for spill testing
        let reply = "OK";
        let reasoningDelta = "";
        let usage = {
          prompt_tokens: 10_000,
          completion_tokens: 1_000,
          prompt_tokens_details: { cached_tokens: 2_000 },
          completion_tokens_details: { reasoning_tokens: 200 },
        };
        if (promptText.includes("__LARGE_OUTPUT__")) {
          const section = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(60);
          reply = `# Executive Summary\n\nIntro paragraph.\n\n## Findings\n\n${section}\n\n## Details\n\n${section}\n\n## Conclusion\n\nFinal tail line of the audit.`;
        } else if (promptText.includes("__TIER_272K__")) {
          usage = { prompt_tokens: 300_000, completion_tokens: 10_000 };
          reply = "Tiered reply";
        } else if (promptText.includes("__WITH_REASONING__")) {
          reasoningDelta = "Internal chain of thought";
          reply = "<reasoning>Inline model thought</reasoning>\n\nClean final answer";
        } else if (promptText.includes("__CACHE_READ_ANTHROPIC__")) {
          usage = { input_tokens: 500, cache_read_input_tokens: 3_500, output_tokens: 200 };
          reply = "Anthropic cache reply";
        } else if (promptText.includes("__GEMINI_USAGE__")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              model: parsed.model,
              choices: [{ delta: { content: "Gemini cache reply" }, finish_reason: "stop" }],
            })}\n`
          );
          res.write(
            `data: ${JSON.stringify({
              model: parsed.model,
              choices: [],
              usageMetadata: {
                promptTokenCount: 4_000,
                candidatesTokenCount: 300,
                cachedContentTokenCount: 2_800,
                thoughtsTokenCount: 150,
              },
            })}\n`
          );
          res.end("data: [DONE]\n");
          return;
        } else if (promptText.includes("__DEEPSEEK_USAGE__")) {
          usage = { prompt_tokens: 3_000, completion_tokens: 150, prompt_cache_hit_tokens: 1_800 };
          reply = "DeepSeek cache reply";
        } else if (promptText.includes("__ZERO_FALLBACK_CACHE__")) {
          // Gateway populates OpenAI prompt_tokens_details.cached_tokens=0 alongside real DeepSeek prompt_cache_hit_tokens=1200
          usage = {
            prompt_tokens: 2_500,
            completion_tokens: 100,
            prompt_tokens_details: { cached_tokens: 0 },
            prompt_cache_hit_tokens: 1_200,
          };
          reply = "Zero-override cache reply";
        } else if (promptText.includes("__ANTHROPIC_CACHE_CREATE__")) {
          // Anthropic usage: input_tokens excludes both cache_read_input_tokens and cache_creation_input_tokens
          usage = {
            input_tokens: 400,
            cache_creation_input_tokens: 1_600,
            cache_read_input_tokens: 2_000,
            output_tokens: 120,
          };
          reply = "Anthropic create+read reply";
        } else if (promptText.includes("__EMPTY_LENGTH__")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              model: parsed.model,
              choices: [{ delta: { content: "", reasoning: "Exhausted reasoning budget" }, finish_reason: "length" }],
            })}\n`
          );
          res.write(
            `data: ${JSON.stringify({
              model: parsed.model,
              choices: [],
              usage: { prompt_tokens: 1_000, completion_tokens: 16_384 },
            })}\n`
          );
          res.end("data: [DONE]\n");
          return;
        } else if (promptText.includes("Compact these ") && promptText.includes("earlier messages into a concise memory summary")) {
          reply = "- Decision: keep auth middleware stateless\n- File finding: src/app.ts exports x=42\n- Open: add rate limiter";
        }
        if (parsed.model === "neon-403-primary" && promptText.includes("__FORCE_403_ET4105__")) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: "ET-4105", message: "Forbidden ET-4105 on hexide" } }));
          return;
        }

        if (parsed.stream === false) {
          if (parsed.model === "keepalive-400-model" && promptText === ".") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "max_tokens=1 rejected by provider" } }));
            return;
          }
          if (parsed.model === "keepalive-429-model" && promptText === "." && attemptNum === 1) {
            res.writeHead(429, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "Rate limited" } }));
            return;
          }
          const kaCached = parsed.model === "keepalive-uncached-model" ? 0 : 1400;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              model: parsed.model,
              choices: [{ message: { role: "assistant", content: "." }, finish_reason: "length" }],
              usage: {
                prompt_tokens: 1500,
                completion_tokens: 1,
                prompt_tokens_details: { cached_tokens: kaCached },
              },
            })
          );
          return;
        }

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const deltaObj = reasoningDelta ? { content: reply, reasoning: reasoningDelta } : { content: reply };
        res.write(
          `data: ${JSON.stringify({
            model: parsed.model,
            choices: [{ delta: deltaObj, finish_reason: "stop" }],
          })}\n`
        );
        res.write(`data: ${JSON.stringify({ model: parsed.model, choices: [], usage })}\n`);
        res.end("data: [DONE]\n");
      });
    });

    await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    mockPort = mockServer.address().port;
    const baseUrl = `http://127.0.0.1:${mockPort}/v1`;

    const config = {
      defaultModel: "gpt-6.2-sol",
      defaultMaxTokens: 128000,
      defaultReasoningEffort: "high",
      models: {
        "gpt-6.2-sol": {
          baseUrl,
          apiKey: "test-key-sol",
          model: "gpt-6.2-sol",
          contextWindow: 1000000,
          promptCacheKey: true,
          fallbackModel: "gpt-6.2-sol-free",
          pricing: {
            input: 2,
            cachedInput: 0.1,
            output: 10,
            tiers: [{ above: 272000, input: 4, cachedInput: 0.2, output: 15 }],
          },
          description: "Sol paid model",
        },
        "gpt-6.2-sol-free": {
          baseUrl,
          apiKey: "test-key-free",
          model: "gpt-6.2-sol-free",
          maxRequestBytes: 8000,
          fallbackModel: "gpt-6.2-sol-free",
          pricing: { input: 0, cachedInput: 0, output: 0 },
          description: "Free 8KB model",
        },
        "small-prompt-cap": {
          baseUrl,
          apiKey: "test-key-cap",
          model: "small-prompt-cap",
          contextWindow: 500,
          maxPromptTokens: 200,
          description: "Tight prompt cap model",
        },
        "no-stream-opts": {
          baseUrl,
          apiKey: "test-key-nso",
          model: "no-stream-opts",
          description: "Rejects stream_options ($2/$10)",
        },
        "broken-model": {
          baseUrl,
          apiKey: "test-key-broken",
          model: "broken-model",
          description: "Always 500",
        },
        "unconfigured-model": {
          baseUrl,
          apiKey: "",
          model: "unconfigured-model",
          description: "Missing API key",
        },
      },
    };
    await fsp.writeFile(configPath, JSON.stringify(config, null, 2));

    client = new McpClient({
      EXTERNAL_MODELS_CONFIG_PATH: configPath,
      EXTERNAL_MODELS_JOBS_DIR: jobsDir,
      EXTERNAL_MODELS_OUTPUTS_DIR: outputsDir,
      EXTERNAL_MODELS_USAGE_FILE: usageFile,
      EXTERNAL_MODELS_SPILL_BYTES: "4096",
    });
  });

  after(async () => {
    await client?.close();
    mockServer?.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("initializes v2.0.0 and exposes P3/P4/P5 tool schemas", async () => {
    const init = await client.request("initialize");
    assert.equal(init.result.serverInfo.version, "2.0.0");

    const listed = await client.request("tools/list");
    const names = listed.result.tools.map((t) => t.name);
    assert.ok(names.includes("app_test_all_models"));
    assert.ok(names.includes("app_get_jobs"));

    const askTool = listed.result.tools.find((t) => t.name === "ask_external_model");
    assert.ok(askTool.inputSchema.properties.dry_run);
    assert.ok(askTool.inputSchema.properties.inline);

    const modelsRes = await client.callTool("list_external_models");
    const models = JSON.parse(modelsRes.result.content[0].text);
    const cap = models.find((m) => m.alias === "small-prompt-cap");
    assert.equal(cap.maxPromptTokens, 200);
  });

  it("P1: adaptive start_external_task fast inline, slow->running->get, wait_seconds:0 fan-out, and sync error validation", async () => {
    // Fast inline
    const fast = await client.callTool("start_external_task", {
      model: "gpt-6.2-sol",
      prompt: "Quick hello",
      wait_seconds: 5,
    });
    assert.ok(!fast.result.isError);
    assert.match(fast.result.content[0].text, /^OK/);
    assert.match(fast.result.content[0].text, /\[Usage:/);

    // Slow -> running -> get_external_task
    const slowStart = await client.callTool("start_external_task", {
      model: "gpt-6.2-sol",
      prompt: "__SLOW__ test",
      wait_seconds: 0.2,
    });
    const parsedSlow = JSON.parse(slowStart.result.content[0].text);
    assert.equal(parsedSlow.status, "running");
    assert.match(parsedSlow.next_step, /get_external_task/);

    const slowDone = await client.callTool("get_external_task", {
      job_ids: [parsedSlow.job_id],
      wait_seconds: 5,
    });
    assert.match(slowDone.result.content[0].text, /^OK/);

    // wait_seconds: 0 with invalid model fails synchronously instead of creating dead job
    const badModel = await client.callTool("start_external_task", {
      model: "does-not-exist",
      prompt: "hi",
      wait_seconds: 0,
    });
    assert.equal(badModel.result.isError, true);
    assert.match(badModel.result.content[0].text, /Unknown model/);

    // wait_external_tasks returns next_step when still running
    const slow2 = await client.callTool("start_external_task", {
      model: "gpt-6.2-sol",
      prompt: "__SLOW__ wait_tasks",
      wait_seconds: 0,
    });
    const j2 = JSON.parse(slow2.result.content[0].text);
    const waited = await client.callTool("wait_external_tasks", {
      job_ids: [j2.job_id],
      timeout_ms: 1000,
    });
    const waitedJson = JSON.parse(waited.result.content[0].text);
    if (waitedJson.still_running.length > 0) {
      assert.match(waitedJson.next_step, /get_external_task/);
    }
    await client.callTool("get_external_task", { job_ids: [j2.job_id], wait_seconds: 5 });

    // get_external_task defaults to long-poll (120s) when wait_seconds is omitted, while wait_seconds: 0 peeks immediately
    const slow3 = await client.callTool("start_external_task", {
      model: "gpt-6.2-sol",
      prompt: "__SLOW__ default_longpoll",
      wait_seconds: 0,
    });
    const j3 = JSON.parse(slow3.result.content[0].text);
    const peek = await client.callTool("get_external_task", { job_id: j3.job_id, wait_seconds: 0 });
    assert.equal(JSON.parse(peek.result.content[0].text).status, "running");
    const waitedDefault = await client.callTool("get_external_task", { job_id: j3.job_id });
    assert.ok(!waitedDefault.result.isError);
    assert.match(waitedDefault.result.content[0].text, /^OK/);

    // Cloudflare 524 retries at most once (2 total hits) and returns actionable TTFB hint
    const hitsBefore524 = mockHits.length;
    const cf524 = await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol",
      prompt: `__FORCE_524__ ${"C".repeat(9000)}`,
    });
    assert.equal(cf524.result.isError, true);
    assert.match(cf524.result.content[0].text, /Gateway HTTP 524/);
    assert.match(cf524.result.content[0].text, /Cloudflare ~100s TTFB timeout/);
    assert.equal(mockHits.length - hitsBefore524, 2, "HTTP 524 should retry at most once");
  });

  it("P2 + fixes: SSE EOF flush without trailing newline, tiered cost, stream_options retry, missingUsage bucket", async () => {
    // SSE without trailing newline
    const eofRes = await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol",
      prompt: "__NO_TRAILING_NL__",
    });
    assert.match(eofRes.result.content[0].text, /EOF-flushed/);
    assert.match(eofRes.result.content[0].text, /1k in \/ 500 out/);

    // Tiered >272K pricing
    const tierRes = await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol",
      prompt: "__TIER_272K__",
    });
    assert.match(tierRes.result.content[0].text, /@>272K tier/);
    assert.match(tierRes.result.content[0].text, /~\$1\.35/);

    // stream_options 400 retry fallback
    const nsoRes = await client.callTool("ask_external_model", {
      model: "no-stream-opts",
      prompt: "retry test",
    });
    assert.ok(!nsoRes.result.isError);
    assert.match(nsoRes.result.content[0].text, /^OK/);

    // Missing usage counted as missingUsage, not unpriced
    await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol",
      prompt: "__NO_USAGE__",
    });
    const usageRes = await client.callTool("app_get_usage", { limit: 20 });
    const sc = usageRes.result.structuredContent;
    assert.ok(sc.summary.session.missingUsage >= 1);
    assert.equal(sc.summary.session.unpriced, 0);
  });

  it("P3: auto spill-to-file for large responses, inline:true opt-out, and valid multi-job JSON", async () => {
    const spilledRes = await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol",
      prompt: "__LARGE_OUTPUT__",
    });
    const text = spilledRes.result.content[0].text;
    assert.match(text, /\[Response spilled to file: (.+\.md)/);
    assert.match(text, /## Outline/);
    assert.match(text, /# Executive Summary/);
    assert.match(text, /## Preview/);
    assert.match(text, /## Tail/);
    assert.match(text, /\[Usage:/);
    assert.ok(Buffer.byteLength(text, "utf8") < 4096, "Preview should stay concise");

    const pathMatch = /\[Response spilled to file: (.+\.md) \(/.exec(text);
    assert.ok(pathMatch);
    const fullDisk = await fsp.readFile(pathMatch[1], "utf8");
    assert.ok(Buffer.byteLength(fullDisk, "utf8") > 4096);
    assert.match(fullDisk, /Final tail line of the audit\./);

    // inline: true disables spill
    const inlineRes = await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol",
      prompt: "__LARGE_OUTPUT__",
      inline: true,
    });
    assert.doesNotMatch(inlineRes.result.content[0].text, /Response spilled to file/);
    assert.ok(Buffer.byteLength(inlineRes.result.content[0].text, "utf8") > 4096);

    // Multi-job JSON stays valid JSON with spilled metadata
    const s1 = JSON.parse(
      (await client.callTool("start_external_task", { model: "gpt-6.2-sol", prompt: "__LARGE_OUTPUT__", wait_seconds: 0 }))
        .result.content[0].text
    );
    const s2 = JSON.parse(
      (await client.callTool("start_external_task", { model: "gpt-6.2-sol", prompt: "short", wait_seconds: 0 }))
        .result.content[0].text
    );
    const multi = await client.callTool("get_external_task", {
      job_ids: [s1.job_id, s2.job_id],
      wait_seconds: 5,
    });
    const multiJson = JSON.parse(multi.result.content[0].text);
    assert.equal(multiJson.results.length, 2);
    assert.equal(multiJson.results[0].spilled, true);
    assert.ok(fs.existsSync(multiJson.results[0].output_path));
    assert.equal(multiJson.results[1].spilled, undefined);
  });

  it("P4: smart file filtering (dirs, globs, lockfiles, binaries), dry_run, 8KB & prompt caps, viable fallback skip", async () => {
    const hitsBefore = mockHits.length;

    // Directory expansion + filtering via dry_run (zero HTTP calls!)
    const dryDir = await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol",
      prompt: "Audit repo",
      file_paths: [fixturesDir],
      dry_run: true,
    });
    assert.equal(mockHits.length, hitsBefore, "dry_run must not call gateway");
    const rep = JSON.parse(dryDir.result.content[0].text);
    assert.equal(rep.dry_run, true);
    assert.equal(rep.would_succeed, true);
    const attachedNames = rep.attached_files.map((f) => path.basename(f.path)).sort();
    assert.deepEqual(attachedNames, ["app.ts", "readme.md"]);
    assert.ok(rep.skipped_files.some((s) => s.reason.includes("ignored_dir (node_modules)")));
    assert.ok(rep.skipped_files.some((s) => s.reason.includes("ignored_dir (target)")));
    assert.ok(rep.skipped_files.some((s) => s.reason === "lockfile"));
    assert.ok(rep.skipped_files.some((s) => s.reason === "binary_extension"));
    assert.ok(rep.skipped_files.some((s) => s.reason === "binary_content"));

    // Glob expansion + explicit lockfile slice
    const dryGlob = await client.callTool("start_external_task", {
      model: "gpt-6.2-sol",
      prompt: "Inspect ts + lock slice",
      file_paths: [
        path.join(fixturesDir, "**", "*.ts"),
        `${path.join(fixturesDir, "package-lock.json")}:1-2`,
      ],
      dry_run: true,
    });
    const globRep = JSON.parse(dryGlob.result.content[0].text);
    assert.equal(globRep.attached_count, 2);
    assert.equal(mockHits.length, hitsBefore);

    // 8KB eide.pro pre-flight guard rejects BEFORE HTTP with routing suggestion
    const bigPrompt = "A".repeat(9000);
    const over8k = await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol-free",
      prompt: bigPrompt,
    });
    assert.equal(over8k.result.isError, true);
    assert.match(over8k.result.content[0].text, /exceeds "gpt-6\.2-sol-free" gateway limit \(8000 B\)/);
    assert.match(over8k.result.content[0].text, /Suggested model: "gpt-6\.2-sol"/);
    assert.equal(mockHits.length, hitsBefore, "Pre-flight guard must block before HTTP");

    // Prompt token cap (e.g. subq 800K) rejects BEFORE HTTP
    const overPrompt = await client.callTool("start_external_task", {
      model: "small-prompt-cap",
      prompt: "token ".repeat(400),
      wait_seconds: 0,
    });
    assert.equal(overPrompt.result.isError, true);
    assert.match(overPrompt.result.content[0].text, /exceeds "small-prompt-cap" safe prompt limit/);
    assert.equal(mockHits.length, hitsBefore);

    // Viable fallback skip: >8KB on gpt-6.2-sol fails 500, must NOT fall back to 8KB gpt-6.2-sol-free
    const hitsPreFallback = mockHits.length;
    const fbRes = await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol",
      prompt: `__FORCE_500__ ${"B".repeat(9000)}`,
    });
    assert.equal(fbRes.result.isError, true);
    const newHits = mockHits.slice(hitsPreFallback);
    assert.ok(newHits.every((h) => h.model === "gpt-6.2-sol"), "Must not call unviable 8KB fallback");
  });

  it("P5: app_test_all_models, app_get_jobs, app_save_model _pricing, panel.html JS & gateways.example.json hygiene", async () => {
    // 1-click Health Check All
    const healthRes = await client.callTool("app_test_all_models");
    const h = healthRes.result.structuredContent;
    assert.equal(h.summary.total, 6);
    assert.equal(h.summary.ok, 4);
    assert.equal(h.summary.failed, 1);
    assert.equal(h.summary.noKey, 1);
    assert.equal(h.results.find((r) => r.alias === "broken-model").status, "error");
    assert.equal(h.results.find((r) => r.alias === "unconfigured-model").status, "no_key");

    // Background jobs list
    const jobsRes = await client.callTool("app_get_jobs", { limit: 20 });
    const jd = jobsRes.result.structuredContent;
    assert.ok(jd.jobs.length >= 3);
    assert.ok(jd.jobs.some((j) => j.spilled === true && j.outputPath));

    // app_save_model supports maxPromptTokens & returns _pricing
    const saved = await client.callTool("app_save_model", {
      alias: "custom-gw",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: "test-custom",
      contextWindow: 500000,
      maxRequestBytes: 32000,
      maxPromptTokens: 400000,
      pricing: "1/0.05/5",
    });
    assert.ok(!saved.result.isError);
    assert.equal(saved.result.structuredContent.models["custom-gw"].maxPromptTokens, 400000);
    assert.equal(saved.result.structuredContent._pricing["custom-gw"].text, "1/0.05/5");

    // panel.html inline <script> parses cleanly as valid JS
    const html = await fsp.readFile(path.join(ROOT, "dist", "panel.html"), "utf8");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
    assert.ok(scriptMatch && scriptMatch[1].length > 1000);
    assert.doesNotThrow(() => new Function(scriptMatch[1]));
    assert.match(html, /Health Check All/);
    assert.match(html, /Monitoring/);

    // gateways.example.json & .gitignore hygiene for GitHub release
    const example = JSON.parse(await fsp.readFile(path.join(ROOT, "dist", "gateways.example.json"), "utf8"));
    for (const [alias, m] of Object.entries(example.models)) {
      assert.match(
        m.apiKey,
        /^YOUR_[A-Z0-9_]+_API_KEY$/,
        `gateways.example.json "${alias}" must use placeholder apiKey only`
      );
    }
    const gitignore = await fsp.readFile(path.join(ROOT, ".gitignore"), "utf8");
    assert.match(gitignore, /dist\/gateways\.json/);
  });

  it("P6: 524 retry/cap, array fallbackModel >8KB chain, empty SSE retry, non-retryable 4xx SSE, max_tokens floor & headroom clamp, collectJobs any, app_save_model partial preserve, server_started_at", async () => {
    // 1. list_external_models exposes server_started_at
    const listed = await client.callTool("list_external_models");
    const listedModels = JSON.parse(listed.result.content[0].text);
    assert.ok(listedModels[0].server_started_at);
    assert.ok(Number.isFinite(Date.parse(listedModels[0].server_started_at)));
    assert.equal(listed.result.structuredContent.server_started_at, listedModels[0].server_started_at);

    // 2. app_save_model supports array fallbackModel & preserves fields on partial update
    const createdChain = await client.callTool("app_save_model", {
      alias: "chain-primary",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: "test-chain-key",
      contextWindow: 1000000,
      defaultMaxTokens: 64000,
      defaultReasoningEffort: "high",
      fallbackModel: ["gpt-6.2-sol-free", "gpt-6.2-sol"],
      description: "Primary with array fallback chain",
    });
    assert.ok(!createdChain.result.isError);
    assert.deepEqual(createdChain.result.structuredContent.models["chain-primary"].fallbackModel, [
      "gpt-6.2-sol-free",
      "gpt-6.2-sol",
    ]);

    // Partial update: omit contextWindow, defaultMaxTokens, defaultReasoningEffort, fallbackModel, description
    const partialUpdate = await client.callTool("app_save_model", {
      alias: "chain-primary",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    });
    assert.ok(!partialUpdate.result.isError);
    const preserved = partialUpdate.result.structuredContent.models["chain-primary"];
    assert.equal(preserved.contextWindow, 1000000);
    assert.equal(preserved.defaultMaxTokens, 64000);
    assert.equal(preserved.defaultReasoningEffort, "high");
    assert.deepEqual(preserved.fallbackModel, ["gpt-6.2-sol-free", "gpt-6.2-sol"]);
    assert.equal(preserved.description, "Primary with array fallback chain");

    // 3. Cloudflare 524 retries once and succeeds
    const hitsBefore524 = mockHits.length;
    const cf524Once = await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol",
      prompt: "__524_ONCE__ test",
    });
    assert.ok(!cf524Once.result.isError);
    assert.match(cf524Once.result.content[0].text, /^OK/);
    assert.equal(mockHits.slice(hitsBefore524).filter((h) => h.model === "gpt-6.2-sol").length, 2);

    // 4. Persistent 524 on >8KB payload caps retries at 1 (2 attempts) and skips 8KB free hop to gpt-6.2-sol
    const hitsBeforeChain = mockHits.length;
    const chainRes = await client.callTool("start_external_task", {
      model: "chain-primary",
      prompt: `__524_ALWAYS__ ${"X".repeat(9000)}`,
      wait_seconds: 10,
    });
    assert.ok(!chainRes.result.isError);
    assert.match(chainRes.result.content[0].text, /\[Fallback: chain-primary:.*used gpt-6\.2-sol\]/);
    const chainHits = mockHits.slice(hitsBeforeChain);
    assert.equal(
      chainHits.filter((h) => h.model === "chain-primary").length,
      2,
      "524 must be capped to at most 1 retry (2 total attempts) before falling back"
    );
    assert.equal(
      chainHits.filter((h) => h.model === "gpt-6.2-sol-free").length,
      0,
      "Unviable 8KB free hop must be skipped in array fallback chain"
    );
    assert.equal(chainHits.filter((h) => h.model === "gpt-6.2-sol").length, 1);

    // 5. Empty SSE stream (0 content, no finish_reason) is retried and succeeds
    const hitsBeforeEmpty = mockHits.length;
    const emptySseRes = await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol",
      prompt: "__EMPTY_SSE_ONCE__ test",
    });
    assert.ok(!emptySseRes.result.isError);
    assert.match(emptySseRes.result.content[0].text, /^OK/);
    assert.equal(mockHits.slice(hitsBeforeEmpty).filter((h) => h.model === "gpt-6.2-sol").length, 2);

    // 6. Non-transient 4xx in-band SSE chunk.error is NOT retried
    const hitsBefore400 = mockHits.length;
    const sse400Res = await client.callTool("ask_external_model", {
      model: "broken-model",
      prompt: "__SSE_400_ERR__ test",
    });
    assert.equal(sse400Res.result.isError, true);
    assert.match(sse400Res.result.content[0].text, /Invalid prompt format/);
    assert.equal(
      mockHits.slice(hitsBefore400).filter((h) => h.model === "broken-model").length,
      1,
      "Non-transient 4xx in-band SSE error must not be retried"
    );

    // 7. max_tokens floor (32768 for high, 65536 for xhigh, unchanged for low) & tight contextWindow headroom clamp
    const highFloor = JSON.parse(
      (
        await client.callTool("ask_external_model", {
          model: "gpt-6.2-sol",
          prompt: "floor high",
          reasoning_effort: "high",
          max_tokens: 4096,
          dry_run: true,
        })
      ).result.content[0].text
    );
    assert.equal(highFloor.effective_max_tokens, 32768);

    const xhighFloor = JSON.parse(
      (
        await client.callTool("ask_external_model", {
          model: "gpt-6.2-sol",
          prompt: "floor xhigh",
          reasoning_effort: "xhigh",
          max_tokens: 4096,
          dry_run: true,
        })
      ).result.content[0].text
    );
    assert.equal(xhighFloor.effective_max_tokens, 65536);

    const lowNoFloor = JSON.parse(
      (
        await client.callTool("ask_external_model", {
          model: "gpt-6.2-sol",
          prompt: "floor low",
          reasoning_effort: "low",
          max_tokens: 512,
          dry_run: true,
        })
      ).result.content[0].text
    );
    assert.equal(lowNoFloor.effective_max_tokens, 512);

    // Tight contextWindow where 0 < headroom <= 4096 (contextWindow=5000, prompt ~100 tok => headroom ~2850 <= 4096)
    await client.callTool("app_save_model", {
      alias: "tight-headroom",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: "test-tight",
      contextWindow: 5000,
    });
    const tightPlan = JSON.parse(
      (
        await client.callTool("ask_external_model", {
          model: "tight-headroom",
          prompt: "hello ".repeat(60),
          dry_run: true,
        })
      ).result.content[0].text
    );
    assert.ok(tightPlan.effective_max_tokens >= 256 && tightPlan.effective_max_tokens <= 4096);

    // 8. collectJobs mode: "any" ignores unknown IDs and waits for known running job; persistJob writes final done state
    const slowJobStart = JSON.parse(
      (
        await client.callTool("start_external_task", {
          model: "gpt-6.2-sol",
          prompt: "__SLOW__ mode_any",
          wait_seconds: 0,
        })
      ).result.content[0].text
    );
    const anyWithUnknown = JSON.parse(
      (
        await client.callTool("get_external_task", {
          job_ids: ["nonexistent-id", slowJobStart.job_id],
          wait_seconds: 5,
          mode: "any",
        })
      ).result.content[0].text
    );
    assert.equal(anyWithUnknown.still_running.length, 0, "mode: 'any' must wait for known running job despite unknown ID");
    assert.equal(anyWithUnknown.results[0].status, "unknown");
    assert.equal(anyWithUnknown.results[1].status, "done");

    // Verify persisted job file on disk has final status "done"
    const persisted = JSON.parse(await fsp.readFile(path.join(jobsDir, `${slowJobStart.job_id}.json`), "utf8"));
    assert.equal(persisted.status, "done");
  });

  it("P7: BFS multi-hop sibling fallback, app_save_model partial model/comma fallback/blank validation, getAsyncDispatcher, slow catch-path cap, medium floor & headroom<=0 clamp", async () => {
    const baseUrl = `http://127.0.0.1:${mockPort}/v1`;

    // 1. P0 regression: A -> ["B", "C"], B -> ["D"]; A/B/D fail => C must be reached
    await client.callTool("app_save_model", {
      alias: "bfs-d",
      baseUrl,
      apiKey: "k-d",
      model: "bfs-d",
    });
    await client.callTool("app_save_model", {
      alias: "bfs-c",
      baseUrl,
      apiKey: "k-c",
      model: "bfs-c",
    });
    await client.callTool("app_save_model", {
      alias: "bfs-b",
      baseUrl,
      apiKey: "k-b",
      model: "bfs-b",
      fallbackModel: ["bfs-d"],
    });
    await client.callTool("app_save_model", {
      alias: "bfs-a",
      baseUrl,
      apiKey: "k-a",
      model: "bfs-a",
      fallbackModel: ["bfs-b", "bfs-c"],
    });

    const hitsBeforeBfs = mockHits.length;
    const bfsRes = await client.callTool("ask_external_model", {
      model: "bfs-a",
      prompt: "__BFS_SIBLING__ test",
    });
    assert.ok(!bfsRes.result.isError, `Expected BFS fallback to succeed on bfs-c, got: ${bfsRes.result.content[0].text}`);
    assert.match(bfsRes.result.content[0].text, /\[Fallback:.*used bfs-c\]/);
    const bfsModelsHit = mockHits.slice(hitsBeforeBfs).map((h) => h.model);
    assert.ok(bfsModelsHit.includes("bfs-a"));
    assert.ok(bfsModelsHit.includes("bfs-b"));
    assert.ok(bfsModelsHit.includes("bfs-c"), "Unvisited sibling bfs-c must be reached");

    // 2. app_save_model preserves prev.model when model !== alias, splits comma-separated fallbackModel, rejects blank alias/baseUrl
    const customModelSave = await client.callTool("app_save_model", {
      alias: "my-alias",
      model: "upstream/custom-model-v2",
      baseUrl,
      apiKey: "k-alias",
      fallbackModel: "bfs-b, bfs-c",
    });
    assert.ok(!customModelSave.result.isError);
    assert.equal(customModelSave.result.structuredContent.models["my-alias"].model, "upstream/custom-model-v2");
    assert.deepEqual(customModelSave.result.structuredContent.models["my-alias"].fallbackModel, ["bfs-b", "bfs-c"]);

    // Partial update omitting model must preserve prev.model ("upstream/custom-model-v2")
    const partialModelSave = await client.callTool("app_save_model", {
      alias: "my-alias",
      baseUrl,
      description: "updated desc",
    });
    assert.ok(!partialModelSave.result.isError);
    assert.equal(partialModelSave.result.structuredContent.models["my-alias"].model, "upstream/custom-model-v2");
    assert.deepEqual(partialModelSave.result.structuredContent.models["my-alias"].fallbackModel, ["bfs-b", "bfs-c"]);

    // Reject blank alias and blank baseUrl
    const blankAlias = await client.callTool("app_save_model", { alias: "   ", baseUrl });
    assert.equal(blankAlias.result.isError, true);
    const blankUrl = await client.callTool("app_save_model", { alias: "valid-alias", baseUrl: "   " });
    assert.equal(blankUrl.result.isError, true);

    // 3. getAsyncDispatcher() returns a defined dispatcher
    const dispatcher = await getAsyncDispatcher();
    assert.ok(dispatcher !== undefined, "getAsyncDispatcher() must return a defined undici Agent");

    // 4. Slow catch-path retry cap in fetchWithRetries (empty SSE after 80ms > slowSkipMs=40ms)
    const slowUrl = `http://127.0.0.1:${mockPort}/slow-empty-sse`;
    const hitsBeforeSlowFb = mockHits.length;
    await assert.rejects(
      () =>
        fetchWithRetries(
          slowUrl,
          { method: "POST", body: JSON.stringify({ model: "slow-catch-fb" }) },
          { maxRetries: 4, backoffBaseMs: 10, slowSkipMs: 40, slowMaxRetries: 1, hasFallback: true }
        ),
      /empty SSE stream/i
    );
    assert.equal(
      mockHits.slice(hitsBeforeSlowFb).filter((h) => h.url === "/slow-empty-sse").length,
      1,
      "Slow catch-path with hasFallback:true must cap at 0 retries (1 attempt)"
    );

    const hitsBeforeSlowNoFb = mockHits.length;
    await assert.rejects(
      () =>
        fetchWithRetries(
          slowUrl,
          { method: "POST", body: JSON.stringify({ model: "slow-catch-nofb" }) },
          { maxRetries: 4, backoffBaseMs: 10, slowSkipMs: 40, slowMaxRetries: 1, hasFallback: false }
        ),
      /empty SSE stream/i
    );
    assert.equal(
      mockHits.slice(hitsBeforeSlowNoFb).filter((h) => h.url === "/slow-empty-sse").length,
      2,
      "Slow catch-path with hasFallback:false and slowMaxRetries:1 must cap at 1 retry (2 attempts)"
    );

    // 5. Server-side medium max_tokens floor (16384), effort normalization, and headroom <= 0 clamping
    const mediumFloor = JSON.parse(
      (
        await client.callTool("ask_external_model", {
          model: "gpt-6.2-sol",
          prompt: "floor medium",
          reasoning_effort: " MEDIUM ",
          max_tokens: 4096,
          dry_run: true,
        })
      ).result.content[0].text
    );
    assert.equal(mediumFloor.reasoning_effort, "medium");
    assert.equal(mediumFloor.effective_max_tokens, 16384);

    // headroom <= 0 (contextWindow=2000, estPromptTokens > 0 => headroom = 2000 - est - 2048 < 0 => clamped to 256)
    await client.callTool("app_save_model", {
      alias: "tiny-ctx",
      baseUrl,
      apiKey: "k-tiny",
      contextWindow: 2000,
    });
    const tinyPlan = JSON.parse(
      (
        await client.callTool("ask_external_model", {
          model: "tiny-ctx",
          prompt: "hello tiny context",
          dry_run: true,
        })
      ).result.content[0].text
    );
    assert.equal(tinyPlan.effective_max_tokens, 256);

    // 6. summaryLine includes missingUsage ("no-usage")
    const usageText = (await client.callTool("app_get_usage", { limit: 10 })).result.content[0].text;
    assert.match(usageText, /no-usage/);
  });

  it("P8: DEFAULT_START_WAIT_SECONDS=135, getAsyncDispatcher connect timeout 30s, and 401/402/403 deadProviders skip", async () => {
    const baseUrl = `http://127.0.0.1:${mockPort}/v1`;
    const altBaseUrl = `http://127.0.0.1:${mockPort}/alt-v1`;

    // 1. DEFAULT_START_WAIT_SECONDS is 135 and reflected in tool schemas
    assert.equal(DEFAULT_START_WAIT_SECONDS, 135);
    const listed = await client.request("tools/list");
    const startTool = listed.result.tools.find((t) => t.name === "start_external_task");
    const askTool = listed.result.tools.find((t) => t.name === "ask_external_model");
    assert.match(startTool.description, /default 135/);
    assert.match(startTool.inputSchema.properties.wait_seconds.description, /default 135/);
    assert.match(askTool.description, /waits up to 135s/);

    // 2. getAsyncDispatcher() returns a defined Agent configured with connect.timeout === 30_000
    const dispatcher = await getAsyncDispatcher();
    assert.ok(dispatcher !== undefined, "getAsyncDispatcher() must return a defined undici Agent");
    const optSym = Object.getOwnPropertySymbols(dispatcher).find((s) => String(s).includes("options"));
    if (optSym && dispatcher[optSym]) {
      assert.equal(dispatcher[optSym].connect?.timeout, 30_000);
      assert.ok(dispatcher[optSym].headersTimeout >= 20 * 60 * 1000);
      assert.ok(dispatcher[optSym].bodyTimeout >= 20 * 60 * 1000);
    }

    // 3a. HTTP 402 skips same-provider sibling (even with trailing slash on baseUrl) and jumps straight to alternate provider
    await client.callTool("app_save_model", {
      alias: "p8-alt-prov",
      baseUrl: altBaseUrl,
      apiKey: "alt-prov-secret",
      model: "p8-alt-prov",
    });
    await client.callTool("app_save_model", {
      alias: "p8-same-prov",
      baseUrl: `${baseUrl}/`,
      apiKey: "dead-402-secret",
      model: "p8-same-prov",
    });
    await client.callTool("app_save_model", {
      alias: "p8-primary",
      baseUrl,
      apiKey: "dead-402-secret",
      model: "p8-primary",
      fallbackModel: ["p8-same-prov", "p8-alt-prov"],
    });

    const hitsBefore402 = mockHits.length;
    const res402 = await client.callTool("ask_external_model", {
      model: "p8-primary",
      prompt: "__FORCE_402__ test",
    });
    assert.ok(!res402.result.isError, `Expected 402 fallback to p8-alt-prov, got: ${res402.result.content[0].text}`);
    assert.match(res402.result.content[0].text, /\[Fallback: p8-primary: Gateway HTTP 402:.*used p8-alt-prov\]/);
    assert.doesNotMatch(res402.result.content[0].text, /dead-402-secret|alt-prov-secret/);
    const hits402 = mockHits.slice(hitsBefore402);
    assert.equal(hits402.filter((h) => h.model === "p8-primary").length, 1);
    assert.equal(
      hits402.filter((h) => h.model === "p8-same-prov").length,
      0,
      "Same-(baseUrl, apiKey) fallback must be skipped after 402"
    );
    assert.equal(hits402.filter((h) => h.model === "p8-alt-prov").length, 1);

    // 3b. HTTP 401 skips linear same-provider hop while still traversing its fallbackModel to alternate provider
    await client.callTool("app_save_model", {
      alias: "p8-chain-2",
      baseUrl,
      apiKey: "dead-401-secret",
      model: "p8-chain-2",
      fallbackModel: "p8-alt-prov",
    });
    await client.callTool("app_save_model", {
      alias: "p8-chain-1",
      baseUrl,
      apiKey: "dead-401-secret",
      model: "p8-chain-1",
      fallbackModel: "p8-chain-2",
    });

    const hitsBefore401 = mockHits.length;
    const res401 = await client.callTool("ask_external_model", {
      model: "p8-chain-1",
      prompt: "__FORCE_401__ test",
    });
    assert.ok(!res401.result.isError, `Expected 401 linear chain to reach p8-alt-prov, got: ${res401.result.content[0].text}`);
    assert.match(res401.result.content[0].text, /\[Fallback: p8-chain-1: Gateway HTTP 401:.*used p8-alt-prov\]/);
    const hits401 = mockHits.slice(hitsBefore401);
    assert.equal(hits401.filter((h) => h.model === "p8-chain-1").length, 1);
    assert.equal(hits401.filter((h) => h.model === "p8-chain-2").length, 0);
    assert.equal(hits401.filter((h) => h.model === "p8-alt-prov").length, 1);

    // 3c. HTTP 403 marks ONLY the specific model dead (model-scoped), so a same-gateway fallback sibling IS tried and succeeds
    await client.callTool("app_save_model", {
      alias: "p8-dead-only-fb",
      baseUrl,
      apiKey: "dead-403-secret",
      model: "p8-dead-only-fb",
    });
    await client.callTool("app_save_model", {
      alias: "p8-dead-only",
      baseUrl,
      apiKey: "dead-403-secret",
      model: "p8-dead-only",
      fallbackModel: ["p8-dead-only-fb"],
    });

    const hitsBefore403 = mockHits.length;
    const res403 = await client.callTool("ask_external_model", {
      model: "p8-dead-only",
      prompt: "__FORCE_403__ test",
    });
    assert.ok(!res403.result.isError, `Expected model-scoped 403 fallback to p8-dead-only-fb, got: ${res403.result.content[0].text}`);
    assert.match(res403.result.content[0].text, /\[Fallback: p8-dead-only: Gateway HTTP 403:.*used p8-dead-only-fb\]/);
    const hits403 = mockHits.slice(hitsBefore403);
    assert.equal(hits403.filter((h) => h.model === "p8-dead-only").length, 1);
    assert.equal(hits403.filter((h) => h.model === "p8-dead-only-fb").length, 1);

    // 3d. Same baseUrl with DIFFERENT apiKey is NOT skipped after 402
    await client.callTool("app_save_model", {
      alias: "p8-diffkey-2",
      baseUrl,
      apiKey: "alive-diff-secret",
      model: "p8-diffkey-2",
    });
    await client.callTool("app_save_model", {
      alias: "p8-diffkey-1",
      baseUrl,
      apiKey: "dead-diff-secret",
      model: "p8-diffkey-1",
      fallbackModel: "p8-diffkey-2",
    });

    const hitsBeforeDiff = mockHits.length;
    const resDiff = await client.callTool("ask_external_model", {
      model: "p8-diffkey-1",
      prompt: "__FORCE_402__ test",
    });
    assert.ok(!resDiff.result.isError, `Expected different apiKey on same baseUrl to be tried, got: ${resDiff.result.content[0].text}`);
    assert.match(resDiff.result.content[0].text, /\[Fallback: p8-diffkey-1: Gateway HTTP 402:.*used p8-diffkey-2\]/);
    const hitsDiff = mockHits.slice(hitsBeforeDiff);
    assert.equal(hitsDiff.filter((h) => h.model === "p8-diffkey-1").length, 1);
    assert.equal(hitsDiff.filter((h) => h.model === "p8-diffkey-2").length, 1);
  });

  it("P9: persistent sessions, prefix-cache invariants, attached_files dedup, reasoning strip, reset_session, async serialization, disk reload, manage_external_session & UI Chats tools", async () => {
    const sessionsDir = path.join(path.dirname(usageFile), "sessions");
    const appTsPath = path.join(fixturesDir, "src", "app.ts");
    const readmePath = path.join(fixturesDir, "src", "readme.md");

    // 1. Schemas expose session_id, reset_session, manage_external_session, and app_* session tools
    const listed = await client.request("tools/list");
    const names = listed.result.tools.map((t) => t.name);
    for (const toolName of [
      "manage_external_session",
      "app_get_sessions",
      "app_get_session_history",
      "app_clear_session",
      "app_delete_session",
      "app_send_session_message",
    ]) {
      assert.ok(names.includes(toolName), `Missing tool ${toolName}`);
    }
    const askTool = listed.result.tools.find((t) => t.name === "ask_external_model");
    const startTool = listed.result.tools.find((t) => t.name === "start_external_task");
    assert.ok(askTool.inputSchema.properties.session_id);
    assert.ok(askTool.inputSchema.properties.reset_session);
    assert.ok(startTool.inputSchema.properties.session_id);
    assert.ok(startTool.inputSchema.properties.reset_session);

    // 2. Reject path traversal / invalid session_id cleanly
    for (const badId of ["../escape", "a/b", "a\\b", "..", "bad id with spaces"]) {
      const badRes = await client.callTool("ask_external_model", {
        session_id: badId,
        prompt: "hi",
      });
      assert.equal(badRes.result.isError, true, `Expected error for invalid session_id: ${badId}`);
      assert.match(badRes.result.content[0].text, /Invalid session_id/);
    }

    // 3. Turn 1: create session with fixed system, file attachment, and reasoning block
    const hitIdxTurn1 = mockHits.length;
    const t1 = await client.callTool("ask_external_model", {
      session_id: "audit-1",
      model: "gpt-6.2-sol",
      system: "Fixed reviewer prompt.",
      file_paths: [appTsPath],
      prompt: "__WITH_REASONING__ review app.ts",
      include_reasoning: true,
    });
    assert.ok(!t1.result.isError, t1.result.content[0].text);
    assert.match(t1.result.content[0].text, /<reasoning>/, "Caller still receives <reasoning> when include_reasoning:true");
    assert.match(t1.result.content[0].text, /Clean final answer/);

    const turn1Hit = mockHits[hitIdxTurn1];
    assert.equal(turn1Hit.messages.length, 2);
    assert.deepEqual(turn1Hit.messages[0], { role: "system", content: "Fixed reviewer prompt." });
    assert.match(turn1Hit.messages[1].content, /export const x = 42/);

    // Persisted JSON on disk has clean assistant history (no <reasoning>) and cachedTokens=2000
    const diskSessionPath = path.join(sessionsDir, "audit-1.json");
    const disk1 = JSON.parse(await fsp.readFile(diskSessionPath, "utf8"));
    assert.equal(disk1.session_id, "audit-1");
    assert.equal(disk1.model, "gpt-6.2-sol");
    assert.equal(disk1.system, "Fixed reviewer prompt.");
    assert.equal(disk1.messages.length, 2);
    assert.equal(disk1.messages[1].role, "assistant");
    assert.equal(disk1.messages[1].content, "Clean final answer");
    assert.doesNotMatch(disk1.messages[1].content, /<reasoning>/i);
    assert.equal(disk1.attached_files.length, 1);
    assert.equal(disk1.cachedTokens, 2000);

    // 4. Turn 2: omit model (inherits session model), pass conflicting system (must be ignored!),
    //    pass [app.ts, readme.md] (app.ts must NOT be re-attached!), and track cache_read_input_tokens
    const hitIdxTurn2 = mockHits.length;
    const t2 = await client.callTool("ask_external_model", {
      session_id: "audit-1",
      system: "CONFLICTING SYSTEM PROMPT THAT MUST BE IGNORED",
      file_paths: [appTsPath, readmePath],
      prompt: "__CACHE_READ_ANTHROPIC__ follow-up on readme",
    });
    assert.ok(!t2.result.isError, t2.result.content[0].text);
    const turn2Hit = mockHits[hitIdxTurn2];
    assert.equal(turn2Hit.model, "gpt-6.2-sol");
    assert.equal(turn2Hit.messages.length, 4);
    // Prefix-cache invariant: messages[0..2] must be byte-for-byte identical to Turn 1 + clean assistant reply
    assert.deepEqual(turn2Hit.messages[0], turn1Hit.messages[0]);
    assert.deepEqual(turn2Hit.messages[1], turn1Hit.messages[1]);
    assert.deepEqual(turn2Hit.messages[2], { role: "assistant", content: "Clean final answer" });
    // New turn user message attaches ONLY readme.md, NOT app.ts
    assert.match(turn2Hit.messages[3].content, /# Hello/);
    assert.doesNotMatch(turn2Hit.messages[3].content, /export const x = 42/);

    const disk2 = JSON.parse(await fsp.readFile(diskSessionPath, "utf8"));
    assert.equal(disk2.system, "Fixed reviewer prompt.");
    assert.equal(disk2.messages.length, 4);
    assert.equal(disk2.attached_files.length, 2);
    assert.equal(disk2.cachedTokens, 5500);

    // 5. dry_run reports session metadata, warns on conflicting system, skips already-attached file, does NOT mutate disk
    const dryHitBefore = mockHits.length;
    const drySession = await client.callTool("ask_external_model", {
      session_id: "audit-1",
      system: "Different system",
      file_paths: [appTsPath],
      prompt: "Dry run check",
      dry_run: true,
    });
    assert.equal(mockHits.length, dryHitBefore);
    const dryRep = JSON.parse(drySession.result.content[0].text);
    assert.equal(dryRep.session_id, "audit-1");
    assert.equal(dryRep.session_existed, true);
    assert.equal(dryRep.history_messages, 4);
    assert.equal(dryRep.previously_attached_files, 2);
    assert.equal(dryRep.attached_count, 0);
    assert.ok(dryRep.skipped_files.some((s) => s.reason === "already_attached_in_session"));
    assert.ok(dryRep.warnings.some((w) => /Ignored conflicting system prompt/.test(w)));
    const diskAfterDry = JSON.parse(await fsp.readFile(diskSessionPath, "utf8"));
    assert.equal(diskAfterDry.messages.length, 4);

    // 6. Reload from disk on fresh server restart
    const restartedClient = new McpClient({
      EXTERNAL_MODELS_CONFIG_PATH: configPath,
      EXTERNAL_MODELS_JOBS_DIR: jobsDir,
      EXTERNAL_MODELS_OUTPUTS_DIR: outputsDir,
      EXTERNAL_MODELS_USAGE_FILE: usageFile,
      EXTERNAL_MODELS_SPILL_BYTES: "4096",
    });
    try {
      const listAfterRestart = await restartedClient.callTool("manage_external_session", { action: "list" });
      assert.ok(!listAfterRestart.result.isError);
      const sessionsAfterRestart = listAfterRestart.result.structuredContent.sessions;
      const reloaded = sessionsAfterRestart.find((s) => s.session_id === "audit-1");
      assert.ok(reloaded, "audit-1 must reload from disk after server restart");
      assert.equal(reloaded.messageCount, 4);
      assert.equal(reloaded.cachedTokens, 5500);

      const histAfterRestart = await restartedClient.callTool("manage_external_session", {
        action: "get_history",
        session_id: "audit-1",
      });
      assert.equal(histAfterRestart.result.structuredContent.session.messages.length, 4);
      assert.equal(histAfterRestart.result.structuredContent.session.system, "Fixed reviewer prompt.");
    } finally {
      await restartedClient.close();
    }

    // 7. Concurrent start_external_task turns on same session_id serialize cleanly without corrupting history
    const hitsBeforeAsync = mockHits.length;
    const [a1Start, a2Start] = await Promise.all([
      client.callTool("start_external_task", {
        session_id: "async-sess",
        model: "gpt-6.2-sol",
        system: "Async system",
        prompt: "__SLOW__ async turn 1",
        wait_seconds: 0,
      }),
      client.callTool("start_external_task", {
        session_id: "async-sess",
        model: "gpt-6.2-sol",
        prompt: "async turn 2",
        wait_seconds: 0,
      }),
    ]);
    const jA1 = JSON.parse(a1Start.result.content[0].text);
    const jA2 = JSON.parse(a2Start.result.content[0].text);
    const bothDone = await client.callTool("get_external_task", {
      job_ids: [jA1.job_id, jA2.job_id],
      wait_seconds: 10,
      mode: "all",
    });
    const bothJson = JSON.parse(bothDone.result.content[0].text);
    assert.equal(bothJson.still_running.length, 0);
    assert.equal(bothJson.results[0].status, "done");
    assert.equal(bothJson.results[1].status, "done");

    const asyncHits = mockHits.slice(hitsBeforeAsync);
    assert.equal(asyncHits.length, 2);
    assert.equal(asyncHits[0].messages.length, 2);
    assert.equal(asyncHits[1].messages.length, 4, "Second concurrent async turn must see first turn's committed history");
    assert.deepEqual(asyncHits[1].messages[0], asyncHits[0].messages[0]);
    assert.deepEqual(asyncHits[1].messages[1], asyncHits[0].messages[1]);

    // 8. reset_session: true wipes prior history & attached_files and accepts a new system prompt
    const hitIdxReset = mockHits.length;
    const resetRes = await client.callTool("ask_external_model", {
      session_id: "audit-1",
      reset_session: true,
      system: "Brand new system.",
      prompt: "Fresh start prompt",
    });
    assert.ok(!resetRes.result.isError);
    const resetHit = mockHits[hitIdxReset];
    assert.equal(resetHit.messages.length, 2);
    assert.deepEqual(resetHit.messages[0], { role: "system", content: "Brand new system." });
    assert.deepEqual(resetHit.messages[1], { role: "user", content: "Fresh start prompt" });
    const resetHist = (await client.callTool("manage_external_session", { action: "get_history", session_id: "audit-1" }))
      .result.structuredContent.session;
    assert.equal(resetHist.messages.length, 2);
    assert.equal(resetHist.attached_files.length, 0);
    assert.equal(resetHist.system, "Brand new system.");

    // 9. manage_external_session (send, clear, delete) + UI app_* session tools
    const uiSend = await client.callTool("app_send_session_message", {
      session_id: "ui-chat-1",
      model: "gpt-6.2-sol",
      system: "UI helper",
      prompt: "Hello from Chats tab",
    });
    assert.ok(!uiSend.result.isError);
    assert.equal(uiSend.result.structuredContent.session.messages.length, 2);
    assert.equal(uiSend.result.structuredContent.session.cachedTokens, 2000);

    const uiList = await client.callTool("app_get_sessions");
    assert.ok(uiList.result.structuredContent.sessions.some((s) => s.session_id === "ui-chat-1"));

    const uiHist = await client.callTool("app_get_session_history", { session_id: "ui-chat-1" });
    assert.equal(uiHist.result.structuredContent.session.messages.length, 2);

    const uiClear = await client.callTool("app_clear_session", { session_id: "ui-chat-1" });
    assert.equal(uiClear.result.structuredContent.session.messages.length, 0);
    assert.equal(uiClear.result.structuredContent.session.cachedTokens, 0);
    assert.equal(uiClear.result.structuredContent.session.system, "UI helper");

    const uiDel = await client.callTool("app_delete_session", { session_id: "ui-chat-1" });
    assert.equal(uiDel.result.structuredContent.deleted, true);
    assert.ok(!uiDel.result.structuredContent.sessions.some((s) => s.session_id === "ui-chat-1"));

    const mgmtSend = await client.callTool("manage_external_session", {
      action: "send",
      session_id: "audit-1",
      prompt: "Second turn via manage_external_session",
    });
    assert.ok(!mgmtSend.result.isError);
    assert.equal(mgmtSend.result.structuredContent.session.messageCount, 4);

    const mgmtClear = await client.callTool("manage_external_session", {
      action: "clear",
      session_id: "audit-1",
    });
    assert.equal(mgmtClear.result.structuredContent.cleared, true);
    assert.equal(mgmtClear.result.structuredContent.session.messageCount, 0);

    const mgmtDel = await client.callTool("manage_external_session", {
      action: "delete",
      session_id: "audit-1",
    });
    assert.equal(mgmtDel.result.structuredContent.deleted, true);
    assert.equal(fs.existsSync(diskSessionPath), false);

    // 10. Built panel.html includes Chats tab and parses cleanly
    const html = await fsp.readFile(path.join(ROOT, "dist", "panel.html"), "utf8");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
    assert.ok(scriptMatch && scriptMatch[1].length > 1000);
    assert.doesNotThrow(() => new Function(scriptMatch[1]));
    assert.match(html, /tab-btn-chats/);
    assert.match(html, /app_send_session_message/);
  });

  it("P10: Gemini usageMetadata / DeepSeek cachedTokens, 403 ET-4105 session fallback persistence, error/empty-reply isolation, and sub-range dedup", async () => {
    const baseUrl = `http://127.0.0.1:${mockPort}/v1`;
    const altBaseUrl = `http://localhost:${mockPort}/v1`;
    const sessionsDir = path.join(path.dirname(usageFile), "sessions");
    const appTsPath = path.join(fixturesDir, "src", "app.ts");

    // Register neon-403-primary -> [neon-403-sibling (same key/provider), savant-fallback (alt provider)]
    await client.callTool("app_save_model", {
      alias: "savant-fallback",
      baseUrl: altBaseUrl,
      apiKey: "key-savant-alt",
      model: "savant-fallback",
      contextWindow: 1000000,
    });
    await client.callTool("app_save_model", {
      alias: "neon-403-sibling",
      baseUrl,
      apiKey: "key-hex-dead",
      model: "neon-403-sibling",
      fallbackModel: ["savant-fallback"],
    });
    await client.callTool("app_save_model", {
      alias: "neon-403-primary",
      baseUrl,
      apiKey: "key-hex-dead",
      model: "neon-403-primary",
      fallbackModel: ["neon-403-sibling", "savant-fallback"],
    });

    // 1. 403 ET-4105 on Turn 1 is model-scoped (does not poison whole gateway), falls back to neon-403-sibling;
    //    Turn-1 session persists model="neon-403-sibling" and clean assistant text (no [Fallback: ...] banner).
    const hitsBefore403 = mockHits.length;
    const t1 = await client.callTool("ask_external_model", {
      session_id: "p10-fallback",
      model: "neon-403-primary",
      system: "Strict reviewer",
      file_paths: [`${appTsPath}:1-2`],
      prompt: "__FORCE_403_ET4105__ check app.ts",
    });
    assert.ok(!t1.result.isError, t1.result.content[0].text);
    assert.match(t1.result.content[0].text, /\[Fallback: neon-403-primary:.*403.*used neon-403-sibling\]/);
    const hitsT1 = mockHits.slice(hitsBefore403).map((h) => h.model);
    assert.deepEqual(hitsT1, ["neon-403-primary", "neon-403-sibling"], "Model-scoped 403 must try same-gateway sibling");

    const diskPath = path.join(sessionsDir, "p10-fallback.json");
    const disk1 = JSON.parse(await fsp.readFile(diskPath, "utf8"));
    assert.equal(disk1.model, "neon-403-sibling", "Session must persist actual succeeded fallback model on Turn 1");
    assert.equal(disk1.messages.length, 2);
    assert.equal(disk1.messages[1].content, "OK");
    assert.doesNotMatch(disk1.messages[1].content, /\[Fallback:/);
    assert.equal(disk1.cachedTokens, 2000);

    // 2. Turn 2 omits model -> hits neon-403-sibling directly (0 wasted 403 calls!),
    //    extracts Gemini usageMetadata.cachedContentTokenCount, and skips sub-range app.ts:1-1 covered by app.ts:1-2.
    const hitsBeforeT2 = mockHits.length;
    const t2 = await client.callTool("ask_external_model", {
      session_id: "p10-fallback",
      file_paths: [`${appTsPath}:1-1`],
      prompt: "__GEMINI_USAGE__ follow-up",
    });
    assert.ok(!t2.result.isError, t2.result.content[0].text);
    const hitsT2 = mockHits.slice(hitsBeforeT2);
    assert.equal(hitsT2.length, 1, "Turn 2 must go straight to neon-403-sibling without re-hitting 403 primary");
    assert.equal(hitsT2[0].model, "neon-403-sibling");
    assert.equal(hitsT2[0].messages.length, 4);
    assert.doesNotMatch(hitsT2[0].messages[3].content, /export const x = 42/, "Sub-range app.ts:1-1 covered by 1-2 must be skipped");
    const disk2 = JSON.parse(await fsp.readFile(diskPath, "utf8"));
    assert.equal(disk2.cachedTokens, 4800, "2000 + 2800 from Gemini usageMetadata.cachedContentTokenCount");

    // 3. Turn 3 extracts DeepSeek prompt_cache_hit_tokens
    const t3 = await client.callTool("ask_external_model", {
      session_id: "p10-fallback",
      prompt: "__DEEPSEEK_USAGE__ third turn",
    });
    assert.ok(!t3.result.isError, t3.result.content[0].text);
    const disk3 = JSON.parse(await fsp.readFile(diskPath, "utf8"));
    assert.equal(disk3.cachedTokens, 6600, "4800 + 1800 from DeepSeek prompt_cache_hit_tokens");
    assert.equal(disk3.messages.length, 6);

    // 4. Empty assistant reply (finish_reason=length on reasoning) must NOT poison session.messages
    const tEmpty = await client.callTool("ask_external_model", {
      session_id: "p10-fallback",
      prompt: "__EMPTY_LENGTH__ heavy reasoning",
    });
    assert.ok(!tEmpty.result.isError);
    assert.match(tEmpty.result.content[0].text, /WARNING:.*max_tokens/);
    const diskAfterEmpty = JSON.parse(await fsp.readFile(diskPath, "utf8"));
    assert.equal(diskAfterEmpty.messages.length, 6, "Empty assistant turn must not be appended to session");

    // 5. Failed turn (all models fail, even with reset_session: true) must NOT corrupt or wipe session on disk
    const tFail = await client.callTool("ask_external_model", {
      session_id: "p10-fallback",
      model: "broken-model",
      reset_session: true,
      prompt: "Will fail 500",
    });
    assert.equal(tFail.result.isError, true);
    const diskAfterFail = JSON.parse(await fsp.readFile(diskPath, "utf8"));
    assert.equal(diskAfterFail.messages.length, 6);
    assert.equal(diskAfterFail.model, "neon-403-sibling");
    assert.equal(diskAfterFail.system, "Strict reviewer");

    // Cleanup
    await client.callTool("manage_external_session", { action: "delete", session_id: "p10-fallback" });
  });

  it("P11: file mtime/size refresh, same-request overlap dedup, deleted-model repin, cross-process session sync, usage cache max/Anthropic creation, committed flag & sync lock fast-fail", async () => {
    const sessionsDir = path.join(path.dirname(usageFile), "sessions");
    const editablePath = path.join(fixturesDir, "src", "editable.ts");
    await fsp.writeFile(editablePath, "export const v = 1;\nexport const w = 2;\nexport const z = 3;\n");

    // 1. Same-request overlap dedup (wider range covers narrower slice) + file modification refresh on Turn 2
    const hitsBefore1 = mockHits.length;
    const t1 = await client.callTool("ask_external_model", {
      session_id: "p11-refresh",
      model: "gpt-6.2-sol",
      file_paths: [`${editablePath}:1-3`, `${editablePath}:1-2`],
      prompt: "Turn 1 check editable.ts",
    });
    assert.ok(!t1.result.isError, t1.result.content[0].text);
    const t1UserMsg = mockHits[hitsBefore1].messages[0].content;
    const matchesT1 = t1UserMsg.match(/=== FILE:/g) || [];
    assert.equal(matchesT1.length, 1, "Same-request narrower sub-range must be skipped when wider range is present");

    // Modify file on disk (size + mtime change) -> Turn 2 must re-attach with UPDATED marker instead of skipping
    await fsp.writeFile(editablePath, "export const v = 100;\nexport const w = 200;\nexport const z = 300;\nexport const extra = 400;\n");
    const hitsBefore2 = mockHits.length;
    const t2 = await client.callTool("ask_external_model", {
      session_id: "p11-refresh",
      file_paths: [`${editablePath}:1-2`],
      prompt: "Turn 2 verify edit",
    });
    assert.ok(!t2.result.isError, t2.result.content[0].text);
    const t2UserMsg = mockHits[hitsBefore2].messages[2].content;
    assert.match(t2UserMsg, /UPDATED since earlier turn/);
    assert.match(t2UserMsg, /export const v = 100/);

    // Turn 3 with unchanged file & same range -> skipped again
    const hitsBefore3 = mockHits.length;
    const t3 = await client.callTool("ask_external_model", {
      session_id: "p11-refresh",
      file_paths: [`${editablePath}:1-2`],
      prompt: "Turn 3 unchanged",
    });
    assert.ok(!t3.result.isError);
    assert.doesNotMatch(mockHits[hitsBefore3].messages[4].content, /export const v = 100/);

    // 2. Usage: prompt_tokens_details.cached_tokens=0 must NOT shadow prompt_cache_hit_tokens=1200;
    //    Anthropic cache_creation_input_tokens must be counted in promptTokens.
    const tZeroCache = await client.callTool("ask_external_model", {
      session_id: "p11-refresh",
      prompt: "__ZERO_FALLBACK_CACHE__ test",
    });
    assert.ok(!tZeroCache.result.isError);
    assert.match(tZeroCache.result.content[0].text, /1\.2k cached/);

    const tAnthropicCreate = await client.callTool("ask_external_model", {
      session_id: "p11-refresh",
      prompt: "__ANTHROPIC_CACHE_CREATE__ test",
    });
    assert.ok(!tAnthropicCreate.result.isError);
    assert.match(tAnthropicCreate.result.content[0].text, /4k in \(2k cached\)/);

    // 3. app_send_session_message reports committed: false on empty length reply (so UI preserves draft)
    const emptyUi = await client.callTool("app_send_session_message", {
      session_id: "p11-refresh",
      prompt: "__EMPTY_LENGTH__ ui empty",
    });
    assert.ok(!emptyUi.result.isError);
    assert.equal(emptyUi.result.structuredContent.committed, false);

    // 4. Cross-process session reload & external deletion detection
    const diskPath = path.join(sessionsDir, "p11-refresh.json");
    const rawDisk = JSON.parse(await fsp.readFile(diskPath, "utf8"));
    rawDisk.messages.push({ role: "user", content: "External process turn" }, { role: "assistant", content: "External reply" });
    rawDisk.updatedAt = new Date(Date.now() + 2000).toISOString();
    await fsp.writeFile(diskPath, JSON.stringify(rawDisk, null, 2));
    const futureTime = new Date(Date.now() + 5000);
    await fsp.utimes(diskPath, futureTime, futureTime);

    const histReloaded = await client.callTool("manage_external_session", {
      action: "get_history",
      session_id: "p11-refresh",
    });
    assert.ok(
      histReloaded.result.structuredContent.session.messages.some((m) => m.content === "External reply"),
      "loadSession must reload when on-disk JSON mtime changed"
    );

    // Session pinned to a deleted model alias auto-repins to defaultModel instead of throwing Unknown model
    const deletedModelDisk = JSON.parse(await fsp.readFile(diskPath, "utf8"));
    deletedModelDisk.model = "removed-model-alias";
    await fsp.writeFile(diskPath, JSON.stringify(deletedModelDisk, null, 2));
    const futureTime2 = new Date(Date.now() + 10000);
    await fsp.utimes(diskPath, futureTime2, futureTime2);
    const repinned = await client.callTool("ask_external_model", {
      session_id: "p11-refresh",
      prompt: "Continue after model deletion",
    });
    assert.ok(!repinned.result.isError, repinned.result.content[0].text);
    const diskAfterRepin = JSON.parse(await fsp.readFile(diskPath, "utf8"));
    assert.equal(diskAfterRepin.model, "gpt-6.2-sol");

    // External deletion from disk removes stale entry from list & get_history
    await fsp.unlink(diskPath);
    const listAfterUnlink = await client.callTool("manage_external_session", { action: "list" });
    assert.ok(!listAfterUnlink.result.structuredContent.sessions.some((s) => s.session_id === "p11-refresh"));

    // 5. Sync call fast-fails cleanly instead of hanging when another slow task holds the same session lock
    const fastFailClient = new McpClient({
      EXTERNAL_MODELS_CONFIG_PATH: configPath,
      EXTERNAL_MODELS_JOBS_DIR: jobsDir,
      EXTERNAL_MODELS_OUTPUTS_DIR: outputsDir,
      EXTERNAL_MODELS_USAGE_FILE: usageFile,
      EXTERNAL_MODELS_SPILL_BYTES: "4096",
      EXTERNAL_MODELS_SYNC_LOCK_WAIT_MS: "250",
    });
    try {
      const slowStart = await fastFailClient.callTool("start_external_task", {
        session_id: "p11-lock-busy",
        model: "gpt-6.2-sol",
        prompt: "__SLOW__ hold lock",
        wait_seconds: 0,
      });
      const slowJob = JSON.parse(slowStart.result.content[0].text);
      assert.equal(slowJob.status, "running");

      const busySync = await fastFailClient.callTool("ask_external_model", {
        session_id: "p11-lock-busy",
        prompt: "Sync call while busy",
      });
      assert.equal(busySync.result.isError, true);
      assert.match(busySync.result.content[0].text, /busy with another in-flight turn/i);
      assert.match(busySync.result.content[0].text, new RegExp(slowJob.job_id));

      // Wait for background job to finish cleanly and verify the aborted sync turn was NOT committed
      const done = await fastFailClient.callTool("get_external_task", {
        job_id: slowJob.job_id,
        wait_seconds: 10,
      });
      assert.ok(!done.result.isError);
      const hist = await fastFailClient.callTool("manage_external_session", {
        action: "get_history",
        session_id: "p11-lock-busy",
      });
      assert.equal(hist.result.structuredContent.session.messages.length, 2);
      await fastFailClient.callTool("manage_external_session", { action: "delete", session_id: "p11-lock-busy" });
    } finally {
      await fastFailClient.close();
    }

    // 6. Built panel.html has preserved prefix-details ID, committed check, and parses cleanly
    const html = await fsp.readFile(path.join(ROOT, "dist", "panel.html"), "utf8");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
    assert.ok(scriptMatch && scriptMatch[1].length > 1000);
    assert.doesNotThrow(() => new Function(scriptMatch[1]));
    assert.match(html, /chat-prefix-details/);
    assert.match(html, /\.committed===!1|\.committed === false/);
  });

  it("P12: Session TTL auto-cleanup (>24h), active-lock skip, prune/app_prune_sessions, and session compaction (LLM, fallback, local_only, no-op)", async () => {
    const appTsPath = path.join(fixturesDir, "src", "app.ts");
    const ttlSessionsDir = path.join(tmpDir, "sessions-p12-ttl");
    await fsp.mkdir(ttlSessionsDir, { recursive: true });

    // 1. Schemas expose prune/compact actions and app_prune_sessions / app_compact_session
    const toolsRes = await client.request("tools/list");
    const toolsByName = Object.fromEntries(toolsRes.result.tools.map((t) => [t.name, t]));
    const mgmtActions = toolsByName.manage_external_session.inputSchema.properties.action.enum;
    assert.ok(mgmtActions.includes("prune"));
    assert.ok(mgmtActions.includes("compact"));
    assert.ok(toolsByName.manage_external_session.inputSchema.properties.max_age_hours);
    assert.ok(toolsByName.manage_external_session.inputSchema.properties.keep_turns);
    assert.ok(toolsByName.manage_external_session.inputSchema.properties.local_only);
    assert.ok(toolsByName.app_prune_sessions);
    assert.ok(toolsByName.app_compact_session);

    const writeFakeSession = async (dir, id, ageHours, overrides = {}) => {
      const ts = new Date(Date.now() - ageHours * 60 * 60 * 1000).toISOString();
      const rec = {
        session_id: id,
        model: "gpt-6.2-sol",
        system: "Fixed system",
        messages: [
          { role: "user", content: `Prompt for ${id}` },
          { role: "assistant", content: `Reply for ${id}` },
        ],
        attached_files: [],
        attached_stamps: {},
        cachedTokens: 0,
        createdAt: ts,
        updatedAt: ts,
        ...overrides,
      };
      const fp = path.join(dir, `${id}.json`);
      await fsp.writeFile(fp, JSON.stringify(rec, null, 2) + "\n", "utf8");
      return fp;
    };

    // 2. Startup auto-prune (>24h removed from memory & disk, <24h preserved)
    const stale26Path = await writeFakeSession(ttlSessionsDir, "stale-26h", 26);
    const fresh2Path = await writeFakeSession(ttlSessionsDir, "fresh-2h", 2);
    const ttlClient = new McpClient({
      EXTERNAL_MODELS_CONFIG_PATH: configPath,
      EXTERNAL_MODELS_JOBS_DIR: jobsDir,
      EXTERNAL_MODELS_OUTPUTS_DIR: outputsDir,
      EXTERNAL_MODELS_USAGE_FILE: usageFile,
      EXTERNAL_MODELS_SESSIONS_DIR: ttlSessionsDir,
    });
    try {
      const listRes = await ttlClient.callTool("manage_external_session", { action: "list" });
      assert.ok(!listRes.result.isError);
      const ids = listRes.result.structuredContent.sessions.map((s) => s.session_id);
      assert.ok(!ids.includes("stale-26h"), "Session >24h must be auto-pruned on startup/list");
      assert.ok(ids.includes("fresh-2h"), "Session <24h must be preserved");
      assert.equal(fs.existsSync(stale26Path), false, "Pruned session JSON must be deleted from disk");
      assert.equal(fs.existsSync(fresh2Path), true, "Fresh session JSON must remain on disk");
    } finally {
      await ttlClient.close();
    }

    // 3. EXTERNAL_MODELS_SESSION_TTL_HOURS=0 disables auto-prune; manual prune still works; active/locked session skipped
    const staleDisabledPath = await writeFakeSession(ttlSessionsDir, "stale-disabled", 48);
    const staleUiPath = await writeFakeSession(ttlSessionsDir, "stale-ui", 30);
    const staleActivePath = await writeFakeSession(ttlSessionsDir, "stale-active", 30);

    const noAutoClient = new McpClient({
      EXTERNAL_MODELS_CONFIG_PATH: configPath,
      EXTERNAL_MODELS_JOBS_DIR: jobsDir,
      EXTERNAL_MODELS_OUTPUTS_DIR: outputsDir,
      EXTERNAL_MODELS_USAGE_FILE: usageFile,
      EXTERNAL_MODELS_SESSIONS_DIR: ttlSessionsDir,
      EXTERNAL_MODELS_SESSION_TTL_HOURS: "0",
    });
    try {
      const listDisabled = await noAutoClient.callTool("manage_external_session", { action: "list" });
      const idsDisabled = listDisabled.result.structuredContent.sessions.map((s) => s.session_id);
      assert.ok(idsDisabled.includes("stale-disabled"), "TTL=0 must disable auto-prune");
      assert.ok(idsDisabled.includes("stale-ui"));
      assert.ok(idsDisabled.includes("stale-active"));

      // Hold active lock/job on stale-active while running app_prune_sessions
      const slowStart = await noAutoClient.callTool("start_external_task", {
        session_id: "stale-active",
        model: "gpt-6.2-sol",
        prompt: "__SLOW__ keep alive during prune",
        wait_seconds: 0,
      });
      const slowJob = JSON.parse(slowStart.result.content[0].text);
      assert.equal(slowJob.status, "running");

      const uiPrune = await noAutoClient.callTool("app_prune_sessions", {});
      assert.ok(!uiPrune.result.isError);
      const pSc = uiPrune.result.structuredContent;
      assert.equal(pSc.prunedCount, 2);
      assert.ok(pSc.prunedIds.includes("stale-disabled"));
      assert.ok(pSc.prunedIds.includes("stale-ui"));
      assert.ok(!pSc.prunedIds.includes("stale-active"), "Active/locked session must not be pruned");
      assert.ok(pSc.skippedActive >= 1, "Active session must be counted in skippedActive");
      assert.equal(fs.existsSync(staleDisabledPath), false);
      assert.equal(fs.existsSync(staleUiPath), false);
      assert.equal(fs.existsSync(staleActivePath), true);

      // Finish slow job cleanly
      const slowDone = await noAutoClient.callTool("get_external_task", {
        job_id: slowJob.job_id,
        wait_seconds: 10,
      });
      assert.ok(!slowDone.result.isError);

      // Custom max_age_hours: 1 prunes fresh-2h (2h old > 1h) via manage_external_session
      const customPrune = await noAutoClient.callTool("manage_external_session", {
        action: "prune",
        max_age_hours: 1,
      });
      assert.ok(!customPrune.result.isError);
      assert.ok(customPrune.result.structuredContent.prunedIds.includes("fresh-2h"));
      assert.equal(fs.existsSync(fresh2Path), false);
    } finally {
      await noAutoClient.close();
    }

    // 4. Session compaction: short-session no-op, LLM summary path, keep_turns, attached_files preserved, disk persistence
    const sessionsDir = path.join(path.dirname(usageFile), "sessions");
    const longDetail = "Detailed architectural investigation notes about auth middleware and token caching. ".repeat(18);

    // Build 2 turns (4 messages) -> compact should be no-op with default keep_turns=2
    const c1 = await client.callTool("ask_external_model", {
      session_id: "p12-compact-llm",
      model: "gpt-6.2-sol",
      system: "Fixed auditor system",
      file_paths: [appTsPath],
      prompt: `Turn 1: ${longDetail}`,
    });
    assert.ok(!c1.result.isError);
    const c2 = await client.callTool("ask_external_model", {
      session_id: "p12-compact-llm",
      prompt: `Turn 2: ${longDetail}`,
    });
    assert.ok(!c2.result.isError);

    const noopCompact = await client.callTool("manage_external_session", {
      action: "compact",
      session_id: "p12-compact-llm",
    });
    assert.ok(!noopCompact.result.isError);
    assert.equal(noopCompact.result.structuredContent.compacted, false);
    assert.equal(noopCompact.result.structuredContent.reason, "Session is already compact");
    assert.equal(noopCompact.result.structuredContent.beforeMessages, 4);
    assert.equal(noopCompact.result.structuredContent.afterMessages, 4);

    // Add Turns 3 & 4 (total 8 messages) -> compact with keep_turns=2 (LLM path)
    await client.callTool("ask_external_model", {
      session_id: "p12-compact-llm",
      prompt: "Turn 3 recent question alpha",
    });
    await client.callTool("ask_external_model", {
      session_id: "p12-compact-llm",
      prompt: "Turn 4 recent question beta",
    });

    const llmCompact = await client.callTool("manage_external_session", {
      action: "compact",
      session_id: "p12-compact-llm",
      keep_turns: 2,
    });
    assert.ok(!llmCompact.result.isError, llmCompact.result.content[0].text);
    const lc = llmCompact.result.structuredContent;
    assert.equal(lc.compacted, true);
    assert.equal(lc.mode, "llm");
    assert.equal(lc.beforeMessages, 8);
    assert.equal(lc.afterMessages, 8);
    assert.ok(lc.savedChars > 1000, `Expected significant char savings, got ${lc.savedChars}`);
    assert.match(lc.summaryPreview, /auth middleware stateless/);

    // Verify disk persistence, untouched system, immutable file-bearing anchor at [0..1], summary at [2..3], and last 2 turns intact
    const compactDiskPath = path.join(sessionsDir, "p12-compact-llm.json");
    const compactDisk = JSON.parse(await fsp.readFile(compactDiskPath, "utf8"));
    assert.equal(compactDisk.system, "Fixed auditor system");
    assert.equal(compactDisk.messages.length, 8);
    assert.equal(compactDisk.messages[0].role, "user");
    assert.match(compactDisk.messages[0].content, /=== FILE:/);
    assert.match(compactDisk.messages[0].content, /export const x = 42/);
    assert.equal(compactDisk.messages[2].role, "user");
    assert.match(compactDisk.messages[2].content, /^\[Compacted conversation summary/);
    assert.match(compactDisk.messages[2].content, /auth middleware stateless/);
    assert.equal(compactDisk.messages[3].role, "assistant");
    assert.equal(compactDisk.messages[4].content, "Turn 3 recent question alpha");
    assert.equal(compactDisk.messages[6].content, "Turn 4 recent question beta");
    assert.equal(compactDisk.attached_files.length, 1);
    assert.equal(Object.keys(compactDisk.attached_stamps).length, 1);

    // Follow-up turn re-passing same file_paths MUST dedup since it remains in the immutable anchor
    const hitsBeforeFollowup = mockHits.length;
    const followup = await client.callTool("ask_external_model", {
      session_id: "p12-compact-llm",
      file_paths: [appTsPath],
      prompt: "Turn 5 after compaction",
    });
    assert.ok(!followup.result.isError);
    const followupMsgs = mockHits[hitsBeforeFollowup].messages;
    assert.doesNotMatch(
      followupMsgs[followupMsgs.length - 1].content,
      /export const x = 42/,
      "Anchor file must stay deduplicated on follow-up turn"
    );

    // 5. Automatic deterministic extractive fallback when model fails (broken-model returns 500)
    await writeFakeSession(sessionsDir, "p12-compact-fallback", 0.1, {
      model: "broken-model",
      system: "Fallback sys",
      attached_files: [appTsPath.replace(/\\/g, "/")],
      messages: [
        { role: "user", content: `Old turn 1: ${longDetail}` },
        { role: "assistant", content: `Old answer 1: ${longDetail}` },
        { role: "user", content: `Old turn 2: ${longDetail}` },
        { role: "assistant", content: `Old answer 2: ${longDetail}` },
        { role: "user", content: "Recent turn 3 question" },
        { role: "assistant", content: "Recent turn 3 answer" },
      ],
    });
    const fbCompact = await client.callTool("manage_external_session", {
      action: "compact",
      session_id: "p12-compact-fallback",
      keep_turns: 1,
    });
    assert.ok(!fbCompact.result.isError, fbCompact.result.content[0].text);
    const fb = fbCompact.result.structuredContent;
    assert.equal(fb.compacted, true);
    assert.equal(fb.mode, "extractive_fallback");
    assert.ok(fb.fallbackReason);
    assert.equal(fb.beforeMessages, 6);
    assert.equal(fb.afterMessages, 4);
    assert.ok(fb.savedChars > 1000);
    const fbDisk = JSON.parse(await fsp.readFile(path.join(sessionsDir, "p12-compact-fallback.json"), "utf8"));
    assert.equal(fbDisk.system, "Fallback sys");
    assert.equal(fbDisk.messages.length, 4);
    assert.equal(fbDisk.messages[2].content, "Recent turn 3 question");
    assert.equal(fbDisk.attached_files.length, 0);

    // 6. app_compact_session with local_only: true makes 0 LLM calls and returns full session + sessions list
    const hitsBeforeLocal = mockHits.length;
    const localCompact = await client.callTool("app_compact_session", {
      session_id: "p12-compact-llm",
      keep_turns: 1,
      local_only: true,
    });
    assert.ok(!localCompact.result.isError);
    assert.equal(mockHits.length, hitsBeforeLocal, "local_only: true must not call any external model");
    assert.equal(localCompact.result.structuredContent.compacted, true);
    assert.equal(localCompact.result.structuredContent.mode, "local");
    assert.equal(localCompact.result.structuredContent.afterMessages, 6);
    assert.equal(localCompact.result.structuredContent.session.messages.length, 6);
    assert.ok(Array.isArray(localCompact.result.structuredContent.sessions));

    // Cleanup sessions created in P12
    await client.callTool("manage_external_session", { action: "delete", session_id: "p12-compact-llm" });
    await client.callTool("manage_external_session", { action: "delete", session_id: "p12-compact-fallback" });

    // 7. Built panel.html includes Prune >24h and Compact buttons and parses cleanly
    const html = await fsp.readFile(path.join(ROOT, "dist", "panel.html"), "utf8");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html);
    assert.ok(scriptMatch && scriptMatch[1].length > 1000);
    assert.doesNotThrow(() => new Function(scriptMatch[1]));
    assert.match(html, /btn-chat-prune/);
    assert.match(html, /app_prune_sessions/);
    assert.match(html, /btn-chat-compact/);
    assert.match(html, /app_compact_session/);
  });

  it("P13: alias-only session.model + upstreamModel, monotonic SSE usage merge, and quantized max_tokens", async () => {
    const baseUrl = `http://127.0.0.1:${mockPort}/v1`;
    await client.callTool("app_save_model", {
      alias: "glm-5.4-niceai",
      model: "glm-5.4-upstream",
      baseUrl,
      apiKey: "k-nice",
      contextWindow: 30000,
    });

    // 1. Multi-chunk SSE usage monotonic max-merge + alias-only session.model
    const res1 = await client.callTool("ask_external_model", {
      session_id: "p13-alias-sse",
      model: "glm-5.4-niceai",
      prompt: "__SPLIT_SSE_USAGE__ test",
    });
    assert.ok(!res1.result.isError, res1.result.content[0].text);
    const sessionsDir = path.join(path.dirname(usageFile), "sessions");
    const disk = JSON.parse(await fsp.readFile(path.join(sessionsDir, "p13-alias-sse.json"), "utf8"));
    assert.equal(disk.model, "glm-5.4-niceai", "session.model must store alias, not upstream model");
    assert.equal(disk.upstreamModel, "upstream-provider-model-v9");
    assert.equal(disk.cachedTokens, 4000, "monotonic SSE max-merge must preserve early cached_tokens");

    // 2. Legacy session with upstream model string maps back to alias in normalizeSessionRecord
    await fsp.writeFile(
      path.join(sessionsDir, "p13-legacy-upstream.json"),
      JSON.stringify({
        session_id: "p13-legacy-upstream",
        model: "glm-5.4-upstream",
        system: null,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
        ],
        attached_files: [],
        attached_stamps: {},
        cachedTokens: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
    );
    const hist = await client.callTool("manage_external_session", {
      action: "get_history",
      session_id: "p13-legacy-upstream",
    });
    assert.ok(!hist.result.isError);
    assert.equal(hist.result.structuredContent.session.model, "glm-5.4-niceai");

    // 3. Quantized max_tokens when headroom-clamped (multiple of 4096)
    const q1 = JSON.parse(
      (
        await client.callTool("ask_external_model", {
          model: "glm-5.4-niceai",
          prompt: "word ".repeat(200),
          dry_run: true,
        })
      ).result.content[0].text
    );
    const q2 = JSON.parse(
      (
        await client.callTool("ask_external_model", {
          model: "glm-5.4-niceai",
          prompt: "word ".repeat(400),
          dry_run: true,
        })
      ).result.content[0].text
    );
    assert.equal(q1.effective_max_tokens % 4096, 0);
    assert.equal(q1.effective_max_tokens, q2.effective_max_tokens, "Quantized max_tokens should stay stable within 4096 bucket");

    await client.callTool("manage_external_session", { action: "delete", session_id: "p13-alias-sse" });
    await client.callTool("manage_external_session", { action: "delete", session_id: "p13-legacy-upstream" });
  });

  it("P14: Background TTL keepalive (keep_warm: true, source: 'keepalive', 400 -> keepaliveDead, cancel on new turn)", async () => {
    const kaTmp = await fsp.mkdtemp(path.join(os.tmpdir(), "ext-models-ka-"));
    const kaUsageFile = path.join(kaTmp, "usage.jsonl");
    const kaSessionsDir = path.join(kaTmp, "sessions");
    const kaConfigPath = path.join(kaTmp, "gateways.json");
    const baseUrl = `http://127.0.0.1:${mockPort}/v1`;
    await fsp.writeFile(
      kaConfigPath,
      JSON.stringify({
        defaultModel: "ka-ok",
        defaultMaxTokens: 128000,
        models: {
          "ka-ok": {
            baseUrl,
            apiKey: "ka-key-ok",
            model: "ka-ok",
            contextWindow: 128000,
            pricing: { input: 2, cachedInput: 0.1, output: 10 },
          },
          "ka-bad": {
            baseUrl,
            apiKey: "ka-key-bad",
            model: "keepalive-400-model",
            contextWindow: 128000,
          },
        },
      })
    );

    const kaClient = new McpClient({
      EXTERNAL_MODELS_CONFIG_PATH: kaConfigPath,
      EXTERNAL_MODELS_JOBS_DIR: jobsDir,
      EXTERNAL_MODELS_OUTPUTS_DIR: outputsDir,
      EXTERNAL_MODELS_USAGE_FILE: kaUsageFile,
      EXTERNAL_MODELS_SESSIONS_DIR: kaSessionsDir,
      EXTERNAL_MODELS_KEEPALIVE_INTERVAL_MS: "120",
      EXTERNAL_MODELS_KEEPALIVE_MAX_PINGS: "2",
    });

    const largePrompt = "Analyze this large technical context block carefully. ".repeat(80); // > 1024 est tokens
    const waitFor = async (predicate, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return true;
        await new Promise((r) => setTimeout(r, 30));
      }
      return false;
    };

    try {
      // 1. Schemas expose keep_warm on ask_external_model, start_external_task, and manage_external_session
      const toolsRes = await kaClient.request("tools/list");
      const toolsByName = Object.fromEntries(toolsRes.result.tools.map((t) => [t.name, t]));
      assert.ok(toolsByName.ask_external_model.inputSchema.properties.keep_warm);
      assert.ok(toolsByName.start_external_task.inputSchema.properties.keep_warm);
      assert.ok(toolsByName.manage_external_session.inputSchema.properties.keep_warm);

      // 2. keep_warm: true fires up to MAX_PINGS=2 lightweight non-streaming pings, logs source: "keepalive", never mutates session
      const hitsBefore = mockHits.length;
      const ask1 = await kaClient.callTool("ask_external_model", {
        session_id: "ka-warm-1",
        model: "ka-ok",
        system: "Fixed system",
        prompt: largePrompt,
        keep_warm: true,
      });
      assert.ok(!ask1.result.isError, ask1.result.content[0].text);
      const sessionBefore = JSON.parse(await fsp.readFile(path.join(kaSessionsDir, "ka-warm-1.json"), "utf8"));

      const gotTwoPings = await waitFor(
        () => mockHits.slice(hitsBefore).filter((h) => h.model === "ka-ok" && h.stream === false).length >= 2
      );
      assert.ok(gotTwoPings, "Expected 2 keepalive pings to fire");

      // Wait another interval to confirm MAX_PINGS=2 cap is respected
      await new Promise((r) => setTimeout(r, 200));
      const kaHits = mockHits.slice(hitsBefore).filter((h) => h.model === "ka-ok" && h.stream === false);
      assert.equal(kaHits.length, 2, "Must stop after KEEPALIVE_MAX_PINGS=2");
      assert.equal(kaHits[0].max_tokens, 1);
      assert.equal(kaHits[0].reasoning_effort, "low");
      assert.equal(kaHits[0].prompt_cache_key, undefined, "prompt_cache_key must be opt-in (entry.promptCacheKey === true)");
      assert.equal(kaHits[0].messages[kaHits[0].messages.length - 1].content, ".");

      // Verify session messages and updatedAt were NOT mutated by keepalive pings
      const sessionAfter = JSON.parse(await fsp.readFile(path.join(kaSessionsDir, "ka-warm-1.json"), "utf8"));
      assert.equal(sessionAfter.messages.length, sessionBefore.messages.length);
      assert.equal(sessionAfter.updatedAt, sessionBefore.updatedAt);

      // Verify usage.jsonl recorded source: "keepalive"
      const usageRes = await kaClient.callTool("app_get_usage", { limit: 20 });
      const kaUsageRecs = usageRes.result.structuredContent.recent.filter((r) => r.source === "keepalive");
      assert.equal(kaUsageRecs.length, 2);
      assert.equal(kaUsageRecs[0].cachedTokens, 1400);

      // 3. HTTP 400 on keepalive ping marks provider dead (keepaliveDead) and cancels remaining pings + future arms
      const badHitsBefore = mockHits.length;
      const bad1 = await kaClient.callTool("ask_external_model", {
        session_id: "ka-bad-1",
        model: "ka-bad",
        prompt: largePrompt,
        keep_warm: true,
      });
      assert.ok(!bad1.result.isError);
      const gotBadPing = await waitFor(
        () => mockHits.slice(badHitsBefore).filter((h) => h.model === "keepalive-400-model" && h.stream === false).length >= 1
      );
      assert.ok(gotBadPing, "Expected first keepalive ping to hit 400");
      await new Promise((r) => setTimeout(r, 220));
      const badPingsAfterFirst = mockHits
        .slice(badHitsBefore)
        .filter((h) => h.model === "keepalive-400-model" && h.stream === false);
      assert.equal(badPingsAfterFirst.length, 1, "400 must cancel remaining keepalive pings");

      // Second turn on same provider must not arm any more keepalive pings
      const badHitsBefore2 = mockHits.length;
      await kaClient.callTool("ask_external_model", {
        session_id: "ka-bad-1",
        model: "ka-bad",
        prompt: "Second turn after keepaliveDead",
        keep_warm: true,
      });
      await new Promise((r) => setTimeout(r, 220));
      const badPingsAfterSecond = mockHits
        .slice(badHitsBefore2)
        .filter((h) => h.model === "keepalive-400-model" && h.stream === false);
      assert.equal(badPingsAfterSecond.length, 0, "Provider in keepaliveDead must not re-arm keepalive");

      // 4. Starting a new turn cancels pending keepalive timer (with keep_warm: false on turn 2, 0 pings fire)
      const cancelHitsBefore = mockHits.length;
      await kaClient.callTool("ask_external_model", {
        session_id: "ka-cancel-1",
        model: "ka-ok",
        prompt: largePrompt,
        keep_warm: true,
      });
      // Immediately send a second turn before the 120ms keepalive timer fires, with keep_warm: false
      await kaClient.callTool("ask_external_model", {
        session_id: "ka-cancel-1",
        model: "ka-ok",
        prompt: "Immediate follow-up cancels timer",
        keep_warm: false,
      });
      await new Promise((r) => setTimeout(r, 260));
      const cancelKaHits = mockHits
        .slice(cancelHitsBefore)
        .filter((h) => h.model === "ka-ok" && h.stream === false);
      assert.equal(cancelKaHits.length, 0, "New turn must cancel pending keepalive timer");
    } finally {
      await kaClient.close();
      await fsp.rm(kaTmp, { recursive: true, force: true });
    }
  });

  it("P15: File-first canonical layout, prompt_cache_key + 400 strip-retry, chatSessionId/turnIndex/gateway/fallbackFrom telemetry, and keepalive 429 cooldown", async () => {
    const appPath = path.join(fixturesDir, "src", "app.ts");
    const utilPath = path.join(fixturesDir, "src", "util.ts");
    await fsp.writeFile(utilPath, "export const helper = () => 'hi';\n");

    // 1. File-first canonical ordering: no [Task Overview], files sorted canonically regardless of input order, [Task Instructions] LAST
    const hitsBeforeOrd = mockHits.length;
    const ordA = await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol",
      file_paths: [utilPath, appPath],
      prompt: "First shard instructions",
    });
    assert.ok(!ordA.result.isError, ordA.result.content[0].text);
    const ordB = await client.callTool("ask_external_model", {
      model: "gpt-6.2-sol",
      file_paths: [appPath, utilPath],
      prompt: "Second shard instructions",
    });
    assert.ok(!ordB.result.isError, ordB.result.content[0].text);

    const ordHits = mockHits.slice(hitsBeforeOrd);
    assert.equal(ordHits.length, 2);
    const msgA = ordHits[0].messages[0].content;
    const msgB = ordHits[1].messages[0].content;
    assert.doesNotMatch(msgA, /\[Task Overview\]/, "Leading [Task Overview] must be removed");
    assert.ok(msgA.startsWith("=== FILE:"), "File blocks must come FIRST");
    const idxAppA = msgA.indexOf("app.ts");
    const idxUtilA = msgA.indexOf("util.ts");
    const idxInstrA = msgA.indexOf("[Task Instructions]\nFirst shard instructions");
    assert.ok(idxAppA >= 0 && idxUtilA > idxAppA, "Files must be sorted canonically (app.ts before util.ts)");
    assert.ok(idxInstrA > idxUtilA, "[Task Instructions] must come LAST");
    const prefixA = msgA.slice(0, msgA.indexOf("\n\n[Task Instructions]\n"));
    const prefixB = msgB.slice(0, msgB.indexOf("\n\n[Task Instructions]\n"));
    assert.equal(prefixA, prefixB, "Parallel shards with reversed file_paths must share identical Turn-1 file prefix");
    assert.ok(ordHits[0].prompt_cache_key?.startsWith("pfx-"), "Opt-in promptCacheKey model with files should emit static prefix prompt_cache_key");
    assert.equal(ordHits[0].prompt_cache_key, ordHits[1].prompt_cache_key, "Identical file prefixes must produce identical prompt_cache_key");

    // 1b. Sibling sessions with DIFFERENT session_ids on the same files STILL share the same pfx- prompt_cache_key
    const hitsBeforeSib = mockHits.length;
    await client.callTool("ask_external_model", {
      session_id: "p15-sib-a",
      model: "gpt-6.2-sol",
      file_paths: [appPath, utilPath],
      prompt: "Sibling A question",
    });
    await client.callTool("ask_external_model", {
      session_id: "p15-sib-b",
      model: "gpt-6.2-sol",
      file_paths: [utilPath, appPath],
      prompt: "Sibling B question",
    });
    const sibHits = mockHits.slice(hitsBeforeSib);
    assert.equal(sibHits.length, 2);
    assert.equal(sibHits[0].prompt_cache_key, sibHits[1].prompt_cache_key, "Sibling sessions on same files must share pfx- key");
    assert.equal(sibHits[0].prompt_cache_key, ordHits[0].prompt_cache_key);
    await client.callTool("manage_external_session", { action: "delete", session_id: "p15-sib-a" });
    await client.callTool("manage_external_session", { action: "delete", session_id: "p15-sib-b" });

    // 2. prompt_cache_key 400 strip-and-retry + memoization per providerKey
    const hitsBeforeStrip = mockHits.length;
    const stripRes = await client.callTool("ask_external_model", {
      session_id: "p15-strip-key",
      model: "gpt-6.2-sol",
      prompt: "__REJECT_CACHE_KEY__ retry without prompt_cache_key",
    });
    assert.ok(!stripRes.result.isError, stripRes.result.content[0].text);
    const stripHits = mockHits.slice(hitsBeforeStrip);
    assert.equal(stripHits.length, 2);
    assert.equal(stripHits[0].prompt_cache_key, "p15-strip-key");
    assert.equal(stripHits[1].prompt_cache_key, undefined);
    // Second call to same provider must skip prompt_cache_key immediately (memoized, 1 hit)
    const hitsBeforeMemo = mockHits.length;
    const memoRes = await client.callTool("ask_external_model", {
      session_id: "p15-strip-key",
      model: "gpt-6.2-sol",
      prompt: "__REJECT_CACHE_KEY__ memoized second call",
    });
    assert.ok(!memoRes.result.isError, memoRes.result.content[0].text);
    const memoHits = mockHits.slice(hitsBeforeMemo);
    assert.equal(memoHits.length, 1, "Rejected providerKey must be memoized so no wasted 400 round-trip");
    assert.equal(memoHits[0].prompt_cache_key, undefined);
    await client.callTool("manage_external_session", { action: "delete", session_id: "p15-strip-key" });

    // 3. Telemetry in usage.jsonl & persistJob: chatSessionId, turnIndex, gateway, fallbackFrom
    const telSession = "p15-telemetry";
    const t1 = await client.callTool("start_external_task", {
      session_id: telSession,
      model: "p8-dead-only",
      prompt: "__FORCE_403__ telemetry turn 1",
      wait_seconds: 10,
    });
    assert.ok(!t1.result.isError, t1.result.content[0].text);
    const t2 = await client.callTool("ask_external_model", {
      session_id: telSession,
      prompt: "telemetry turn 2",
    });
    assert.ok(!t2.result.isError, t2.result.content[0].text);

    const usageRes = await client.callTool("app_get_usage", { limit: 20 });
    const telRecs = usageRes.result.structuredContent.recent.filter((r) => r.chatSessionId === telSession);
    assert.equal(telRecs.length, 2);
    const rec1 = telRecs.find((r) => r.turnIndex === 1);
    const rec2 = telRecs.find((r) => r.turnIndex === 2);
    assert.ok(rec1 && rec2, "Expected turnIndex 1 and 2 records with chatSessionId");
    assert.equal(rec1.fallbackFrom, "p8-dead-only");
    assert.equal(rec1.gateway, `127.0.0.1:${mockPort}`);
    assert.equal(rec2.fallbackFrom, null);
    assert.equal(rec2.gateway, `127.0.0.1:${mockPort}`);

    // Verify persisted job JSON carries chatSessionId, turnIndex, gateway, fallbackFrom
    const jobFiles = (await fsp.readdir(jobsDir)).filter((f) => f.endsWith(".json"));
    let matchedJob = null;
    for (const jf of jobFiles) {
      const parsedJob = JSON.parse(await fsp.readFile(path.join(jobsDir, jf), "utf8"));
      if (parsedJob.chatSessionId === telSession) {
        matchedJob = parsedJob;
        break;
      }
    }
    assert.ok(matchedJob, "Persisted job JSON must record chatSessionId");
    assert.equal(matchedJob.turnIndex, 1);
    assert.equal(matchedJob.gateway, `127.0.0.1:${mockPort}`);
    assert.equal(matchedJob.fallbackFrom, "p8-dead-only");
    await client.callTool("manage_external_session", { action: "delete", session_id: telSession });

    // 4. Keepalive 429 cooldown backoff (does NOT permanently mark keepaliveDead; retries after cooldown)
    const ka429Tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "ext-models-ka429-"));
    const ka429Config = path.join(ka429Tmp, "gateways.json");
    const ka429Usage = path.join(ka429Tmp, "usage.jsonl");
    const ka429Sessions = path.join(ka429Tmp, "sessions");
    await fsp.writeFile(
      ka429Config,
      JSON.stringify({
        defaultModel: "ka-429",
        defaultMaxTokens: 128000,
        models: {
          "ka-429": {
            baseUrl: `http://127.0.0.1:${mockPort}/v1`,
            apiKey: "ka-key-429",
            model: "keepalive-429-model",
            contextWindow: 128000,
            keepWarm: true,
          },
          "ka-uncached": {
            baseUrl: `http://127.0.0.1:${mockPort}/v1`,
            apiKey: "ka-key-uncached",
            model: "keepalive-uncached-model",
            contextWindow: 128000,
            keepWarm: true,
          },
        },
      })
    );
    const ka429Client = new McpClient({
      EXTERNAL_MODELS_CONFIG_PATH: ka429Config,
      EXTERNAL_MODELS_JOBS_DIR: jobsDir,
      EXTERNAL_MODELS_OUTPUTS_DIR: outputsDir,
      EXTERNAL_MODELS_USAGE_FILE: ka429Usage,
      EXTERNAL_MODELS_SESSIONS_DIR: ka429Sessions,
      EXTERNAL_MODELS_KEEPALIVE_INTERVAL_MS: "100",
      EXTERNAL_MODELS_KEEPALIVE_MAX_PINGS: "3",
    });
    try {
      const hitsBefore429 = mockHits.length;
      const r1 = await ka429Client.callTool("ask_external_model", {
        session_id: "ka-429-sess",
        model: "ka-429",
        prompt: "Large keepalive context block for 429 cooldown test. ".repeat(90),
      });
      assert.ok(!r1.result.isError, r1.result.content[0].text);
      const deadline = Date.now() + 3000;
      let ka429Hits = [];
      while (Date.now() < deadline) {
        ka429Hits = mockHits
          .slice(hitsBefore429)
          .filter((h) => h.model === "keepalive-429-model" && h.stream === false);
        if (ka429Hits.length >= 2) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(ka429Hits.length >= 2, `Expected 429 to back off and retry keepalive ping, got ${ka429Hits.length}`);
      assert.equal(ka429Hits[0].reasoning_effort, "low");

      // 5. Keepalive self-disables when cachedTokens < 50% of promptTokens (only 1 ping fires despite MAX_PINGS=3)
      const hitsBeforeUncached = mockHits.length;
      const rUncached = await ka429Client.callTool("ask_external_model", {
        session_id: "ka-uncached-sess",
        model: "ka-uncached",
        prompt: "Large keepalive context block for uncached self-disable test. ".repeat(90),
      });
      assert.ok(!rUncached.result.isError, rUncached.result.content[0].text);
      await new Promise((r) => setTimeout(r, 450));
      const uncachedHits = mockHits
        .slice(hitsBeforeUncached)
        .filter((h) => h.model === "keepalive-uncached-model" && h.stream === false);
      assert.equal(uncachedHits.length, 1, "Uncached keepalive ping (<50% cached) must self-disable remaining pings");
    } finally {
      await ka429Client.close();
      await fsp.rm(ka429Tmp, { recursive: true, force: true });
    }
  });

  it("P16: session_id schema contract, session=<id> (turn N) footer, cold-session sibling hint, sessionWarnings in footer, and summarizeSession lastPromptTokens/ageMinutes", async () => {
    const toolsResp = await client.request("tools/list");
    const askTool = toolsResp.result.tools.find((t) => t.name === "ask_external_model");
    assert.match(askTool.inputSchema.properties.session_id.description, /<repo>-<model>/);

    const appPath = path.join(fixturesDir, "src", "app.ts");
    // Turn 1 on "oxigram-audit-sol"
    const t1 = await client.callTool("ask_external_model", {
      session_id: "oxigram-audit-sol",
      model: "gpt-6.2-sol",
      system: "Initial system prompt",
      file_paths: [appPath],
      prompt: "Stage 1 audit",
    });
    assert.ok(!t1.result.isError, t1.result.content[0].text);
    assert.match(t1.result.content[0].text, /session=oxigram-audit-sol \(turn 1\)/);

    // Turn 2 with conflicting system prompt -> sessionWarnings shown in footer
    const t2 = await client.callTool("ask_external_model", {
      session_id: "oxigram-audit-sol",
      model: "gpt-6.2-sol",
      system: "Conflicting system prompt",
      prompt: "Stage 2 follow-up",
    });
    assert.ok(!t2.result.isError, t2.result.content[0].text);
    assert.match(t2.result.content[0].text, /session=oxigram-audit-sol \(turn 2\)/);
    assert.match(t2.result.content[0].text, /\[session-warning:.*Ignored conflicting system prompt/);

    // New cold session "oxigram-rereview-sol" on same model & repo token -> cold-session sibling hint in footer
    const cold = await client.callTool("ask_external_model", {
      session_id: "oxigram-rereview-sol",
      model: "gpt-6.2-sol",
      file_paths: [appPath],
      prompt: "Cold stage 2",
    });
    assert.ok(!cold.result.isError, cold.result.content[0].text);
    assert.match(cold.result.content[0].text, /session=oxigram-rereview-sol \(turn 1\)/);
    assert.match(
      cold.result.content[0].text,
      /\[cold-session: sibling lane "oxigram-audit-sol" exists .* continue via session_id:"oxigram-audit-sol"/
    );

    // summarizeSession via manage_external_session(list) includes lastPromptTokens & ageMinutes
    const listResp = await client.callTool("manage_external_session", { action: "list" });
    assert.ok(!listResp.result.isError, listResp.result.content[0].text);
    const sessions = listResp.result.structuredContent?.sessions || JSON.parse(listResp.result.content[0].text);
    const found = sessions.find((s) => s.session_id === "oxigram-audit-sol");
    assert.ok(found, "Expected oxigram-audit-sol in session list");
    assert.equal(typeof found.lastPromptTokens, "number");
    assert.ok(found.lastPromptTokens > 0, `Expected lastPromptTokens > 0, got ${found.lastPromptTokens}`);
    assert.equal(typeof found.ageMinutes, "number");
    assert.ok(found.ageMinutes >= 0);
  });
});
