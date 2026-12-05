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
    assert.deepEqual(explicitCustom, { decision: "allow", overwrite: { mode: "any" } });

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

  it("poll mode auto-sets mode: 'any' for multi-job blocking waits and preserves explicit mode / non-blocking peeks", () => {
    // Multi-job with omitted wait_seconds and omitted mode -> merges both into one overwrite
    const multiOmitted = runGuard("poll", { job_ids: ["j1", "j2"] });
    assert.deepEqual(multiOmitted, { decision: "allow", overwrite: { wait_seconds: 120, mode: "any" } });

    // Combined job_id + job_ids counted as unique IDs
    const combined = runGuard("poll", { job_id: "j1", job_ids: ["j2"], wait_seconds: "30" });
    assert.deepEqual(combined, { decision: "allow", overwrite: { wait_seconds: 30, mode: "any" } });

    // Duplicate IDs collapse to 1 unique ID -> no mode: "any"
    const dupes = runGuard("poll", { job_id: "j1", job_ids: ["j1"], wait_seconds: 60 });
    assert.deepEqual(dupes, { decision: "allow" });

    // Explicit mode: "all" is preserved
    const explicitAll = runGuard("poll", { job_ids: ["j1", "j2"], wait_seconds: 60, mode: "all" });
    assert.deepEqual(explicitAll, { decision: "allow" });

    // wait_seconds: 0 (non-blocking peek) does not inject mode: "any"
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
      assert.match(autoId, /^auto-my-cool_repo-[a-f0-9]{20}-chat$/);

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
        runAutoGuard("async", { model: "gpt-6.2-sol", prompt: "A".repeat(2200), wait_seconds: 0 }, autoEnv, { cwd: repoDir }).overwrite?.session_id,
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
      assert.match(convA.overwrite?.session_id, /^auto-my-cool_repo-[a-f0-9]{20}-chat$/);
      assert.match(convB.overwrite?.session_id, /^auto-my-cool_repo-[a-f0-9]{20}-chat$/);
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
});
