#!/usr/bin/env node
/**
 * PreToolUse guard for external-models MCP tools (applies to all models).
 * - On synchronous ask_external_model calls:
 *   - Denies oversized payloads (>= 40KB) or xhigh + file attachments, redirecting to
 *     start_external_task + get_external_task(wait_seconds: 120).
 *   - Downgrades "high" / "xhigh" -> "medium" when totalBytes >= 12KB or fileCount >= 2
 *     (and "xhigh" -> "high" on smaller sync prompts; unset -> "medium" when >= 6KB or >= 2 files).
 * - Coerces numeric string max_tokens and enforces max_tokens floor (>= 16384, >= 32768 on xhigh)
 *   AFTER any reasoning_effort downgrade, skipping the floor when effectiveEffort === "low".
 * Always fails open on unexpected errors.
 */

import fs from "node:fs";

const FAIL_OPEN = JSON.stringify({ decision: "allow" });
const DENY_REASON = "Use start_external_task + get_external_task(wait_seconds: 120)";
const mode = process.argv[2] || "sync";

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

function estimateAttachmentBytes(filePaths) {
  if (!Array.isArray(filePaths)) return 0;
  let total = 0;
  for (const spec of filePaths) {
    const raw = String(spec || "");
    const m = /^(.+):(\d+)-(\d+)$/.exec(raw);
    const filePath = m ? m[1] : raw;
    try {
      const stat = fs.statSync(filePath);
      if (m) {
        const lines = Math.max(1, Number(m[3]) - Number(m[2]) + 1);
        total += Math.min(stat.size, lines * 120);
      } else {
        total += stat.size;
      }
    } catch {
      total += 2048;
    }
  }
  return total;
}

function parseNumericToken(val) {
  if (typeof val === "number" && Number.isFinite(val)) {
    return { num: Math.trunc(val), wasString: false };
  }
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val.trim());
    if (Number.isFinite(n)) {
      return { num: Math.trunc(n), wasString: true };
    }
  }
  return null;
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) {
    process.stdout.write(FAIL_OPEN);
    return;
  }
  const payload = JSON.parse(raw);
  const args = payload?.toolCall?.args || payload?.tool_input || {};
  if (!args || typeof args !== "object") {
    process.stdout.write(FAIL_OPEN);
    return;
  }

  const overwrite = {};
  const effort = typeof args.reasoning_effort === "string" ? args.reasoning_effort.trim().toLowerCase() : "";

  if (mode === "sync") {
    const promptBytes = typeof args.prompt === "string" ? Buffer.byteLength(args.prompt, "utf8") : 0;
    const fileCount = Array.isArray(args.file_paths) ? args.file_paths.length : 0;
    const attachBytes = estimateAttachmentBytes(args.file_paths);
    const totalBytes = promptBytes + attachBytes;

    if (totalBytes >= 40_000 || (effort === "xhigh" && fileCount > 0)) {
      process.stdout.write(JSON.stringify({ decision: "deny", reason: DENY_REASON }));
      return;
    }

    if (effort === "xhigh") {
      overwrite.reasoning_effort = totalBytes >= 12_000 || fileCount >= 2 ? "medium" : "high";
    } else if (effort === "high" && (totalBytes >= 12_000 || fileCount >= 2)) {
      overwrite.reasoning_effort = "medium";
    } else if (!effort && (totalBytes >= 6_000 || fileCount >= 2)) {
      overwrite.reasoning_effort = "medium";
    }
  }

  const effectiveEffort = overwrite.reasoning_effort ?? effort;
  const parsedMaxTokens = parseNumericToken(args.max_tokens);
  if (parsedMaxTokens !== null) {
    if (effectiveEffort !== "low") {
      const minTokens = effectiveEffort === "xhigh" ? 32768 : 16384;
      if (parsedMaxTokens.num <= 0 || parsedMaxTokens.num < minTokens) {
        overwrite.max_tokens = minTokens;
      } else if (parsedMaxTokens.wasString) {
        overwrite.max_tokens = parsedMaxTokens.num;
      }
    } else if (parsedMaxTokens.wasString && parsedMaxTokens.num > 0) {
      overwrite.max_tokens = parsedMaxTokens.num;
    }
  }

  if (Object.keys(overwrite).length > 0) {
    process.stdout.write(JSON.stringify({ decision: "allow", overwrite }));
    return;
  }
  process.stdout.write(FAIL_OPEN);
}

main().catch(() => {
  process.stdout.write(FAIL_OPEN);
});
