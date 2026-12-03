import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const GUARD_PATH = path.join(ROOT, "hooks", "ask-guard.mjs");

function runGuard(mode, args, env = {}) {
  const res = spawnSync(process.execPath, [GUARD_PATH, mode], {
    input: JSON.stringify({ toolCall: { args } }),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(res.status, 0, `guard exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

describe("hooks/ask-guard.mjs", () => {
  let tmpDir;
  let configPath;
  let sampleDir;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ext-guard-test-"));
    configPath = path.join(tmpDir, "gateways.json");
    sampleDir = path.join(tmpDir, "proj");
    await fsp.mkdir(path.join(sampleDir, "node_modules"), { recursive: true });
    await fsp.writeFile(path.join(sampleDir, "big.ts"), "x".repeat(9000));
    await fsp.writeFile(path.join(sampleDir, "node_modules", "huge.js"), "y".repeat(50000));
    await fsp.writeFile(path.join(sampleDir, "package-lock.json"), "z".repeat(50000));

    await fsp.writeFile(
      configPath,
      JSON.stringify({
        defaultModel: "gpt-6.2-sol",
        models: {
          "gpt-6.2-sol": { baseUrl: "https://gateway.hexide.fun/v1", apiKey: "k" },
          "gpt-6.2-sol-free": { baseUrl: "https://eide.pro/v1", apiKey: "k", maxRequestBytes: 8000 },
        },
      })
    );
  });

  after(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("allows dry_run: true unmodified even for huge or *-free payloads", () => {
    const out = runGuard(
      "sync",
      { model: "gpt-6.2-sol-free", prompt: "A".repeat(60_000), dry_run: true, reasoning_effort: "xhigh" },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.deepEqual(out, { decision: "allow" });
  });

  it("denies >8KB payloads on *-free in BOTH sync and async modes with routing hint", () => {
    const syncOut = runGuard(
      "sync",
      { model: "gpt-6.2-sol-free", prompt: "A".repeat(8200) },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(syncOut.decision, "deny");
    assert.match(syncOut.reason, /8000 B/);
    assert.match(syncOut.reason, /gpt-6\.2-sol/);

    const asyncOut = runGuard(
      "async",
      { model: "gpt-6.2-sol-free", prompt: "hi", system: "S".repeat(8200) },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(asyncOut.decision, "deny");
    assert.match(asyncOut.reason, /8000 B/);
  });

  it("estimates directory contents while skipping node_modules and package-lock.json", () => {
    // proj has big.ts (9KB), node_modules (50KB ignored), package-lock.json (50KB ignored)
    // Against *-free (8KB) -> denied; against paid sync (<40KB) -> allowed (not 109KB!)
    const freeOut = runGuard(
      "sync",
      { model: "gpt-6.2-sol-free", prompt: "review", file_paths: [sampleDir] },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(freeOut.decision, "deny");

    const paidOut = runGuard(
      "sync",
      { model: "gpt-6.2-sol", prompt: "review", file_paths: [sampleDir] },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(paidOut.decision, "allow");
    assert.equal(paidOut.overwrite?.reasoning_effort, "medium");
  });

  it("denies sync >= 40KB with updated adaptive start_external_task reason", () => {
    const out = runGuard(
      "sync",
      { model: "gpt-6.2-sol", prompt: "A".repeat(41_000) },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(out.decision, "deny");
    assert.match(out.reason, /adaptive wait_seconds: 95/);
  });

  it("enforces max_tokens floors and skips floor on low effort", () => {
    const coerced = runGuard(
      "async",
      { model: "gpt-6.2-sol", prompt: "hi", reasoning_effort: "xhigh", max_tokens: "4096" },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(coerced.decision, "allow");
    assert.equal(coerced.overwrite.max_tokens, 32768);

    const low = runGuard(
      "async",
      { model: "gpt-6.2-sol", prompt: "hi", reasoning_effort: "low", max_tokens: "512" },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(low.decision, "allow");
    assert.equal(low.overwrite.max_tokens, 512);
  });
});
