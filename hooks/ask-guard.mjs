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
import { isSensitiveAttachment, repositoryRoot } from "../dist/attachment-policy.mjs";
import { normalizeLf, sha256Text } from "../dist/file-diff.mjs";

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
const REUSE_GUARD_ENABLED = !["0", "false", "off", "no"].includes(
  (process.env.EXTERNAL_MODELS_REUSE_GUARD || "1").trim().toLowerCase()
);
const STATE_BASE_DIR = path.dirname(path.resolve(SESSIONS_DIR));
const SESSION_OWNERS_FILE = path.join(STATE_BASE_DIR, "session-owners.json");
const REUSE_NUDGES_FILE = path.join(STATE_BASE_DIR, "reuse-nudges.json");
const SIBLING_MAX_AGE_MS = 3 * 60 * 60 * 1000;
const STATE_TTL_MS = 24 * 60 * 60 * 1000;
const SIBLING_STOP_WORDS_RX =
  /^(?:audit|review|rereview|recheck|fix|fixes|check|pass\d*|part\d*|phase\d*|stage\d*|step\d*|p\d+|v\d+|final|new|tmp|temp|test|chat|auto|lane|session|model|\d+)$/i;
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
  if (isSensitiveAttachment(lowerName)) return true;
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
        if (!IGNORED_DIRS.has(lower) && !isSensitiveAttachment(path.join(dir, ent.name))) stack.push(path.join(dir, ent.name));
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

// Mirrors server dedup: skips specs already attached in the session (exact, full-file, covered by a wider range,
// or content-unchanged slice/file via attached_meta sha256) unless the requested content actually changed on disk.
function estimateAttachmentBytes(filePaths, alreadyAttached = [], attachedStamps = null, attachedMeta = null, opts = {}) {
  if (!Array.isArray(filePaths)) return { bytes: 0, fileCount: 0 };
  const freeze = opts.freeze === true;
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
  const metaMap = attachedMeta && typeof attachedMeta === "object" && !Array.isArray(attachedMeta) ? attachedMeta : null;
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
  const stampMatchesOrLegacy = (entry, curStamp) => {
    if (!entry) return false;
    if (entry.stamp && curStamp && entry.stamp === curStamp) return true;
    if (!entry.stamp && !entry.sha256) return true;
    return false;
  };
  let bytes = 0;
  let fileCount = 0;
  for (const spec of filePaths) {
    const raw = String(spec || "").trim();
    if (!raw) continue;
    const m = /^(.+):(\d+)-(\d+)$/.exec(raw);
    const filePath = m ? m[1] : raw;
    let preReadLines = null;
    if ((attachedSet.size > 0 || metaMap) && (m || !/[*?[\]{}]/.test(filePath))) {
      try {
        const normAbs = path.resolve(filePath).replace(/\\/g, "/").toLowerCase();
        const start = m ? Math.max(1, Number(m[2])) : null;
        const end = m ? Math.max(start, Number(m[3])) : null;
        const metaEntry = metaMap?.[normAbs] || null;
        if (metaEntry) {
          const st = fs.statSync(filePath);
          const curStamp = `${st.size}:${Math.trunc(st.mtimeMs)}`;
          const prevFull = metaEntry.full || null;
          const prevSlices = metaEntry.slices && typeof metaEntry.slices === "object" ? metaEntry.slices : null;
          if (!m) {
            if (prevFull) {
              if (freeze || stampMatchesOrLegacy(prevFull, curStamp)) continue;
              if (prevFull.sha256 && st.size <= 2 * 1024 * 1024) {
                const text = fs.readFileSync(filePath, "utf8");
                if (sha256Text(text) === prevFull.sha256) continue;
              }
            }
          } else {
            const coveringSlices = prevSlices
              ? Object.values(prevSlices).filter((s) => s && s.start <= start && end <= s.end)
              : [];
            if (freeze && (prevFull || coveringSlices.length > 0)) continue;
            if (
              (prevFull && stampMatchesOrLegacy(prevFull, curStamp)) ||
              coveringSlices.some((s) => stampMatchesOrLegacy(s, curStamp))
            ) {
              continue;
            }
            if (prevSlices && st.size <= 5 * 1024 * 1024 && !BINARY_EXTS.has(path.extname(filePath).toLowerCase())) {
              const normText = normalizeLf(fs.readFileSync(filePath, "utf8"));
              preReadLines = normText.split("\n");
              if (start > preReadLines.length) continue;
              const clampedEnd = Math.min(end, preReadLines.length);
              const sliceKey = `${start}-${clampedEnd}`;
              const sliceNorm = preReadLines.slice(start - 1, clampedEnd).join("\n");
              const curSha = sha256Text(sliceNorm);
              if (prevSlices[sliceKey]?.sha256 && prevSlices[sliceKey].sha256 === curSha) {
                continue;
              }
              const targetSpan = clampedEnd - start;
              const shifted = Object.values(prevSlices).some(
                (s) => s && s.sha256 === curSha && (s.end - s.start) === targetSpan && s.start !== start
              );
              if (shifted) {
                bytes += 200;
                continue;
              }
            }
          }
        } else if (attachedSet.size > 0) {
          const covered =
            attachedSet.has(normAbs) ||
            (m &&
              (attachedSet.has(`${normAbs}:${start}-${end}`) ||
                (attachedRanges.get(normAbs) || []).some((r) => r.start <= start && end <= r.end)));
          if (covered && (freeze || !changedOnDisk(filePath, normAbs))) {
            continue;
          }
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
        const lower = path.basename(filePath).toLowerCase();
        if (isIgnoredFile(lower, false)) {
          continue;
        }
        const start = Math.max(1, Number(m[2]));
        const end = Math.max(start, Number(m[3]));
        const lines = Math.max(1, end - start + 1);
        if (preReadLines || stat.size <= 5 * 1024 * 1024) {
          const allLines = preReadLines || fs.readFileSync(filePath, "utf8").split(/\r?\n/);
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

function slugifySessionPart(raw, fallback) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  return cleaned || fallback;
}

function deriveAutoSessionId(payload, modelKey = "") {
  const conversation = payload?.conversation_id || payload?.conversationId || payload?.session_id ||
    payload?.transcriptPath || payload?.transcript_path || "";
  if (typeof conversation !== "string" || !conversation.trim()) return null;

  const workspace = payload?.workspacePaths?.[0] || payload?.workspace_paths?.[0] || payload?.cwd;
  let root = "";
  if (typeof workspace === "string" && workspace.trim()) {
    const directory = path.resolve(workspace.trim());
    root = repositoryRoot(directory) || directory;
  }
  let canonical = root;
  if (root) {
    try {
      canonical = fs.realpathSync(root);
    } catch {
      // The supplied absolute workspace remains stable if it no longer exists.
    }
  }
  if (process.platform === "win32") canonical = canonical.toLowerCase();
  const modelSlug = slugifySessionPart(modelKey, "").slice(0, 20).replace(/[^a-z0-9]+$/g, "");
  const scope = crypto
    .createHash("sha256")
    .update(JSON.stringify([canonical, conversation.trim(), String(modelKey || "").trim().toLowerCase()]))
    .digest("hex")
    .slice(0, 20);
  const repo = slugifySessionPart(path.basename(root), "workspace").slice(0, 20).replace(/[^a-z0-9]+$/g, "");
  return modelSlug
    ? `auto-${repo || "workspace"}-${modelSlug}-${scope}-chat`
    : `auto-${repo || "workspace"}-${scope}-chat`;
}

function getConversationId(payload) {
  const raw =
    payload?.conversation_id ||
    payload?.conversationId ||
    payload?.transcriptPath ||
    payload?.transcript_path ||
    "";
  return typeof raw === "string" ? raw.trim() : "";
}

function readJsonState(fp) {
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeJsonState(fp, obj) {
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, JSON.stringify(obj), "utf8");
  } catch {
    // non-fatal state write error
  }
}

const POOL_CLAIMS_FILE = path.join(STATE_BASE_DIR, "pool-claims.json");
const POOL_CLAIM_TTL_MS = 30_000;
const POOL_MAX_SLOTS = 8;
const AUTO_POOL_ENABLED = !["0", "false", "no", "off"].includes(
  (process.env.EXTERNAL_MODELS_AUTO_POOL || "").trim().toLowerCase()
);

function getActivePoolClaims(now = Date.now()) {
  const claims = readJsonState(POOL_CLAIMS_FILE);
  const active = new Set();
  for (const [sid, ts] of Object.entries(claims)) {
    if (typeof ts === "number" && now - ts < POOL_CLAIM_TTL_MS) {
      active.add(sid);
    }
  }
  return { claims, active };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function claimPoolSessionId(payload, modelKey, argSys, { reservePrimary = true } = {}) {
  const primaryId = deriveAutoSessionId(payload, modelKey);
  if (!primaryId) return null;
  const base = primaryId.replace(/-chat$/, "");
  const lockPath = `${POOL_CLAIMS_FILE}.lock`;
  const lockToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let lockFd = null;
  try {
    fs.mkdirSync(path.dirname(POOL_CLAIMS_FILE), { recursive: true });
    for (let i = 0; i < 25; i++) {
      try {
        lockFd = fs.openSync(lockPath, "wx");
        fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, token: lockToken }), "utf8");
        break;
      } catch {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > 15_000) {
            let ownerPid = null;
            try {
              ownerPid = JSON.parse(fs.readFileSync(lockPath, "utf8"))?.pid;
            } catch {}
            if (!isPidAlive(ownerPid)) {
              fs.unlinkSync(lockPath);
            }
          }
        } catch {}
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    if (lockFd === null) return null;
    const now = Date.now();
    const busy = getBusySessionIdsSync();
    const { claims, active } = getActivePoolClaims(now);
    for (const [k, ts] of Object.entries(claims)) {
      if (typeof ts !== "number" || now - ts >= POOL_CLAIM_TTL_MS) delete claims[k];
    }
    for (let slot = 1; slot <= POOL_MAX_SLOTS; slot++) {
      const candId = slot === 1 ? primaryId : `${base}-pool-${slot}`;
      if (busy.has(candId) || active.has(candId)) continue;
      if (fs.existsSync(path.join(SESSIONS_DIR, `${candId}.lock`))) continue;
      const existing = loadSessionSafe(candId);
      if (existing) {
        const storedSys = typeof existing.system === "string" ? existing.system : "";
        if (argSys && storedSys !== argSys) continue;
      }
      if (slot === 1 && !reservePrimary) {
        return { id: candId, session: existing };
      }
      claims[candId] = now;
      writeJsonState(POOL_CLAIMS_FILE, claims);
      return { id: candId, session: existing };
    }
    return null;
  } finally {
    if (lockFd !== null) {
      try { fs.closeSync(lockFd); } catch {}
      try {
        const cur = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        if (cur?.token === lockToken) fs.unlinkSync(lockPath);
      } catch {}
    }
  }
}

function recordSessionOwner(sessionId, convId, modelKey) {
  if (!sessionId || !convId) return;
  const now = Date.now();
  const owners = readJsonState(SESSION_OWNERS_FILE);
  for (const [k, v] of Object.entries(owners)) {
    if (!v || typeof v.ts !== "number" || now - v.ts > STATE_TTL_MS) {
      delete owners[k];
    }
  }
  owners[sessionId] = { conv: convId, model: modelKey || "", ts: now };
  writeJsonState(SESSION_OWNERS_FILE, owners);
}

function normalizeSiblingFilePath(spec) {
  if (typeof spec !== "string") return "";
  const stripped = spec.trim().replace(/:\d+(?:-\d+)?$/, "");
  if (!stripped) return "";
  return path.resolve(stripped).replace(/\\/g, "/").toLowerCase();
}

function siblingDirPath(normPath) {
  if (!normPath) return "";
  const idx = normPath.lastIndexOf("/");
  if (idx <= 0) return "";
  const dir = normPath.slice(0, idx);
  if (/^[a-z]:?$/i.test(dir)) return "";
  return dir;
}

function significantSessionTokens(id, modelKey = "") {
  const modelTokens = new Set(
    String(modelKey || "")
      .toLowerCase()
      .split(/[-_.]+/)
      .filter((t) => t.length >= 2)
  );
  const out = new Set();
  for (const tok of String(id || "").toLowerCase().split(/[-_.]+/)) {
    if (tok.length < 2) continue;
    if (SIBLING_STOP_WORDS_RX.test(tok)) continue;
    if (modelTokens.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

function getBusySessionIdsSync() {
  const busy = new Set();
  try {
    const now = Date.now();
    const names = fs.readdirSync(JOBS_DIR);
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const fp = path.join(JOBS_DIR, name);
      try {
        const st = fs.statSync(fp);
        if (now - st.mtimeMs > 2 * 60 * 60 * 1000) continue;
        const j = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (j && j.status === "running") {
          if (j.sessionId) busy.add(j.sessionId);
          if (j.chatSessionId) busy.add(j.chatSessionId);
        }
      } catch {
        // ignore unreadable job
      }
    }
  } catch {
    // ignore missing JOBS_DIR
  }
  return busy;
}

function findWarmSiblingSession(requestedSessionId, modelKey, allFileSpecs, convId) {
  if (!requestedSessionId || !modelKey) return null;
  let entries;
  try {
    entries = fs.readdirSync(SESSIONS_DIR);
  } catch {
    return null;
  }
  const now = Date.now();
  const busy = getBusySessionIdsSync();
  const owners = readJsonState(SESSION_OWNERS_FILE);

  const reqFiles = new Set();
  const reqDirs = new Set();
  for (const spec of allFileSpecs || []) {
    const p = normalizeSiblingFilePath(spec);
    if (!p) continue;
    reqFiles.add(p);
    const d = siblingDirPath(p);
    if (d) reqDirs.add(d);
  }
  const reqTokens = significantSessionTokens(requestedSessionId, modelKey);

  let best = null;
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const candId = name.slice(0, -5);
    if (!candId || candId === requestedSessionId || busy.has(candId)) continue;
    if (fs.existsSync(path.join(SESSIONS_DIR, `${candId}.lock`))) continue;

    const ownerInfo = owners[candId];
    if (convId && ownerInfo?.conv && ownerInfo.conv !== convId) {
      continue;
    }

    const fp = path.join(SESSIONS_DIR, name);
    let st;
    try {
      st = fs.statSync(fp);
    } catch {
      continue;
    }
    if (now - st.mtimeMs >= SIBLING_MAX_AGE_MS) continue;

    let cand;
    try {
      cand = JSON.parse(fs.readFileSync(fp, "utf8"));
    } catch {
      continue;
    }
    if (!cand || typeof cand !== "object") continue;
    const turns = Array.isArray(cand.messages) ? Math.floor(cand.messages.length / 2) : 0;
    if (turns < 1) continue;
    if (cand.model !== modelKey && cand.requestedModel !== modelKey) continue;

    const sameChat = Boolean(convId && ownerInfo?.conv && ownerInfo.conv === convId);
    let matched = sameChat;

    if (!matched && reqFiles.size > 0 && Array.isArray(cand.attached_files) && cand.attached_files.length > 0) {
      for (const spec of cand.attached_files) {
        const p = normalizeSiblingFilePath(spec);
        if (!p) continue;
        if (reqFiles.has(p)) {
          matched = true;
          break;
        }
        const d = siblingDirPath(p);
        if (d && reqDirs.has(d)) {
          matched = true;
          break;
        }
      }
    }
    if (!matched && reqTokens.size > 0) {
      const candTokens = significantSessionTokens(candId, modelKey);
      for (const t of reqTokens) {
        if (candTokens.has(t)) {
          matched = true;
          break;
        }
      }
    }
    if (!matched) continue;

    const updatedTs = cand.updatedAt ? Date.parse(cand.updatedAt) : st.mtimeMs;
    const refTs = Number.isFinite(updatedTs) ? updatedTs : st.mtimeMs;
    if (!best || (sameChat && !best.sameChat) || (sameChat === best.sameChat && refTs > best._ts)) {
      best = {
        id: candId,
        turns,
        lastPromptTokens: Number(cand.lastPromptTokens) || 0,
        ageMin: Math.max(0, Math.round((now - refTs) / 60_000)),
        sameChat,
        _ts: refTs,
      };
    }
  }
  return best;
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
    const envPollParsed = parseNumericToken(process.env.EXTERNAL_MODELS_POLL_WAIT_SECONDS);
    const defaultPollWait =
      envPollParsed !== null ? Math.max(0, Math.min(150, envPollParsed.num)) : 120;
    const rawWait = args.wait_seconds;
    const isOmitted =
      rawWait === undefined ||
      rawWait === null ||
      (typeof rawWait === "string" && rawWait.trim() === "");
    let effectiveWait = defaultPollWait;
    if (isOmitted) {
      pollOverwrite.wait_seconds = defaultPollWait;
      effectiveWait = defaultPollWait;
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

  const dryRun = args.dry_run === true;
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
  const allFileSpecs = [
    ...(Array.isArray(args.pinned_files) ? args.pinned_files : []),
    ...(Array.isArray(args.file_paths) ? args.file_paths : []),
  ];
  const freezeAttachments = args.attachment_mode === "freeze";
  const attachEst = estimateAttachmentBytes(
    allFileSpecs,
    existingSession?.attached_files,
    existingSession?.attached_stamps,
    existingSession?.attached_meta,
    { freeze: freezeAttachments }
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
  const convId = getConversationId(payload);
  const parsedAsyncWait = mode === "async" ? parseNumericToken(args.wait_seconds) : null;
  const isParallelFanOut = mode === "async" && parsedAsyncWait !== null && parsedAsyncWait.num === 0;
  if (mode === "async" && parsedAsyncWait === null) {
    const envStartParsed = parseNumericToken(process.env.EXTERNAL_MODELS_START_WAIT_SECONDS);
    if (envStartParsed !== null) {
      overwrite.wait_seconds = Math.max(0, Math.min(150, envStartParsed.num));
    }
  }
  const autoSessionModeOk =
    mode === "sync" || (mode === "async" && (!isParallelFanOut || AUTO_POOL_ENABLED));
  const isFreeOrNoCache =
    modelKey.toLowerCase().endsWith("-free") ||
    String(entry?.model || "").toLowerCase().endsWith("-free") ||
    Boolean(entry?.maxRequestBytes) ||
    Boolean(entry?.noCache);

  // One-time deny when creating a new explicit session_id while a warm free sibling lane exists
  if (
    REUSE_GUARD_ENABLED &&
    (mode === "sync" || mode === "async") &&
    !dryRun &&
    hasExplicitSessionId &&
    !existingSession &&
    args.reset_session !== true &&
    !isParallelFanOut &&
    !isFreeOrNoCache
  ) {
    const requestedSessionId = String(args.session_id).trim();
    const sibling = findWarmSiblingSession(requestedSessionId, modelKey, allFileSpecs, convId);
    if (sibling) {
      const now = Date.now();
      const nudges = readJsonState(REUSE_NUDGES_FILE);
      for (const [k, ts] of Object.entries(nudges)) {
        if (typeof ts !== "number" || now - ts > STATE_TTL_MS) {
          delete nudges[k];
        }
      }
      const nudgeKey = `${convId || "no-conv"}::${requestedSessionId}`;
      const prevNudge = nudges[nudgeKey];
      if (!(typeof prevNudge === "number" && now - prevNudge < SIBLING_MAX_AGE_MS)) {
        nudges[nudgeKey] = now;
        writeJsonState(REUSE_NUDGES_FILE, nudges);
        const promptPart =
          sibling.lastPromptTokens > 0 ? `, ~${Math.round(sibling.lastPromptTokens / 1000)}K prompt` : "";
        const chatPart = sibling.sameChat ? ", same chat" : "";
        process.stdout.write(
          JSON.stringify({
            decision: "deny",
            reason: `Session "${requestedSessionId}" is new, but lane "${sibling.id}" (same model${chatPart}, ${sibling.turns} turn${sibling.turns === 1 ? "" : "s"}${promptPart}, ${sibling.ageMin}m ago) is warm. Reuse session_id:"${sibling.id}" (send the new stage as the next prompt). If a separate lane is intended, repeat this exact call.`,
          })
        );
        return;
      }
    }
  }

  let matchedAutoSession = null;
  if (
    AUTO_SESSION_ENABLED &&
    autoSessionModeOk &&
    !hasExplicitSessionId &&
    args.reset_session !== true &&
    !isFreeOrNoCache
  ) {
    const argSys = typeof args.system === "string" ? args.system : "";
    let autoId = null;
    let autoSession = null;
    const isTinyOneOff = rawPromptBytes < 2048 && fileCount === 0;
    if (AUTO_POOL_ENABLED && !dryRun && !isTinyOneOff) {
      const claimed = claimPoolSessionId(payload, modelKey, argSys, { reservePrimary: isParallelFanOut });
      if (claimed) {
        autoId = claimed.id;
        autoSession = claimed.session;
      }
    } else if (!isParallelFanOut) {
      autoId = deriveAutoSessionId(payload, modelKey);
      autoSession = autoId ? loadSessionSafe(autoId) : null;
    }
    if (autoId && (autoSession || !isTinyOneOff)) {
      const storedSys = typeof autoSession?.system === "string" ? autoSession.system : "";
      const systemConflicts = Boolean(autoSession && argSys.length > 0 && argSys !== storedSys);
      if (!systemConflicts) {
        overwrite.session_id = autoId;
        if (autoSession) {
          matchedAutoSession = autoSession;
          estRequestBytes += estimateSessionHistoryBytes(autoSession);
          if (
            fileCount > 0 &&
            ((Array.isArray(autoSession.attached_files) && autoSession.attached_files.length > 0) ||
              (autoSession.attached_meta && Object.keys(autoSession.attached_meta).length > 0))
          ) {
            const autoAttachEst = estimateAttachmentBytes(
              allFileSpecs,
              autoSession.attached_files,
              autoSession.attached_stamps,
              autoSession.attached_meta,
              { freeze: freezeAttachments }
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
  if (dryRun) {
    process.stdout.write(Object.keys(overwrite).length ? JSON.stringify({ decision: "allow", overwrite }) : FAIL_OPEN);
    return;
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

  const defaultEffortRaw = entry?.defaultReasoningEffort || config?.defaultReasoningEffort || "";
  const defaultEffort = typeof defaultEffortRaw === "string" ? defaultEffortRaw.trim().toLowerCase() : "";
  const pinnedEffortRaw = existingSession?.lastReasoningEffort || matchedAutoSession?.lastReasoningEffort || "";
  const pinnedEffort = typeof pinnedEffortRaw === "string" ? pinnedEffortRaw.trim().toLowerCase() : "";
  const policyEffort = effort || pinnedEffort || defaultEffort;

  if (mode === "sync" || mode === "manage") {
    if (totalBytes >= 40_000 || ((policyEffort === "xhigh" || policyEffort === "max") && fileCount > 0)) {
      process.stdout.write(JSON.stringify({ decision: "deny", reason: DENY_REASON }));
      return;
    }

    // Do not downgrade reasoning_effort away from an existing session's pinned lastReasoningEffort (preserves KV cache bucket).
    if (!pinnedEffort) {
      if (effort === "xhigh" || effort === "max") {
        overwrite.reasoning_effort = totalBytes >= 12_000 || fileCount >= 2 ? "medium" : "high";
      } else if (effort === "high" && (totalBytes >= 12_000 || fileCount >= 2)) {
        overwrite.reasoning_effort = "medium";
      } else if (!effort && (totalBytes >= 6_000 || fileCount >= 2)) {
        overwrite.reasoning_effort = "medium";
      }
    }
  }

  const effectiveEffort = overwrite.reasoning_effort || policyEffort;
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

  if (convId && (mode === "sync" || mode === "async")) {
    const effectiveSessionId =
      overwrite.session_id || (hasExplicitSessionId ? String(args.session_id).trim() : "");
    if (effectiveSessionId) {
      recordSessionOwner(effectiveSessionId, convId, modelKey);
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
