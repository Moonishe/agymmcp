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

function runGuard(mode, args, env = {}, extraPayload = {}) {
  const res = spawnSync(process.execPath, [GUARD_PATH, mode], {
    input: JSON.stringify({ ...extraPayload, toolCall: { args } }),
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
  let multiFileDir;

  before(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ext-guard-test-"));
    configPath = path.join(tmpDir, "gateways.json");
    sampleDir = path.join(tmpDir, "proj");
    await fsp.mkdir(path.join(sampleDir, "node_modules"), { recursive: true });
    await fsp.mkdir(path.join(sampleDir, ".idea"), { recursive: true });
    await fsp.mkdir(path.join(sampleDir, ".vscode"), { recursive: true });
    await fsp.writeFile(path.join(sampleDir, "big.ts"), "x".repeat(9000));
    await fsp.writeFile(path.join(sampleDir, "node_modules", "huge.js"), "y".repeat(50000));
    await fsp.writeFile(path.join(sampleDir, ".idea", "workspace.xml"), "i".repeat(50000));
    await fsp.writeFile(path.join(sampleDir, ".vscode", "settings.json"), "v".repeat(50000));
    await fsp.writeFile(path.join(sampleDir, "package-lock.json"), "z".repeat(50000));
    await fsp.writeFile(path.join(sampleDir, "logo.png"), Buffer.alloc(50000, 0x89));
    await fsp.writeFile(path.join(sampleDir, "bundle.min.js"), "m".repeat(50000));

    multiFileDir = path.join(tmpDir, "many-small");
    await fsp.mkdir(multiFileDir, { recursive: true });
    for (let i = 0; i < 10; i++) {
      await fsp.writeFile(path.join(multiFileDir, `f${i}.ts`), `const a = "line\\n";\n`.repeat(35));
    }

    await fsp.writeFile(
      configPath,
      JSON.stringify({
        defaultModel: "gpt-6.2-sol",
        defaultReasoningEffort: "high",
        models: {
          "gpt-6.2-sol": { baseUrl: "https://gateway.hexide.fun/v1", apiKey: "k" },
          "gpt-6.2-sol-free": { baseUrl: "https://eide.pro/v1", apiKey: "k", maxRequestBytes: 8000 },
          "gpt-xhigh-default": {
            baseUrl: "https://gateway.hexide.fun/v1",
            apiKey: "k",
            defaultReasoningEffort: "xhigh",
          },
          "gpt-low-default": {
            baseUrl: "https://gateway.hexide.fun/v1",
            apiKey: "k",
            defaultReasoningEffort: "low",
          },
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
    assert.match(out.reason, /adaptive wait_seconds: 135/);
  });

  it("enforces max_tokens floors for medium/high/xhigh and skips floor on low effort", () => {
    const xhigh = runGuard(
      "async",
      { model: "gpt-6.2-sol", prompt: "hi", reasoning_effort: "xhigh", max_tokens: "4096" },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(xhigh.decision, "allow");
    assert.equal(xhigh.overwrite.max_tokens, 65536);

    const high = runGuard(
      "async",
      { model: "gpt-6.2-sol", prompt: "hi", reasoning_effort: "high", max_tokens: 16384 },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(high.decision, "allow");
    assert.equal(high.overwrite.max_tokens, 32768);

    const medium = runGuard(
      "async",
      { model: "gpt-6.2-sol", prompt: "hi", reasoning_effort: "medium", max_tokens: 4096 },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(medium.decision, "allow");
    assert.equal(medium.overwrite.max_tokens, 16384);

    const low = runGuard(
      "async",
      { model: "gpt-6.2-sol", prompt: "hi", reasoning_effort: "low", max_tokens: "512" },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(low.decision, "allow");
    assert.equal(low.overwrite.max_tokens, 512);
  });

  it("resolves omitted reasoning_effort from entry and config defaults for max_tokens floors", () => {
    // Inherits config.defaultReasoningEffort = "high" -> floor 32768
    const fromConfig = runGuard(
      "async",
      { model: "gpt-6.2-sol", prompt: "hi", max_tokens: 8192 },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(fromConfig.decision, "allow");
    assert.equal(fromConfig.overwrite.max_tokens, 32768);

    // Inherits entry.defaultReasoningEffort = "xhigh" -> floor 65536
    const fromEntry = runGuard(
      "async",
      { model: "gpt-xhigh-default", prompt: "hi", max_tokens: 16384 },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(fromEntry.decision, "allow");
    assert.equal(fromEntry.overwrite.max_tokens, 65536);

    // Inherits entry.defaultReasoningEffort = "low" -> skips floor
    const lowEntry = runGuard(
      "async",
      { model: "gpt-low-default", prompt: "hi", max_tokens: 512 },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(lowEntry.decision, "allow");
    assert.equal(lowEntry.overwrite, undefined);
  });

  it("catches 7.5-7.9KB payloads near 8KB *-free boundary via JSON escaping and directory file counts", () => {
    // 7.5KB raw prompt with newlines expands past 8KB when JSON-serialized
    const escapedPrompt = runGuard(
      "async",
      { model: "gpt-6.2-sol-free", prompt: "a\n".repeat(3750) },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(escapedPrompt.decision, "deny");
    assert.match(escapedPrompt.reason, /8000 B/);

    // 7.8KB plain prompt + JSON request envelope exceeds 8KB
    const tightPrompt = runGuard(
      "sync",
      { model: "gpt-6.2-sol-free", prompt: "A".repeat(7800) },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(tightPrompt.decision, "deny");

    // 10 small files (~7KB raw) in a directory exceed 8KB once JSON escaping + per-file wrappers are counted
    const dirOut = runGuard(
      "async",
      { model: "gpt-6.2-sol-free", prompt: "review", file_paths: [multiFileDir] },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(dirOut.decision, "deny");

    // Small prompt (< 4KB) is still allowed on *-free
    const smallOut = runGuard(
      "sync",
      { model: "gpt-6.2-sol-free", prompt: "A".repeat(3500) },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(smallOut.decision, "allow");
  });

  it("auto-enables wait_seconds: 120 in poll mode when omitted, coerces/clamps strings, and preserves explicit 0", () => {
    const omitted = runGuard("poll", { job_id: "abc12345" });
    assert.deepEqual(omitted, { decision: "allow", overwrite: { wait_seconds: 120 } });

    const explicitZero = runGuard("poll", { job_id: "abc12345", wait_seconds: 0 });
    assert.deepEqual(explicitZero, { decision: "allow" });

    const explicitCustom = runGuard("poll", { job_ids: ["a", "b"], wait_seconds: 60 });
    assert.deepEqual(explicitCustom, { decision: "allow" });

    const stringWait = runGuard("poll", { job_id: "abc12345", wait_seconds: "120" });
    assert.deepEqual(stringWait, { decision: "allow", overwrite: { wait_seconds: 120 } });

    const overMax = runGuard("poll", { job_id: "abc12345", wait_seconds: 300 });
    assert.deepEqual(overMax, { decision: "allow", overwrite: { wait_seconds: 150 } });
  });

  it("denies one-shot schedule() polling external-models jobs (including real 84c7dee9 patterns) while allowing unrelated timers and crons", async () => {
    const jobsDir = path.join(tmpDir, "jobs");
    await fsp.mkdir(jobsDir, { recursive: true });
    await fsp.writeFile(path.join(jobsDir, "deadbeef.json"), JSON.stringify({ id: "deadbeef", status: "running" }));
    const env = { EXTERNAL_MODELS_CONFIG_PATH: configPath, EXTERNAL_MODELS_JOBS_DIR: jobsDir };

    const blockedPrompts = [
      "Call get_external_task for job_id abc12345",
      "Poll subq-savant-1.4 (183a7d1f) audit progress",
      "Poll Batch A (174845f8).",
      "Poll Batch A (gpt-6.2-astra xhigh).",
      "Poll gemini-4-neon Rust diff review (514f274c)",
      "Check status of deadbeef",
      "Проверить задачу gpt-6.2-sol",
    ];
    for (const Prompt of blockedPrompts) {
      const res = runGuard("schedule", { DurationSeconds: 60, Prompt }, env);
      assert.equal(res.decision, "deny", `Expected deny for prompt: ${Prompt}`);
      assert.match(res.reason, /get_external_task/);
    }

    const normalTimer = runGuard("schedule", { DurationSeconds: 60, Prompt: "Remind the user to take a break" }, env);
    assert.deepEqual(normalTimer, { decision: "allow" });

    const buildTimer = runGuard("schedule", { DurationSeconds: 60, Prompt: "Check local build output" }, env);
    assert.deepEqual(buildTimer, { decision: "allow" });

    const cronJob = runGuard(
      "schedule",
      { CronExpression: "0 9 * * *", Prompt: "Check external-models usage summary" },
      env
    );
    assert.deepEqual(cronJob, { decision: "allow" });
  });

  it("ignores .idea/.vscode during walks and skips directly-passed HARD_IGNORED_ROOT_DIRS", () => {
    // sampleDir contains 50KB in .idea and 50KB in .vscode; still allowed in paid sync (<40KB)
    const walkOut = runGuard(
      "sync",
      { model: "gpt-6.2-sol", prompt: "review", file_paths: [sampleDir] },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(walkOut.decision, "allow");

    // Passing node_modules directly is skipped instead of counting its 50KB file
    const directIgnored = runGuard(
      "sync",
      { model: "gpt-6.2-sol-free", prompt: "review", file_paths: [path.join(sampleDir, "node_modules")] },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(directIgnored.decision, "allow");
  });

  it("estimates glob matches accurately so large globs cannot bypass the 40KB sync deny", async () => {
    const globDir = path.join(tmpDir, "glob-proj");
    await fsp.mkdir(globDir, { recursive: true });
    await fsp.writeFile(path.join(globDir, "a.ts"), "a".repeat(22_000));
    await fsp.writeFile(path.join(globDir, "b.ts"), "b".repeat(22_000));
    await fsp.writeFile(path.join(globDir, "small.txt"), "hello world");

    const bigGlob = runGuard(
      "sync",
      { model: "gpt-6.2-sol", prompt: "review", file_paths: [path.join(globDir, "*.ts")] },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(bigGlob.decision, "deny");
    assert.match(bigGlob.reason, /start_external_task/);

    const smallGlob = runGuard(
      "sync",
      { model: "gpt-6.2-sol-free", prompt: "review", file_paths: [path.join(globDir, "*.txt")] },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(smallGlob.decision, "allow");
  });

  it("coerces non-positive string max_tokens on low effort to a positive integer", () => {
    const zeroStr = runGuard(
      "async",
      { model: "gpt-6.2-sol", prompt: "hi", reasoning_effort: "low", max_tokens: "0" },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(zeroStr.decision, "allow");
    assert.equal(typeof zeroStr.overwrite?.max_tokens, "number");
    assert.ok(zeroStr.overwrite.max_tokens > 0);

    const negStr = runGuard(
      "async",
      { model: "gpt-low-default", prompt: "hi", max_tokens: "-10" },
      { EXTERNAL_MODELS_CONFIG_PATH: configPath }
    );
    assert.equal(negStr.decision, "allow");
    assert.equal(typeof negStr.overwrite?.max_tokens, "number");
    assert.ok(negStr.overwrite.max_tokens > 0);
  });

  it("accounts for existing session history against 8KB *-free limit, respects reset_session, and skips already-attached files", async () => {
    const sessionsDir = path.join(tmpDir, "sessions");
    await fsp.mkdir(sessionsDir, { recursive: true });
    const bigFile = path.join(sampleDir, "big.ts");
    const normBigFile = path.resolve(bigFile).replace(/\\/g, "/");

    // Existing *-free session already holds ~6KB of history
    await fsp.writeFile(
      path.join(sessionsDir, "free-chat.json"),
      JSON.stringify({
        session_id: "free-chat",
        model: "gpt-6.2-sol-free",
        system: "Short sys",
        messages: [
          { role: "user", content: "U".repeat(3000) },
          { role: "assistant", content: "A".repeat(3000) },
        ],
        attached_files: [],
        cachedTokens: 0,
      })
    );

    const env = { EXTERNAL_MODELS_CONFIG_PATH: configPath, EXTERNAL_MODELS_SESSIONS_DIR: sessionsDir };

    // Follow-up omitting model inherits gpt-6.2-sol-free and 6KB + 2.5KB > 8KB -> denied
    const overLimit = runGuard(
      "sync",
      { session_id: "free-chat", prompt: "P".repeat(2500) },
      env
    );
    assert.equal(overLimit.decision, "deny");
    assert.match(overLimit.reason, /8000 B/);

    // Small follow-up (6KB + 500B < 8KB) -> allowed
    const underLimit = runGuard(
      "sync",
      { session_id: "free-chat", prompt: "Short follow-up" },
      env
    );
    assert.equal(underLimit.decision, "allow");

    // reset_session: true ignores prior 6KB history -> 2.5KB prompt allowed on *-free
    const resetOut = runGuard(
      "sync",
      { session_id: "free-chat", reset_session: true, model: "gpt-6.2-sol-free", prompt: "P".repeat(2500) },
      env
    );
    assert.equal(resetOut.decision, "allow");

    // Already-attached 9KB file in session is skipped so it doesn't falsely trip 8KB *-free guard
    await fsp.writeFile(
      path.join(sessionsDir, "dedup-chat.json"),
      JSON.stringify({
        session_id: "dedup-chat",
        model: "gpt-6.2-sol-free",
        system: null,
        messages: [{ role: "user", content: "Small" }],
        attached_files: [normBigFile],
        cachedTokens: 0,
      })
    );
    const dedupOut = runGuard(
      "sync",
      { session_id: "dedup-chat", prompt: "Follow-up", file_paths: [bigFile] },
      env
    );
    assert.equal(dedupOut.decision, "allow");

    // Narrower sub-range covered by an earlier attached wider range is skipped (matches server dedup)
    await fsp.writeFile(
      path.join(sessionsDir, "subrange-chat.json"),
      JSON.stringify({
        session_id: "subrange-chat",
        model: "gpt-6.2-sol-free",
        system: null,
        messages: [{ role: "user", content: "Small" }],
        attached_files: [`${normBigFile}:1-100`],
        attached_stamps: {},
        cachedTokens: 0,
      })
    );
    const subRangeOut = runGuard(
      "sync",
      { session_id: "subrange-chat", prompt: "Follow-up", file_paths: [`${bigFile}:10-90`] },
      env
    );
    assert.equal(subRangeOut.decision, "allow");

    // Modified file on disk (stamp mismatch) is NOT skipped, so 9KB file properly trips 8KB *-free guard
    await fsp.writeFile(
      path.join(sessionsDir, "stale-stamp-chat.json"),
      JSON.stringify({
        session_id: "stale-stamp-chat",
        model: "gpt-6.2-sol-free",
        system: null,
        messages: [{ role: "user", content: "Small" }],
        attached_files: [normBigFile],
        attached_stamps: { [normBigFile.toLowerCase()]: "1:1" },
        cachedTokens: 0,
      })
    );
    const staleStampOut = runGuard(
      "sync",
      { session_id: "stale-stamp-chat", prompt: "Re-check edited file", file_paths: [bigFile] },
      env
    );
    assert.equal(staleStampOut.decision, "deny");
    assert.match(staleStampOut.reason, /8000 B/);

    // Session pointing to a deleted model alias falls back to config.defaultModel instead of silently bypassing limits
    await fsp.writeFile(
      path.join(sessionsDir, "deleted-model-chat.json"),
      JSON.stringify({
        session_id: "deleted-model-chat",
        model: "no-longer-configured",
        system: null,
        messages: [{ role: "user", content: "Small" }],
        attached_files: [],
        cachedTokens: 0,
      })
    );
    const deletedModelOut = runGuard(
      "sync",
      { session_id: "deleted-model-chat", prompt: "Follow-up", max_tokens: 1000 },
      env
    );
    assert.equal(deletedModelOut.decision, "allow");
    assert.equal(deletedModelOut.overwrite?.max_tokens, 32768);
  });

  it("manage mode guards action:'send' without emitting max_tokens and fails open on other actions", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ext-models-guard-manage-"));
    const cfgPath = path.join(tmpDir, "gateways.json");
    await fsp.writeFile(
      cfgPath,
      JSON.stringify({
        defaultModel: "gpt-6.2-sol",
        defaultMaxTokens: 128000,
        defaultReasoningEffort: "high",
        models: {
          "gpt-6.2-sol": { baseUrl: "https://gateway.hexide.fun/v1", apiKey: "k", model: "gpt-6.2-sol" },
          "gpt-6.2-sol-free": {
            baseUrl: "https://eide.pro/v1",
            apiKey: "k",
            model: "gpt-6.2-sol-free",
            maxRequestBytes: 8000,
          },
        },
      })
    );
    const env = { EXTERNAL_MODELS_CONFIG_PATH: cfgPath };

    // Non-send actions fail open immediately
    assert.deepEqual(runGuard("manage", { action: "list" }, env), { decision: "allow" });
    assert.deepEqual(runGuard("manage", { action: "compact", session_id: "s1" }, env), { decision: "allow" });
    assert.deepEqual(runGuard("unknown-mode", { prompt: "X".repeat(50_000) }, env), { decision: "allow" });

    // action: "send" enforces 8KB *-free deny
    const freeDeny = runGuard(
      "manage",
      { action: "send", session_id: "s1", model: "gpt-6.2-sol-free", prompt: "A".repeat(8500) },
      env
    );
    assert.equal(freeDeny.decision, "deny");
    assert.match(freeDeny.reason, /8000 B/);

    // action: "send" enforces 40KB sync deny
    const bigDeny = runGuard(
      "manage",
      { action: "send", session_id: "s1", model: "gpt-6.2-sol", prompt: "B".repeat(42_000) },
      env
    );
    assert.equal(bigDeny.decision, "deny");

    // action: "send" downgrades xhigh -> high on small prompt and never emits max_tokens
    const effortDown = runGuard(
      "manage",
      { action: "send", session_id: "s1", model: "gpt-6.2-sol", reasoning_effort: "xhigh", prompt: "hi", max_tokens: 100 },
      env
    );
    assert.equal(effortDown.decision, "allow");
    assert.equal(effortDown.overwrite?.reasoning_effort, "high");
    assert.equal(effortDown.overwrite?.max_tokens, undefined);
  });

  it("estimates exact line-range bytes instead of fixed 120B/line heuristic", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ext-models-guard-range-"));
    const cfgPath = path.join(tmpDir, "gateways.json");
    const longLinesFile = path.join(tmpDir, "minified-like.txt");
    // 10 lines * 1200 chars = ~12KB (old heuristic: 10 * 120 * 1.1 = 1320B would miss 8KB limit!)
    await fsp.writeFile(longLinesFile, Array.from({ length: 10 }, () => "x".repeat(1200)).join("\n"));
    await fsp.writeFile(
      cfgPath,
      JSON.stringify({
        defaultModel: "gpt-6.2-sol-free",
        models: {
          "gpt-6.2-sol-free": {
            baseUrl: "https://eide.pro/v1",
            apiKey: "k",
            model: "gpt-6.2-sol-free",
            maxRequestBytes: 8000,
          },
        },
      })
    );
    const out = runGuard(
      "sync",
      { model: "gpt-6.2-sol-free", prompt: "inspect", file_paths: [`${longLinesFile}:1-10`] },
      { EXTERNAL_MODELS_CONFIG_PATH: cfgPath }
    );
    assert.equal(out.decision, "deny");
    assert.match(out.reason, /8000 B/);
  });

  it("poll mode preserves omitted mode (defaulting to server 'all') and auto-enables wait_seconds", () => {
    // Multi-job with omitted wait_seconds and omitted mode -> only sets wait_seconds: 120 (no forced mode: "any")
    const multiOmitted = runGuard("poll", { job_ids: ["j1", "j2"] });
    assert.deepEqual(multiOmitted, { decision: "allow", overwrite: { wait_seconds: 120 } });

    // Coerces string wait_seconds without overriding mode
    const combined = runGuard("poll", { job_id: "j1", job_ids: ["j2"], wait_seconds: "30" });
    assert.deepEqual(combined, { decision: "allow", overwrite: { wait_seconds: 30 } });

    // Duplicate IDs with valid wait_seconds -> allow unchanged
    const dupes = runGuard("poll", { job_id: "j1", job_ids: ["j1"], wait_seconds: 60 });
    assert.deepEqual(dupes, { decision: "allow" });

    // Explicit mode: "any" or "all" is preserved
    const explicitAll = runGuard("poll", { job_ids: ["j1", "j2"], wait_seconds: 60, mode: "all" });
    assert.deepEqual(explicitAll, { decision: "allow" });
    const explicitAny = runGuard("poll", { job_ids: ["j1", "j2"], wait_seconds: 60, mode: "any" });
    assert.deepEqual(explicitAny, { decision: "allow" });

    // wait_seconds: 0 (non-blocking peek) is preserved
    const peekMulti = runGuard("poll", { job_ids: ["j1", "j2"], wait_seconds: 0 });
    assert.deepEqual(peekMulti, { decision: "allow" });
  });

  it("AUTO_SESSION is enabled by default (opt-out =0), derives workspace-scoped IDs, attaches short follow-ups to warm sessions, respects exclusions and preserves long and idle histories", async () => {
    const autoTmp = await fsp.mkdtemp(path.join(os.tmpdir(), "ext-guard-auto-"));
    const autoSessionsDir = path.join(autoTmp, "sessions");
    const repoDir = path.join(autoTmp, "My Cool_Repo");
    const nestedDir = path.join(repoDir, "src", "nested");
    await fsp.mkdir(autoSessionsDir, { recursive: true });
    await fsp.mkdir(path.join(repoDir, ".git"), { recursive: true });
    await fsp.mkdir(nestedDir, { recursive: true });
    const srcFile = path.join(nestedDir, "index.ts");
    await fsp.writeFile(srcFile, "export const v = 1;\n");

    const baseEnv = {
      EXTERNAL_MODELS_CONFIG_PATH: configPath,
      EXTERNAL_MODELS_SESSIONS_DIR: autoSessionsDir,
    };
    const disabledEnv = { ...baseEnv, EXTERNAL_MODELS_AUTO_SESSION: "0" };
    const autoEnv = { ...baseEnv };
    const runAutoGuard = (mode, args, env, context) =>
      runGuard(mode, args, env, { conversation_id: "fixture-chat", ...context });

    try {
      // 1. Enabled by default when EXTERNAL_MODELS_AUTO_SESSION is unset; disabled when "0"
      const defaultOnOut = runAutoGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "A".repeat(2500) },
        baseEnv,
        { cwd: repoDir }
      );
      assert.equal(defaultOnOut.decision, "allow");
      const autoId = defaultOnOut.overwrite?.session_id;
      assert.match(autoId, /^auto-my-cool_repo-gpt-6\.2-sol-[a-f0-9]{20}-chat$/);

      // Different models in the same workspace & conversation derive distinct autoSession IDs (no collision)
      const otherModelOut = runAutoGuard(
        "sync",
        { model: "gpt-low-default", prompt: "A".repeat(2500) },
        baseEnv,
        { cwd: repoDir }
      );
      assert.equal(otherModelOut.decision, "allow");
      assert.match(otherModelOut.overwrite?.session_id, /^auto-my-cool_repo-gpt-low-default-[a-f0-9]{20}-chat$/);
      assert.notEqual(otherModelOut.overwrite?.session_id, autoId);

      const disabledOut = runAutoGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "A".repeat(2500) },
        disabledEnv,
        { cwd: repoDir }
      );
      assert.equal(disabledOut.decision, "allow");
      assert.equal(disabledOut.overwrite?.session_id, undefined);

      // 2. A file by itself cannot establish a conversation identity.
      const fromFile = runGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "Review this", file_paths: [srcFile] },
        autoEnv
      );
      assert.equal(fromFile.decision, "allow");
      assert.equal(fromFile.overwrite?.session_id, undefined);

      // 3. Uses cwd for workspace identity and skips auto-session without a workspace or conversation.
      const fromCwd = runAutoGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "A".repeat(2200) },
        autoEnv,
        { cwd: nestedDir }
      );
      assert.equal(fromCwd.decision, "allow");
      assert.equal(fromCwd.overwrite?.session_id, autoId);

      const fromDefault = runGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "A".repeat(2200) },
        autoEnv
      );
      assert.equal(fromDefault.decision, "allow");
      assert.equal(fromDefault.overwrite?.session_id, undefined);

      // 4. Exclusions: small prompt (<2048 B) with 0 files, *-free, dry_run, reset_session, async wait_seconds: 0
      assert.equal(
        runAutoGuard("sync", { model: "gpt-6.2-sol", prompt: "short" }, autoEnv, { cwd: repoDir }).overwrite?.session_id,
        undefined
      );
      assert.equal(
        runAutoGuard("sync", { model: "gpt-6.2-sol-free", prompt: "A".repeat(2200) }, autoEnv, { cwd: repoDir }).overwrite?.session_id,
        undefined
      );
      assert.equal(
        runAutoGuard("sync", { model: "gpt-6.2-sol", prompt: "A".repeat(2200), dry_run: true }, autoEnv, { cwd: repoDir }).overwrite?.session_id,
        autoId
      );
      assert.equal(
        runAutoGuard("sync", { model: "gpt-6.2-sol", prompt: "A".repeat(2200), reset_session: true }, autoEnv, { cwd: repoDir }).overwrite?.session_id,
        undefined
      );
      assert.equal(
        runAutoGuard(
          "async",
          { model: "gpt-6.2-sol", prompt: "A".repeat(2200), wait_seconds: 0 },
          { ...autoEnv, EXTERNAL_MODELS_AUTO_POOL: "0" },
          { cwd: repoDir }
        ).overwrite?.session_id,
        undefined
      );
      // Async with default/positive wait_seconds IS eligible
      const asyncEligible = runAutoGuard(
        "async",
        { model: "gpt-6.2-sol", prompt: "A".repeat(2200), wait_seconds: 120 },
        autoEnv,
        { cwd: repoDir }
      );
      assert.equal(asyncEligible.overwrite?.session_id, autoId);

      // 5. Existing auto-session: system conflict skips injection; matching/omitted system folds history bytes into totalBytes
      await fsp.writeFile(
        path.join(autoSessionsDir, `${autoId}.json`),
        JSON.stringify({
          session_id: autoId,
          model: "gpt-6.2-sol",
          system: "Fixed auditor system",
          messages: [
            { role: "user", content: "U".repeat(5000) },
            { role: "assistant", content: "A".repeat(5000) },
          ],
          updatedAt: new Date().toISOString(),
        })
      );

      const sysConflict = runAutoGuard(
        "sync",
        { model: "gpt-6.2-sol", system: "Different system", prompt: "P".repeat(2500) },
        autoEnv,
        { cwd: repoDir }
      );
      assert.equal(sysConflict.decision, "allow");
      assert.equal(sysConflict.overwrite?.session_id, undefined);

      // ~10KB auto-session history + 2.5KB prompt: injects session_id without downgrading reasoning_effort
      const folded = runAutoGuard(
        "sync",
        { model: "gpt-6.2-sol", reasoning_effort: "high", prompt: "P".repeat(2500) },
        autoEnv,
        { cwd: repoDir }
      );
      assert.equal(folded.decision, "allow");
      assert.equal(folded.overwrite?.session_id, autoId);
      assert.equal(folded.overwrite?.reasoning_effort, undefined);
      assert.equal(folded.overwrite?.reset_session, undefined);

      // 5b. Short file-less follow-up (<2048 B, 0 files) ALWAYS attaches to an existing warm autoSession
      const shortFollowUp = runAutoGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "Now explain line 42 briefly" },
        autoEnv,
        { cwd: repoDir }
      );
      assert.equal(shortFollowUp.decision, "allow");
      assert.equal(shortFollowUp.overwrite?.session_id, autoId);
      assert.equal(shortFollowUp.overwrite?.reset_session, undefined);

      // 5c. 60KB warm autoSession in sync mode with a 30B prompt is ALLOWED (never denied by 40KB sync cap)
      await fsp.writeFile(
        path.join(autoSessionsDir, `${autoId}.json`),
        JSON.stringify({
          session_id: autoId,
          model: "gpt-6.2-sol",
          system: null,
          messages: [
            { role: "user", content: "U".repeat(30_000) },
            { role: "assistant", content: "A".repeat(30_000) },
          ],
          updatedAt: new Date().toISOString(),
        })
      );
      const warm60kSync = runAutoGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "What does line 42 return here?" },
        autoEnv,
        { cwd: repoDir }
      );
      assert.equal(warm60kSync.decision, "allow", "60KB autoSession must not cause sync 40KB deny on a 30B prompt");
      assert.equal(warm60kSync.overwrite?.session_id, autoId);
      assert.equal(warm60kSync.overwrite?.reset_session, undefined);

      // 5d. Lane isolation: separate conversation_id payloads derive distinct autoSession IDs
      const convA = runAutoGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "A".repeat(2200) },
        autoEnv,
        { cwd: repoDir, conversation_id: "lane-alpha" }
      );
      const convB = runAutoGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "A".repeat(2200) },
        autoEnv,
        { cwd: repoDir, conversation_id: "lane-beta" }
      );
      assert.match(convA.overwrite?.session_id, /^auto-my-cool_repo-gpt-6\.2-sol-[a-f0-9]{20}-chat$/);
      assert.match(convB.overwrite?.session_id, /^auto-my-cool_repo-gpt-6\.2-sol-[a-f0-9]{20}-chat$/);
      assert.notEqual(convA.overwrite?.session_id, convB.overwrite?.session_id);

      // 6. Keep both normal and oversized histories. The server validates the full prompt budget.
      await fsp.writeFile(
        path.join(autoSessionsDir, `${autoId}.json`),
        JSON.stringify({
          session_id: autoId,
          model: "gpt-6.2-sol",
          system: null,
          messages: [
            { role: "user", content: "U".repeat(13_000) },
            { role: "assistant", content: "A".repeat(13_000) },
          ],
          updatedAt: new Date().toISOString(),
        })
      );
      const mediumKeep = runAutoGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "P".repeat(2500) },
        autoEnv,
        { cwd: repoDir }
      );
      assert.equal(mediumKeep.decision, "allow");
      assert.equal(mediumKeep.overwrite?.session_id, autoId);
      assert.equal(mediumKeep.overwrite?.reset_session, undefined);

      await fsp.writeFile(
        path.join(autoSessionsDir, `${autoId}.json`),
        JSON.stringify({
          session_id: autoId,
          model: "gpt-6.2-sol",
          system: null,
          messages: [
            { role: "user", content: "U".repeat(1_050_000) },
            { role: "assistant", content: "A".repeat(1_050_000) },
          ],
          updatedAt: new Date().toISOString(),
        })
      );
      const largeReset = runAutoGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "P".repeat(2500) },
        autoEnv,
        { cwd: repoDir }
      );
      assert.equal(largeReset.decision, "allow");
      assert.equal(largeReset.overwrite?.session_id, autoId);
      assert.equal(largeReset.overwrite?.reset_session, undefined);

      // 7. Local history survives an idle gap even when provider cache may expire.
      await fsp.writeFile(
        path.join(autoSessionsDir, `${autoId}.json`),
        JSON.stringify({
          session_id: autoId,
          model: "gpt-6.2-sol",
          system: null,
          messages: [
            { role: "user", content: "Old msg" },
            { role: "assistant", content: "Old reply" },
          ],
          updatedAt: new Date(Date.now() - 50 * 60 * 1000).toISOString(),
        })
      );
      const staleReset = runAutoGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "P".repeat(2500) },
        autoEnv,
        { cwd: repoDir }
      );
      assert.equal(staleReset.decision, "allow");
      assert.equal(staleReset.overwrite?.session_id, autoId);
      assert.equal(staleReset.overwrite?.reset_session, undefined);
    } finally {
      await fsp.rm(autoTmp, { recursive: true, force: true });
    }
  });

  it("uses attached_meta sha256 for slice-level dedup/shift and preserves existing session lastReasoningEffort without downgrade", async () => {
    const metaTmp = await fsp.mkdtemp(path.join(os.tmpdir(), "ext-guard-meta-"));
    const metaSessions = path.join(metaTmp, "sessions");
    await fsp.mkdir(metaSessions, { recursive: true });
    const env = { EXTERNAL_MODELS_CONFIG_PATH: configPath, EXTERNAL_MODELS_SESSIONS_DIR: metaSessions };

    try {
      const { sha256Text } = await import("../dist/file-diff.mjs");
      const largeSrc = path.join(metaTmp, "large.rs");
      // 200 lines * ~250 chars = ~50KB total (> 40KB sync cap if re-attached!)
      const lines = Array.from({ length: 200 }, (_, i) => `pub fn func_${i + 1}() -> &'static str { "${"x".repeat(210)}" }`);
      await fsp.writeFile(largeSrc, lines.join("\n") + "\n");
      const normPath = path.resolve(largeSrc).replace(/\\/g, "/").toLowerCase();
      const slice1to170Text = lines.slice(0, 170).join("\n");
      const sliceSha = sha256Text(slice1to170Text);

      // Modify line 195 on disk (far away from 1-170), changing file size & mtime
      const editedLines = [...lines];
      editedLines[194] = `pub fn func_195_modified() -> &'static str { "${"y".repeat(260)}" }`;
      await fsp.writeFile(largeSrc, editedLines.join("\n") + "\n");

      await fsp.writeFile(
        path.join(metaSessions, "meta-slice-sess.json"),
        JSON.stringify({
          session_id: "meta-slice-sess",
          model: "gpt-6.2-sol",
          lastReasoningEffort: "high",
          messages: [
            { role: "user", content: "Turn 1" },
            { role: "assistant", content: "Reply 1" },
          ],
          attached_files: [`${normPath}:1-170`],
          attached_stamps: { [normPath]: "1:1" },
          attached_meta: {
            [normPath]: {
              slices: {
                "1-170": {
                  start: 1,
                  end: 170,
                  stamp: "1:1",
                  sha256: sliceSha,
                },
              },
            },
          },
        })
      );

      // 1. Unchanged 42KB slice 1-170 (even though line 195 changed on disk) is skipped via sha256 -> ALLOWED!
      const unchangedSlice = runGuard(
        "sync",
        { session_id: "meta-slice-sess", file_paths: [`${largeSrc}:1-170`], prompt: "Inspect slice again" },
        env
      );
      assert.equal(unchangedSlice.decision, "allow", "Unchanged slice verified by sha256 must not falsely trigger 40KB deny");

      // 2. Pure line shift (+5 lines at top -> slice is now 6-175): estimated as compact shift marker (~200B), not 42KB -> ALLOWED!
      const shiftedLines = ["// 1", "// 2", "// 3", "// 4", "// 5", ...editedLines];
      await fsp.writeFile(largeSrc, shiftedLines.join("\n") + "\n");
      const shiftedSlice = runGuard(
        "sync",
        { session_id: "meta-slice-sess", file_paths: [`${largeSrc}:6-175`], prompt: "Inspect shifted slice" },
        env
      );
      assert.equal(shiftedSlice.decision, "allow", "Pure shifted slice should be estimated as tiny shift marker");

      // 3. Existing session with lastReasoningEffort: "high" does NOT downgrade reasoning_effort to "medium" on 15KB sync prompt,
      //    and enforces high max_tokens floor (32768) when effort is omitted.
      const keepEffort = runGuard(
        "sync",
        { session_id: "meta-slice-sess", prompt: "P".repeat(15_000), max_tokens: 16384 },
        env
      );
      assert.equal(keepEffort.decision, "allow");
      assert.equal(
        keepEffort.overwrite?.reasoning_effort,
        undefined,
        "Must not downgrade reasoning_effort away from session lastReasoningEffort='high'"
      );
      assert.equal(keepEffort.overwrite?.max_tokens, 32768, "max_tokens floor must respect pinned high effort");

      // 4. Explicit reasoning_effort: "high" on existing session with lastReasoningEffort: "high" is also NOT downgraded
      const keepExplicitHigh = runGuard(
        "sync",
        { session_id: "meta-slice-sess", reasoning_effort: "high", prompt: "P".repeat(15_000) },
        env
      );
      assert.equal(keepExplicitHigh.decision, "allow");
      assert.equal(keepExplicitHigh.overwrite?.reasoning_effort, undefined);

      // 5. Payload >= 40KB on existing session STILL denies and redirects to start_external_task
      const hugeDeny = runGuard(
        "sync",
        { session_id: "meta-slice-sess", prompt: "P".repeat(42_000) },
        env
      );
      assert.equal(hugeDeny.decision, "deny");
      assert.match(hugeDeny.reason, /start_external_task/);
    } finally {
      await fsp.rm(metaTmp, { recursive: true, force: true });
    }
  });

  it("reuse guard denies once when a warm sibling lane exists, allows on repeat and respects all exclusions", async () => {
    const reuseTmp = await fsp.mkdtemp(path.join(os.tmpdir(), "ext-guard-reuse-"));
    const reuseSessions = path.join(reuseTmp, "sessions");
    const reuseJobs = path.join(reuseTmp, "jobs");
    await fsp.mkdir(reuseSessions, { recursive: true });
    await fsp.mkdir(reuseJobs, { recursive: true });
    const env = {
      EXTERNAL_MODELS_CONFIG_PATH: configPath,
      EXTERNAL_MODELS_SESSIONS_DIR: reuseSessions,
      EXTERNAL_MODELS_JOBS_DIR: reuseJobs,
    };

    try {
      // Seed warm session "backend-audit-sol" owned by chat-A
      const warmPath = path.join(reuseSessions, "backend-audit-sol.json");
      await fsp.writeFile(
        warmPath,
        JSON.stringify({
          session_id: "backend-audit-sol",
          model: "gpt-6.2-sol",
          lastPromptTokens: 29_000,
          messages: [
            { role: "user", content: "Stage 1 audit" },
            { role: "assistant", content: "Findings" },
          ],
          attached_files: [path.join(sampleDir, "big.ts").replace(/\\/g, "/").toLowerCase()],
          updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        })
      );

      // Register ownership via an allowed call on the existing session in chat-A
      const ownCall = runGuard(
        "async",
        { session_id: "backend-audit-sol", model: "gpt-6.2-sol", prompt: "follow-up" },
        env,
        { conversation_id: "chat-A" }
      );
      assert.equal(ownCall.decision, "allow");

      // (a) New per-stage session in same chat & model -> deny with sibling id, NO overwrite.session_id
      const firstDeny = runGuard(
        "async",
        { session_id: "backend-rereview-sol", model: "gpt-6.2-sol", prompt: "stage 2" },
        env,
        { conversation_id: "chat-A" }
      );
      assert.equal(firstDeny.decision, "deny");
      assert.match(firstDeny.reason, /backend-audit-sol/);
      assert.match(firstDeny.reason, /same chat/);
      assert.equal(firstDeny.overwrite, undefined);

      // (b) Repeat exact same call -> allow
      const repeatAllow = runGuard(
        "async",
        { session_id: "backend-rereview-sol", model: "gpt-6.2-sol", prompt: "stage 2" },
        env,
        { conversation_id: "chat-A" }
      );
      assert.equal(repeatAllow.decision, "allow");

      // (c) wait_seconds: 0 (parallel fan-out) -> allow
      const fanOutAllow = runGuard(
        "async",
        { session_id: "backend-shard2-sol", model: "gpt-6.2-sol", prompt: "shard 2", wait_seconds: 0 },
        env,
        { conversation_id: "chat-A" }
      );
      assert.equal(fanOutAllow.decision, "allow");

      // (d) Different model -> allow
      const diffModelAllow = runGuard(
        "async",
        { session_id: "backend-rereview-low", model: "gpt-low-default", prompt: "stage 2" },
        env,
        { conversation_id: "chat-A" }
      );
      assert.equal(diffModelAllow.decision, "allow");

      // (d2) dry_run, reset_session, *-free, EXTERNAL_MODELS_REUSE_GUARD=0 -> allow
      assert.equal(
        runGuard("async", { session_id: "backend-dry-sol", model: "gpt-6.2-sol", prompt: "x", dry_run: true }, env, { conversation_id: "chat-A" }).decision,
        "allow"
      );
      assert.equal(
        runGuard("async", { session_id: "backend-reset-sol", model: "gpt-6.2-sol", prompt: "x", reset_session: true }, env, { conversation_id: "chat-A" }).decision,
        "allow"
      );
      assert.equal(
        runGuard("sync", { session_id: "backend-free-sol", model: "gpt-6.2-sol-free", prompt: "x" }, env, { conversation_id: "chat-A" }).decision,
        "allow"
      );
      assert.equal(
        runGuard(
          "async",
          { session_id: "backend-disabled-sol", model: "gpt-6.2-sol", prompt: "x" },
          { ...env, EXTERNAL_MODELS_REUSE_GUARD: "0" },
          { conversation_id: "chat-A" }
        ).decision,
        "allow"
      );

      // (d3) Different chat (chat-B) does not match chat-A's owned session -> allow
      const otherChatAllow = runGuard(
        "async",
        { session_id: "backend-rereview-other", model: "gpt-6.2-sol", prompt: "x" },
        env,
        { conversation_id: "chat-B" }
      );
      assert.equal(otherChatAllow.decision, "allow");

      // (f) Sibling is busy (running job in JOBS_DIR) -> allow
      const runningJobPath = path.join(reuseJobs, "11223344.json");
      await fsp.writeFile(
        runningJobPath,
        JSON.stringify({ id: "11223344", status: "running", sessionId: "backend-audit-sol" })
      );
      const busyAllow = runGuard(
        "async",
        { session_id: "backend-busy-sol", model: "gpt-6.2-sol", prompt: "x" },
        env,
        { conversation_id: "chat-A" }
      );
      assert.equal(busyAllow.decision, "allow");
      await fsp.unlink(runningJobPath);

      // (e) Sibling older than 3h -> allow
      const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000);
      await fsp.utimes(warmPath, fourHoursAgo, fourHoursAgo);
      const staleAllow = runGuard(
        "async",
        { session_id: "backend-stale-sol", model: "gpt-6.2-sol", prompt: "x" },
        env,
        { conversation_id: "chat-A" }
      );
      assert.equal(staleAllow.decision, "allow");
    } finally {
      await fsp.rm(reuseTmp, { recursive: true, force: true });
    }
  });

  it("supports EXTERNAL_MODELS_POLL_WAIT_SECONDS and denies inherited default xhigh with attachments in sync mode", async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "mmcp-poll-env-"));
    try {
      const cfgPath = path.join(tmp, "gateways.json");
      const sampleFile = path.join(tmp, "code.js");
      await fsp.writeFile(sampleFile, "export const x = 1;\n", "utf8");
      await fsp.writeFile(
        cfgPath,
        JSON.stringify({
          defaultModel: "gpt-6.2-sol",
          defaultReasoningEffort: "xhigh",
          models: { "gpt-6.2-sol": { model: "gpt-6.2-sol" } },
        })
      );
      const pollCustom = runGuard(
        "poll",
        { job_id: "j1" },
        { ...process.env, EXTERNAL_MODELS_POLL_WAIT_SECONDS: "45" }
      );
      assert.equal(pollCustom.decision, "allow");
      assert.equal(pollCustom.overwrite?.wait_seconds, 45);

      const syncXhighDefault = runGuard(
        "sync",
        { model: "gpt-6.2-sol", prompt: "check", file_paths: [sampleFile] },
        { ...process.env, EXTERNAL_MODELS_CONFIG_PATH: cfgPath, EXTERNAL_MODELS_AUTO_SESSION: "0" }
      );
      assert.equal(syncXhighDefault.decision, "deny");
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it("supports EXTERNAL_MODELS_START_WAIT_SECONDS and assigns free warm pool slots on parallel fan-out", async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "mmcp-pool-"));
    try {
      const stateDir = path.join(tmp, "state");
      const sessDir = path.join(tmp, "sessions");
      const jobsDir = path.join(tmp, "jobs");
      const cfgPath = path.join(tmp, "gateways.json");
      await fsp.mkdir(stateDir, { recursive: true });
      await fsp.mkdir(sessDir, { recursive: true });
      await fsp.mkdir(jobsDir, { recursive: true });
      await fsp.writeFile(
        cfgPath,
        JSON.stringify({
          defaultModel: "gpt-6.2-sol",
          models: { "gpt-6.2-sol": { model: "gpt-6.2-sol" } },
        })
      );
      const env = {
        ...process.env,
        EXTERNAL_MODELS_CONFIG_PATH: cfgPath,
        EXTERNAL_MODELS_STATE_DIR: stateDir,
        EXTERNAL_MODELS_SESSIONS_DIR: sessDir,
        EXTERNAL_MODELS_JOBS_DIR: jobsDir,
        EXTERNAL_MODELS_START_WAIT_SECONDS: "45",
      };

      // 1. Omitted wait_seconds on start_external_task gets EXTERNAL_MODELS_START_WAIT_SECONDS=45
      const startDefault = runGuard(
        "async",
        { model: "gpt-6.2-sol", prompt: "P".repeat(2200) },
        env,
        { conversation_id: "pool-conv" }
      );
      assert.equal(startDefault.decision, "allow");
      assert.equal(startDefault.overwrite?.wait_seconds, 45);

      // 2. Two parallel fan-outs (wait_seconds: 0) claim distinct warm pool slots (-chat and -pool-2)
      const fan1 = runGuard(
        "async",
        { model: "gpt-6.2-sol", prompt: "P".repeat(2200), wait_seconds: 0 },
        env,
        { conversation_id: "pool-fanout" }
      );
      assert.equal(fan1.decision, "allow");
      const slot1 = fan1.overwrite?.session_id;
      assert.match(slot1, /-chat$/);

      const fan2 = runGuard(
        "async",
        { model: "gpt-6.2-sol", prompt: "Q".repeat(2200), wait_seconds: 0 },
        env,
        { conversation_id: "pool-fanout" }
      );
      assert.equal(fan2.decision, "allow");
      assert.equal(fan2.overwrite?.wait_seconds, undefined);
      assert.match(fan2.overwrite?.session_id, /-pool-2$/);
      assert.notEqual(fan2.overwrite?.session_id, slot1);
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
