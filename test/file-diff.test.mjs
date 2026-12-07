import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  MAX_SESSION_SNAPSHOT_BYTES,
  MAX_SNAPSHOT_FILE_BYTES,
  computeUnifiedDiff,
  deleteSessionSnapshots,
  formatDiffBlock,
  normalizeLf,
  readSessionSnapshots,
  sha256Text,
  shouldFallbackToFull,
  snapshotFilePath,
  writeSessionSnapshots,
} from "../dist/file-diff.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SERVER_PATH = path.join(ROOT, "dist", "server.mjs");

function spawnClient(env) {
  const proc = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let nextId = 1;
  const pending = new Map();
  let stderr = "";
  proc.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });
  readline.createInterface({ input: proc.stdout }).on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const resolve = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg.result);
    }
  });
  return {
    proc,
    call(name, args = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timeout waiting for ${name}: ${stderr}`));
        }, 12_000);
        pending.set(id, (res) => {
          clearTimeout(timer);
          resolve(res);
        });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
      });
    },
    close() {
      if (!proc.killed) {
        proc.stdin.end();
        proc.kill();
      }
    },
  };
}

describe("dist/file-diff.mjs unit tests", () => {
  it("normalizes CRLF/CR to LF and computes invariant sha256", () => {
    assert.equal(normalizeLf("a\r\nb\rc\n"), "a\nb\nc\n");
    assert.equal(sha256Text("line1\r\nline2\r\n"), sha256Text("line1\nline2\n"));
  });

  it("computes accurate unified diff with 1-based lineOffset, hunk merging, and bounded Myers fallback", () => {
    const baseLines = Array.from({ length: 80 }, (_, i) => `const line_${i + 1} = ${i + 1};`);
    const edited = [...baseLines];
    edited[9] = "const line_10 = 1000; // changed";
    edited[69] = "const line_70 = 7000; // changed";

    const diff = computeUnifiedDiff(baseLines.join("\n"), edited.join("\n"), { contextLines: 3, lineOffset: 1 });
    assert.equal(diff.identical, false);
    assert.equal(diff.fallback, null);
    assert.equal(diff.hunkCount, 2);
    assert.equal(diff.added, 2);
    assert.equal(diff.removed, 2);
    assert.match(diff.diffText, /@@ -7,7 \+7,7 @@/);
    assert.match(diff.diffText, /-const line_10 = 10;/);
    assert.match(diff.diffText, /\+const line_10 = 1000; \/\/ changed/);
    assert.match(diff.diffText, /@@ -67,7 \+67,7 @@/);

    // Slice with lineOffset: 100 reports real file line numbers
    const sliceOld = Array.from({ length: 30 }, (_, i) => `fn item_${100 + i}() {}`);
    const sliceNew = [...sliceOld];
    sliceNew[10] = "fn item_110_v2() {}";
    const sliceDiff = computeUnifiedDiff(sliceOld.join("\n"), sliceNew.join("\n"), { contextLines: 3, lineOffset: 100 });
    assert.equal(sliceDiff.hunkCount, 1);
    assert.match(sliceDiff.diffText, /@@ -107,7 \+107,7 @@/);
    const block = formatDiffBlock({
      labelPath: "src/app.rs",
      range: { start: 100, end: 129 },
      totalLines: 400,
      diffResult: sliceDiff,
    });
    assert.match(block, /=== FILE: src\/app\.rs \(lines 100-129 of 400, UPDATED since earlier turn, unified diff: \+1\/-1 lines\) ===/);
    assert.match(block, /=== END FILE ===$/);

    // Bounded Myers fallback when >65% of lines change
    const allChanged = baseLines.map((_, i) => `completely_different_${i}`);
    const tooMany = computeUnifiedDiff(baseLines.join("\n"), allChanged.join("\n"));
    assert.equal(tooMany.fallback, "too_many_edits");

    // Empty file fallback
    const emptyRes = computeUnifiedDiff("", "hello\n");
    assert.equal(emptyRes.fallback, "empty_file");
  });

  it("enforces shouldFallbackToFull thresholds (60% ratio, small file, diffChainLen cap, fragmentation)", () => {
    const dummyDiff = { fallback: null, hunkCount: 1, changedRatio: 0.05 };
    assert.equal(shouldFallbackToFull({ hasBaseline: false }).fallback, true);
    assert.equal(
      shouldFallbackToFull({
        hasBaseline: true,
        diffResult: dummyDiff,
        diffBlockBytes: 500,
        fullBlockBytes: 5000,
        currentBytes: 4900,
        oldLines: 100,
        newLines: 100,
        diffChainLen: 4,
        maxDiffChain: 4,
      }).reason,
      "diff_chain_limit"
    );
    assert.equal(
      shouldFallbackToFull({
        hasBaseline: true,
        diffResult: dummyDiff,
        diffBlockBytes: 3100,
        fullBlockBytes: 5000,
        currentBytes: 4900,
        oldLines: 100,
        newLines: 100,
        diffChainLen: 0,
      }).reason,
      "diff_too_large"
    );
    assert.equal(
      shouldFallbackToFull({
        hasBaseline: true,
        diffResult: dummyDiff,
        diffBlockBytes: 275,
        fullBlockBytes: 500,
        currentBytes: 450,
        oldLines: 15,
        newLines: 15,
        diffChainLen: 0,
      }).reason,
      "small_file"
    );
    assert.equal(
      shouldFallbackToFull({
        hasBaseline: true,
        diffResult: { fallback: null, hunkCount: 26, changedRatio: 0.2 },
        diffBlockBytes: 1000,
        fullBlockBytes: 10000,
        currentBytes: 9800,
        oldLines: 300,
        newLines: 300,
        diffChainLen: 0,
      }).reason,
      "too_fragmented"
    );
    assert.equal(
      shouldFallbackToFull({
        hasBaseline: true,
        diffResult: dummyDiff,
        diffBlockBytes: 400,
        fullBlockBytes: 5000,
        currentBytes: 4900,
        oldLines: 100,
        newLines: 100,
        diffChainLen: 1,
      }).fallback,
      false
    );
  });

  it("reads/writes gzipped session snapshots atomically with 512KB per-file and 4MB LRU eviction", async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "ext-snap-unit-"));
    try {
      const tooBig = "x".repeat(MAX_SNAPSHOT_FILE_BYTES + 10);
      const chunk450k = "a".repeat(450 * 1024);
      const snaps = { oversized: tooBig };
      // Add 10 entries of 450 KB = 4.5 MB (> 4 MB cap)
      for (let i = 0; i < 10; i += 1) {
        snaps[`k${i}`] = `${i}:` + chunk450k.slice(2);
      }
      const kept = await writeSessionSnapshots(tmp, "snap-lru", snaps);
      assert.equal(kept.has("oversized"), false, "Files > 512KB must not be stored in snapshot sidecar");
      assert.equal(kept.has("k0"), false, "Oldest snapshot key must be LRU-evicted past 4MB");
      assert.equal(kept.has("k9"), true, "Newest snapshot key must be preserved");
      assert.ok(kept.size * 450 * 1024 <= MAX_SESSION_SNAPSHOT_BYTES);

      const loaded = await readSessionSnapshots(tmp, "snap-lru");
      assert.equal(Object.keys(loaded).length, kept.size);
      assert.equal(loaded.k9, snaps.k9);

      // Pruning with empty activeKeys deletes the .snap.json.gz file
      await writeSessionSnapshots(tmp, "snap-lru", loaded, new Set());
      assert.equal(fs.existsSync(snapshotFilePath(tmp, "snap-lru")), false);

      // Explicit delete ignores ENOENT
      await deleteSessionSnapshots(tmp, "snap-lru");
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("external-models slice-dedup, unified diff, compactSession & cache retention integration", () => {
  it("supports slice-level dedup, shift detection, unified diff + chain cap + >60% fallback, compactSession Cases A/B/C, cleanup, and cache retention features", async (t) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "ext-diff-int-"));
    const sessionsDir = path.join(root, "sessions");
    const repoDir = path.join(root, "repo");
    await fsp.mkdir(repoDir, { recursive: true });

    const hits = [];
    const mock = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      hits.push({ url: req.url, headers: req.headers, body });

      if (body.model === "fail-500") {
        res.statusCode = 500;
        res.end("boom");
        return;
      }

      if (body.model === "reject-retention" && body.prompt_cache_retention) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { message: "Unsupported parameter: prompt_cache_retention" } }));
        return;
      }

      const isResponses = req.url.endsWith("/responses");
      const lastMsg = isResponses ? body.input.at(-1)?.content || "" : body.messages.at(-1)?.content || "";
      const isMiss = lastMsg.includes("__CACHE_MISS__");
      const isWarmKa = body.stream === false;

      if (isResponses) {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            model: body.model,
            status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "resp ok" }] }],
            usage: {
              input_tokens: isWarmKa ? 70_000 : 2000,
              output_tokens: 10,
              input_tokens_details: { cached_tokens: isMiss ? 0 : isWarmKa ? 68_000 : 1800 },
            },
          })
        );
        return;
      }

      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { content: "chat ok" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 2000,
            completion_tokens: 10,
            prompt_tokens_details: { cached_tokens: isMiss ? 0 : 1800 },
          },
        })
      );
    });
    await new Promise((r) => mock.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${mock.address().port}/v1`;
    const cfgPath = path.join(root, "gateways.json");

    await fsp.writeFile(
      cfgPath,
      JSON.stringify({
        defaultModel: "main-chat",
        defaultMaxTokens: 16384,
        defaultReasoningEffort: "medium",
        models: {
          "main-chat": { baseUrl, apiKey: "k-main", model: "main-chat", contextWindow: 200_000, promptCacheKey: true },
          "fail-500": { baseUrl, apiKey: "k-fail", model: "fail-500", contextWindow: 200_000 },
          "xingchi-resp": {
            baseUrl,
            apiKey: "k-xc",
            model: "xingchi-resp",
            apiType: "responses",
            contextWindow: 1_050_000,
            maxPromptTokens: 262_144,
            defaultReasoningEffort: "medium",
            promptCacheKey: true,
            promptCacheRetention: "24h",
            stickySessionHeader: "session_id",
            keepWarm: true,
            keepaliveMaxInputTokens: 262_144,
            keepaliveIntervalMs: 120,
          },
          "reject-retention": {
            baseUrl,
            apiKey: "k-rr",
            model: "reject-retention",
            apiType: "responses",
            contextWindow: 200_000,
            promptCacheKey: true,
            promptCacheRetention: "24h",
          },
        },
      })
    );

    const client = spawnClient({
      EXTERNAL_MODELS_CONFIG_PATH: cfgPath,
      EXTERNAL_MODELS_USAGE_FILE: path.join(root, "usage.jsonl"),
      EXTERNAL_MODELS_JOBS_DIR: path.join(root, "jobs"),
      EXTERNAL_MODELS_OUTPUTS_DIR: path.join(root, "outputs"),
      EXTERNAL_MODELS_SESSIONS_DIR: sessionsDir,
      EXTERNAL_MODELS_KEEPALIVE_INTERVAL_MS: "120",
      EXTERNAL_MODELS_KEEPALIVE_MAX_PINGS: "1",
    });

    t.after(async () => {
      client.close();
      mock.closeAllConnections();
      await new Promise((r) => mock.close(r));
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 4 });
    });

    const makeLines = (n, prefix = "const item") =>
      Array.from({ length: n }, (_, i) => `${prefix}_${i + 1} = ${i + 1}; // payload padding for diff savings`);

    // -----------------------------------------------------------------------
    // 1. Slice-level dedup + invariant (meta.full.stamp NOT overwritten by slice check)
    // -----------------------------------------------------------------------
    const bigFile = path.join(repoDir, "big.ts");
    const lines200 = makeLines(200);
    await fsp.writeFile(bigFile, lines200.join("\n") + "\n");

    const s1t1 = await client.call("ask_external_model", {
      session_id: "slice-dedup",
      file_paths: [bigFile],
      prompt: "Turn 1 attach full big.ts",
    });
    assert.ok(!s1t1.isError, s1t1.content[0].text);
    assert.equal(fs.existsSync(snapshotFilePath(sessionsDir, "slice-dedup")), true, ".snap.json.gz should be created");

    // Edit lines 180-185 on disk (far away from 10-40)
    const editedFar = [...lines200];
    editedFar[179] = "const item_180 = 999999; // edited far away";
    await fsp.writeFile(bigFile, editedFar.join("\n") + "\n");

    const beforeSliceCheck = hits.length;
    const s1t2 = await client.call("ask_external_model", {
      session_id: "slice-dedup",
      file_paths: [`${bigFile}:10-40`],
      prompt: "Turn 2 inspect unchanged slice 10-40",
    });
    assert.ok(!s1t2.isError);
    assert.doesNotMatch(
      hits[beforeSliceCheck].body.messages.at(-1).content,
      /=== FILE:/,
      "Unchanged slice 10-40 must be deduplicated even though line 180 changed on disk"
    );

    // Turn 3 asks full file -> MUST detect line 180 change and send compact unified diff!
    const beforeFullDiff = hits.length;
    const s1t3 = await client.call("ask_external_model", {
      session_id: "slice-dedup",
      file_paths: [bigFile],
      prompt: "Turn 3 inspect full file after far edit",
    });
    assert.ok(!s1t3.isError);
    const t3User = hits[beforeFullDiff].body.messages.at(-1).content;
    assert.match(t3User, /UPDATED since earlier turn, unified diff: \+1\/-1 lines/);
    assert.match(t3User, /\+const item_180 = 999999; \/\/ edited far away/);
    assert.doesNotMatch(t3User, /const item_10 = 10;/, "Unified diff must not resend untouched lines");

    // CRLF-only change -> skipped as content unchanged
    await fsp.writeFile(bigFile, editedFar.join("\r\n") + "\r\n");
    const beforeCrlf = hits.length;
    const s1t4 = await client.call("ask_external_model", {
      session_id: "slice-dedup",
      file_paths: [bigFile],
      prompt: "Turn 4 CRLF-only change",
    });
    assert.ok(!s1t4.isError);
    assert.doesNotMatch(hits[beforeCrlf].body.messages.at(-1).content, /=== FILE:/, "CRLF-only change must not re-send file");

    // -----------------------------------------------------------------------
    // 2. Pure line shift detection
    // -----------------------------------------------------------------------
    const shiftFile = path.join(repoDir, "shifted.ts");
    const shiftBase = makeLines(100, "let val");
    await fsp.writeFile(shiftFile, shiftBase.join("\n") + "\n");

    await client.call("ask_external_model", {
      session_id: "shift-sess",
      file_paths: [`${shiftFile}:20-50`],
      prompt: "Turn 1 attach 20-50",
    });

    // Prepend 5 lines at the top of the file -> old 20-50 is now at 25-55
    const shiftedContent = ["// top 1", "// top 2", "// top 3", "// top 4", "// top 5", ...shiftBase];
    await fsp.writeFile(shiftFile, shiftedContent.join("\n") + "\n");

    const beforeShift = hits.length;
    const shiftRes = await client.call("ask_external_model", {
      session_id: "shift-sess",
      file_paths: [`${shiftFile}:25-55`],
      prompt: "Turn 2 inspect shifted 25-55",
    });
    assert.ok(!shiftRes.isError);
    const shiftMsg = hits[beforeShift].body.messages.at(-1).content;
    assert.match(shiftMsg, /lines 25-55 of 106, SHIFTED \+5 lines from earlier 20-50; content unchanged/);
    assert.doesNotMatch(shiftMsg, /let val_20 = 20;/, "Shift marker must not resend unchanged lines");

    // -----------------------------------------------------------------------
    // 3. Diff chain cap (4 -> forced full resync), >60% fallback, dry_run & failed call isolation
    // -----------------------------------------------------------------------
    const chainFile = path.join(repoDir, "chain.ts");
    let chainLines = makeLines(120, "export const c");
    await fsp.writeFile(chainFile, chainLines.join("\n") + "\n");

    await client.call("ask_external_model", {
      session_id: "chain-sess",
      file_paths: [chainFile],
      prompt: "Turn 1 base",
    });

    // 4 consecutive small edits -> all 4 should use unified diff (diffChainLen 1, 2, 3, 4)
    for (let step = 1; step <= 4; step += 1) {
      chainLines[step * 10] = `export const c_${step * 10 + 1} = ${step * 1000}; // edit ${step}`;
      await fsp.writeFile(chainFile, chainLines.join("\n") + "\n");
      if (step === 1) {
        // Verify dry_run reports mode="diff", savedBytes>0, diffHunks=1 without mutating session
        const dry = await client.call("ask_external_model", {
          session_id: "chain-sess",
          file_paths: [chainFile],
          prompt: "dry check",
          dry_run: true,
        });
        const rep = JSON.parse(dry.content[0].text);
        assert.equal(rep.attached_files[0].mode, "diff");
        assert.equal(rep.attached_files[0].diffHunks, 1);
        assert.ok(rep.attached_files[0].savedBytes > 1000);

        // Failed call (500) must NOT mutate attached_meta or snapshot baseline
        const failed = await client.call("ask_external_model", {
          session_id: "chain-sess",
          model: "fail-500",
          file_paths: [chainFile],
          prompt: "fail check",
        });
        assert.equal(failed.isError, true);
      }

      const b = hits.length;
      const r = await client.call("ask_external_model", {
        session_id: "chain-sess",
        model: "main-chat",
        file_paths: [chainFile],
        prompt: `Edit step ${step}`,
      });
      assert.ok(!r.isError);
      assert.match(
        hits[b].body.messages.at(-1).content,
        /unified diff:/,
        `Step ${step} (diffChainLen <= 4) should send unified diff`
      );
    }

    // 5th edit hits diffChainLen === 4 -> forced full resync (resets diffChainLen to 0)
    chainLines[60] = "export const c_61 = 5000; // edit 5 forces full";
    await fsp.writeFile(chainFile, chainLines.join("\n") + "\n");
    const beforeCap = hits.length;
    await client.call("ask_external_model", {
      session_id: "chain-sess",
      file_paths: [chainFile],
      prompt: "Edit step 5 forces full",
    });
    const capMsg = hits[beforeCap].body.messages.at(-1).content;
    assert.match(capMsg, /UPDATED since earlier turn\)/);
    assert.doesNotMatch(capMsg, /unified diff:/, "5th edit must force full resync after diffChainLen === 4");

    // Massive >65% rewrite -> automatic fallback to full
    const rewritten = Array.from({ length: 120 }, (_, i) => `rewritten_completely_${i} = "${"z".repeat(30)}";`);
    await fsp.writeFile(chainFile, rewritten.join("\n") + "\n");
    const beforeRewrite = hits.length;
    await client.call("ask_external_model", {
      session_id: "chain-sess",
      file_paths: [chainFile],
      prompt: "Massive rewrite",
    });
    assert.doesNotMatch(
      hits[beforeRewrite].body.messages.at(-1).content,
      /unified diff:/,
      "Massive rewrite >60% must fall back to full file"
    );

    // -----------------------------------------------------------------------
    // 4. compactSession Edge Cases (Case A lost base, Case B anchor rollback, Case C shift)
    // -----------------------------------------------------------------------
    // Case B: Turn 1 (anchor) attaches file, Turn 2 sends diff, Turn 3 & 4 plain text.
    // compact(keep_turns: 1) drops Turn 2 (older) -> rolls back to Turn 1 anchor snapshot!
    const caseBFile = path.join(repoDir, "caseB.ts");
    const bLines1 = makeLines(100, "const b");
    await fsp.writeFile(caseBFile, bLines1.join("\n") + "\n");
    await client.call("ask_external_model", {
      session_id: "compact-case-b",
      file_paths: [caseBFile],
      prompt: "Turn 1 anchor base",
    });
    const bLines2 = [...bLines1];
    bLines2[10] = "const b_11 = 22222; // turn 2 edit";
    await fsp.writeFile(caseBFile, bLines2.join("\n") + "\n");
    await client.call("ask_external_model", {
      session_id: "compact-case-b",
      file_paths: [caseBFile],
      prompt: "Turn 2 diff",
    });
    await client.call("ask_external_model", { session_id: "compact-case-b", prompt: "Turn 3 plain" });
    await client.call("ask_external_model", { session_id: "compact-case-b", prompt: "Turn 4 plain" });

    const compB = await client.call("manage_external_session", {
      action: "compact",
      session_id: "compact-case-b",
      keep_turns: 1,
      local_only: true,
    });
    assert.equal(compB.structuredContent.compacted, true);
    const diskB = JSON.parse(await fsp.readFile(path.join(sessionsDir, "compact-case-b.json"), "utf8"));
    const bKey = path.resolve(caseBFile).replace(/\\/g, "/").toLowerCase();
    assert.equal(diskB.attached_meta[bKey].full.diffChainLen, 0, "Case B must roll back diffChainLen to 0");
    assert.equal(diskB.attached_meta[bKey].full.stamp, null, "Case B must invalidate stamp to force re-check vs Turn 1");
    assert.equal(diskB.attached_meta[bKey].full.baseMsgIdx, 0);

    // Next turn re-attaches caseBFile (still at bLines2 on disk) -> MUST diff from Turn 1 (re-sending b_11 = 22222)!
    const beforeBAfter = hits.length;
    await client.call("ask_external_model", {
      session_id: "compact-case-b",
      file_paths: [caseBFile],
      prompt: "Turn 5 after compact",
    });
    const bAfterMsg = hits[beforeBAfter].body.messages.at(-1).content;
    assert.match(bAfterMsg, /unified diff:/);
    assert.match(bAfterMsg, /\+const b_11 = 22222; \/\/ turn 2 edit/);

    // Case A: Turn 1 plain (no file -> no anchor), Turn 2 attaches file (older), Turn 3 plain (older), Turn 4 sends diff (recent).
    // compact(keep_turns: 1) drops Turn 2 base -> MUST drop entry even though Turn 4 diff is in recent!
    const caseAFile = path.join(repoDir, "caseA.ts");
    const aLines1 = makeLines(100, "const a");
    await fsp.writeFile(caseAFile, aLines1.join("\n") + "\n");
    await client.call("ask_external_model", { session_id: "compact-case-a", prompt: "Turn 1 plain intro" });
    await client.call("ask_external_model", {
      session_id: "compact-case-a",
      file_paths: [caseAFile],
      prompt: "Turn 2 base file",
    });
    await client.call("ask_external_model", { session_id: "compact-case-a", prompt: "Turn 3 plain" });
    const aLines2 = [...aLines1];
    aLines2[20] = "const a_21 = 7777; // turn 4 diff";
    await fsp.writeFile(caseAFile, aLines2.join("\n") + "\n");
    await client.call("ask_external_model", {
      session_id: "compact-case-a",
      file_paths: [caseAFile],
      prompt: "Turn 4 diff in recent",
    });

    const compA = await client.call("manage_external_session", {
      action: "compact",
      session_id: "compact-case-a",
      keep_turns: 1,
      local_only: true,
    });
    assert.equal(compA.structuredContent.compacted, true);
    const diskA = JSON.parse(await fsp.readFile(path.join(sessionsDir, "compact-case-a.json"), "utf8"));
    assert.equal(Object.keys(diskA.attached_meta).length, 0, "Case A must drop file when base was compacted away");
    assert.equal(diskA.attached_files.length, 0);
    assert.equal(fs.existsSync(snapshotFilePath(sessionsDir, "compact-case-a")), false, "Empty snapshot sidecar must be deleted");

    // Next turn re-attaching caseAFile sends FULL file
    const beforeAAfter = hits.length;
    await client.call("ask_external_model", {
      session_id: "compact-case-a",
      file_paths: [caseAFile],
      prompt: "Turn 5 reload full",
    });
    const aAfterMsg = hits[beforeAAfter].body.messages.at(-1).content;
    assert.match(aAfterMsg, /=== FILE:/);
    assert.doesNotMatch(aAfterMsg, /unified diff:/);
    assert.match(aAfterMsg, /const a_1 = 1;/);

    // Case C: Turn 1, 2, 3 plain (older), Turn 4 attaches file in recent (msg 6).
    // compact(keep_turns: 1) compacts [0..5] (6 msgs) -> [0..1] (2 msgs), delta = -4 -> baseMsgIdx shifts 6 -> 2!
    const caseCFile = path.join(repoDir, "caseC.ts");
    await fsp.writeFile(caseCFile, makeLines(80, "const cc").join("\n") + "\n");
    await client.call("ask_external_model", { session_id: "compact-case-c", prompt: "Turn 1 plain" });
    await client.call("ask_external_model", { session_id: "compact-case-c", prompt: "Turn 2 plain" });
    await client.call("ask_external_model", { session_id: "compact-case-c", prompt: "Turn 3 plain" });
    await client.call("ask_external_model", {
      session_id: "compact-case-c",
      file_paths: [caseCFile],
      prompt: "Turn 4 attach recent file",
    });
    const compC = await client.call("manage_external_session", {
      action: "compact",
      session_id: "compact-case-c",
      keep_turns: 1,
      local_only: true,
    });
    assert.equal(compC.structuredContent.compacted, true);
    const diskC = JSON.parse(await fsp.readFile(path.join(sessionsDir, "compact-case-c.json"), "utf8"));
    const cKey = path.resolve(caseCFile).replace(/\\/g, "/").toLowerCase();
    assert.equal(diskC.attached_meta[cKey].full.baseMsgIdx, 2, "Case C must shift recent baseMsgIdx by delta (-4)");
    assert.equal(diskC.attached_meta[cKey].full.lastMsgIdx, 2);

    // -----------------------------------------------------------------------
    // 5. Binary conversion & snapshot cleanup on clear / reset_session / delete / prune
    // -----------------------------------------------------------------------
    const binFile = path.join(repoDir, "turns-binary.txt");
    await fsp.writeFile(binFile, "plain text line 1\nplain text line 2\n");
    await client.call("ask_external_model", {
      session_id: "cleanup-sess",
      file_paths: [binFile],
      prompt: "Turn 1 text",
    });
    assert.equal(fs.existsSync(snapshotFilePath(sessionsDir, "cleanup-sess")), true);

    // Overwrite with binary NUL bytes -> removed from attached_meta & snapshot deleted
    await fsp.writeFile(binFile, Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00, 0xff]));
    await client.call("ask_external_model", {
      session_id: "cleanup-sess",
      file_paths: [binFile],
      prompt: "Turn 2 binary",
    });
    const diskBin = JSON.parse(await fsp.readFile(path.join(sessionsDir, "cleanup-sess.json"), "utf8"));
    assert.equal(Object.keys(diskBin.attached_meta).length, 0, "Binary file must be removed from attached_meta");
    assert.equal(fs.existsSync(snapshotFilePath(sessionsDir, "cleanup-sess")), false);

    // Re-attach text file then verify clear removes .snap.json.gz
    await fsp.writeFile(binFile, "text again\nline 2\n");
    await client.call("ask_external_model", {
      session_id: "cleanup-sess",
      file_paths: [binFile],
      prompt: "Turn 3 text again",
    });
    assert.equal(fs.existsSync(snapshotFilePath(sessionsDir, "cleanup-sess")), true);
    await client.call("manage_external_session", { action: "clear", session_id: "cleanup-sess" });
    assert.equal(fs.existsSync(snapshotFilePath(sessionsDir, "cleanup-sess")), false, "clear must delete .snap.json.gz");

    // Re-attach then verify reset_session: true removes old .snap.json.gz
    await client.call("ask_external_model", {
      session_id: "cleanup-sess",
      file_paths: [binFile],
      prompt: "Turn 4 text again",
    });
    assert.equal(fs.existsSync(snapshotFilePath(sessionsDir, "cleanup-sess")), true);
    await client.call("ask_external_model", {
      session_id: "cleanup-sess",
      reset_session: true,
      prompt: "Reset without files",
    });
    assert.equal(fs.existsSync(snapshotFilePath(sessionsDir, "cleanup-sess")), false, "reset_session must delete .snap.json.gz");

    // Re-attach then verify delete removes .snap.json.gz
    await client.call("ask_external_model", {
      session_id: "cleanup-sess",
      file_paths: [binFile],
      prompt: "Turn 5 text again",
    });
    assert.equal(fs.existsSync(snapshotFilePath(sessionsDir, "cleanup-sess")), true);
    await client.call("manage_external_session", { action: "delete", session_id: "cleanup-sess" });
    assert.equal(fs.existsSync(snapshotFilePath(sessionsDir, "cleanup-sess")), false, "delete must delete .snap.json.gz");

    // Verify pruneExpiredSessions removes .snap.json.gz
    await client.call("ask_external_model", {
      session_id: "prune-snap-sess",
      file_paths: [binFile],
      prompt: "Turn 1 for prune",
    });
    assert.equal(fs.existsSync(snapshotFilePath(sessionsDir, "prune-snap-sess")), true);
    const pruneJsonPath = path.join(sessionsDir, "prune-snap-sess.json");
    const pruneDisk = JSON.parse(await fsp.readFile(pruneJsonPath, "utf8"));
    const oldIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    pruneDisk.updatedAt = oldIso;
    pruneDisk.createdAt = oldIso;
    await fsp.writeFile(pruneJsonPath, JSON.stringify(pruneDisk, null, 2));
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
    await fsp.utimes(pruneJsonPath, oldTime, oldTime);
    const pruneRes = await client.call("manage_external_session", { action: "prune", max_age_hours: 1 });
    assert.ok(pruneRes.structuredContent.prunedIds.includes("prune-snap-sess"));
    assert.equal(fs.existsSync(snapshotFilePath(sessionsDir, "prune-snap-sess")), false, "prune must delete .snap.json.gz");

    // -----------------------------------------------------------------------
    // 6. Cache retention: promptCacheRetention (+ 400 strip-retry), stickySessionHeader,
    //    keepaliveMaxInputTokens > 64K, lastReasoningEffort pinning, cache-miss footer,
    //    pinned_files cold-first ordering, attachment_mode: "freeze"
    // -----------------------------------------------------------------------
    const zSpec = path.join(repoDir, "z_spec.md");
    const aHot = path.join(repoDir, "a_hot.ts");
    await fsp.writeFile(zSpec, "# Immutable Specification\n".repeat(10));
    await fsp.writeFile(aHot, "export const hot = 1;\n");

    const beforePinned = hits.length;
    await client.call("ask_external_model", {
      session_id: "pinned-sess",
      pinned_files: [zSpec],
      file_paths: [aHot],
      prompt: "Check pinned ordering",
    });
    const pinnedMsg = hits[beforePinned].body.messages.at(-1).content;
    assert.ok(
      pinnedMsg.indexOf("z_spec.md") < pinnedMsg.indexOf("a_hot.ts"),
      "pinned_files (z_spec.md) must appear BEFORE file_paths (a_hot.ts)"
    );

    // attachment_mode: "freeze" skips modified file on disk
    await fsp.writeFile(aHot, "export const hot = 999;\n");
    const beforeFreeze = hits.length;
    await client.call("ask_external_model", {
      session_id: "pinned-sess",
      file_paths: [aHot],
      attachment_mode: "freeze",
      prompt: "Frozen follow-up",
    });
    assert.doesNotMatch(hits[beforeFreeze].body.messages.at(-1).content, /=== FILE:/, "freeze mode must skip disk refresh");

    // Xingchi Responses route: prompt_cache_retention="24h", stickySessionHeader="session_id",
    // lastReasoningEffort pinning ("high" kept on Turn 2 despite default "medium"),
    // cache-miss diagnostic footer on Turn 2 when cachedTokens=0,
    // and keepalive arms even for >64K estimated prompt tokens (keepaliveMaxInputTokens=262144)!
    const big70kPrompt = "Large codebase context block for seventy thousand token keepalive check. ".repeat(3200); // ~233 KB -> ~70.8K est tokens (> 64K!)
    const beforeXc = hits.length;
    const xcT1 = await client.call("ask_external_model", {
      session_id: "xc-session-1",
      model: "xingchi-resp",
      reasoning_effort: "high",
      prompt: big70kPrompt,
    });
    assert.ok(!xcT1.isError, xcT1.content[0].text);
    const xcHit1 = hits[beforeXc];
    assert.equal(xcHit1.body.prompt_cache_retention, "24h");
    assert.equal(xcHit1.body.prompt_cache_key, "xc-session-1");
    assert.equal(xcHit1.headers["session_id"], "xc-session-1", "stickySessionHeader must be sent on main request");
    assert.equal(xcHit1.body.reasoning?.effort, "high");

    // Wait for background keepalive ping on >64K token session
    const deadline = Date.now() + 2500;
    let kaHit = null;
    while (Date.now() < deadline) {
      kaHit = hits.slice(beforeXc).find((h) => h.body.model === "xingchi-resp" && h.body.stream === false);
      if (kaHit) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(kaHit, "Keepalive must arm for >64K token session when keepaliveMaxInputTokens=262144");
    assert.equal(kaHit.headers["session_id"], "xc-session-1", "stickySessionHeader must be sent on keepalive ping");
    assert.equal(kaHit.body.prompt_cache_retention, "24h");

    // Turn 2 omits reasoning_effort -> MUST keep pinned "high" (not revert to default "medium"),
    // and trigger [cache-miss: ...] diagnostic when mock returns cached_tokens=0!
    const beforeXc2 = hits.length;
    const xcT2 = await client.call("ask_external_model", {
      session_id: "xc-session-1",
      prompt: "__CACHE_MISS__ follow-up",
    });
    assert.ok(!xcT2.isError);
    assert.equal(hits[beforeXc2].body.reasoning?.effort, "high", "Turn 2 omitting effort must inherit lastReasoningEffort='high'");
    assert.match(xcT2.content[0].text, /\[cache-miss:/, "Turn 2 with <20% cachedTokens must emit cache-miss diagnostic footer");

    // prompt_cache_retention 400 strip-and-retry + memoization
    const beforeRR = hits.length;
    const rr1 = await client.call("ask_external_model", {
      session_id: "rr-sess",
      model: "reject-retention",
      prompt: "First call triggers 400 strip",
    });
    assert.ok(!rr1.isError, rr1.content[0].text);
    assert.equal(hits.slice(beforeRR).length, 2);
    assert.equal(hits[beforeRR].body.prompt_cache_retention, "24h");
    assert.equal(hits[beforeRR + 1].body.prompt_cache_retention, undefined);

    // Second call is memoized (1 hit, no prompt_cache_retention)
    const beforeRR2 = hits.length;
    const rr2 = await client.call("ask_external_model", {
      session_id: "rr-sess",
      model: "reject-retention",
      prompt: "Second call memoized",
    });
    assert.ok(!rr2.isError);
    assert.equal(hits.slice(beforeRR2).length, 1);
    assert.equal(hits[beforeRR2].body.prompt_cache_retention, undefined);

    // get_history omits internal attached_meta
    const hist = await client.call("manage_external_session", { action: "get_history", session_id: "slice-dedup" });
    assert.equal(hist.structuredContent.session.attached_meta, undefined, "get_history should omit internal attached_meta");
  });
});
