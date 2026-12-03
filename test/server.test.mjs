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
    mockServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", async () => {
        const parsed = JSON.parse(body || "{}");
        mockHits.push({ url: req.url, model: parsed.model, hasStreamOpts: Boolean(parsed.stream_options) });
        const promptText = String(parsed.messages?.[parsed.messages.length - 1]?.content || "");

        // Simulate stream_options rejection on "no-stream-opts" model
        if (parsed.model === "no-stream-opts" && parsed.stream_options) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Unknown field: stream_options" } }));
          return;
        }

        // Simulate failing model
        if (parsed.model === "broken-model" || promptText.includes("__FORCE_500__")) {
          res.writeHead(500, { "Content-Type": "text/html" });
          res.end("<html><head><title>500 Internal Server Error</title></head><body>boom</body></html>");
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
        }

        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            model: parsed.model,
            choices: [{ delta: { content: reply }, finish_reason: "stop" }],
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
});
