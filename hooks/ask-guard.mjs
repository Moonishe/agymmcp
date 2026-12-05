#!/usr/bin/env node
/**
 * PreToolUse guard for external-models MCP tools (applies to all models).
 * - Immediately allows dry_run: true calls untouched so pre-flight estimates always run.
 * - Enforces gateway maxRequestBytes (e.g. 8 KB on eide.pro *-free) in BOTH sync and async modes.
 * - On synchronous ask_external_model calls:
 *   - Denies oversized payloads (>= 40KB) or xhigh + file attachments, redirecting to
 *     adaptive start_external_task (wait_seconds: 135).
 *   - Downgrades "high" / "xhigh" -> "medium" when totalBytes >= 12KB or fileCount >= 2
 *     (and "xhigh" -> "high" on smaller sync prompts; unset -> "medium" when >= 6KB or >= 2 files).
 * - Coerces numeric string max_tokens and enforces max_tokens floor (>= 16384, >= 32768 on high,
 *   >= 65536 on xhigh) AFTER any reasoning_effort downgrade (resolving omitted effort from config),
 *   skipping the floor when effectiveEffort === "low".
 * Always fails open on unexpected errors.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH =
  (process.env.EXTERNAL_MODELS_CONFIG_PATH || "").trim() ||
  path.resolve(__dirname, "..", "dist", "gateways.json");
const DATA_DIR = path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "external-models");
const JOBS_DIR =
  (process.env.EXTERNAL_MODELS_JOBS_DIR || "").trim() || path.join(DATA_DIR, "jobs");
const SESSIONS_DIR =
  (process.env.EXTERNAL_MODELS_SESSIONS_DIR || "").trim() ||
  ((process.env.EXTERNAL_MODELS_USAGE_FILE || "").trim()
    ? path.join(path.dirname(process.env.EXTERNAL_MODELS_USAGE_FILE.trim()), "sessions")
    : (process.env.EXTERNAL_MODELS_JOBS_DIR || "").trim()
      ? path.join(path.dirname(process.env.EXTERNAL_MODELS_JOBS_DIR.trim()), "sessions")
      : path.join(DATA_DIR, "sessions"));
const SESSION_ID_RX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const AUTO_SESSION_ENABLED = !["0", "false", "off", "no"].includes(
  (process.env.EXTERNAL_MODELS_AUTO_SESSION || "1").trim().toLowerCase()
);
const AUTO_SESSION_MAX_HISTORY_BYTES = 2_048_000;
const AUTO_SESSION_MAX_AGE_MS = 20 * 60 * 1000;
const FAIL_OPEN = JSON.stringify({ decision: "allow" });
const DENY_REASON =
  "Use start_external_task (adaptive wait_seconds: 135; call get_external_task only if status is running)";
const IGNORED_DIRS = new Set([
  "node_modules", "target", ".git", ".hg", ".svn", "dist", "build", "out",
  ".next", ".nuxt", ".turbo", ".cache", "coverage", "__pycache__", ".venv", "venv", "vendor",
  ".idea", ".vscode",
]);
const HARD_IGNORED_ROOT_DIRS = new Set(["node_modules", "target", ".git", ".hg", ".svn"]);
const IGNORED_FILES = new Set([
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb",
  "cargo.lock", "poetry.lock", "composer.lock", "gemfile.lock", "go.sum",
]);
const IGNORED_FILE_SUFFIXES = [".min.js", ".min.css", ".map", ".d.ts.map", ".tsbuildinfo"];
const BINARY_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svgz", ".tif", ".tiff",
  ".pdf", ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
  ".exe", ".dll", ".so", ".dylib", ".pdb", ".obj", ".o", ".a", ".lib", ".wasm",
  ".bin", ".dat", ".db", ".sqlite", ".sqlite3",
  ".mp3", ".mp4", ".wav", ".flac", ".ogg", ".avi", ".mov", ".mkv", ".webm",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".pyc", ".pyo", ".class", ".jar", ".rlib", ".rmeta",
]);
const mode = process.argv[2] || "sync";

function isIgnoredFile(lowerName, isFromWalk) {
  if (IGNORED_FILES.has(lowerName)) return true;
  if (BINARY_EXTS.has(path.extname(lowerName))) return true;
  if (isFromWalk && IGNORED_FILE_SUFFIXES.some((sfx) => lowerName.endsWith(sfx))) return true;
  return false;
}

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

function loadSessionSafe(rawSessionId) {
  if (typeof rawSessionId !== "string") return null;
  const id = rawSessionId.trim();
  if (!id || id.includes("..") || !SESSION_ID_RX.test(id)) return null;
  try {
    const baseDir = path.resolve(SESSIONS_DIR);
    const fp = path.resolve(baseDir, `${id}.json`);
    if (!fp.startsWith(baseDir + path.sep)) return null;
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function estimateSessionHistoryBytes(session) {
  if (!session || !Array.isArray(session.messages)) return 0;
  let bytes = 0;
  for (const m of session.messages) {
    if (!m || typeof m.content !== "string") continue;
    bytes += Buffer.byteLength(JSON.stringify(m.content), "utf8") + 35;
  }
  return bytes;
}

function estimateFileJsonBytes(filePath, statSize) {
  if (statSize <= 16_384) {
    try {
      const text = fs.readFileSync(filePath, "utf8");
      return Buffer.byteLength(JSON.stringify(text), "utf8");
    } catch {
      // fall through to conservative margin
    }
  }
  return Math.ceil(statSize * 1.1);
}

function splitGlobRoot(pattern) {
  const norm = pattern.replace(/\\/g, "/");
  const segs = norm.split("/");
  const prefix = [];
  for (let i = 0; i < segs.length; i += 1) {
    if (/[*?[\]{}]/.test(segs[i])) {
      const joined = prefix.length
        ? prefix.length === 1 && /^[a-zA-Z]:$/.test(prefix[0])
          ? `${prefix[0]}/`
          : prefix.join("/") || "/"
        : ".";
      return {
        root: joined,
        relPattern: segs.slice(i).join("/"),
      };
    }
    prefix.push(segs[i]);
  }
  return { root: norm, relPattern: "" };
}

function estimateDirBytes(
  rootDir,
  { capFiles = 80, capDirs = 200, capEntries = 4000, matcher = null, baseForMatch = rootDir } = {}
) {
  let bytes = 0;
  let fileCount = 0;
  let dirsVisited = 0;
  let entriesScanned = 0;
  const stack = [rootDir];
  while (stack.length > 0 && fileCount < capFiles && dirsVisited < capDirs && entriesScanned < capEntries) {
    const dir = stack.pop();
    dirsVisited += 1;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (fileCount >= capFiles || entriesScanned >= capEntries) break;
      entriesScanned += 1;
      if (ent.isSymbolicLink()) continue;
      const lower = ent.name.toLowerCase();
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(lower)) stack.push(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        if (isIgnoredFile(lower, true)) continue;
        const fullPath = path.join(dir, ent.name);
        if (matcher) {
          const relPosix = path.relative(baseForMatch, fullPath).split(path.sep).join("/");
          if (!matcher(relPosix)) continue;
        }
        try {
          bytes += estimateFileJsonBytes(fullPath, fs.statSync(fullPath).size);
          fileCount += 1;
        } catch {
          // ignore
        }
      }
    }
  }
  return { bytes, fileCount };
}

// Mirrors server dedup: skips specs already attached in the session (exact, full-file, or covered by a wider range)
// unless the file changed on disk since it was attached (server re-sends it, so it must be counted).
function estimateAttachmentBytes(filePaths, alreadyAttached = [], attachedStamps = null) {
  if (!Array.isArray(filePaths)) return { bytes: 0, fileCount: 0 };
  const attachedSet = new Set(
    (Array.isArray(alreadyAttached) ? alreadyAttached : [])
      .map((s) => String(s || "").trim().replace(/\\/g, "/").toLowerCase())
      .filter(Boolean)
  );
  const attachedRanges = new Map();
  for (const key of attachedSet) {
    const rm = /^(.+):(\d+)-(\d+)$/.exec(key);
    if (!rm) continue;
    if (!attachedRanges.has(rm[1])) attachedRanges.set(rm[1], []);
    attachedRanges.get(rm[1]).push({ start: Number(rm[2]), end: Number(rm[3]) });
  }
  const stamps = attachedStamps && typeof attachedStamps === "object" ? attachedStamps : null;
  const changedOnDisk = (filePath, normAbs) => {
    const stored = stamps?.[normAbs];
    if (typeof stored !== "string" || !stored) return false;
    try {
      const st = fs.statSync(filePath);
      return `${st.size}:${Math.trunc(st.mtimeMs)}` !== stored;
    } catch {
      return false;
    }
  };
  let bytes = 0;
  let fileCount = 0;
  for (const spec of filePaths) {
    const raw = String(spec || "").trim();
    if (!raw) continue;
    const m = /^(.+):(\d+)-(\d+)$/.exec(raw);
    const filePath = m ? m[1] : raw;
    if (attachedSet.size > 0 && (m || !/[*?[\]{}]/.test(filePath))) {
      try {
        const normAbs = path.resolve(filePath).replace(/\\/g, "/").toLowerCase();
        const start = m ? Math.max(1, Number(m[2])) : null;
        const end = m ? Math.max(start, Number(m[3])) : null;
        const covered =
          attachedSet.has(normAbs) ||
          (m &&
            (attachedSet.has(`${normAbs}:${start}-${end}`) ||
              (attachedRanges.get(normAbs) || []).some((r) => r.start <= start && end <= r.end)));
        if (covered && !changedOnDisk(filePath, normAbs)) {
          continue;
        }
      } catch {
        // fall through to normal estimation
      }
    }
    if (!m && /[*?[\]{}]/.test(filePath)) {
      try {
        const { root, relPattern } = splitGlobRoot(filePath);
        const absRoot = path.resolve(root);
        if (HARD_IGNORED_ROOT_DIRS.has(path.basename(absRoot).toLowerCase())) {
          continue;
        }
        const st = fs.statSync(absRoot);
        if (st.isDirectory() && typeof path.matchesGlob === "function") {
          const matcher = (relPosix) => path.matchesGlob(relPosix, relPattern);
          const globEst = estimateDirBytes(absRoot, { matcher, baseForMatch: absRoot });
          bytes += globEst.bytes;
          fileCount += globEst.fileCount;
          continue;
        }
      } catch {
        // fall through to conservative estimate
      }
      bytes += 4096;
      fileCount += 1;
      continue;
    }
    try {
      const stat = fs.statSync(filePath);
      if (stat.isDirectory()) {
        if (HARD_IGNORED_ROOT_DIRS.has(path.basename(path.resolve(filePath)).toLowerCase())) {
          continue;
        }
        const dirEst = estimateDirBytes(filePath);
        bytes += dirEst.bytes;
        fileCount += dirEst.fileCount;
      } else if (m) {
        if (BINARY_EXTS.has(path.extname(filePath).toLowerCase())) {
          continue;
        }
        const start = Math.max(1, Number(m[2]));
        const end = Math.max(start, Number(m[3]));
        const lines = Math.max(1, end - start + 1);
        if (stat.size <= 5 * 1024 * 1024) {
          const allLines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
          const sliceText = allLines
            .slice(start - 1, end)
            .map((line, i) => `${start + i}: ${line}`)
            .join("\n");
          bytes += Buffer.byteLength(JSON.stringify(sliceText), "utf8");
        } else {
          bytes += Math.ceil(Math.min(stat.size, lines * 120) * 1.1);
        }
        fileCount += 1;
      } else {
        const lower = path.basename(filePath).toLowerCase();
        if (!isIgnoredFile(lower, false)) {
          bytes += estimateFileJsonBytes(filePath, stat.size);
          fileCount += 1;
        }
      }
    } catch {
      bytes += 2048;
      fileCount += 1;
    }
  }
  return { bytes, fileCount };
}

function findGitRootDir(startPath) {
  if (!startPath || typeof startPath !== "string") return null;
  let dir;
  try {
    const abs = path.resolve(startPath);
    try {
      const st = fs.statSync(abs);
      dir = st.isDirectory() ? abs : path.dirname(abs);
    } catch {
      dir = path.dirname(abs);
    }
  } catch {
    return null;
  }
  let prev = "";
  while (dir && dir !== prev) {
    try {
      if (fs.existsSync(path.join(dir, ".git"))) return dir;
    } catch {
      // ignore fs errors
    }
    prev = dir;
    dir = path.dirname(dir);
  }
  return null;
}

function slugifySessionPart(raw, fallback) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  return cleaned || fallback;
}

function deriveAutoSessionId(args, payload, modelKey) {
  let repoName = "";
  const firstSpec = Array.isArray(args.file_paths) ? String(args.file_paths[0] || "").trim() : "";
  if (firstSpec) {
    const rm = /^(.+):(\d+)-(\d+)$/.exec(firstSpec);
    const rawPath = rm ? rm[1] : firstSpec;
    const candidatePath = /[*?[\]{}]/.test(rawPath) ? splitGlobRoot(rawPath).root : rawPath;
    const gitRoot = findGitRootDir(candidatePath);
    if (gitRoot) repoName = path.basename(gitRoot);
  }
  if (!repoName && typeof payload?.cwd === "string" && payload.cwd.trim()) {
    const cwdAbs = path.resolve(payload.cwd.trim());
    const gitRoot = findGitRootDir(cwdAbs);
    repoName = path.basename(gitRoot || cwdAbs);
  }
  const rawConv = payload?.conversation_id || payload?.conversationId || payload?.session_id || "";
  let convTag = "";
  if (typeof rawConv === "string" && rawConv.trim()) {
    const cleanedConv = slugifySessionPart(rawConv, "");
    convTag =
      cleanedConv && cleanedConv.length <= 12
        ? cleanedConv
        : crypto.createHash("sha256").update(rawConv.trim()).digest("hex").slice(0, 8);
  }
  const modelSlug = slugifySessionPart(modelKey, "default").slice(0, 32);
  const convExtra = convTag ? convTag.length + 1 : 0;
  const maxRepoLen = Math.max(8, 80 - 6 - modelSlug.length - convExtra); // "auto-" (5) + "-" (1) + optional "-<conv>"
  const repoSlug = slugifySessionPart(repoName, "default").slice(0, maxRepoLen).replace(/[^a-z0-9]+$/g, "") || "default";
  const candidate = (convTag ? `auto-${repoSlug}-${convTag}-${modelSlug}` : `auto-${repoSlug}-${modelSlug}`).slice(0, 80);
  if (!candidate.includes("..") && SESSION_ID_RX.test(candidate)) {
    return candidate;
  }
  return "auto-default-default";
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

function isExternalModelPollPrompt(promptStr) {
  if (!promptStr) return false;
  if (/\b(?:get_external_task|wait_external_tasks|start_external_task|external[-_ ]models?|job_ids?)\b/i.test(promptStr)) {
    return true;
  }
  const hasPollVerb = /\b(?:poll|polling)\b/i.test(promptStr) || /(?:провер|опрос)/i.test(promptStr);
  if (hasPollVerb) {
    if (/\b[0-9a-f]{8}\b/i.test(promptStr)) return true;
    if (/\b(?:subq-savant|gpt-6\.2|gemini-4|savant|astra|sol|neon|hydrogen)\b/i.test(promptStr)) return true;
    if (/^\s*poll\b.*\b(?:task|job|batch|chunk|review|model)s?\b/i.test(promptStr)) return true;
    const cfg = loadConfigSafe();
    const aliases = cfg?.models ? Object.keys(cfg.models) : [];
    const lowerPrompt = promptStr.toLowerCase();
    if (aliases.some((alias) => alias && lowerPrompt.includes(alias.toLowerCase()))) return true;
  }
  const hexIds = promptStr.match(/\b[0-9a-f]{8}\b/gi);
  if (hexIds) {
    for (const id of hexIds) {
      try {
        if (fs.existsSync(path.join(JOBS_DIR, `${id.toLowerCase()}.json`))) return true;
      } catch {
        // ignore fs errors
      }
    }
  }
  return false;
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

  // Mode "poll": auto-enable long-poll wait_seconds: 120 when omitted on get_external_task,
  // coerce numeric strings, clamp to 0..150 (explicit wait_seconds: 0 is preserved),
  // and default multi-job blocking polls to mode: "any" when omitted.
  if (mode === "poll") {
    const pollOverwrite = {};
    const rawWait = args.wait_seconds;
    const isOmitted =
      rawWait === undefined ||
      rawWait === null ||
      (typeof rawWait === "string" && rawWait.trim() === "");
    let effectiveWait = 120;
    if (isOmitted) {
      pollOverwrite.wait_seconds = 120;
      effectiveWait = 120;
    } else {
      const parsedWait = parseNumericToken(rawWait);
      if (parsedWait !== null) {
        const clamped = Math.max(0, Math.min(150, parsedWait.num));
        effectiveWait = clamped;
        if (parsedWait.wasString || clamped !== rawWait) {
          pollOverwrite.wait_seconds = clamped;
        }
      }
    }

    const uniqueIds = new Set();
    if (typeof args.job_id === "string" && args.job_id.trim()) {
      uniqueIds.add(args.job_id.trim());
    } else if (typeof args.job_id === "number" && Number.isFinite(args.job_id)) {
      uniqueIds.add(String(args.job_id));
    }
    if (Array.isArray(args.job_ids)) {
      for (const jid of args.job_ids) {
        const s = String(jid ?? "").trim();
        if (s) uniqueIds.add(s);
      }
    }
    const modeOmitted =
      args.mode === undefined ||
      args.mode === null ||
      (typeof args.mode === "string" && args.mode.trim() === "");
    if (uniqueIds.size > 1 && modeOmitted && effectiveWait > 0) {
      pollOverwrite.mode = "any";
    }

    if (Object.keys(pollOverwrite).length > 0) {
      process.stdout.write(JSON.stringify({ decision: "allow", overwrite: pollOverwrite }));
      return;
    }
    process.stdout.write(FAIL_OPEN);
    return;
  }

  // Mode "schedule": deny one-shot schedule() timers used to poll external-models jobs.
  if (mode === "schedule") {
    const isOneShot =
      args.DurationSeconds !== undefined &&
      args.DurationSeconds !== null &&
      !args.CronExpression;
    const promptStr = typeof args.Prompt === "string" ? args.Prompt : "";
    if (isOneShot && isExternalModelPollPrompt(promptStr)) {
      process.stdout.write(
        JSON.stringify({
          decision: "deny",
          reason:
            "Do not use schedule() to poll external-models tasks. Call get_external_task({ job_ids: [...], wait_seconds: 120 }) directly instead.",
        })
      );
      return;
    }
    process.stdout.write(FAIL_OPEN);
    return;
  }

  // Mode "manage": apply sync guardrails only when manage_external_session action === "send"; fail open otherwise.
  if (mode === "manage") {
    if (args.action !== "send") {
      process.stdout.write(FAIL_OPEN);
      return;
    }
  } else if (mode !== "sync" && mode !== "async") {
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
  const hasExplicitSessionId =
    typeof args.session_id === "string" ? args.session_id.trim().length > 0 : Boolean(args.session_id);
  const existingSession =
    args.reset_session === true ? null : loadSessionSafe(args.session_id);
  const historyBytes = estimateSessionHistoryBytes(existingSession);
  const effectiveSystem = existingSession
    ? (typeof existingSession.system === "string" ? existingSession.system : "")
    : (typeof args.system === "string" ? args.system : "");
  // Use JSON-serialized byte length so escaped newlines/quotes/backslashes near 8 KB don't slip past eide.pro limit.
  const rawPromptBytes = typeof args.prompt === "string" ? Buffer.byteLength(args.prompt, "utf8") : 0;
  const promptBytes = typeof args.prompt === "string" ? Buffer.byteLength(JSON.stringify(args.prompt), "utf8") : 0;
  const systemBytes = effectiveSystem ? Buffer.byteLength(JSON.stringify(effectiveSystem), "utf8") : 0;
  const attachEst = estimateAttachmentBytes(
    args.file_paths,
    existingSession?.attached_files,
    existingSession?.attached_stamps
  );
  let fileCount = attachEst.fileCount;
  const attachBytes = attachEst.bytes;
  const wrapperBytes = fileCount > 0 ? Math.min(promptBytes, 600) + 80 + fileCount * 100 : 0;
  // For paid/non-capped models, do not fold existing session history into sync 40KB / effort-downgrade totalBytes
  // (otherwise Turn 2+ on any explicit session_id gets denied by sync 40KB limit). Keep historyBytes in estRequestBytes for *-free 8KB enforcement.
  let totalBytes = promptBytes + systemBytes + attachBytes + wrapperBytes;
  let estRequestBytes = totalBytes + historyBytes + 300;

  // Enforce gateway maxRequestBytes (e.g. 8 KB on eide.pro *-free) in BOTH sync and async modes
  const config = loadConfigSafe();
  const modelKey = config?.models
    ? args.model ||
      (existingSession?.model && config.models[existingSession.model] ? existingSession.model : "") ||
      config.defaultModel ||
      Object.keys(config.models)[0]
    : "";
  const entry = modelKey ? config?.models?.[modelKey] : null;
  if (entry?.maxRequestBytes || modelKey.endsWith("-free")) {
    totalBytes += historyBytes;
  }

  // Auto-session_id injection for prefix-cache reuse across turns (default on; set EXTERNAL_MODELS_AUTO_SESSION=0 to disable)
  const parsedAsyncWait = mode === "async" ? parseNumericToken(args.wait_seconds) : null;
  const autoSessionModeOk =
    mode === "sync" || (mode === "async" && (parsedAsyncWait === null || parsedAsyncWait.num !== 0));
  if (
    AUTO_SESSION_ENABLED &&
    autoSessionModeOk &&
    !hasExplicitSessionId &&
    args.reset_session !== true &&
    !modelKey.toLowerCase().endsWith("-free") &&
    !String(entry?.model || "").toLowerCase().endsWith("-free") &&
    !entry?.maxRequestBytes
  ) {
    const autoId = deriveAutoSessionId(args, payload, modelKey);
    const autoSession = loadSessionSafe(autoId);
    const updatedMs = autoSession ? Date.parse(autoSession.updatedAt || autoSession.createdAt || "") : NaN;
    const isStale = Boolean(autoSession && (!Number.isFinite(updatedMs) || Date.now() - updatedMs > AUTO_SESSION_MAX_AGE_MS));
    const hasWarmSession = Boolean(autoSession && !isStale);
    const isTinyOneOff = rawPromptBytes < 2048 && fileCount === 0;
    if (hasWarmSession || !isTinyOneOff) {
      const argSys = typeof args.system === "string" ? args.system : "";
      const storedSys = typeof autoSession?.system === "string" ? autoSession.system : "";
      const systemConflicts = Boolean(autoSession && argSys.length > 0 && argSys !== storedSys);
      if (!systemConflicts) {
        overwrite.session_id = autoId;
        if (autoSession) {
          const autoHistoryBytes = estimateSessionHistoryBytes(autoSession);
          const rawCapTokens = Number(entry?.maxPromptTokens || entry?.contextWindow);
          const modelHistoryCap =
            Number.isFinite(rawCapTokens) && rawCapTokens > 0
              ? Math.min(
                  AUTO_SESSION_MAX_HISTORY_BYTES,
                  Math.max(4096, Math.floor((rawCapTokens - Math.min(32768, Math.floor(rawCapTokens * 0.2))) * 2))
                )
              : AUTO_SESSION_MAX_HISTORY_BYTES;
          if (autoHistoryBytes >= modelHistoryCap || isStale) {
            overwrite.reset_session = true;
            if (!argSys && storedSys) overwrite.system = storedSys;
          } else {
            estRequestBytes += autoHistoryBytes;
            if (fileCount > 0 && Array.isArray(autoSession.attached_files) && autoSession.attached_files.length > 0) {
              const autoAttachEst = estimateAttachmentBytes(
                args.file_paths,
                autoSession.attached_files,
                autoSession.attached_stamps
              );
              const savedAttachBytes = Math.max(0, attachBytes - autoAttachEst.bytes);
              fileCount = autoAttachEst.fileCount;
              const newWrapperBytes = fileCount > 0 ? Math.min(promptBytes, 600) + 80 + fileCount * 100 : 0;
              const savedWrapperBytes = Math.max(0, wrapperBytes - newWrapperBytes);
              totalBytes = Math.max(0, totalBytes - savedAttachBytes - savedWrapperBytes);
              estRequestBytes = Math.max(0, estRequestBytes - savedAttachBytes - savedWrapperBytes);
            }
          }
        }
      }
    }
  }
  if (entry?.maxRequestBytes && estRequestBytes > entry.maxRequestBytes) {
    const paidBase = modelKey.endsWith("-free") ? modelKey.slice(0, -5) : "";
    const hint =
      paidBase === "gpt-6.2-astra" && config.models["gpt-6.2-sol"]
        ? `Use start_external_task with "gpt-6.2-sol" (4x cheaper) or "gpt-6.2-astra" (hexide.fun), or trim/slice file_paths.`
        : paidBase
          ? `Use start_external_task with "${paidBase}" (hexide.fun) or trim/slice file_paths.`
          : "Use a gateway without this byte limit (e.g. gpt-6.2-sol / gpt-6.2-astra) or trim/slice file_paths.";
    process.stdout.write(
      JSON.stringify({
        decision: "deny",
        reason: `Payload (~${estRequestBytes} B) exceeds "${modelKey}" gateway limit (${entry.maxRequestBytes} B). ${hint}`,
      })
    );
    return;
  }

  if (mode === "sync" || mode === "manage") {
    if (totalBytes >= 40_000 || ((effort === "xhigh" || effort === "max") && fileCount > 0)) {
      process.stdout.write(JSON.stringify({ decision: "deny", reason: DENY_REASON }));
      return;
    }

    if (effort === "xhigh" || effort === "max") {
      overwrite.reasoning_effort = totalBytes >= 12_000 || fileCount >= 2 ? "medium" : "high";
    } else if (effort === "high" && (totalBytes >= 12_000 || fileCount >= 2)) {
      overwrite.reasoning_effort = "medium";
    } else if (!effort && (totalBytes >= 6_000 || fileCount >= 2)) {
      overwrite.reasoning_effort = "medium";
    }
  }

  const defaultEffortRaw = entry?.defaultReasoningEffort || config?.defaultReasoningEffort || "";
  const defaultEffort = typeof defaultEffortRaw === "string" ? defaultEffortRaw.trim().toLowerCase() : "";
  const effectiveEffort = overwrite.reasoning_effort || effort || defaultEffort;
  const parsedMaxTokens = mode === "manage" ? null : parseNumericToken(args.max_tokens);
  if (parsedMaxTokens !== null) {
    if (effectiveEffort !== "low") {
      const minTokens =
        effectiveEffort === "xhigh" || effectiveEffort === "max"
          ? 65536
          : effectiveEffort === "high"
            ? 32768
            : 16384;
      if (parsedMaxTokens.num <= 0 || parsedMaxTokens.num < minTokens) {
        overwrite.max_tokens = minTokens;
      } else if (parsedMaxTokens.wasString) {
        overwrite.max_tokens = parsedMaxTokens.num;
      }
    } else if (parsedMaxTokens.num <= 0) {
      const fallbackMax =
        (typeof entry?.defaultMaxTokens === "number" && entry.defaultMaxTokens > 0 && Math.trunc(entry.defaultMaxTokens)) ||
        (typeof config?.defaultMaxTokens === "number" && config.defaultMaxTokens > 0 && Math.trunc(config.defaultMaxTokens)) ||
        16384;
      overwrite.max_tokens = fallbackMax;
    } else if (parsedMaxTokens.wasString) {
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
