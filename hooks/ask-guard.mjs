#!/usr/bin/env node
/**
 * PreToolUse guard for external-models MCP tools (applies to all models).
 * - Immediately allows dry_run: true calls untouched so pre-flight estimates always run.
 * - Enforces gateway maxRequestBytes (e.g. 8 KB on eide.pro *-free) in BOTH sync and async modes.
 * - On synchronous ask_external_model calls:
 *   - Denies oversized payloads (>= 40KB) or xhigh + file attachments, redirecting to
 *     adaptive start_external_task (wait_seconds: 95).
 *   - Downgrades "high" / "xhigh" -> "medium" when totalBytes >= 12KB or fileCount >= 2
 *     (and "xhigh" -> "high" on smaller sync prompts; unset -> "medium" when >= 6KB or >= 2 files).
 * - Coerces numeric string max_tokens and enforces max_tokens floor (>= 16384, >= 32768 on xhigh)
 *   AFTER any reasoning_effort downgrade, skipping the floor when effectiveEffort === "low".
 * Always fails open on unexpected errors.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH =
  (process.env.EXTERNAL_MODELS_CONFIG_PATH || "").trim() ||
  path.resolve(__dirname, "..", "dist", "gateways.json");
const FAIL_OPEN = JSON.stringify({ decision: "allow" });
const DENY_REASON =
  "Use start_external_task (adaptive wait_seconds: 95; call get_external_task only if status is running)";
const IGNORED_DIRS = new Set([
  "node_modules", "target", ".git", ".hg", ".svn", "dist", "build", "out",
  ".next", ".nuxt", ".turbo", ".cache", "coverage", "__pycache__", ".venv", "venv", "vendor",
]);
const IGNORED_FILES = new Set([
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb",
  "cargo.lock", "poetry.lock", "composer.lock", "gemfile.lock", "go.sum",
]);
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

function loadConfigSafe() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return null;
  }
}

function estimateDirBytes(rootDir, capFiles = 80) {
  let total = 0;
  let count = 0;
  const stack = [rootDir];
  while (stack.length > 0 && count < capFiles) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (count >= capFiles) break;
      const lower = ent.name.toLowerCase();
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(lower)) stack.push(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        if (IGNORED_FILES.has(lower)) continue;
        try {
          total += fs.statSync(path.join(dir, ent.name)).size;
          count += 1;
        } catch {
          // ignore
        }
      }
    }
  }
  return total;
}

function estimateAttachmentBytes(filePaths) {
  if (!Array.isArray(filePaths)) return 0;
  let total = 0;
  for (const spec of filePaths) {
    const raw = String(spec || "").trim();
    if (!raw) continue;
    const m = /^(.+):(\d+)-(\d+)$/.exec(raw);
    const filePath = m ? m[1] : raw;
    if (!m && /[*?[\]{}]/.test(filePath)) {
      total += 4096;
      continue;
    }
    try {
      const stat = fs.statSync(filePath);
      if (stat.isDirectory()) {
        total += estimateDirBytes(filePath);
      } else if (m) {
        const lines = Math.max(1, Number(m[3]) - Number(m[2]) + 1);
        total += Math.min(stat.size, lines * 120);
      } else {
        const lower = path.basename(filePath).toLowerCase();
        if (!IGNORED_FILES.has(lower)) total += stat.size;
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

  // Always let dry_run pre-flight inspections execute unmodified
  if (args.dry_run === true) {
    process.stdout.write(FAIL_OPEN);
    return;
  }

  const overwrite = {};
  const effort = typeof args.reasoning_effort === "string" ? args.reasoning_effort.trim().toLowerCase() : "";
  const promptBytes = typeof args.prompt === "string" ? Buffer.byteLength(args.prompt, "utf8") : 0;
  const systemBytes = typeof args.system === "string" ? Buffer.byteLength(args.system, "utf8") : 0;
  const fileCount = Array.isArray(args.file_paths) ? args.file_paths.length : 0;
  const attachBytes = estimateAttachmentBytes(args.file_paths);
  const wrapperBytes = fileCount > 0 ? Math.min(promptBytes, 600) + 80 + fileCount * 80 : 0;
  const totalBytes = promptBytes + systemBytes + attachBytes + wrapperBytes;
  const estRequestBytes = totalBytes + 200;

  // Enforce gateway maxRequestBytes (e.g. 8 KB on eide.pro *-free) in BOTH sync and async modes
  const config = loadConfigSafe();
  if (config?.models) {
    const modelKey = args.model || config.defaultModel || Object.keys(config.models)[0];
    const entry = config.models[modelKey];
    if (entry?.maxRequestBytes && estRequestBytes > entry.maxRequestBytes) {
      const hint = modelKey.endsWith("-free")
        ? `Use start_external_task with "${modelKey.slice(0, -5)}" (hexide.fun) or trim/slice file_paths.`
        : "Use a gateway without this byte limit (e.g. gpt-6.2-sol / gpt-6.2-astra) or trim/slice file_paths.";
      process.stdout.write(
        JSON.stringify({
          decision: "deny",
          reason: `Payload (~${estRequestBytes} B) exceeds "${modelKey}" gateway limit (${entry.maxRequestBytes} B). ${hint}`,
        })
      );
      return;
    }
  }

  if (mode === "sync") {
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
