import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { gitIgnoredAttachments, isSensitiveAttachment } from "./attachment-policy.mjs";
import {
  MAX_SNAPSHOT_FILE_BYTES,
  computeUnifiedDiff,
  deleteSessionSnapshots,
  formatDiffBlock,
  getMaxDiffChain,
  normalizeLf,
  readSessionSnapshots,
  sha256Text,
  shouldFallbackToFull,
  writeSessionSnapshots,
} from "./file-diff.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH =
  (process.env.EXTERNAL_MODELS_CONFIG_PATH || "").trim() || path.join(__dirname, "gateways.json");
const PANEL_HTML_PATH = path.join(__dirname, "panel.html");
const DATA_DIR = path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "external-models");
const JOBS_DIR =
  (process.env.EXTERNAL_MODELS_JOBS_DIR || "").trim() || path.join(DATA_DIR, "jobs");
const OUTPUTS_DIR =
  (process.env.EXTERNAL_MODELS_OUTPUTS_DIR || "").trim() || path.join(DATA_DIR, "outputs");
const USAGE_FILE =
  (process.env.EXTERNAL_MODELS_USAGE_FILE || "").trim() || path.join(DATA_DIR, "usage.jsonl");
const SESSIONS_DIR =
  (process.env.EXTERNAL_MODELS_SESSIONS_DIR || "").trim() ||
  ((process.env.EXTERNAL_MODELS_USAGE_FILE || "").trim()
    ? path.join(path.dirname(process.env.EXTERNAL_MODELS_USAGE_FILE.trim()), "sessions")
    : path.join(DATA_DIR, "sessions"));
const SPILL_THRESHOLD_BYTES = (() => {
  const raw = (process.env.EXTERNAL_MODELS_SPILL_BYTES || "").trim();
  if (raw === "") return 10_240;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 10_240;
})();
const OUTPUT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STORED_OUTPUTS = 500;
const USAGE_MAX_LINES = 5000;
const USAGE_KEEP_LINES = 3000;
const SESSION_STARTED_AT = new Date().toISOString();
const SESSION_ID = `${process.pid}-${Date.now().toString(36)}`;
const MAX_WAIT_SECONDS = 150;
function parseEnvWaitSeconds(envName, fallback) {
  const raw = (process.env[envName] || "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.min(MAX_WAIT_SECONDS, Math.trunc(n))) : fallback;
}
const DEFAULT_START_WAIT_SECONDS = parseEnvWaitSeconds("EXTERNAL_MODELS_START_WAIT_SECONDS", 135);
const DEFAULT_GET_WAIT_SECONDS = parseEnvWaitSeconds("EXTERNAL_MODELS_POLL_WAIT_SECONDS", 120);
const APP_URI = "ui://external-models/panel.html";
const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504, 520, 522, 523, 524]);
const PROVIDER_DEAD_STATUSES = new Set([401, 402, 403]);
const KEEPALIVE_DEAD_STATUSES = new Set([400, 401, 402, 403, 422]);
const QUOTA_EXHAUSTED_RX = /quota.*exhausted|exhausted.*quota|insufficient_quota|out of quota|credit.*exhausted|billing.*limit|exceeded your current quota/i;
const KEEPALIVE_ENABLED = ["1", "true"].includes(
  (process.env.EXTERNAL_MODELS_KEEPALIVE || "").trim().toLowerCase()
);
const KEEPALIVE_INTERVAL_MS = (() => {
  const raw = (process.env.EXTERNAL_MODELS_KEEPALIVE_INTERVAL_MS || "").trim();
  if (raw === "") return 210_000;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 210_000;
})();
const KEEPALIVE_MAX_PINGS = (() => {
  const raw = (process.env.EXTERNAL_MODELS_KEEPALIVE_MAX_PINGS || "").trim();
  if (raw === "") return 5;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.min(8, Math.trunc(n))) : 5;
})();
const KEEPALIVE_MIN_PROMPT_TOKENS = 1024;
const KEEPALIVE_MAX_INPUT_TOKENS = (() => {
  const raw = Number(process.env.EXTERNAL_MODELS_KEEPALIVE_MAX_INPUT_TOKENS ?? 64_000);
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : 64_000;
})();
const KEEPALIVE_TIMEOUT_MS = 15_000;
const DEFAULT_SESSION_TTL_HOURS = 24;
const SESSION_TTL_HOURS = (() => {
  const raw = (process.env.EXTERNAL_MODELS_SESSION_TTL_HOURS || "").trim();
  if (raw === "") return DEFAULT_SESSION_TTL_HOURS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_SESSION_TTL_HOURS;
})();
const SESSION_TTL_MS = SESSION_TTL_HOURS > 0 ? Math.round(SESSION_TTL_HOURS * 60 * 60 * 1000) : 0;
const AUTO_PRUNE_MIN_INTERVAL_MS = 5 * 60 * 1000;
const MAX_STORED_JOBS = 200;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const SYNC_DEADLINE_MS = 165_000;
const ASYNC_DEADLINE_MS = 15 * 60 * 1000;
const ASYNC_DISPATCHER_TIMEOUT_MS = Math.max(ASYNC_DEADLINE_MS + 5 * 60 * 1000, 20 * 60 * 1000);
const ASYNC_CONNECT_TIMEOUT_MS = 30_000;
const SYNC_SESSION_LOCK_WAIT_MS = (() => {
  const n = Number((process.env.EXTERNAL_MODELS_SYNC_LOCK_WAIT_MS || "").trim() || 10_000);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 10_000;
})();
const jobs = new Map();
const diskJobCache = new Map();
const sessions = new Map();
// session_id -> mtimeMs of the on-disk JSON backing the cached in-memory copy (detects writes by other server processes)
const sessionDiskMtimes = new Map();
const sessionDiskSizes = new Map();
const sessionLocks = new Map();
const keepaliveTimers = new Map();
const keepaliveDead = new Set();
const keepaliveCooldownUntil = new Map();
const promptCacheKeyRejected = new Set();
const promptCacheRetentionRejected = new Set();
const reasoningEffortRejected = new Set();
const SESSION_ID_RX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
let lastSessionPruneAt = 0;
let sessionPruneInFlight = null;
let lastJobsPruneAt = 0;
let jobsPruneInFlight = null;

let asyncDispatcherPromise = null;
async function getAsyncDispatcher() {
  if (!asyncDispatcherPromise) {
    asyncDispatcherPromise = (async () => {
      try {
        const undici = await import("undici");
        if (typeof undici?.Agent === "function") {
          return new undici.Agent({
            headersTimeout: ASYNC_DISPATCHER_TIMEOUT_MS,
            bodyTimeout: ASYNC_DISPATCHER_TIMEOUT_MS,
            connect: { timeout: ASYNC_CONNECT_TIMEOUT_MS },
          });
        }
      } catch {
        // Fall through to Node's built-in undici globalDispatcher
      }
      try {
        let globalDisp =
          globalThis[Symbol.for("undici.globalDispatcher.1")] ||
          globalThis[Symbol.for("undici.globalDispatcher.2")];
        if (!globalDisp) {
          await fetch("http://0.0.0.0:0", { signal: AbortSignal.abort() }).catch(() => {});
          globalDisp =
            globalThis[Symbol.for("undici.globalDispatcher.1")] ||
            globalThis[Symbol.for("undici.globalDispatcher.2")];
        }
        const AgentCtor = globalDisp?.constructor;
        if (typeof AgentCtor === "function") {
          return new AgentCtor({
            headersTimeout: ASYNC_DISPATCHER_TIMEOUT_MS,
            bodyTimeout: ASYNC_DISPATCHER_TIMEOUT_MS,
            connect: { timeout: ASYNC_CONNECT_TIMEOUT_MS },
          });
        }
      } catch {
        // Fall back to default fetch dispatcher
      }
      process.stderr.write(
        "[external-models] Warning: Could not create long-timeout undici Agent; falling back to default fetch dispatcher (300s header timeout).\n"
      );
      return undefined;
    })();
  }
  return asyncDispatcherPromise;
}

function loadConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      throw new Error(
        `Config file not found at ${CONFIG_PATH}. Copy dist/gateways.example.json to dist/gateways.json and add your API keys.`
      );
    }
    throw err;
  }
  return JSON.parse(raw);
}

function normalizedGateway(raw) {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) return null;
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function credentialId(key) {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 24);
}

function sharedGatewayKeys(config, baseUrl) {
  const url = normalizedGateway(baseUrl);
  const values = url && config.gatewayCredentials?.[url];
  return Array.isArray(values) ? values.filter((key) => typeof key === "string" && key.trim()) : [];
}

function gatewayKeys(config, entry) {
  const primary = typeof entry?.apiKey === "string" ? entry.apiKey.trim() : "";
  return [...new Set([primary, ...sharedGatewayKeys(config, entry?.baseUrl)].filter(Boolean))];
}

function preferredGatewayKeys(config, entry, preferredId) {
  const keys = gatewayKeys(config, entry);
  const index = preferredId ? keys.findIndex((key) => credentialId(key) === preferredId) : -1;
  if (index > 0) keys.unshift(...keys.splice(index, 1));
  return keys;
}

function saveConfig(config) {
  const payload = JSON.stringify(config, null, 2) + "\n";
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, payload, "utf8");
  try {
    fs.renameSync(tmp, CONFIG_PATH);
  } catch {
    fs.writeFileSync(CONFIG_PATH, payload, "utf8");
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore temp file cleanup error
    }
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  send({ jsonrpc: "2.0", id, error: err });
}

function sendNotification(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

function jobFilePath(jobId) {
  const safeId = String(jobId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  return safeId ? path.join(JOBS_DIR, `${safeId}.json`) : "";
}

// ---------------------------------------------------------------------------
// Persistent Prefix-Cached Chat Sessions
// ---------------------------------------------------------------------------

function validateSessionId(raw) {
  if (typeof raw !== "string") {
    throw new Error("session_id must be a non-empty string.");
  }
  const id = raw.trim();
  if (!id || id.includes("..") || !SESSION_ID_RX.test(id)) {
    throw new Error(
      `Invalid session_id "${raw}". Use 1-80 characters matching [a-zA-Z0-9._-] without ".." or path separators.`
    );
  }
  return id;
}

function sessionFilePath(sessionId) {
  const id = validateSessionId(sessionId);
  const baseDir = path.resolve(SESSIONS_DIR);
  const fp = path.resolve(baseDir, `${id}.json`);
  if (!fp.startsWith(baseDir + path.sep)) {
    throw new Error(`Invalid session_id path traversal: "${sessionId}"`);
  }
  return fp;
}

// opts.waitMs > 0 bounds how long to wait for an in-flight turn on the same session; on timeout throws opts.busyError()
// without ever running fn (so a caller that already gave up can never commit an orphaned turn later).
async function withSessionLock(sessionId, fn, opts = {}) {
  const id = validateSessionId(sessionId);
  const prev = sessionLocks.get(id) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  const tail = prev.catch(() => {}).then(() => next);
  sessionLocks.set(id, tail);
  const cleanup = () => {
    if (sessionLocks.get(id) === tail) {
      sessionLocks.delete(id);
    }
  };
  if (opts.waitMs > 0) {
    let timer;
    const acquired = await Promise.race([
      prev.catch(() => {}).then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), opts.waitMs);
      }),
    ]);
    clearTimeout(timer);
    if (!acquired) {
      release();
      void tail.then(cleanup);
      throw opts.busyError ? opts.busyError(id) : new Error(`Session "${id}" is busy.`);
    }
  } else {
    await prev.catch(() => {});
  }
  try {
    return await fn();
  } finally {
    release();
    cleanup();
  }
}

function sessionBusyError(id) {
  const running = [...jobs.values()].filter((j) => j.status === "running" && j.sessionId === id).map((j) => j.id);
  const jobHint = running.length
    ? ` Running job(s): ${running.join(", ")} — wait via get_external_task({ job_ids: ${JSON.stringify(running)}, wait_seconds: 120 }) first,`
    : " Wait for it to finish first,";
  return new Error(
    `Session "${id}" is busy with another in-flight turn (waited ${Math.round(SYNC_SESSION_LOCK_WAIT_MS / 1000)}s).${jobHint} or use start_external_task (queues behind it), or a different session_id.`
  );
}

function stripReasoningBlocks(text) {
  return String(text ?? "")
    .replace(/<reasoning>[\s\S]*?<\/reasoning>\s*/gi, "")
    .trim();
}

const SESSION_FILE_LOCK_STALE_MS = 10_000;
const SESSION_FILE_LOCK_TIMEOUT_MS = 15_000;

async function withSessionFileLock(sessionId, fn, opts = {}) {
  const id = validateSessionId(sessionId);
  const fp = sessionFilePath(id);
  const lockPath = `${fp}.lock`;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : SESSION_FILE_LOCK_TIMEOUT_MS;
  const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : SESSION_FILE_LOCK_STALE_MS;
  const lockToken = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  await fsp.mkdir(SESSIONS_DIR, { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  let delayMs = 20;
  while (true) {
    try {
      const fh = await fsp.open(lockPath, "wx");
      try {
        await fh.writeFile(`${lockToken}\n`, "utf8").catch(() => {});
      } finally {
        await fh.close().catch(() => {});
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const st = await fsp.stat(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          await fsp.unlink(lockPath).catch(() => {});
          continue;
        }
      } catch (statErr) {
        if (statErr?.code === "ENOENT") continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring file lock for session "${id}"`);
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(250, delayMs * 2);
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      const current = await fsp.readFile(lockPath, "utf8").catch(() => "");
      if (current === `${lockToken}\n`) {
        await fsp.unlink(lockPath).catch(() => {});
      }
    }
  }
}

function normalizeMetaEntry(raw, isSlice = false) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const intOrNull = (v) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
  const strOrNull = (v) => (typeof v === "string" && v.length > 0 ? v : null);
  const out = {
    stamp: strOrNull(raw.stamp),
    sha256: strOrNull(raw.sha256),
    totalLines: intOrNull(raw.totalLines),
    bytes: intOrNull(raw.bytes),
    baseMsgIdx: intOrNull(raw.baseMsgIdx),
    lastMsgIdx: intOrNull(raw.lastMsgIdx),
    diffChainLen: intOrNull(raw.diffChainLen) ?? 0,
    diffMsgIdxs: Array.isArray(raw.diffMsgIdxs)
      ? raw.diffMsgIdxs.filter((n) => typeof n === "number" && Number.isInteger(n) && n >= 0)
      : [],
    snapshotKey: strOrNull(raw.snapshotKey),
    anchorSnapshotKey: strOrNull(raw.anchorSnapshotKey),
    anchorSha256: strOrNull(raw.anchorSha256),
  };
  if (isSlice) {
    const start = intOrNull(raw.start);
    const end = intOrNull(raw.end);
    if (!start || !end || start < 1 || end < start) return null;
    out.start = start;
    out.end = end;
  }
  return out;
}

function synthesizeAttachedMeta(attachedFiles, attachedStamps) {
  const meta = {};
  const stamps = attachedStamps && typeof attachedStamps === "object" ? attachedStamps : {};
  for (const rawSpec of Array.isArray(attachedFiles) ? attachedFiles : []) {
    const cleaned = String(rawSpec || "").trim().replace(/\\/g, "/");
    if (!cleaned) continue;
    const parsed = parseFileSpec(cleaned);
    const fk = parsed.filePath.replace(/\\/g, "/").toLowerCase();
    if (!fk) continue;
    if (!meta[fk]) meta[fk] = {};
    const stamp = typeof stamps[fk] === "string" && stamps[fk] ? stamps[fk] : null;
    if (parsed.start !== null && parsed.end !== null) {
      if (!meta[fk].slices) meta[fk].slices = {};
      const key = `${parsed.start}-${parsed.end}`;
      meta[fk].slices[key] = {
        start: parsed.start,
        end: parsed.end,
        stamp,
        sha256: null,
        totalLines: null,
        bytes: null,
        baseMsgIdx: null,
        lastMsgIdx: null,
        diffChainLen: 0,
        diffMsgIdxs: [],
        snapshotKey: null,
        anchorSnapshotKey: null,
        anchorSha256: null,
      };
    } else {
      meta[fk].full = {
        stamp,
        sha256: null,
        totalLines: null,
        bytes: null,
        baseMsgIdx: null,
        lastMsgIdx: null,
        diffChainLen: 0,
        diffMsgIdxs: [],
        snapshotKey: null,
        anchorSnapshotKey: null,
        anchorSha256: null,
      };
    }
  }
  return meta;
}

function normalizeAttachedMeta(rawMeta, attachedFiles, attachedStamps) {
  if (rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta) && Object.keys(rawMeta).length > 0) {
    const out = {};
    for (const [k, v] of Object.entries(rawMeta)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const fk = String(k).replace(/\\/g, "/").toLowerCase();
      if (!fk) continue;
      const entry = {};
      if (v.full) {
        const nf = normalizeMetaEntry(v.full, false);
        if (nf) entry.full = nf;
      }
      if (v.slices && typeof v.slices === "object" && !Array.isArray(v.slices)) {
        const slices = {};
        for (const [sk, sv] of Object.entries(v.slices)) {
          const ns = normalizeMetaEntry(sv, true);
          if (ns) slices[`${ns.start}-${ns.end}`] = ns;
        }
        if (Object.keys(slices).length > 0) entry.slices = slices;
      }
      if (entry.full || entry.slices) out[fk] = entry;
    }
    if (Object.keys(out).length > 0) return out;
  }
  return synthesizeAttachedMeta(attachedFiles, attachedStamps);
}

function cloneAttachedMeta(meta) {
  const out = {};
  if (!meta || typeof meta !== "object") return out;
  for (const [fk, v] of Object.entries(meta)) {
    if (!v || typeof v !== "object") continue;
    const entry = {};
    if (v.full) {
      entry.full = { ...v.full, diffMsgIdxs: Array.isArray(v.full.diffMsgIdxs) ? [...v.full.diffMsgIdxs] : [] };
    }
    if (v.slices && typeof v.slices === "object") {
      const slices = {};
      for (const [sk, sv] of Object.entries(v.slices)) {
        slices[sk] = { ...sv, diffMsgIdxs: Array.isArray(sv.diffMsgIdxs) ? [...sv.diffMsgIdxs] : [] };
      }
      if (Object.keys(slices).length > 0) entry.slices = slices;
    }
    if (entry.full || entry.slices) out[fk] = entry;
  }
  return out;
}

function collectActiveSnapshotKeys(attachedMeta) {
  const keys = new Set();
  if (!attachedMeta || typeof attachedMeta !== "object") return keys;
  for (const entry of Object.values(attachedMeta)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.full?.snapshotKey) keys.add(entry.full.snapshotKey);
    if (entry.full?.anchorSnapshotKey) keys.add(entry.full.anchorSnapshotKey);
    if (entry.slices && typeof entry.slices === "object") {
      for (const s of Object.values(entry.slices)) {
        if (s?.snapshotKey) keys.add(s.snapshotKey);
        if (s?.anchorSnapshotKey) keys.add(s.anchorSnapshotKey);
      }
    }
  }
  return keys;
}

function pruneEvictedSnapshotKeys(attachedMeta, keptKeys) {
  if (!attachedMeta || typeof attachedMeta !== "object" || !(keptKeys instanceof Set)) return;
  const check = (e) => {
    if (!e) return;
    if (e.snapshotKey && !keptKeys.has(e.snapshotKey)) e.snapshotKey = null;
    if (e.anchorSnapshotKey && !keptKeys.has(e.anchorSnapshotKey)) e.anchorSnapshotKey = null;
  };
  for (const entry of Object.values(attachedMeta)) {
    if (!entry || typeof entry !== "object") continue;
    check(entry.full);
    if (entry.slices) {
      for (const s of Object.values(entry.slices)) check(s);
    }
  }
}

function syncLegacyFieldsFromMeta(attachedMeta, prevAttachedFiles = []) {
  // Preserve original casing for known paths where possible
  const displayByKey = new Map();
  for (const raw of Array.isArray(prevAttachedFiles) ? prevAttachedFiles : []) {
    const cleaned = String(raw || "").trim().replace(/\\/g, "/");
    if (!cleaned) continue;
    const parsed = parseFileSpec(cleaned);
    const fk = parsed.filePath.toLowerCase();
    if (!displayByKey.has(fk)) displayByKey.set(fk, parsed.filePath);
  }
  const files = [];
  const stamps = {};
  for (const [fk, entry] of Object.entries(attachedMeta || {})) {
    if (!entry || typeof entry !== "object") continue;
    const displayPath = displayByKey.get(fk) || fk;
    if (entry.full) {
      files.push(displayPath);
      if (entry.full.stamp) stamps[fk] = entry.full.stamp;
    }
    if (entry.slices && typeof entry.slices === "object") {
      const sliceEntries = Object.values(entry.slices);
      for (const s of sliceEntries) {
        files.push(`${displayPath}:${s.start}-${s.end}`);
      }
      if (!entry.full && sliceEntries.length > 0) {
        const distinctStamps = [...new Set(sliceEntries.map((s) => s.stamp).filter(Boolean))];
        if (distinctStamps.length === 1) {
          stamps[fk] = distinctStamps[0];
        } else if (distinctStamps.length > 1) {
          stamps[fk] = distinctStamps[0];
        }
      }
    }
  }
  return { attached_files: files, attached_stamps: stamps };
}

function normalizeSessionRecord(raw, fallbackId) {
  if (!raw || typeof raw !== "object") return null;
  const sid = typeof raw.session_id === "string" && raw.session_id.trim() ? raw.session_id.trim() : fallbackId;
  if (!sid || sid.includes("..") || !SESSION_ID_RX.test(sid)) return null;
  const now = new Date().toISOString();
  const messages = Array.isArray(raw.messages)
    ? raw.messages
        .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
        .map((m) => ({ role: m.role, content: m.content }))
    : [];
  const attachedFiles = Array.isArray(raw.attached_files)
    ? raw.attached_files.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  const attachedStamps = {};
  if (raw.attached_stamps && typeof raw.attached_stamps === "object" && !Array.isArray(raw.attached_stamps)) {
    for (const [k, v] of Object.entries(raw.attached_stamps)) {
      if (typeof v === "string" && v) attachedStamps[String(k).replace(/\\/g, "/").toLowerCase()] = v;
    }
  }
  const attachedMeta = normalizeAttachedMeta(raw.attached_meta, attachedFiles, attachedStamps);
  let model = typeof raw.model === "string" ? raw.model : "";
  if (model) {
    try {
      const models = loadConfig().models || {};
      if (!models[model]) {
        const matchedAlias = Object.keys(models).find((k) => models[k]?.model === model);
        if (matchedAlias) model = matchedAlias;
      }
    } catch {
      // ignore config read error during normalization
    }
  }
  return {
    session_id: sid,
    model,
    requestedModel: typeof raw.requestedModel === "string" ? raw.requestedModel : model,
    credentialId: typeof raw.credentialId === "string" ? raw.credentialId : null,
    revision: typeof raw.revision === "string" ? raw.revision : null,
    cacheAnchor: Object.hasOwn(raw, "cacheAnchor") ? raw.cacheAnchor : undefined,
    lastReasoningEffort:
      typeof raw.lastReasoningEffort === "string" && raw.lastReasoningEffort.trim()
        ? raw.lastReasoningEffort.trim().toLowerCase()
        : null,
    lastPromptTokens:
      Number.isFinite(Number(raw.lastPromptTokens)) && Number(raw.lastPromptTokens) >= 0
        ? Math.trunc(Number(raw.lastPromptTokens))
        : 0,
    upstreamModel: typeof raw.upstreamModel === "string" && raw.upstreamModel ? raw.upstreamModel : null,
    system: typeof raw.system === "string" && raw.system.length > 0 ? raw.system : null,
    messages,
    attached_files: attachedFiles,
    attached_stamps: attachedStamps,
    attached_meta: attachedMeta,
    cachedTokens: Number.isFinite(Number(raw.cachedTokens)) && Number(raw.cachedTokens) >= 0 ? Math.trunc(Number(raw.cachedTokens)) : 0,
    totalPromptTokens: Number.isFinite(Number(raw.totalPromptTokens)) && Number(raw.totalPromptTokens) >= 0 ? Math.trunc(Number(raw.totalPromptTokens)) : 0,
    lastCachedTokens: Number.isFinite(Number(raw.lastCachedTokens)) && Number(raw.lastCachedTokens) >= 0 ? Math.trunc(Number(raw.lastCachedTokens)) : 0,
    createdAt: typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : now,
  };
}

function summarizeSession(s) {
  const updatedTs = s.updatedAt ? Date.parse(s.updatedAt) : NaN;
  const ageMinutes = Number.isFinite(updatedTs)
    ? Math.max(0, Math.round((Date.now() - updatedTs) / 60_000))
    : null;
  const cachedTokens = Number(s.cachedTokens) || 0;
  const totalPromptTokens = Number(s.totalPromptTokens) || 0;
  const lastPromptTokens = Number(s.lastPromptTokens) || 0;
  const lastCachedTokens = Number(s.lastCachedTokens) || 0;
  const cacheRatePct = totalPromptTokens > 0 ? Math.round((cachedTokens / totalPromptTokens) * 1000) / 10 : null;
  const lastCacheRatePct = lastPromptTokens > 0 ? Math.round((lastCachedTokens / lastPromptTokens) * 1000) / 10 : null;
  return {
    session_id: s.session_id,
    model: s.model,
    requestedModel: s.requestedModel || s.model,
    upstreamModel: s.upstreamModel ?? null,
    system: s.system ?? null,
    messageCount: Array.isArray(s.messages) ? s.messages.length : 0,
    attachedFilesCount: Array.isArray(s.attached_files) ? s.attached_files.length : 0,
    attached_files: Array.isArray(s.attached_files) ? [...s.attached_files] : [],
    cachedTokens,
    totalPromptTokens,
    cacheRatePct,
    lastPromptTokens,
    lastCachedTokens,
    lastCacheRatePct,
    ageMinutes,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

const SIBLING_SESSION_MAX_AGE_MS = 3 * 60 * 60 * 1000;
const SIBLING_STOP_WORDS_RX =
  /^(?:audit|review|rereview|recheck|fix|fixes|check|pass\d*|part\d*|phase\d*|stage\d*|step\d*|p\d+|v\d+|final|new|tmp|temp|test|chat|auto|lane|session|model|\d+)$/i;

function normalizeSiblingFilePath(spec) {
  if (typeof spec !== "string") return "";
  const stripped = spec.trim().replace(/:\d+(?:-\d+)?$/, "");
  if (!stripped) return "";
  return stripped.replace(/\\/g, "/").toLowerCase();
}

function siblingDirPath(normPath) {
  if (!normPath) return "";
  const idx = normPath.lastIndexOf("/");
  if (idx <= 0) return "";
  const dir = normPath.slice(0, idx);
  // Skip bare drive roots like "c:" or "/"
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

function getBusySessionIds() {
  const busy = new Set();
  for (const sid of sessionLocks.keys()) busy.add(sid);
  for (const j of jobs.values()) {
    if (j && j.status === "running") {
      if (j.sessionId) busy.add(j.sessionId);
      if (j.chatSessionId) busy.add(j.chatSessionId);
    }
  }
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
        // ignore unreadable job file
      }
    }
  } catch {
    // ignore missing JOBS_DIR
  }
  return busy;
}

function findSiblingSessions(sessionId, modelKey, fileMeta) {
  if (!sessionId || !modelKey) return [];
  let entries;
  try {
    entries = fs.readdirSync(SESSIONS_DIR);
  } catch {
    return [];
  }
  const now = Date.now();
  const busy = getBusySessionIds();
  const reqFiles = new Set();
  const reqDirs = new Set();
  for (const spec of fileMeta?.newlyAttached || []) {
    const p = normalizeSiblingFilePath(spec);
    if (!p) continue;
    reqFiles.add(p);
    const d = siblingDirPath(p);
    if (d) reqDirs.add(d);
  }
  const reqTokens = significantSessionTokens(sessionId, modelKey);
  const siblings = [];

  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const candId = name.slice(0, -5);
    if (!candId || candId === sessionId || busy.has(candId)) continue;
    const fp = path.join(SESSIONS_DIR, name);
    let st;
    try {
      st = fs.statSync(fp);
    } catch {
      continue;
    }
    if (now - st.mtimeMs >= SIBLING_SESSION_MAX_AGE_MS) continue;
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

    let matched = false;
    if (reqFiles.size > 0 && Array.isArray(cand.attached_files) && cand.attached_files.length > 0) {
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
    siblings.push({
      id: candId,
      turns,
      lastPromptTokens: Number(cand.lastPromptTokens) || 0,
      ageMin: Math.max(0, Math.round((now - refTs) / 60_000)),
      _ts: refTs,
    });
  }

  siblings.sort((a, b) => b._ts - a._ts);
  return siblings.slice(0, 3).map(({ _ts, ...rest }) => rest);
}

function sessionRevision(session) {
  return session?.revision || session?.updatedAt || null;
}

async function persistSession(session) {
  const fp = sessionFilePath(session.session_id);
  const revision = crypto.randomUUID();
  const serializable = {
    session_id: session.session_id,
    model: session.model,
    requestedModel: session.requestedModel,
    credentialId: session.credentialId,
    cacheAnchor: session.cacheAnchor,
    ...(session.lastReasoningEffort ? { lastReasoningEffort: session.lastReasoningEffort } : {}),
    ...(session.lastPromptTokens > 0 ? { lastPromptTokens: session.lastPromptTokens } : {}),
    revision,
    ...(session.upstreamModel ? { upstreamModel: session.upstreamModel } : {}),
    system: session.system ?? null,
    messages: session.messages,
    attached_files: session.attached_files,
    attached_stamps: session.attached_stamps || {},
    attached_meta: session.attached_meta || {},
    cachedTokens: Number(session.cachedTokens) || 0,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
  const payload = JSON.stringify(serializable, null, 2) + "\n";
  await fsp.mkdir(SESSIONS_DIR, { recursive: true });
  const tmp = `${fp}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
  await fsp.writeFile(tmp, payload, "utf8");
  let renamed = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fsp.rename(tmp, fp);
      renamed = true;
      break;
    } catch (err) {
      if ((err?.code === "EPERM" || err?.code === "EBUSY") && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 30 * (attempt + 1)));
        continue;
      }
      break;
    }
  }
  if (!renamed) {
    await fsp.writeFile(fp, payload, "utf8");
    await fsp.unlink(tmp).catch(() => {});
  }
  session.revision = revision;
  try {
    const stAfter = await fsp.stat(fp);
    sessionDiskMtimes.set(session.session_id, stAfter.mtimeMs);
    sessionDiskSizes.set(session.session_id, stAfter.size);
  } catch {
    sessionDiskMtimes.delete(session.session_id);
    sessionDiskSizes.delete(session.session_id);
  }
}

// Returns the cached session unless its JSON on disk was changed (or deleted) by another server process / window.
async function loadSession(sessionId, reload = false) {
  const id = validateSessionId(sessionId);
  const fp = sessionFilePath(id);
  const cached = sessions.get(id) || null;
  let st;
  try {
    st = await fsp.stat(fp);
  } catch (err) {
    if (err?.code === "ENOENT") {
      sessions.delete(id);
      sessionDiskMtimes.delete(id);
      sessionDiskSizes.delete(id);
      return null;
    }
    if (reload) throw err;
    return cached;
  }
  if (!reload && cached && sessionDiskMtimes.get(id) === st.mtimeMs && sessionDiskSizes.get(id) === st.size) return cached;
  try {
    const raw = await fsp.readFile(fp, "utf8");
    const parsed = normalizeSessionRecord(JSON.parse(raw), id);
    if (!parsed) {
      if (reload) throw new Error("Cannot safely update an invalid session record.");
      return cached;
    }
    sessions.set(id, parsed);
    sessionDiskMtimes.set(id, st.mtimeMs);
    sessionDiskSizes.set(id, st.size);
    return parsed;
  } catch (error) {
    if (reload && error?.code !== "ENOENT") throw error;
    return reload ? null : cached;
  }
}

function hasRunningSessionJob(sessionId) {
  for (const j of jobs.values()) {
    if (j.status === "running" && j.sessionId === sessionId) return true;
  }
  return false;
}

function isSessionActive(sessionId) {
  return sessionLocks.has(sessionId) || hasRunningSessionJob(sessionId);
}

function parseMaxAgeHours(raw, fallbackHours) {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    return fallbackHours;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error("max_age_hours must be a non-negative number.");
  }
  return n;
}

async function pruneExpiredSessions(ttlMs = SESSION_TTL_MS, opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const force = opts.force === true;
  const effectiveTtlMs = Number.isFinite(ttlMs) ? ttlMs : 0;
  if (effectiveTtlMs <= 0) {
    return {
      prunedCount: 0,
      prunedIds: [],
      skippedActive: 0,
      ttlHours: 0,
      remainingCount: sessions.size,
    };
  }
  if (!force) {
    if (sessionPruneInFlight) return sessionPruneInFlight;
    if (lastSessionPruneAt > 0 && now - lastSessionPruneAt < AUTO_PRUNE_MIN_INTERVAL_MS) {
      return {
        prunedCount: 0,
        prunedIds: [],
        skippedActive: 0,
        ttlHours: Math.round((effectiveTtlMs / 3_600_000) * 1000) / 1000,
        remainingCount: sessions.size,
        throttled: true,
      };
    }
  }

  const run = async () => {
    const candidateIds = new Set(sessions.keys());
    try {
      const entries = await fsp.readdir(SESSIONS_DIR);
      for (const name of entries) {
        if (!name.endsWith(".json") || name.includes(".tmp-")) continue;
        const id = name.slice(0, -5);
        if (!id || id.includes("..") || !SESSION_ID_RX.test(id)) continue;
        candidateIds.add(id);
      }
    } catch {
      // SESSIONS_DIR may not exist yet
    }

    const prunedIds = [];
    let skippedActive = 0;
    for (const id of candidateIds) {
      if (isSessionActive(id)) {
        skippedActive += 1;
        continue;
      }
      const session = await loadSession(id).catch(() => null);
      if (!session) {
        sessions.delete(id);
        sessionDiskMtimes.delete(id);
        continue;
      }
      let ts = Date.parse(session.updatedAt || session.createdAt || "");
      if (!Number.isFinite(ts)) {
        ts = sessionDiskMtimes.get(id) ?? NaN;
      }
      if (!Number.isFinite(ts) || now - ts <= effectiveTtlMs) {
        continue;
      }

      try {
        const outcome = await withSessionLock(
          id,
          async () => {
            if (hasRunningSessionJob(id)) {
              return { pruned: false, active: true };
            }
            const fresh = await loadSession(id).catch(() => null);
            if (!fresh) {
              sessions.delete(id);
              sessionDiskMtimes.delete(id);
              return { pruned: false, active: false };
            }
            let freshTs = Date.parse(fresh.updatedAt || fresh.createdAt || "");
            if (!Number.isFinite(freshTs)) {
              freshTs = sessionDiskMtimes.get(id) ?? NaN;
            }
            if (!Number.isFinite(freshTs) || now - freshTs <= effectiveTtlMs) {
              return { pruned: false, active: false };
            }
            sessions.delete(id);
            sessionDiskMtimes.delete(id);
            cancelKeepalive(id);
            const fp = sessionFilePath(id);
            try {
              await fsp.unlink(fp);
            } catch (err) {
              if (err?.code !== "ENOENT") throw err;
            }
            await deleteSessionSnapshots(SESSIONS_DIR, id);
            return { pruned: true, active: false };
          },
          { waitMs: 1 }
        );
        if (outcome.pruned) {
          prunedIds.push(id);
        } else if (outcome.active) {
          skippedActive += 1;
        }
      } catch {
        // Lock acquired concurrently while deciding to prune — treat as active and skip safely.
        skippedActive += 1;
      }
    }

    for (const id of [...sessionDiskMtimes.keys()]) {
      if (!sessions.has(id)) {
        sessionDiskMtimes.delete(id);
      }
    }

    if (!force || (SESSION_TTL_MS > 0 && effectiveTtlMs <= SESSION_TTL_MS)) {
      lastSessionPruneAt = Date.now();
    }

    return {
      prunedCount: prunedIds.length,
      prunedIds,
      skippedActive,
      ttlHours: Math.round((effectiveTtlMs / 3_600_000) * 1000) / 1000,
      remainingCount: sessions.size,
    };
  };

  if (force) {
    return run();
  }
  sessionPruneInFlight = run().finally(() => {
    sessionPruneInFlight = null;
  });
  return sessionPruneInFlight;
}

async function maybeAutoPruneSessions() {
  if (SESSION_TTL_MS <= 0) return null;
  return pruneExpiredSessions(SESSION_TTL_MS, { force: false });
}

async function loadAllSessions(opts = {}) {
  const onDisk = new Set();
  try {
    const entries = await fsp.readdir(SESSIONS_DIR);
    for (const name of entries) {
      if (!name.endsWith(".json") || name.includes(".tmp-")) continue;
      const id = name.slice(0, -5);
      if (!id || id.includes("..") || !SESSION_ID_RX.test(id)) continue;
      onDisk.add(id);
      await loadSession(id).catch(() => null);
    }
  } catch {
    // SESSIONS_DIR may not exist yet
  }
  for (const id of [...sessions.keys()]) {
    if (!onDisk.has(id)) {
      sessions.delete(id);
      sessionDiskMtimes.delete(id);
    }
  }
  if (opts.skipAutoPrune !== true) {
    await maybeAutoPruneSessions().catch(() => null);
  }
  return [...sessions.values()].sort(
    (a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0)
  );
}

function stripAttachedFileBlocksForSummary(content) {
  return String(content ?? "").replace(
    /=== FILE:\s*([^\r\n]+?)\s*===[\s\S]*?=== END FILE ===/g,
    (_m, label) => `[Attached file: ${String(label || "").trim()}]`
  );
}

function buildExtractiveSummary(olderMessages, attachedFiles = []) {
  const bullets = [];
  const maxPerMsg = 240;
  const maxTotalChars = 2400;

  for (const msg of olderMessages) {
    if (!msg || typeof msg.content !== "string") continue;
    const cleaned = stripAttachedFileBlocksForSummary(msg.content).trim();
    if (!cleaned) continue;

    // Preserve existing bullets if re-compacting an earlier compacted summary pair
    if (msg.role === "user" && cleaned.startsWith("[Compacted conversation summary")) {
      const body = cleaned.replace(/^\[Compacted conversation summary[^\]]*\]\s*/i, "").trim();
      for (const line of body.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        bullets.push(t.startsWith("-") || t.startsWith("*") ? t : `- ${t}`);
      }
      continue;
    }
    if (
      msg.role === "assistant" &&
      /^Understood\.\s+I have the compacted context/i.test(cleaned)
    ) {
      continue;
    }

    const lines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const snippetParts = [];
    let len = 0;
    for (const line of lines) {
      if (snippetParts.length >= 3 || len >= maxPerMsg) break;
      const piece = line.replace(/\s+/g, " ");
      const remaining = maxPerMsg - len;
      snippetParts.push(piece.length > remaining ? `${piece.slice(0, Math.max(0, remaining - 1))}…` : piece);
      len += piece.length + 3;
    }
    const snippet = snippetParts.join(" | ");
    if (snippet) {
      const roleLabel = msg.role === "user" ? "User" : "Assistant";
      bullets.push(`- **${roleLabel}**: ${snippet}`);
    }
  }

  if (Array.isArray(attachedFiles) && attachedFiles.length > 0) {
    const shown = attachedFiles.slice(0, 12).join(", ");
    const more = attachedFiles.length > 12 ? ` (+${attachedFiles.length - 12} more)` : "";
    bullets.push(`- **Previously attached files** (contents dropped by compaction; re-attach to reload): ${shown}${more}`);
  }

  if (bullets.length === 0) {
    return "- Earlier conversation turns condensed.";
  }

  let out = bullets.join("\n");
  if (out.length > maxTotalChars) {
    const head = bullets.slice(0, 4).join("\n");
    const tail = [];
    let budget = Math.max(400, maxTotalChars - head.length - 60);
    for (let i = bullets.length - 1; i >= 4; i -= 1) {
      const b = bullets[i];
      if (b.length + 1 > budget) break;
      tail.unshift(b);
      budget -= b.length + 1;
    }
    out = tail.length > 0
      ? `${head}\n- *(... ${Math.max(1, bullets.length - 4 - tail.length)} earlier entries omitted ...)*\n${tail.join("\n")}`
      : `${out.slice(0, maxTotalChars - 1)}…`;
  }
  return out;
}

function buildCompactionTranscript(olderMessages, maxChars = 24_000) {
  const parts = [];
  for (let i = 0; i < olderMessages.length; i += 1) {
    const m = olderMessages[i];
    if (!m || typeof m.content !== "string") continue;
    const cleaned = stripAttachedFileBlocksForSummary(m.content).trim();
    if (!cleaned) continue;
    const capped = cleaned.length > 2500 ? `${cleaned.slice(0, 2500)}\n...[truncated]` : cleaned;
    parts.push(`[Message ${i + 1} - ${m.role}]:\n${capped}`);
  }
  const joined = parts.join("\n\n");
  if (joined.length <= maxChars) return joined;
  const half = Math.floor((maxChars - 80) / 2);
  return `${joined.slice(0, half)}\n\n...[middle turns omitted for brevity]...\n\n${joined.slice(-half)}`;
}

async function compactSession(sessionId, opts = {}) {
  const id = validateSessionId(sessionId);
  let keepTurns = 2;
  if (opts.keepTurns !== undefined && opts.keepTurns !== null) {
    const n = Number(opts.keepTurns);
    if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
      throw new Error("keep_turns must be a non-negative integer.");
    }
    keepTurns = n;
  }
  const localOnly = opts.localOnly === true;

  return withSessionLock(
    id,
    async () => {
      cancelKeepalive(id);
      const session = await loadSession(id);
      if (!session) {
        throw new Error(`Session not found: "${id}"`);
      }
      const beforeMessages = session.messages.length;
      const beforeChars = session.messages.reduce((acc, m) => acc + String(m?.content || "").length, 0);
      const keepMsgCount = keepTurns * 2;
      const hasAnchor =
        beforeMessages >= 2 &&
        session.messages[0]?.role === "user" &&
        session.messages[1]?.role === "assistant" &&
        !String(session.messages[0]?.content || "").startsWith("[Compacted conversation summary") &&
        String(session.messages[0]?.content || "").includes("=== FILE: ");
      const anchor = hasAnchor ? session.messages.slice(0, 2) : [];
      const bodyStart = anchor.length;

      if (beforeMessages <= bodyStart + keepMsgCount || beforeMessages === 0) {
        return {
          compacted: false,
          session_id: id,
          reason: "Session is already compact",
          mode: "none",
          beforeMessages,
          afterMessages: beforeMessages,
          beforeChars,
          afterChars: beforeChars,
          savedChars: 0,
          summaryPreview: "",
          session: summarizeSession(session),
          _fullSession: session,
        };
      }

      const splitIdx = keepMsgCount > 0 ? beforeMessages - keepMsgCount : beforeMessages;
      const older = session.messages.slice(bodyStart, splitIdx);
      const recent = keepMsgCount > 0 ? session.messages.slice(splitIdx) : [];

      if (
        older.length === 2 &&
        String(older[0]?.content || "").startsWith("[Compacted conversation summary")
      ) {
        return {
          compacted: false,
          session_id: id,
          reason: "Already compacted",
          mode: "none",
          beforeMessages,
          afterMessages: beforeMessages,
          beforeChars,
          afterChars: beforeChars,
          savedChars: 0,
          summaryPreview: "",
          session: summarizeSession(session),
          _fullSession: session,
        };
      }

      const preservedMsgs = [...anchor, ...recent];
      const delta = 2 - older.length; // compactedPair always has length 2
      const preservedFullFileKeys = new Set();
      // Only FULL file blocks (not unified diff or SHIFTED markers) establish a standalone base for legacy entries without baseMsgIdx.
      const fullFileHeaderRx =
        /^=== FILE:\s+(.+?)(?:\s+\((?:lines\s+\d+-\d+\s+of\s+\d+(?:,\s*UPDATED since earlier turn)?|UPDATED since earlier turn)\))?\s+===$/gm;
      for (const m of preservedMsgs) {
        const text = String(m?.content || "");
        let match;
        while ((match = fullFileHeaderRx.exec(text)) !== null) {
          const rawLabel = match[1].trim();
          if (!rawLabel) continue;
          preservedFullFileKeys.add(path.resolve(rawLabel).replace(/\\/g, "/").toLowerCase());
          preservedFullFileKeys.add(rawLabel.replace(/\\/g, "/").toLowerCase());
        }
      }

      const compactAttachedMeta = (metaObj, snapsObj) => {
        const nextMeta = {};
        const processOne = (entry, fk) => {
          if (!entry) return null;
          if (entry.baseMsgIdx === null || entry.baseMsgIdx === undefined) {
            return preservedFullFileKeys.has(fk) ? { ...entry } : null;
          }
          const baseIdx = entry.baseMsgIdx;
          const lastIdx = typeof entry.lastMsgIdx === "number" ? entry.lastMsgIdx : baseIdx;
          const diffIdxs = Array.isArray(entry.diffMsgIdxs) ? entry.diffMsgIdxs : [];
          // Case A: base file itself was in `older` (compacted away) -> drop even if a recent diff remains
          if (baseIdx >= bodyStart && baseIdx < splitIdx) {
            return null;
          }
          // Case B: base is in Turn-1 anchor (`baseIdx < bodyStart`), check if any diff fell into `older`
          const droppedDiffs = diffIdxs.filter((idx) => idx >= bodyStart && idx < splitIdx);
          const recentDiffs = diffIdxs.filter((idx) => idx >= splitIdx);
          const lastInOlder = lastIdx >= bodyStart && lastIdx < splitIdx;
          if (baseIdx < bodyStart && (lastInOlder || droppedDiffs.length > 0)) {
            // If a diff in `recent` depended on a dropped middle diff in `older`, drop to force a clean full resync
            if (recentDiffs.length > 0) {
              return null;
            }
            // All dropped diffs were in `older` and none in `recent`: roll back to Turn-1 anchor snapshot if available
            if (
              entry.anchorSnapshotKey &&
              snapsObj &&
              typeof snapsObj[entry.anchorSnapshotKey] === "string"
            ) {
              return {
                ...entry,
                snapshotKey: entry.anchorSnapshotKey,
                sha256: entry.anchorSha256 ?? entry.sha256,
                lastMsgIdx: baseIdx,
                diffChainLen: 0,
                diffMsgIdxs: [],
                stamp: null,
              };
            }
            return null;
          }
          // Case C: everything is in anchor or recent/tail -> shift indices >= splitIdx by + delta
          return {
            ...entry,
            baseMsgIdx: baseIdx >= splitIdx ? baseIdx + delta : baseIdx,
            lastMsgIdx: lastIdx >= splitIdx ? lastIdx + delta : lastIdx,
            diffMsgIdxs: diffIdxs.map((idx) => (idx >= splitIdx ? idx + delta : idx)),
          };
        };

        for (const [fk, fileEntry] of Object.entries(metaObj || {})) {
          if (!fileEntry || typeof fileEntry !== "object") continue;
          const nextFileEntry = {};
          if (fileEntry.full) {
            const nf = processOne(fileEntry.full, fk);
            if (nf) nextFileEntry.full = nf;
          }
          if (fileEntry.slices && typeof fileEntry.slices === "object") {
            const nextSlices = {};
            for (const [sk, sv] of Object.entries(fileEntry.slices)) {
              const ns = processOne(sv, fk);
              if (ns) nextSlices[sk] = ns;
            }
            if (Object.keys(nextSlices).length > 0) nextFileEntry.slices = nextSlices;
          }
          if (nextFileEntry.full || nextFileEntry.slices) {
            nextMeta[fk] = nextFileEntry;
          }
        }
        return nextMeta;
      };

      const previewSnaps = await readSessionSnapshots(SESSIONS_DIR, id);
      const previewMeta = compactAttachedMeta(session.attached_meta || {}, previewSnaps);
      const previewSynced = syncLegacyFieldsFromMeta(previewMeta, session.attached_files);
      const keepFiles = previewSynced.attached_files;

      let summaryText = "";
      let mode = "local";
      let fallbackReason = null;

      const hasSensitiveHistory = session.attached_files.some((file) => isSensitiveAttachment(parseFileSpec(file).filePath));
      if (localOnly || hasSensitiveHistory) {
        summaryText = buildExtractiveSummary(older, keepFiles);
        mode = "local";
      } else {
        try {
          const config = loadConfig();
          const models = config.models || {};
          const modelKey =
            (session.model && models[session.model] ? session.model : null) ||
            (config.defaultModel && models[config.defaultModel] ? config.defaultModel : null) ||
            Object.keys(models)[0];
          if (!modelKey || !models[modelKey]) {
            throw new Error("No configured model available for compaction");
          }
          const transcript = buildCompactionTranscript(older);
          const compactRes = await callExternalModel(
            {
              model: modelKey,
              system:
                "You compact earlier turns of a technical chat session. Output tight bullet points covering: (1) Key decisions & conclusions, (2) File/code findings & symbols, (3) Open items & constraints. No preamble, max 350 words.",
              prompt: `Compact these ${older.length} earlier messages into a concise memory summary:\n\n${transcript}`,
              reasoning_effort: "low",
              max_tokens: 2048,
              inline: true,
            },
            {
              deadlineMs: 30_000,
              maxRetries: 1,
              backoffBaseMs: 500,
              jitter: false,
              source: "session_compact",
            }
          );
          const clean = stripReasoningBlocks(compactRes?._assistantContent ?? "");
          if (!clean) {
            throw new Error("Compaction model returned empty summary");
          }
          summaryText = clean;
          mode = "llm";
        } catch (err) {
          fallbackReason = String(err?.message || err).slice(0, 200);
          summaryText = buildExtractiveSummary(older, keepFiles);
          mode = "extractive_fallback";
        }
      }

      const compactedPair = [
        {
          role: "user",
          content: `[Compacted conversation summary — ${older.length} earlier message(s) condensed]\n\n${summaryText}`,
        },
        {
          role: "assistant",
          content: "Understood. I have the compacted context from earlier turns and will continue from here.",
        },
      ];
      const finalSession = await withSessionFileLock(id, async () => {
        const fresh = await loadSession(id, true);
        if (!fresh || fresh.createdAt !== session.createdAt || fresh.messages.length < session.messages.length) {
          throw new Error(`Session "${id}" was reset or deleted during compaction`);
        }
        const tail =
          fresh.messages.length > session.messages.length
            ? fresh.messages.slice(session.messages.length)
            : [];
        fresh.messages = [...anchor, ...compactedPair, ...recent, ...tail];
        const freshSnaps = await readSessionSnapshots(SESSIONS_DIR, id);
        const nextMeta = compactAttachedMeta(fresh.attached_meta || {}, freshSnaps);
        const activeSnapKeys = collectActiveSnapshotKeys(nextMeta);
        if (activeSnapKeys.size === 0) {
          await deleteSessionSnapshots(SESSIONS_DIR, id);
        } else if (Object.keys(freshSnaps).length > 0) {
          const keptSnapKeys = await writeSessionSnapshots(SESSIONS_DIR, id, freshSnaps, activeSnapKeys);
          pruneEvictedSnapshotKeys(nextMeta, keptSnapKeys);
        }
        fresh.attached_meta = nextMeta;
        const synced = syncLegacyFieldsFromMeta(nextMeta, fresh.attached_files);
        fresh.attached_files = synced.attached_files;
        fresh.attached_stamps = synced.attached_stamps;
        fresh.updatedAt = new Date().toISOString();
        sessions.set(id, fresh);
        await persistSession(fresh);
        return fresh;
      });

      const afterMessages = finalSession.messages.length;
      const afterChars = finalSession.messages.reduce((acc, m) => acc + String(m?.content || "").length, 0);
      const savedChars = Math.max(0, beforeChars - afterChars);
      const summaryPreview =
        summaryText.length > 300 ? `${summaryText.slice(0, 300)}...` : summaryText;

      return {
        compacted: true,
        session_id: id,
        mode,
        ...(fallbackReason ? { fallbackReason } : {}),
        beforeMessages,
        afterMessages,
        beforeChars,
        afterChars,
        savedChars,
        summaryPreview,
        session: summarizeSession(finalSession),
        _fullSession: finalSession,
      };
    },
    { waitMs: SYNC_SESSION_LOCK_WAIT_MS, busyError: sessionBusyError }
  );
}

async function clearSession(sessionId) {
  return withSessionLock(sessionId, async () =>
    withSessionFileLock(sessionId, async () => {
      cancelKeepalive(validateSessionId(sessionId));
      const existing = await loadSession(sessionId);
      if (!existing) {
        throw new Error(`Session not found: "${validateSessionId(sessionId)}"`);
      }
      existing.messages = [];
      existing.attached_files = [];
      existing.attached_stamps = {};
      existing.attached_meta = {};
      existing.cachedTokens = 0;
      existing.lastPromptTokens = 0;
      existing.updatedAt = new Date().toISOString();
      sessions.set(existing.session_id, existing);
      await deleteSessionSnapshots(SESSIONS_DIR, existing.session_id);
      await persistSession(existing);
      return existing;
    })
  );
}

async function deleteSession(sessionId) {
  return withSessionLock(sessionId, async () =>
    withSessionFileLock(sessionId, async () => {
      const id = validateSessionId(sessionId);
      cancelKeepalive(id);
      const hadMem = sessions.delete(id);
      sessionDiskMtimes.delete(id);
      const fp = sessionFilePath(id);
      let hadDisk = false;
      try {
        await fsp.unlink(fp);
        hadDisk = true;
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
      await deleteSessionSnapshots(SESSIONS_DIR, id);
      return { session_id: id, deleted: hadMem || hadDisk };
    })
  );
}

function persistJob(job) {
  const fp = jobFilePath(job.id);
  if (!fp) return Promise.resolve();
  const serializable = {
    id: job.id,
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
    model: job.model,
    text: job.text ?? null,
    spilled: Boolean(job.spilled),
    outputPath: job.outputPath ?? null,
    outputBytes: job.outputBytes ?? null,
    outputLines: job.outputLines ?? null,
    error: job.error ?? null,
    usage: job.usage ?? null,
    chatSessionId: job.chatSessionId ?? job.sessionId ?? null,
    turnIndex: typeof job.turnIndex === "number" ? job.turnIndex : (job.usage?.turnIndex ?? null),
    gateway: job.gateway ?? job.usage?.gateway ?? null,
    fallbackFrom: job.fallbackFrom ?? job.usage?.fallbackFrom ?? null,
  };
  const payload = JSON.stringify(serializable, null, 2) + "\n";
  const prev = job._persistChain || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      try {
        await fsp.mkdir(JOBS_DIR, { recursive: true });
        const tmp = `${fp}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
        await fsp.writeFile(tmp, payload, "utf8");
        try {
          await fsp.rename(tmp, fp);
        } catch {
          await fsp.writeFile(fp, payload, "utf8");
          await fsp.unlink(tmp).catch(() => {});
        }
      } catch {
        // Best-effort job persistence
      }
    });
  job._persistChain = next;
  return next;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function loadJob(jobId) {
  if (jobs.has(jobId)) return jobs.get(jobId);
  const fp = jobFilePath(jobId);
  if (!fp) return null;
  try {
    const raw = await fsp.readFile(fp, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.id) return null;
    if (parsed.status === "running") {
      const ownedByLiveSibling =
        Number.isInteger(parsed.ownerPid) &&
        parsed.ownerPid !== process.pid &&
        isProcessAlive(parsed.ownerPid);
      if (ownedByLiveSibling) {
        return parsed;
      }
      parsed.status = "error";
      parsed.finishedAt = parsed.finishedAt || new Date().toISOString();
      parsed.error = "Server restarted before background task completed";
      void persistJob(parsed);
    }
    jobs.set(parsed.id, parsed);
    return parsed;
  } catch {
    return null;
  }
}

async function pruneJobs(opts = {}) {
  const now = Date.now();
  const force = opts.force === true;
  if (!force) {
    if (jobsPruneInFlight) return jobsPruneInFlight;
    if (lastJobsPruneAt > 0 && now - lastJobsPruneAt < AUTO_PRUNE_MIN_INTERVAL_MS) return;
  }

  const run = async () => {
    for (const [id, job] of jobs) {
      if (job.status !== "running" && job.finishedAt && now - Date.parse(job.finishedAt) > JOB_TTL_MS) {
        jobs.delete(id);
      }
    }
    if (jobs.size > MAX_STORED_JOBS) {
      let excess = jobs.size - MAX_STORED_JOBS;
      for (const [id, job] of jobs) {
        if (excess <= 0) break;
        if (job.status === "running") continue;
        jobs.delete(id);
        excess -= 1;
      }
    }
    try {
      const entries = await fsp.readdir(JOBS_DIR);
      for (const name of entries) {
        if (!name.endsWith(".json")) continue;
        const fp = path.join(JOBS_DIR, name);
        try {
          const st = await fsp.stat(fp);
          if (now - st.mtimeMs > JOB_TTL_MS) {
            await fsp.unlink(fp).catch(() => {});
            diskJobCache.delete(name.slice(0, -5));
          }
        } catch {
          // Ignore per-file stat errors
        }
      }
    } catch {
      // Directory may not exist yet
    }
    try {
      const entries = await fsp.readdir(OUTPUTS_DIR);
      const files = [];
      for (const name of entries) {
        if (!name.endsWith(".md")) continue;
        const fp = path.join(OUTPUTS_DIR, name);
        try {
          const st = await fsp.stat(fp);
          if (now - st.mtimeMs > OUTPUT_TTL_MS) {
            await fsp.unlink(fp).catch(() => {});
          } else {
            files.push({ fp, mtimeMs: st.mtimeMs });
          }
        } catch {
          // Ignore per-file stat errors
        }
      }
      if (files.length > MAX_STORED_OUTPUTS) {
        files.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const f of files.slice(0, files.length - MAX_STORED_OUTPUTS)) {
          await fsp.unlink(f.fp).catch(() => {});
        }
      }
    } catch {
      // Directory may not exist yet
    }
    lastJobsPruneAt = Date.now();
  };

  if (force) return run();
  jobsPruneInFlight = run().finally(() => {
    jobsPruneInFlight = null;
  });
  return jobsPruneInFlight;
}

function getTools(config) {
  const modelNames = Object.keys(config.models || {});
  const defaultModel = config.defaultModel || modelNames[0] || "subq-savant-1.4";
  const askProps = {
    prompt: {
      type: "string",
      description: "User prompt / task for the external model.",
    },
    model: {
      type: "string",
      description: `Configured model alias (available: ${modelNames.join(", ")}). Defaults to ${defaultModel}.`,
    },
    system: {
      type: "string",
      description: "Optional system prompt.",
    },
    file_paths: {
      type: "array",
      items: { type: "string" },
      description:
        "Optional list of local file paths, 'path:start-end' 1-based line ranges, directories, or globs. Auto-skips node_modules, target, .git, lockfiles, and binaries.",
    },
    pinned_files: {
      type: "array",
      items: { type: "string" },
      description:
        "Optional cold/reference file paths placed BEFORE file_paths so immutable specs/knowledge stay in the shared Turn-1 prefix even when hot files change.",
    },
    attachment_mode: {
      type: "string",
      enum: ["auto", "diff", "full", "freeze"],
      description:
        "How to handle modified files already attached in a session: 'auto' (default: unified diff with smart full fallback), 'diff' (prefer unified diff), 'full' (always resend full file/slice), 'freeze' (skip disk re-checks for already-attached files).",
    },
    temperature: {
      type: "number",
      description: "Sampling temperature (optional).",
    },
    max_tokens: {
      type: "integer",
      description: "Maximum completion tokens (defaults to 128000).",
    },
    reasoning_effort: {
      type: "string",
      enum: ["low", "medium", "high", "xhigh", "max"],
      description: "Reasoning effort level (defaults to high).",
    },
    include_reasoning: {
      type: "boolean",
      description: "Include readable <reasoning> block in the output (defaults to false).",
    },
    dry_run: {
      type: "boolean",
      description:
        "If true, run pre-flight file resolution, token/byte/cost estimation, and gateway limit checks WITHOUT calling the API.",
    },
    inline: {
      type: "boolean",
      description:
        "If true, disable auto spill-to-file for responses > 10 KB and return full text inline (defaults to false).",
    },
    session_id: {
      type: "string",
      description:
        'Reviewer LANE id, not a stage id (1-80 chars: [a-zA-Z0-9._-]). Name it <repo>-<model> or <scope>-<model> (e.g. "oxigram-astra", "backend-fable") and reuse it for every follow-up stage, re-review, or new sub-topic on the same codebase — a new id cold-starts the prefix cache (0 history). Use a new id only for: a different model, a concurrent parallel job, a different repo, or after reset_session.',
    },
    reset_session: {
      type: "boolean",
      description:
        "If true alongside session_id, start a fresh session (clearing prior history/attached_files and allowing a new system prompt).",
    },
    keep_warm: {
      type: "boolean",
      description:
        "If true alongside session_id, schedule lightweight background keepalive pings to keep the provider's prefix cache warm between turns.",
    },
  };

  return [
    {
      name: "open_external_models_panel",
      title: "External Models",
      description:
        "Open the interactive External Models & Gateways UI panel to add/edit providers, configure context windows, max_tokens, and reasoning_effort, or test connections.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "External Models" },
            { type: "global", title: "External Models" },
          ],
        },
      },
    },
    {
      name: "list_external_models",
      description:
        "List configured external gateway models, their context windows, byte limits, endpoints, and whether an API key is configured.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: "ask_external_model",
      description: `Query an external gateway model synchronously (default: ${defaultModel}, internal 165s timeout). Note: Antigravity MCP calls time out at 3m; for large multi-file reviews or heavy reasoning, prefer start_external_task (waits up to ${DEFAULT_START_WAIT_SECONDS}s and returns the result inline when done).`,
      inputSchema: {
        type: "object",
        properties: askProps,
        required: ["prompt"],
        additionalProperties: false,
      },
    },
    {
      name: "start_external_task",
      description: `Run an external model query as a background job (SSE streaming; avoids 180s MCP / 300s header timeouts). Blocks server-side up to wait_seconds (default ${DEFAULT_START_WAIT_SECONDS}): if the job finishes in time the FULL RESULT is returned directly; otherwise returns { job_id, status: "running" } and you MUST immediately call get_external_task({ job_ids: [job_id], wait_seconds: 120 }). Pass wait_seconds: 0 to fire-and-forget (parallel fan-out), then long-poll all job_ids with get_external_task.`,
      inputSchema: {
        type: "object",
        properties: {
          ...askProps,
          wait_seconds: {
            type: "number",
            description: `Seconds to wait server-side for completion before returning (0..${MAX_WAIT_SECONDS}, default ${DEFAULT_START_WAIT_SECONDS}). Use 0 to return the job_id instantly for parallel fan-out.`,
          },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
    },
    {
      name: "wait_external_tasks",
      description:
        "Wait server-side for one or more background job_ids started by start_external_task (blocks up to timeout_ms, default 140000ms, avoiding repeated polling turns).",
      inputSchema: {
        type: "object",
        properties: {
          job_ids: {
            type: "array",
            items: { type: "string" },
            description: "List of job_id strings to wait for.",
          },
          timeout_ms: {
            type: "integer",
            description: "Maximum wait time in ms (1000..150000, default 140000).",
          },
          wait_for: {
            type: "string",
            enum: ["all", "any"],
            description: "Return when 'all' complete (default) or as soon as 'any' completes.",
          },
        },
        required: ["job_ids"],
        additionalProperties: false,
      },
    },
    {
      name: "get_external_task",
      description: `Check status or long-poll for completion of one (job_id) or more (job_ids) background tasks started with start_external_task. Long-polls server-side up to wait_seconds (default ${DEFAULT_GET_WAIT_SECONDS}; pass 0 for instant non-blocking peek) instead of schedule-polling.`,
      inputSchema: {
        type: "object",
        properties: {
          job_id: {
            type: "string",
            description: "Single job_id returned by start_external_task.",
          },
          job_ids: {
            type: "array",
            items: { type: "string" },
            description: "List of job_id strings to check or long-poll.",
          },
          wait_seconds: {
            type: "number",
            description: `Seconds to long-poll server-side for completion (0..${MAX_WAIT_SECONDS}, default ${DEFAULT_GET_WAIT_SECONDS}; pass 0 for instant non-blocking status peek).`,
          },
          mode: {
            type: "string",
            enum: ["all", "any"],
            description: "When waiting on multiple job_ids: 'all' (default) or 'any'.",
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "manage_external_session",
      description:
        "Manage persistent prefix-cached external model chat sessions: list active sessions, get full history, clear messages/attachments (keeping model & fixed system prompt), delete a session, send a message, prune expired inactive sessions (default >24h), or compact older turns into a concise summary.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "get_history", "clear", "delete", "send", "prune", "compact"],
            description:
              "Action to perform: 'list', 'get_history', 'clear', 'delete', 'send', 'prune', or 'compact'.",
          },
          session_id: {
            type: "string",
            description: "Session ID (required for get_history, clear, delete, send, compact).",
          },
          prompt: {
            type: "string",
            description: "User prompt (required when action is 'send').",
          },
          model: {
            type: "string",
            description: "Optional model alias (used when action is 'send').",
          },
          system: {
            type: "string",
            description:
              "Optional fixed system prompt (used when creating or resetting a session via 'send').",
          },
          file_paths: {
            type: "array",
            items: { type: "string" },
            description: "Optional file paths or line ranges to attach (used when action is 'send').",
          },
          pinned_files: {
            type: "array",
            items: { type: "string" },
            description: "Optional cold/reference file paths placed before file_paths (used when action is 'send').",
          },
          attachment_mode: {
            type: "string",
            enum: ["auto", "diff", "full", "freeze"],
            description: "Attachment refresh mode for action 'send' ('auto', 'diff', 'full', or 'freeze').",
          },
          reasoning_effort: {
            type: "string",
            enum: ["low", "medium", "high", "xhigh", "max"],
            description: "Optional reasoning effort (used when action is 'send').",
          },
          reset_session: {
            type: "boolean",
            description: "If true with action 'send', reset session before sending.",
          },
          keep_warm: {
            type: "boolean",
            description:
              "If true with action 'send', schedule lightweight background keepalive pings to keep the provider's prefix cache warm between turns.",
          },
          inline: {
            type: "boolean",
            description: "If true with action 'send', disable spill-to-file.",
          },
          max_age_hours: {
            type: "number",
            description:
              "Optional max inactive age in hours for action 'prune' (default: configured EXTERNAL_MODELS_SESSION_TTL_HOURS, 24).",
          },
          keep_turns: {
            type: "integer",
            description:
              "Number of recent user+assistant turns to keep intact for action 'compact' (default 2, i.e. last 4 messages).",
          },
          local_only: {
            type: "boolean",
            description:
              "If true with action 'compact', skip LLM summarization and use the fast local deterministic extractive summarizer.",
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
    {
      name: "app_get_config",
      description: "App-only: read full gateways.json config.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_set_defaults",
      description: "App-only: update global defaults.",
      inputSchema: {
        type: "object",
        properties: {
          defaultModel: { type: "string" },
          defaultMaxTokens: { type: "integer" },
          defaultReasoningEffort: { type: "string" },
        },
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_save_model",
      description: "App-only: create, rename, or update a model entry.",
      inputSchema: {
        type: "object",
        properties: {
          alias: { type: "string" },
          previousAlias: { type: ["string", "null"] },
          model: { type: "string" },
          baseUrl: { type: "string" },
          apiType: { type: "string", enum: ["chat_completions", "responses"] },
          apiKey: { type: "string" },
          clearApiKey: { type: "boolean" },
          promptCacheKey: { type: ["boolean", "null"] },
          promptCacheRetention: { type: ["string", "null"] },
          stickySessionHeader: { type: ["string", "null"] },
          keepWarm: { type: ["boolean", "null"] },
          keepaliveMaxInputTokens: { type: ["integer", "null"] },
          keepaliveIntervalMs: { type: ["integer", "null"] },
          streamUsage: { type: ["boolean", "null"] },
          noCache: { type: ["boolean", "null"] },
          disabled: { type: ["boolean", "null"] },
          contextWindow: { type: ["integer", "null"] },
          defaultMaxTokens: { type: ["integer", "null"] },
          defaultReasoningEffort: { type: ["string", "null"] },
          maxRequestBytes: { type: ["integer", "null"] },
          maxPromptTokens: { type: ["integer", "null"] },
          fallbackModel: { type: ["string", "array", "null"], items: { type: "string" } },
          pricing: {
            type: ["string", "object", "null"],
            description:
              "USD per 1M tokens 'input/cachedInput/output', optional tiers e.g. '2/0.10/10; >272K: 4/0.20/15'. null/'' clears.",
          },
          description: { type: "string" },
          setAsDefault: { type: "boolean" },
        },
        required: ["alias", "baseUrl"],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_save_gateway_credentials",
      description: "App-only: add or remove credentials shared by models at an exact gateway URL.",
      inputSchema: {
        type: "object",
        properties: {
          baseUrl: { type: "string" },
          addKeys: { type: "array", items: { type: "string" } },
          removeIds: { type: "array", items: { type: "string" } },
        },
        required: ["baseUrl"],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_delete_model",
      description: "App-only: delete a model entry.",
      inputSchema: {
        type: "object",
        properties: { alias: { type: "string" } },
        required: ["alias"],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_test_model",
      description: "App-only: test connectivity for a configured model.",
      inputSchema: {
        type: "object",
        properties: { alias: { type: "string" } },
        required: ["alias"],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_test_all_models",
      description: "App-only: run concurrent lightweight health-checks across all configured models.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_get_jobs",
      description: "App-only: list active and recent background tasks with status and spill file info.",
      inputSchema: {
        type: "object",
        properties: { limit: { type: "integer", description: "Max jobs to return (1..200, default 50)." } },
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_get_usage",
      description: "App-only: token usage & USD spend summary (session/today/7d/all) plus recent request history.",
      inputSchema: {
        type: "object",
        properties: { limit: { type: "integer", description: "Recent records to return (1..500, default 50)." } },
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_get_sessions",
      description: "App-only: list all active/persisted chat sessions.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_get_session_history",
      description: "App-only: read full message history and metadata for a chat session.",
      inputSchema: {
        type: "object",
        properties: { session_id: { type: "string" } },
        required: ["session_id"],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_clear_session",
      description: "App-only: clear messages, attached_files, and cachedTokens for a chat session.",
      inputSchema: {
        type: "object",
        properties: { session_id: { type: "string" } },
        required: ["session_id"],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_delete_session",
      description: "App-only: permanently delete a chat session from memory and disk.",
      inputSchema: {
        type: "object",
        properties: { session_id: { type: "string" } },
        required: ["session_id"],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_prune_sessions",
      description: "App-only: remove inactive chat sessions older than max_age_hours (default 24h).",
      inputSchema: {
        type: "object",
        properties: {
          max_age_hours: { type: "number", description: "Max inactive age in hours (default 24)." },
        },
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_compact_session",
      description: "App-only: compact older turns in a chat session into a concise summary (keeping recent turns intact).",
      inputSchema: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          keep_turns: { type: "integer" },
          local_only: { type: "boolean" },
        },
        required: ["session_id"],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "app_send_session_message",
      description: "App-only: send a chat message in a persistent session from the UI panel.",
      inputSchema: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          prompt: { type: "string" },
          model: { type: "string" },
          system: { type: "string" },
          reasoning_effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"] },
          reset_session: { type: "boolean" },
        },
        required: ["session_id", "prompt"],
        additionalProperties: false,
      },
      _meta: { ui: { visibility: ["app"] } },
    },
  ];
}

const IGNORED_DIRS = new Set([
  "node_modules",
  "target",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "vendor",
  ".idea",
  ".vscode",
]);
const HARD_IGNORED_ROOT_DIRS = new Set(["node_modules", "target", ".git", ".hg", ".svn"]);
const IGNORED_LOCK_FILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "poetry.lock",
  "composer.lock",
  "gemfile.lock",
  "go.sum",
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
const MAX_EXPANDED_FILES = 500;

function estimateTokens(text) {
  const bytes = Buffer.byteLength(String(text || ""), "utf8");
  return bytes === 0 ? 0 : Math.ceil(bytes / 3.3);
}

function parseFileSpec(spec) {
  const match = /^(.+):(\d+)-(\d+)$/.exec(spec);
  if (!match) return { filePath: spec, start: null, end: null };
  const start = Math.max(1, Number(match[2]));
  const end = Math.max(start, Number(match[3]));
  return { filePath: match[1], start, end };
}

function hasGlobChars(p) {
  return /[*?[\]{}]/.test(p);
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  if (len === 0) return false;
  let ctrl = 0;
  for (let i = 0; i < len; i += 1) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 32 && b !== 9 && b !== 10 && b !== 13 && b !== 12) ctrl += 1;
  }
  return ctrl / len > 0.3;
}

function checkIgnoredFilename(filePath, isFromWalk) {
  const base = path.basename(filePath).toLowerCase();
  const ext = path.extname(base);
  if (isSensitiveAttachment(filePath)) return "sensitive_file";
  if (BINARY_EXTS.has(ext)) return "binary_extension";
  if (IGNORED_LOCK_FILES.has(base)) return "lockfile";
  if (isFromWalk && IGNORED_FILE_SUFFIXES.some((sfx) => base.endsWith(sfx))) return "generated_or_minified";
  return null;
}

async function walkFilteredDir(rootDir, collected, skipped, matcher = null, baseForMatch = rootDir) {
  const stack = [rootDir];
  while (stack.length > 0) {
    if (collected.length >= MAX_EXPANDED_FILES) {
      skipped.push({ path: rootDir, reason: `file_limit_reached (${MAX_EXPANDED_FILES})` });
      return;
    }
    const dir = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      skipped.push({ path: dir, reason: `unreadable_dir (${err?.code || err?.message})` });
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name.toLowerCase()) || isSensitiveAttachment(full)) {
          skipped.push({ path: full, reason: `ignored_dir (${ent.name})` });
          continue;
        }
        stack.push(full);
      } else if (ent.isFile()) {
        if (matcher) {
          const relPosix = path.relative(baseForMatch, full).split(path.sep).join("/");
          if (!matcher(relPosix)) continue;
        }
        const ign = checkIgnoredFilename(full, true);
        if (ign) {
          skipped.push({ path: full, reason: ign });
          continue;
        }
        if (collected.length >= MAX_EXPANDED_FILES) {
          skipped.push({ path: full, reason: `file_limit_reached (${MAX_EXPANDED_FILES})` });
          return;
        }
        collected.push({ filePath: full, start: null, end: null, fromWalk: true });
      }
    }
  }
}

function splitGlobRoot(pattern) {
  const norm = pattern.replace(/\\/g, "/");
  const segs = norm.split("/");
  const prefix = [];
  for (let i = 0; i < segs.length; i += 1) {
    if (hasGlobChars(segs[i])) {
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

function fallbackGlobMatch(relPosix, globPattern) {
  let rx = "^";
  for (let i = 0; i < globPattern.length; i += 1) {
    const ch = globPattern[i];
    if (ch === "*") {
      if (globPattern[i + 1] === "*") {
        i += 1;
        if (globPattern[i + 1] === "/") {
          i += 1;
          rx += "(?:.*/)?";
        } else {
          rx += ".*";
        }
      } else {
        rx += "[^/]*";
      }
    } else if (ch === "?") {
      rx += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      rx += `\\${ch}`;
    } else {
      rx += ch;
    }
  }
  rx += "$";
  return new RegExp(rx).test(relPosix);
}

function fileStamp(st) {
  return st ? `${st.size}:${Math.trunc(st.mtimeMs)}` : null;
}

// attachedMeta: { "<lowercase abs posix path>": { full?: {...}, slices?: { "start-end": {...} } } }
// Hybrid 2-stage dedup:
//  1. 0-read fast path when stamp matches covering full/slice entry.
//  2. Content-level sha256 check on normalized LF text, line-shift detection, and bounded unified diff with smart fallback.
async function resolveAndBuildUserContent(prompt, filePaths, alreadyAttached = [], attachedStamps = null, opts = {}) {
  const pinnedList = Array.isArray(opts.pinnedFiles) ? opts.pinnedFiles : [];
  const mainList = Array.isArray(filePaths) ? filePaths : [];
  if (pinnedList.length === 0 && mainList.length === 0) {
    return {
      userContent: prompt,
      attached: [],
      skipped: [],
      newlyAttached: [],
      stamps: {},
      refreshedFiles: [],
      metaUpdates: [],
      snapshotUpdates: {},
      removedSliceKeys: [],
      binaryClearedFiles: [],
    };
  }

  const attachmentMode = ["auto", "diff", "full", "freeze"].includes(opts.attachmentMode)
    ? opts.attachmentMode
    : "auto";
  const maxDiffChain = getMaxDiffChain();

  let snapsPromise = null;
  const getSnapshots = () => {
    if (!snapsPromise) {
      snapsPromise =
        typeof opts.loadSnapshots === "function"
          ? Promise.resolve().then(() => opts.loadSnapshots()).catch(() => ({}))
          : Promise.resolve({});
    }
    return snapsPromise;
  };

  let candidates = [];
  const skipped = [];
  const existingAttachedKeys = new Set();
  const existingRangesByFile = new Map();
  for (const rawAtt of Array.isArray(alreadyAttached) ? alreadyAttached : []) {
    const cleaned = String(rawAtt || "").trim().replace(/\\/g, "/");
    if (!cleaned) continue;
    existingAttachedKeys.add(cleaned.toLowerCase());
    const parsedAtt = parseFileSpec(cleaned);
    if (parsedAtt.start !== null && parsedAtt.end !== null) {
      const fk = parsedAtt.filePath.replace(/\\/g, "/").toLowerCase();
      if (!existingRangesByFile.has(fk)) existingRangesByFile.set(fk, []);
      existingRangesByFile.get(fk).push({ start: parsedAtt.start, end: parsedAtt.end });
    }
  }
  const meta =
    opts.attachedMeta && typeof opts.attachedMeta === "object" && Object.keys(opts.attachedMeta).length > 0
      ? opts.attachedMeta
      : synthesizeAttachedMeta(alreadyAttached, attachedStamps);

  const expandInputList = async (list, pinned) => {
    for (const rawSpec of list) {
      const specStr = String(rawSpec || "").trim();
      if (!specStr) continue;
      const { filePath, start, end } = parseFileSpec(specStr);

      if (start === null && hasGlobChars(filePath)) {
        const { root, relPattern } = splitGlobRoot(filePath);
        const absRoot = path.resolve(root);
        let st;
        try {
          st = await fsp.stat(absRoot);
        } catch {
          skipped.push({ path: specStr, reason: "glob_root_not_found" });
          continue;
        }
        if (!st.isDirectory()) {
          skipped.push({ path: specStr, reason: "glob_root_not_dir" });
          continue;
        }
        const matcher = (relPosix) =>
          typeof path.matchesGlob === "function"
            ? path.matchesGlob(relPosix, relPattern)
            : fallbackGlobMatch(relPosix, relPattern);
        const beforeLen = candidates.length;
        await walkFilteredDir(absRoot, candidates, skipped, matcher, absRoot);
        for (let i = beforeLen; i < candidates.length; i += 1) candidates[i].pinned = pinned;
        continue;
      }

      const absPath = path.resolve(filePath);
      let st;
      try {
        st = await fsp.stat(absPath);
      } catch (err) {
        throw new Error(`File not found: "${filePath}" (${err?.code || err?.message})`);
      }
      if (st.isDirectory()) {
        const baseLower = path.basename(absPath).toLowerCase();
        if (HARD_IGNORED_ROOT_DIRS.has(baseLower)) {
          skipped.push({ path: absPath, reason: `ignored_dir (${baseLower})` });
          continue;
        }
        const beforeLen = candidates.length;
        await walkFilteredDir(absPath, candidates, skipped);
        for (let i = beforeLen; i < candidates.length; i += 1) candidates[i].pinned = pinned;
        continue;
      }

      const ign = checkIgnoredFilename(absPath, false);
      const realPath = await fsp.realpath(absPath).catch(() => absPath);
      if (ign === "sensitive_file" || isSensitiveAttachment(realPath)) {
        skipped.push({ path: absPath, reason: "sensitive_file" });
        continue;
      }
      if (ign === "binary_extension") {
        skipped.push({ path: absPath, reason: ign });
        continue;
      }
      if (ign === "lockfile" && start === null) {
        skipped.push({ path: absPath, reason: "lockfile (use :start-end to inspect a slice)" });
        continue;
      }
      candidates.push({
        filePath: absPath,
        displayPath: filePath,
        start,
        end,
        fromWalk: false,
        stamp: fileStamp(st),
        pinned,
      });
    }
  };

  await expandInputList(pinnedList, true);
  await expandInputList(mainList, false);

  const ignoredByGit = gitIgnoredAttachments(candidates.filter((file) => file.fromWalk).map((file) => file.filePath));
  candidates = candidates.filter((file) => {
    if (!file.fromWalk || !ignoredByGit.has(file.filePath)) return true;
    skipped.push({ path: file.filePath, reason: "gitignored" });
    return false;
  });

  const seen = new Set();
  const fileEntries = [];
  const stamps = {};
  const refreshedFiles = new Set();
  const metaUpdates = [];
  const snapshotUpdates = {};
  const removedSliceKeys = [];
  const binaryClearedFiles = new Set();

  // Same-request overlap: a full file (or a wider range of it) passed alongside narrower slices makes the slices redundant.
  const requestFullFiles = new Set();
  const requestRangesByFile = new Map();
  for (const c of candidates) {
    const k = path.resolve(c.filePath).replace(/\\/g, "/").toLowerCase();
    if (c.start === null) {
      requestFullFiles.add(k);
    } else {
      if (!requestRangesByFile.has(k)) requestRangesByFile.set(k, []);
      requestRangesByFile.get(k).push({ start: c.start, end: c.end });
    }
  }

  const stampMatchesOrLegacy = (entry, curStamp) => {
    if (!entry) return false;
    if (entry.stamp && curStamp && entry.stamp === curStamp) return true;
    if (entry.stamp === null && entry.sha256 === null) return true;
    return false;
  };

  for (const item of candidates) {
    const normAbs = path.resolve(item.filePath).replace(/\\/g, "/");
    const canonicalSpec =
      item.start !== null && item.end !== null ? `${normAbs}:${item.start}-${item.end}` : normAbs;
    const canonicalKey = canonicalSpec.toLowerCase();
    const fullFileKey = normAbs.toLowerCase();

    const dedupKey = `${item.filePath.toLowerCase()}|${item.start ?? ""}|${item.end ?? ""}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    if (
      item.start !== null &&
      (requestFullFiles.has(fullFileKey) ||
        (requestRangesByFile.get(fullFileKey) || []).some(
          (r) => r.start <= item.start && item.end <= r.end && (r.start !== item.start || r.end !== item.end)
        ))
    ) {
      skipped.push({ path: canonicalSpec, reason: "covered_by_wider_spec_in_request" });
      continue;
    }

    let stamp = item.stamp || null;
    if (!stamp) {
      try {
        stamp = fileStamp(await fsp.stat(item.filePath));
      } catch {
        stamp = null;
      }
    }

    const fileMetaEntry = meta[fullFileKey] || null;
    const prevFull = fileMetaEntry?.full || null;
    const prevSlices = fileMetaEntry?.slices || null;

    // 1. 0-read fast path
    if (item.start === null) {
      if (prevFull) {
        if (attachmentMode === "freeze") {
          skipped.push({ path: canonicalSpec, reason: "already_attached_in_session" });
          continue;
        }
        if (stampMatchesOrLegacy(prevFull, stamp)) {
          skipped.push({ path: canonicalSpec, reason: "already_attached_in_session" });
          continue;
        }
      }
    } else {
      const coveringSliceEntries = prevSlices
        ? Object.values(prevSlices).filter((s) => s && s.start <= item.start && item.end <= s.end)
        : [];
      const isCoveredInMeta = Boolean(prevFull || coveringSliceEntries.length > 0);
      if (attachmentMode === "freeze" && isCoveredInMeta) {
        skipped.push({ path: canonicalSpec, reason: "already_attached_in_session" });
        continue;
      }
      if (
        (prevFull && stampMatchesOrLegacy(prevFull, stamp)) ||
        coveringSliceEntries.some((s) => stampMatchesOrLegacy(s, stamp))
      ) {
        skipped.push({ path: canonicalSpec, reason: "already_attached_in_session" });
        continue;
      }
    }

    // 2. Read file once & check size/binary limits
    let buf;
    let postReadStamp = stamp;
    const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
    const MAX_RANGE_FILE_BYTES = 64 * 1024 * 1024;
    try {
      const fh = await fsp.open(item.filePath, "r");
      try {
        const fhStat = await fh.stat();
        if (fhStat.size > MAX_SINGLE_FILE_BYTES && item.start === null) {
          skipped.push({ path: canonicalSpec, reason: `file_too_large (${fhStat.size} > ${MAX_SINGLE_FILE_BYTES} bytes; use :start-end range)` });
          continue;
        }
        if (fhStat.size > MAX_RANGE_FILE_BYTES) {
          skipped.push({ path: canonicalSpec, reason: `file_too_large (${fhStat.size} > ${MAX_RANGE_FILE_BYTES} bytes)` });
          continue;
        }
        buf = await fh.readFile();
        postReadStamp = fileStamp(fhStat) || stamp;
      } finally {
        await fh.close().catch(() => {});
      }
    } catch (err) {
      if (item.fromWalk) {
        skipped.push({ path: item.filePath, reason: `read_error (${err?.code || err?.message})` });
        continue;
      }
      throw err;
    }

    if (isBinaryBuffer(buf)) {
      skipped.push({ path: item.filePath, reason: "binary_content" });
      if (fileMetaEntry) binaryClearedFiles.add(fullFileKey);
      continue;
    }

    const rawContent = buf.toString("utf8");
    const normContent = normalizeLf(rawContent);
    const labelPath = item.displayPath || item.filePath;
    const storedLegacyStamp = attachedStamps ? attachedStamps[fullFileKey] : undefined;
    const legacyChanged = Boolean(storedLegacyStamp && postReadStamp && storedLegacyStamp !== postReadStamp);

    // 2A. Full file path
    if (item.start === null) {
      const curSha = sha256Text(normContent);
      const curNormBytes = Buffer.byteLength(normContent, "utf8");
      const newLinesCount = normContent === "" ? 0 : normContent.split("\n").length;

      if (prevFull && prevFull.sha256 && prevFull.sha256 === curSha) {
        skipped.push({ path: canonicalSpec, reason: "already_attached_content_unchanged" });
        if (postReadStamp) {
          metaUpdates.push({ kind: "touch_full", fullFileKey, stamp: postReadStamp });
          stamps[fullFileKey] = postReadStamp;
        }
        continue;
      }

      const isUpdate = Boolean(prevFull || (legacyChanged && (existingAttachedKeys.has(fullFileKey) || (existingRangesByFile.get(fullFileKey)?.length || 0) > 0)));
      const fullBlock = `=== FILE: ${labelPath}${isUpdate ? " (UPDATED since earlier turn)" : ""} ===\n${rawContent}\n=== END FILE ===`;
      const fullBlockBytes = Buffer.byteLength(fullBlock, "utf8");

      let block = fullBlock;
      let attachModeUsed = "full";
      let savedBytes = 0;
      let diffHunks = 0;
      let nextDiffChainLen = 0;
      let isBaseReset = true;

      if (prevFull && prevFull.snapshotKey && attachmentMode !== "full") {
        const snaps = await getSnapshots();
        const oldText = snaps?.[prevFull.snapshotKey];
        if (typeof oldText === "string") {
          const oldLinesCount = oldText === "" ? 0 : oldText.split("\n").length;
          const diffResult = computeUnifiedDiff(oldText, normContent, { contextLines: 3, lineOffset: 1 });
          if (diffResult.identical) {
            skipped.push({ path: canonicalSpec, reason: "already_attached_content_unchanged" });
            if (postReadStamp) {
              metaUpdates.push({ kind: "touch_full", fullFileKey, stamp: postReadStamp });
              stamps[fullFileKey] = postReadStamp;
            }
            continue;
          }
          if (!diffResult.fallback) {
            const diffBlock = formatDiffBlock({ labelPath, range: null, totalLines: newLinesCount, diffResult });
            const diffBlockBytes = Buffer.byteLength(diffBlock, "utf8");
            const fb =
              attachmentMode === "diff"
                ? {
                    fallback:
                      oldLinesCount === 0 ||
                      newLinesCount === 0 ||
                      (prevFull.diffChainLen || 0) >= maxDiffChain ||
                      diffBlockBytes >= fullBlockBytes,
                  }
                : shouldFallbackToFull({
                    hasBaseline: true,
                    diffResult,
                    diffBlockBytes,
                    fullBlockBytes,
                    currentBytes: curNormBytes,
                    oldLines: oldLinesCount,
                    newLines: newLinesCount,
                    diffChainLen: prevFull.diffChainLen || 0,
                    maxDiffChain,
                  });
            if (!fb.fallback) {
              block = diffBlock;
              attachModeUsed = "diff";
              savedBytes = Math.max(0, fullBlockBytes - diffBlockBytes);
              diffHunks = diffResult.hunkCount;
              nextDiffChainLen = (prevFull.diffChainLen || 0) + 1;
              isBaseReset = false;
            }
          }
        }
      }

      const snapshotKey = curNormBytes <= MAX_SNAPSHOT_FILE_BYTES ? curSha : null;
      if (snapshotKey) snapshotUpdates[snapshotKey] = normContent;
      if (postReadStamp) stamps[fullFileKey] = postReadStamp;
      if (isUpdate) refreshedFiles.add(fullFileKey);

      metaUpdates.push({
        kind: "full",
        fullFileKey,
        canonicalSpec,
        stamp: postReadStamp,
        sha256: curSha,
        totalLines: newLinesCount,
        bytes: curNormBytes,
        diffChainLen: nextDiffChainLen,
        isBaseReset,
        snapshotKey,
      });

      fileEntries.push({
        pinned: Boolean(item.pinned),
        sortPath: fullFileKey,
        sortStart: -1,
        sortEnd: -1,
        block,
        canonicalSpec,
        attachedItem: {
          path: labelPath,
          range: null,
          bytes: attachModeUsed === "diff" ? Buffer.byteLength(block, "utf8") : buf.length,
          lines: newLinesCount,
          estTokens: estimateTokens(block),
          mode: attachModeUsed,
          ...(diffHunks > 0 ? { diffHunks } : {}),
          ...(savedBytes > 0 ? { savedBytes } : {}),
          ...(isUpdate ? { updated: true } : {}),
        },
      });
      continue;
    }

    // 2B. Slice path (item.start !== null && item.end !== null)
    const lines = normContent.split("\n");
    if (item.start > lines.length) {
      skipped.push({ path: canonicalSpec, reason: "range_out_of_bounds" });
      continue;
    }
    const clampedEnd = Math.min(item.end, lines.length);
    const sliceKey = `${item.start}-${clampedEnd}`;
    const sliceRawLines = lines.slice(item.start - 1, clampedEnd);
    const sliceNormText = sliceRawLines.join("\n");
    const curSha = sha256Text(sliceNormText);
    const curNormBytes = Buffer.byteLength(sliceNormText, "utf8");

    const prevExact = prevSlices?.[sliceKey] || null;
    if (prevExact && prevExact.sha256 && prevExact.sha256 === curSha) {
      skipped.push({ path: canonicalSpec, reason: "already_attached_slice_unchanged" });
      metaUpdates.push({
        kind: "touch_slice",
        fullFileKey,
        sliceKey,
        stamp: postReadStamp,
        totalLines: lines.length,
      });
      continue;
    }

    // Check covering wider slices (narrowest span first) and full file snapshot
    const coveringCandidates = [];
    if (prevSlices) {
      const covering = Object.values(prevSlices)
        .filter((s) => s && s.start <= item.start && clampedEnd <= s.end && `${s.start}-${s.end}` !== sliceKey)
        .sort((a, b) => (a.end - a.start) - (b.end - b.start));
      for (const s of covering) coveringCandidates.push({ entry: s, baseStart: s.start, isFull: false });
    }
    if (prevFull) {
      coveringCandidates.push({ entry: prevFull, baseStart: 1, isFull: true });
    }

    let matchedUnchangedCovering = false;
    let coveringBaseline = null;
    for (const cov of coveringCandidates) {
      if (!cov.entry.snapshotKey) continue;
      const snaps = await getSnapshots();
      const snapText = snaps?.[cov.entry.snapshotKey];
      if (typeof snapText !== "string") continue;
      const snapLines = snapText.split("\n");
      const relStart = item.start - cov.baseStart;
      const relEnd = clampedEnd - cov.baseStart + 1;
      if (relStart < 0 || relEnd > snapLines.length) continue;
      const baseSliceText = snapLines.slice(relStart, relEnd).join("\n");
      const baseSliceSha = sha256Text(baseSliceText);
      if (baseSliceSha === curSha) {
        matchedUnchangedCovering = true;
        skipped.push({ path: canonicalSpec, reason: "already_attached_slice_unchanged" });
        const snapshotKey = curNormBytes <= MAX_SNAPSHOT_FILE_BYTES ? curSha : null;
        if (snapshotKey) snapshotUpdates[snapshotKey] = sliceNormText;
        metaUpdates.push({
          kind: "verify_slice",
          fullFileKey,
          sliceKey,
          start: item.start,
          end: clampedEnd,
          canonicalSpec: `${normAbs}:${item.start}-${clampedEnd}`,
          stamp: postReadStamp,
          sha256: curSha,
          totalLines: lines.length,
          bytes: curNormBytes,
          baseMsgIdx: cov.entry.baseMsgIdx,
          lastMsgIdx: cov.entry.lastMsgIdx,
          diffChainLen: cov.entry.diffChainLen || 0,
          diffMsgIdxs: Array.isArray(cov.entry.diffMsgIdxs) ? [...cov.entry.diffMsgIdxs] : [],
          snapshotKey,
          anchorSnapshotKey: cov.entry.baseMsgIdx === 0 ? snapshotKey : null,
          anchorSha256: cov.entry.baseMsgIdx === 0 ? curSha : null,
        });
        break;
      }
      if (!coveringBaseline) {
        coveringBaseline = { text: baseSliceText, sha256: baseSliceSha, entry: cov.entry };
      }
    }
    if (matchedUnchangedCovering) continue;

    // Pure line-shift detection across active slices of the same file
    let shiftedMatch = null;
    if (prevSlices) {
      const targetSpan = clampedEnd - item.start;
      for (const [oldKey, s] of Object.entries(prevSlices)) {
        if (!s || !s.sha256) continue;
        if (s.sha256 === curSha && s.end - s.start === targetSpan && s.start !== item.start) {
          shiftedMatch = { oldKey, entry: s, delta: item.start - s.start };
          break;
        }
      }
    }

    const numberedSlice = sliceRawLines.map((line, i) => `${item.start + i}: ${line}`).join("\n");
    if (shiftedMatch) {
      const { oldKey, entry: prevShiftEntry, delta } = shiftedMatch;
      const deltaStr = delta > 0 ? `+${delta}` : String(delta);
      const fullSliceBlockBytes = Buffer.byteLength(
        `=== FILE: ${labelPath} (lines ${item.start}-${clampedEnd} of ${lines.length}, UPDATED since earlier turn) ===\n${numberedSlice}\n=== END FILE ===`,
        "utf8"
      );
      const block = `=== FILE: ${labelPath} (lines ${item.start}-${clampedEnd} of ${lines.length}, SHIFTED ${deltaStr} lines from earlier ${prevShiftEntry.start}-${prevShiftEntry.end}; content unchanged) ===\n=== END FILE ===`;
      const blockBytes = Buffer.byteLength(block, "utf8");
      const savedBytes = Math.max(0, fullSliceBlockBytes - blockBytes);

      metaUpdates.push({
        kind: "shift_slice",
        fullFileKey,
        oldSliceKey: oldKey,
        sliceKey,
        start: item.start,
        end: clampedEnd,
        oldCanonicalSpec: `${normAbs}:${prevShiftEntry.start}-${prevShiftEntry.end}`,
        canonicalSpec: `${normAbs}:${item.start}-${clampedEnd}`,
        stamp: postReadStamp,
        totalLines: lines.length,
        bytes: curNormBytes,
      });
      removedSliceKeys.push({ fullFileKey, sliceKey: oldKey });
      refreshedFiles.add(fullFileKey);

      fileEntries.push({
        pinned: Boolean(item.pinned),
        sortPath: fullFileKey,
        sortStart: item.start,
        sortEnd: clampedEnd,
        block,
        canonicalSpec: `${normAbs}:${item.start}-${clampedEnd}`,
        attachedItem: {
          path: labelPath,
          range: sliceKey,
          bytes: blockBytes,
          lines: sliceRawLines.length,
          estTokens: estimateTokens(block),
          mode: "shift",
          shiftedBy: delta,
          savedBytes,
          updated: true,
        },
      });
      continue;
    }

    // Resolve baseline for slice diff
    let baselineText = null;
    let baselineEntry = null;
    let baselineAnchorKey = null;
    let baselineAnchorSha = null;
    if (prevExact && prevExact.snapshotKey) {
      const snaps = await getSnapshots();
      if (typeof snaps?.[prevExact.snapshotKey] === "string") {
        baselineText = snaps[prevExact.snapshotKey];
        baselineEntry = prevExact;
        baselineAnchorKey = prevExact.anchorSnapshotKey || null;
        baselineAnchorSha = prevExact.anchorSha256 || null;
      }
    } else if (coveringBaseline) {
      baselineText = coveringBaseline.text;
      baselineEntry = coveringBaseline.entry;
      if (coveringBaseline.entry.baseMsgIdx === 0 && Buffer.byteLength(baselineText, "utf8") <= MAX_SNAPSHOT_FILE_BYTES) {
        baselineAnchorKey = coveringBaseline.sha256;
        baselineAnchorSha = coveringBaseline.sha256;
        snapshotUpdates[baselineAnchorKey] = baselineText;
      }
    }

    const coveredByExistingRange = (existingRangesByFile.get(fullFileKey) || []).some(
      (r) => r.start <= item.start && clampedEnd <= r.end
    );
    const isUpdate = Boolean(
      prevExact ||
        baselineEntry ||
        (legacyChanged && (existingAttachedKeys.has(canonicalKey) || existingAttachedKeys.has(fullFileKey) || coveredByExistingRange))
    );
    const updatedTag = isUpdate ? ", UPDATED since earlier turn" : "";
    const fullBlock = `=== FILE: ${labelPath} (lines ${item.start}-${clampedEnd} of ${lines.length}${updatedTag}) ===\n${numberedSlice}\n=== END FILE ===`;
    const fullBlockBytes = Buffer.byteLength(fullBlock, "utf8");

    let block = fullBlock;
    let attachModeUsed = "full";
    let savedBytes = 0;
    let diffHunks = 0;
    let nextDiffChainLen = 0;
    let isBaseReset = true;

    if (typeof baselineText === "string" && attachmentMode !== "full") {
      const oldLinesCount = baselineText === "" ? 0 : baselineText.split("\n").length;
      const diffResult = computeUnifiedDiff(baselineText, sliceNormText, {
        contextLines: 3,
        lineOffset: item.start,
      });
      if (!diffResult.fallback && !diffResult.identical) {
        const diffBlock = formatDiffBlock({
          labelPath,
          range: { start: item.start, end: clampedEnd },
          totalLines: lines.length,
          diffResult,
        });
        const diffBlockBytes = Buffer.byteLength(diffBlock, "utf8");
        const prevChain = baselineEntry?.diffChainLen || 0;
        const fb =
          attachmentMode === "diff"
            ? {
                fallback:
                  oldLinesCount === 0 ||
                  sliceRawLines.length === 0 ||
                  prevChain >= maxDiffChain ||
                  diffBlockBytes >= fullBlockBytes,
              }
            : shouldFallbackToFull({
                hasBaseline: true,
                diffResult,
                diffBlockBytes,
                fullBlockBytes,
                currentBytes: curNormBytes,
                oldLines: oldLinesCount,
                newLines: sliceRawLines.length,
                diffChainLen: prevChain,
                maxDiffChain,
              });
        if (!fb.fallback) {
          block = diffBlock;
          attachModeUsed = "diff";
          savedBytes = Math.max(0, fullBlockBytes - diffBlockBytes);
          diffHunks = diffResult.hunkCount;
          nextDiffChainLen = prevChain + 1;
          isBaseReset = false;
        }
      }
    }

    const snapshotKey = curNormBytes <= MAX_SNAPSHOT_FILE_BYTES ? curSha : null;
    if (snapshotKey) snapshotUpdates[snapshotKey] = sliceNormText;
    if (!prevFull && postReadStamp) stamps[fullFileKey] = postReadStamp;
    if (isUpdate) refreshedFiles.add(fullFileKey);

    metaUpdates.push({
      kind: "slice",
      fullFileKey,
      sliceKey,
      start: item.start,
      end: clampedEnd,
      canonicalSpec: `${normAbs}:${item.start}-${clampedEnd}`,
      stamp: postReadStamp,
      sha256: curSha,
      totalLines: lines.length,
      bytes: curNormBytes,
      diffChainLen: nextDiffChainLen,
      isBaseReset,
      baseMsgIdx: !isBaseReset ? (baselineEntry?.baseMsgIdx ?? null) : null,
      prevDiffMsgIdxs: !isBaseReset && Array.isArray(baselineEntry?.diffMsgIdxs) ? [...baselineEntry.diffMsgIdxs] : [],
      anchorSnapshotKey: !isBaseReset ? baselineAnchorKey : null,
      anchorSha256: !isBaseReset ? baselineAnchorSha : null,
      snapshotKey,
    });

    fileEntries.push({
      pinned: Boolean(item.pinned),
      sortPath: fullFileKey,
      sortStart: item.start,
      sortEnd: clampedEnd,
      block,
      canonicalSpec: `${normAbs}:${item.start}-${clampedEnd}`,
      attachedItem: {
        path: labelPath,
        range: sliceKey,
        bytes: attachModeUsed === "diff" ? Buffer.byteLength(block, "utf8") : Buffer.byteLength(numberedSlice, "utf8"),
        lines: Math.max(0, clampedEnd - item.start + 1),
        estTokens: estimateTokens(block),
        mode: attachModeUsed,
        ...(diffHunks > 0 ? { diffHunks } : {}),
        ...(savedBytes > 0 ? { savedBytes } : {}),
        ...(isUpdate ? { updated: true } : {}),
      },
    });
  }

  const extra = {
    stamps,
    refreshedFiles: [...refreshedFiles],
    metaUpdates,
    snapshotUpdates,
    removedSliceKeys,
    binaryClearedFiles: [...binaryClearedFiles],
  };
  if (fileEntries.length === 0) {
    return { userContent: prompt, attached: [], skipped, newlyAttached: [], ...extra };
  }

  // Canonical file-first layout: pinned_files (cold specs) first, then file_paths sorted deterministically, prompt LAST.
  fileEntries.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.sortPath !== b.sortPath) return a.sortPath < b.sortPath ? -1 : 1;
    if (a.sortStart !== b.sortStart) return a.sortStart - b.sortStart;
    return a.sortEnd - b.sortEnd;
  });
  const parts = fileEntries.map((e) => e.block);
  const fileAnchor = parts.length ? parts.join("\n\n") : null;
  const attached = fileEntries.map((e) => e.attachedItem);
  const newlyAttached = fileEntries.map((e) => e.canonicalSpec);
  parts.push(`[Task Instructions]\n${prompt}`);
  return { userContent: parts.join("\n\n"), fileAnchor, attached, skipped, newlyAttached, ...extra };
}

function safeSliceUtf16(str, maxChars) {
  if (str.length <= maxChars) return str;
  let end = maxChars;
  const code = str.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  const nl = str.lastIndexOf("\n", end);
  if (nl > maxChars * 0.6) end = nl;
  return str.slice(0, end);
}

function safeTailUtf16(str, maxChars) {
  if (str.length <= maxChars) return str;
  let start = str.length - maxChars;
  const code = str.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  const nl = str.indexOf("\n", start);
  if (nl !== -1 && nl < str.length - maxChars * 0.4) start = nl + 1;
  return str.slice(start);
}

async function maybeSpillOutput(fullText, meta = {}, opts = {}) {
  const text = String(fullText ?? "");
  const bytes = Buffer.byteLength(text, "utf8");
  if (opts.inline === true || SPILL_THRESHOLD_BYTES <= 0 || bytes <= SPILL_THRESHOLD_BYTES) {
    return { spilled: false, text, bytes, lines: text ? text.split(/\r?\n/).length : 0 };
  }

  await fsp.mkdir(OUTPUTS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const safeModel = String(meta.model || "model").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 40);
  const tag = String(meta.jobId || crypto.randomUUID().slice(0, 8)).replace(/[^a-zA-Z0-9_-]/g, "");
  const fileName = `${stamp}_${safeModel}_${tag}.md`;
  const outputPath = path.join(OUTPUTS_DIR, fileName);
  await fsp.writeFile(outputPath, text, "utf8");

  const linesArr = text.split(/\r?\n/);
  const lines = linesArr.length;
  const kb = (bytes / 1024).toFixed(1);

  // Extract preserved banners (Fallback/Warning) and trailing Usage footer
  const preservedTop = [];
  for (const l of linesArr.slice(0, 6)) {
    if (/^\[(Fallback|WARNING):/.test(l.trim())) preservedTop.push(l.trim());
  }
  let usageLine = "";
  let bodyEndIdx = linesArr.length;
  for (let i = linesArr.length - 1; i >= Math.max(0, linesArr.length - 4); i -= 1) {
    const t = linesArr[i].trim();
    if (/^\[Usage:/.test(t)) {
      usageLine = t;
      bodyEndIdx = i;
      break;
    }
  }
  const coreBody = linesArr.slice(0, bodyEndIdx).join("\n").trim();

  // Extract up to 10 markdown headings for quick navigation
  const headings = [];
  for (const l of coreBody.split("\n")) {
    if (/^#{1,4}\s+\S/.test(l)) {
      headings.push(l.trim().slice(0, 120));
      if (headings.length >= 10) break;
    }
  }

  const head = safeSliceUtf16(coreBody, 1500);
  const tail = coreBody.length > 2100 ? safeTailUtf16(coreBody, 400) : "";

  const previewParts = [`[Response spilled to file: ${outputPath} (${kb} KB, ${lines} lines)]`];
  if (preservedTop.length) previewParts.push(preservedTop.join("\n"));
  if (usageLine) previewParts.push(usageLine);
  if (headings.length) previewParts.push(`## Outline\n${headings.join("\n")}`);
  previewParts.push(`## Preview\n${head}\n\n... [truncated; use read_file("${outputPath.replace(/\\/g, "/")}") to inspect the full response]`);
  if (tail) previewParts.push(`## Tail\n${tail}`);

  return {
    spilled: true,
    outputPath,
    bytes,
    lines,
    text: previewParts.join("\n\n"),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatErrorWithCause(err) {
  const msg = err?.message || String(err);
  const code = err?.cause?.code;
  const causeMsg = err?.cause?.message;
  if (code || causeMsg) {
    return `${msg} (${[code, causeMsg].filter(Boolean).join(": ")})`;
  }
  return msg;
}

function stripHtml(raw) {
  return String(raw || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Reduce gateway error bodies (esp. nginx HTML pages) to a short status text.
function cleanErrorBody(rawText, maxLen = 200) {
  const raw = String(rawText || "");
  if (/<\s*(!doctype|html|head|body|center|h1)/i.test(raw)) {
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw)?.[1];
    const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(raw)?.[1];
    const text = stripHtml(title || h1 || raw);
    return (text || "HTML error page").slice(0, 120);
  }
  return raw.trim().slice(0, maxLen);
}

function isAbortLike(err) {
  const code = err?.cause?.code || "";
  return (
    err?.name === "AbortError" ||
    err?.name === "TimeoutError" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT"
  );
}

function backoffDelay(attempt, baseMs, jitter) {
  const delay = baseMs * 2 ** attempt;
  return jitter ? delay + Math.floor(Math.random() * Math.min(1000, delay / 2)) : delay;
}

async function sleepAbortable(ms, signal) {
  if (!signal) return sleep(ms);
  if (signal.aborted) throw signal.reason || new Error("aborted");
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const USAGE_COUNTERS = new Set([
  "prompt_tokens", "input_tokens", "promptTokenCount", "completion_tokens", "output_tokens",
  "candidatesTokenCount", "cached_tokens", "prompt_cache_hit_tokens", "cache_read_input_tokens",
  "cache_creation_input_tokens", "cache_write_tokens", "cachedContentTokenCount",
  "cached_content_token_count", "reasoning_tokens", "thoughtsTokenCount", "thoughts_token_count",
]);

function mergeUsageMonotonic(target, source) {
  if (!source || typeof source !== "object") return target;
  const out = target && typeof target === "object" ? { ...target } : {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || v === null) continue;
    if (USAGE_COUNTERS.has(k)) {
      const current = usageCounter(v);
      if (current !== null) out[k] = Math.max(usageCounter(out[k]) ?? 0, current);
    } else if (typeof v === "object" && !Array.isArray(v)) {
      out[k] = mergeUsageMonotonic(
        out[k] && typeof out[k] === "object" && !Array.isArray(out[k]) ? out[k] : {},
        v
      );
    } else {
      out[k] = v;
    }
  }
  return out;
}

function mergeResponseUsage(response, previous = null) {
  const merged = mergeUsageMonotonic(previous, response?.usage);
  const metadata = response?.usageMetadata;
  if (!metadata || typeof metadata !== "object") return merged;
  return { ...merged, usageMetadata: mergeUsageMonotonic(merged?.usageMetadata, metadata) };
}

function readResponsesOutput(response) {
  const output = Array.isArray(response?.output) ? response.output : [];
  const content = output.filter((item) => item?.type === "message")
    .flatMap((item) => Array.isArray(item.content) ? item.content : [])
    .map((part) => part?.type === "output_text" ? part.text : part?.type === "refusal" ? part.refusal : "")
    .filter((text) => typeof text === "string" && text.length > 0)
    .join("\n");
  const incompleteReason = response?.incomplete_details?.reason;
  const finishReason = response?.status === "completed" ? "stop" :
    response?.status === "incomplete" ? (incompleteReason === "max_output_tokens" ? "length" : incompleteReason || "incomplete") : null;
  return { content: content || (typeof response?.output_text === "string" ? response.output_text : ""), finishReason };
}

async function readSseStream(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf8");
  let buffer = "";
  let eventDataLines = [];
  let content = "";
  let reasoning = "";
  let finishReason = null;
  let model = null;
  let usage = null;
  let sawDone = false;
  let completedStream = false;

  const processEventPayload = (payload) => {
    const trimmed = payload.trim();
    if (!trimmed) return;
    if (trimmed === "[DONE]") {
      sawDone = true;
      completedStream = true;
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(trimmed);
    } catch {
      return;
    }
    const errObj =
      chunk.error ||
      chunk.response?.error ||
      (chunk.type === "error" ? chunk : null) ||
      (chunk.type === "response.failed" ? { message: chunk.response?.incomplete_details?.reason || "Response failed" } : null);
    if (errObj) {
      const msg = errObj.message || JSON.stringify(errObj);
      const sseErr = new Error(msg);
      const status = Number(errObj.status ?? errObj.statusCode ?? errObj.code);
      if (Number.isFinite(status)) sseErr.httpStatus = status;
      const errType = String(errObj.type || errObj.code || "").toLowerCase();
      if (
        (Number.isFinite(status) && status >= 400 && status < 500 && status !== 408 && status !== 429) ||
        QUOTA_EXHAUSTED_RX.test(msg) ||
        /invalid_request|authentication|permission|not_found|context_length|billing|insufficient_quota|content_filter|bad_request/i.test(
          errType
        ) ||
        /invalid_request|context_length_exceeded|maximum context length|authentication|unauthorized|forbidden|invalid api key/i.test(
          msg
        )
      ) {
        sseErr.nonRetryable = true;
        if (QUOTA_EXHAUSTED_RX.test(msg)) sseErr.providerQuotaDead = true;
      }
      throw sseErr;
    }
    if (chunk.model || chunk.response?.model) model = chunk.model || chunk.response.model;
    usage = mergeResponseUsage(chunk, usage);
    if (chunk.type === "response.output_text.delta" || chunk.type === "response.refusal.delta") {
      if (typeof chunk.delta === "string") content += chunk.delta;
    }
    if (chunk.type === "response.reasoning_summary_text.delta" || chunk.type === "response.reasoning_text.delta") {
      if (typeof chunk.delta === "string") reasoning += chunk.delta;
    }
    if (chunk.type === "response.completed" || chunk.type === "response.incomplete") {
      const terminal = readResponsesOutput(chunk.response);
      content = terminal.content || content;
      finishReason = terminal.finishReason || (chunk.type === "response.completed" ? "stop" : "incomplete");
      usage = mergeResponseUsage(chunk.response, usage);
      sawDone = true;
      completedStream = true;
    }
    const c = chunk.choices?.[0];
    if (c) {
      const delta = c.delta || {};
      if (typeof delta.content === "string") {
        content += delta.content;
      } else if (Array.isArray(delta.content)) {
        for (const part of delta.content) {
          if (typeof part === "string") content += part;
          else if (part && typeof part.text === "string") content += part.text;
        }
      }
      const r = delta.reasoning ?? delta.reasoning_content;
      if (typeof r === "string") reasoning += r;
      if (c.finish_reason) finishReason = c.finish_reason;
    }
  };

  const flushEvent = () => {
    if (eventDataLines.length === 0) return;
    const payload = eventDataLines.join("\n");
    eventDataLines = [];
    processEventPayload(payload);
  };

  const processLine = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      flushEvent();
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("data:")) {
      const value = line.length > 5 && line[5] === " " ? line.slice(6) : line.slice(5);
      // Fast-path: complete single-line JSON or [DONE] in gateways that omit blank event separators
      if (eventDataLines.length === 0) {
        const trimmed = value.trim();
        if (trimmed === "[DONE]") {
          processEventPayload(trimmed);
          return;
        }
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
          try {
            JSON.parse(trimmed);
            processEventPayload(trimmed);
            return;
          } catch {
            // Multi-line JSON event; accumulate until blank line
          }
        }
      }
      eventDataLines.push(value);
    }
  };

  const drainBufferLines = (final = false) => {
    let i = 0;
    let start = 0;
    while (!completedStream && i < buffer.length) {
      const ch = buffer.charCodeAt(i);
      if (ch === 10) {
        processLine(buffer.slice(start, i));
        i += 1;
        start = i;
      } else if (ch === 13) {
        if (i + 1 >= buffer.length && !final) break;
        processLine(buffer.slice(start, i));
        i += buffer.charCodeAt(i + 1) === 10 ? 2 : 1;
        start = i;
      } else {
        i += 1;
      }
    }
    buffer = buffer.slice(start);
  };

  try {
    while (!completedStream) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      drainBufferLines(false);
    }
    if (!completedStream) {
      buffer += decoder.decode();
      drainBufferLines(true);
      if (buffer.length > 0 && !completedStream) {
        processLine(buffer);
        buffer = "";
      }
      flushEvent();
    } else {
      void reader.cancel().catch(() => {});
    }
    return { model, content, reasoning, finishReason, usage, sawDone };
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal || typeof headerVal !== "string") return 0;
  const trimmed = headerVal.trim();
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs > 0) return Math.min(60_000, Math.trunc(secs * 1000));
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) {
    const delta = at - Date.now();
    return delta > 0 ? Math.min(60_000, delta) : 0;
  }
  return 0;
}

// opts: { maxRetries, backoffBaseMs, jitter, slowSkipMs, slowMaxRetries, hasFallback, signal, dispatcher }
async function fetchWithRetries(url, options, opts = {}) {
  const {
    maxRetries = 2,
    backoffBaseMs = 1000,
    jitter = false,
    slowSkipMs = 45_000,
    slowMaxRetries = null,
    hasFallback = false,
    signal,
    dispatcher,
  } = opts;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const attemptStart = Date.now();
    let retryAfterMs = 0;
    try {
      const reqOpts = dispatcher ? { ...options, signal, dispatcher } : { ...options, signal };
      const res = await fetch(url, reqOpts);
      const ct = res.headers.get("content-type") || "";
      if (res.ok && ct.toLowerCase().includes("text/event-stream") && res.body) {
        const sse = await readSseStream(res);
        if (!sse.content && !sse.finishReason) {
          throw new Error("Gateway returned empty SSE stream (0 content, no finish_reason)");
        }
        if (!sse.finishReason && !sse.sawDone) {
          throw new Error("Gateway SSE stream ended prematurely without finish_reason or [DONE]");
        }
        return { ok: true, status: res.status, sse };
      }
      const rawText = await res.text();
      if (res.ok) {
        return { ok: true, status: res.status, rawText };
      }
      if (res.status === 429 && QUOTA_EXHAUSTED_RX.test(rawText)) {
        return { ok: false, status: res.status, rawText, providerQuotaDead: true };
      }
      retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
      const elapsedMs = Date.now() - attemptStart;
      const isSlow = Boolean(slowSkipMs && elapsedMs > slowSkipMs);
      // Cap Cloudflare 524 (~100s origin timeout) and slow upstream errors so long timeouts don't burn 500s before falling back.
      let statusMaxRetries = res.status === 524 ? Math.min(maxRetries, slowMaxRetries ?? 1) : maxRetries;
      if (isSlow) {
        if (hasFallback || slowMaxRetries === null || slowMaxRetries === undefined) {
          statusMaxRetries = 0;
        } else {
          statusMaxRetries = Math.min(statusMaxRetries, slowMaxRetries);
        }
      }
      if (!RETRY_STATUSES.has(res.status) || attempt >= statusMaxRetries) {
        return { ok: false, status: res.status, rawText };
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
      const elapsedMs = Date.now() - attemptStart;
      const isSlow = Boolean(slowSkipMs && elapsedMs > slowSkipMs);
      let errMaxRetries = maxRetries;
      if (isSlow) {
        if (hasFallback || slowMaxRetries === null || slowMaxRetries === undefined) {
          errMaxRetries = 0;
        } else {
          errMaxRetries = Math.min(errMaxRetries, slowMaxRetries);
        }
      }
      if (err?.nonRetryable || isAbortLike(err) || signal?.aborted || attempt >= errMaxRetries) {
        const wrapped = new Error(formatErrorWithCause(err));
        if (err?.httpStatus !== undefined) wrapped.httpStatus = err.httpStatus;
        if (err?.providerQuotaDead) wrapped.providerQuotaDead = true;
        throw wrapped;
      }
    }
    try {
      const delayMs = Math.max(backoffDelay(attempt, backoffBaseMs, jitter), retryAfterMs);
      await sleepAbortable(delayMs, signal);
    } catch (abortErr) {
      throw new Error(formatErrorWithCause(abortErr));
    }
  }
  throw lastErr || new Error("Request failed");
}

// ---------------------------------------------------------------------------
// Token usage & USD cost accounting
// Pricing (USD per 1M tokens) comes from entry.pricing ({ input, cachedInput, output, tiers: [{ above, ... }] }
// or a string "2/0.10/10; >272K: 4/0.20/15"), falling back to a "($2/$0.10/$10; >272K: ...)" note in description.
// A tier applies to the whole request when promptTokens > tier.above.
// ---------------------------------------------------------------------------

function usageCounter(v) {
  if (typeof v !== "number" && (typeof v !== "string" || !/^\d+$/.test(v.trim()))) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function nonNegNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeUsage(u) {
  if (!u || typeof u !== "object") return null;
  const meta = u.usageMetadata;
  const prompt = usageCounter(u.prompt_tokens) ?? usageCounter(u.input_tokens) ??
    usageCounter(u.promptTokenCount) ?? usageCounter(meta?.promptTokenCount);
  const completion = usageCounter(u.completion_tokens) ?? usageCounter(u.output_tokens) ??
    usageCounter(u.candidatesTokenCount) ?? usageCounter(meta?.candidatesTokenCount);
  const cacheReadInput = usageCounter(u.cache_read_input_tokens);
  const cacheCreationInput = usageCounter(u.cache_creation_input_tokens);
  // Gateways may report the same cache hit under several keys (often with a stale 0 in OpenAI-style details): take the max.
  const cachedCandidates = [
    u.prompt_tokens_details?.cached_tokens,
    u.input_tokens_details?.cached_tokens,
    u.cached_tokens,
    u.prompt_cache_hit_tokens,
    u.cache_read_input_tokens,
    u.cachedContentTokenCount,
    u.cached_content_token_count,
    meta?.cachedContentTokenCount,
    meta?.cached_content_token_count,
  ]
    .map(nonNegNum)
    .filter((v) => v !== null);
  const cached = cachedCandidates.length ? Math.max(...cachedCandidates) : null;
  if (prompt === null && completion === null && cacheReadInput === null && cacheCreationInput === null && cached === null) {
    return null;
  }
  const reasoning = usageCounter(
    u.completion_tokens_details?.reasoning_tokens ??
      u.output_tokens_details?.reasoning_tokens ??
      u.reasoning_tokens ??
      u.thoughtsTokenCount ??
      u.thoughts_token_count ??
      meta?.thoughtsTokenCount
  );
  // Anthropic-style usage: input_tokens excludes both cache reads and cache writes.
  const anthropicStyle =
    u.prompt_tokens === undefined &&
    u.promptTokenCount === undefined &&
    meta?.promptTokenCount === undefined &&
    (cacheReadInput !== null || cacheCreationInput !== null);
  const promptTokens = anthropicStyle && prompt !== null
    ? prompt + (cacheReadInput ?? 0) + (cacheCreationInput ?? 0)
    : (prompt ?? 0);
  const cachedTokens = prompt === null ? (cached ?? 0) : Math.min(cached ?? 0, promptTokens);
  const cacheWriteTokens = Math.max(
    cacheCreationInput ?? 0,
    usageCounter(u.prompt_tokens_details?.cache_creation_input_tokens) ?? 0,
    usageCounter(u.prompt_tokens_details?.cache_write_tokens) ?? 0,
    usageCounter(u.input_tokens_details?.cache_write_tokens) ?? 0
  );
  return {
    promptTokens,
    inputTokensKnown: prompt !== null,
    cachedTokens,
    cacheWriteTokens,
    cacheStatus: cached === null ? "unknown" : cached > 0 ? "hit" : "miss",
    cacheEligible: promptTokens > 0 && cached !== null,
    completionTokens: completion ?? 0,
    reasoningTokens: reasoning ?? 0,
  };
}

function parseRate(seg) {
  const nums = [...String(seg).matchAll(/(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  if (nums.length >= 3) return { input: nums[0], cachedInput: nums[1], output: nums[2] };
  if (nums.length === 2) return { input: nums[0], cachedInput: nums[0], output: nums[1] };
  if (nums.length === 1 && nums[0] === 0) return { input: 0, cachedInput: 0, output: 0 };
  return null;
}

function parsePricingString(str) {
  const s = String(str || "").trim();
  if (!s) return null;
  if (/^free$/i.test(s)) return { input: 0, cachedInput: 0, output: 0 };
  let base = null;
  const tiers = [];
  for (const seg of s.split(";").map((x) => x.trim()).filter(Boolean)) {
    const m = /^>\s*(\d+(?:\.\d+)?)\s*([kKmM])?\s*(?:tokens?)?\s*:\s*(.+)$/.exec(seg);
    if (m) {
      const mult = /k/i.test(m[2] || "") ? 1000 : /m/i.test(m[2] || "") ? 1_000_000 : 1;
      const rate = parseRate(m[3]);
      if (rate) tiers.push({ above: Math.round(Number(m[1]) * mult), ...rate });
    } else if (!base) {
      base = parseRate(seg);
    }
  }
  if (!base) return null;
  tiers.sort((a, b) => a.above - b.above);
  return tiers.length ? { ...base, tiers } : base;
}

function normalizePricingObject(p) {
  if (!p || typeof p !== "object") return null;
  const input = nonNegNum(p.input);
  const output = nonNegNum(p.output);
  if (input === null || output === null) return null;
  const out = { input, cachedInput: nonNegNum(p.cachedInput) ?? input, output };
  if (Array.isArray(p.tiers)) {
    const tiers = p.tiers
      .map((t) => {
        const above = nonNegNum(t?.above);
        const r = normalizePricingObject(t);
        return above !== null && r ? { above, ...r } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.above - b.above);
    if (tiers.length) out.tiers = tiers;
  }
  return out;
}

// Returns { pricing, source: "config" | "description" | null }
function resolvePricing(entry) {
  if (!entry) return { pricing: null, source: null };
  if (entry.pricing && typeof entry.pricing === "object") {
    const p = normalizePricingObject(entry.pricing);
    if (p) return { pricing: p, source: "config" };
  }
  if (typeof entry.pricing === "string") {
    const p = parsePricingString(entry.pricing);
    if (p) return { pricing: p, source: "config" };
  }
  const m = /\(([^()]*\$[^()]*)\)/.exec(String(entry.description || ""));
  if (m) {
    const p = parsePricingString(m[1].slice(m[1].indexOf("$")));
    if (p) return { pricing: p, source: "description" };
  }
  return { pricing: null, source: null };
}

function fmtThreshold(n) {
  if (n >= 1_000_000 && n % 1_000_000 === 0) return `${n / 1_000_000}M`;
  if (n >= 1000 && n % 1000 === 0) return `${n / 1000}K`;
  return String(n);
}

function formatPricing(p) {
  if (!p) return "";
  const r = (x) => `${x.input}/${x.cachedInput ?? x.input}/${x.output}`;
  return [r(p), ...(p.tiers || []).map((t) => `>${fmtThreshold(t.above)}: ${r(t)}`)].join("; ");
}

function computeCost(u, p) {
  if (!u || !p || (u.cacheEligible === false && u.promptTokens === 0 && u.cachedTokens > 0)) {
    return { costUsd: null, tier: null };
  }
  let rate = p;
  let tier = null;
  for (const t of p.tiers || []) {
    if (u.promptTokens > t.above) {
      rate = t;
      tier = t.above;
    }
  }
  const cached = Math.min(u.cachedTokens || 0, u.promptTokens);
  const uncached = u.promptTokens - cached;
  const cost =
    (uncached * rate.input + cached * (rate.cachedInput ?? rate.input) + u.completionTokens * rate.output) / 1e6;
  return { costUsd: Math.round(cost * 1e8) / 1e8, tier };
}

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  if (v < 1_000_000) {
    const k = v / 1000;
    return `${(k < 100 ? k.toFixed(1) : k.toFixed(0)).replace(/\.0$/, "")}k`;
  }
  return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
}

function fmtUsd(c) {
  if (c === null || c === undefined || !Number.isFinite(c)) return "cost n/a";
  if (c === 0) return "$0";
  if (c < 0.0001) return "<$0.0001";
  if (c < 0.01) return `$${c.toFixed(4)}`;
  return `$${c.toFixed(2)}`;
}

function formatUsageLine(u, costUsd, tier) {
  if (!u) return "Usage: n/a";
  const cached = u.cachedTokens > 0 ? ` (${fmtTokens(u.cachedTokens)} cached)` : "";
  const reasoning = u.reasoningTokens > 0 ? ` (${fmtTokens(u.reasoningTokens)} reasoning)` : "";
  const tierNote = tier !== null && tier !== undefined ? ` @>${fmtThreshold(tier)} tier` : "";
  const cost = costUsd === null || costUsd === undefined ? "cost n/a" : `~${fmtUsd(costUsd)}${tierNote}`;
  return `Usage: ${u.inputTokensKnown === false ? "unknown" : fmtTokens(u.promptTokens)} in${cached} / ${fmtTokens(u.completionTokens)} out${reasoning} (${cost})`;
}

let usageWriteChain = Promise.resolve();
let usageAppendCount = 0;

function recordUsage(rec) {
  const line = JSON.stringify(rec) + "\n";
  usageWriteChain = usageWriteChain
    .then(async () => {
      await fsp.mkdir(path.dirname(USAGE_FILE), { recursive: true });
      await fsp.appendFile(USAGE_FILE, line, "utf8");
      usageAppendCount += 1;
      if (usageAppendCount % 250 === 0) await compactUsageFile();
    })
    .catch(() => {});
  return usageWriteChain;
}

async function readUsageRecords() {
  await usageWriteChain;
  let raw = "";
  try {
    raw = await fsp.readFile(USAGE_FILE, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r === "object" && r.ts) out.push(r);
    } catch {
      // skip corrupt line
    }
  }
  return out;
}

async function compactUsageFile() {
  try {
    const raw = await fsp.readFile(USAGE_FILE, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length <= USAGE_MAX_LINES) return;
    const kept = lines.slice(-USAGE_KEEP_LINES).join("\n") + "\n";
    const tmp = `${USAGE_FILE}.tmp-${process.pid}`;
    await fsp.writeFile(tmp, kept, "utf8");
    await fsp.rename(tmp, USAGE_FILE).catch(async () => {
      await fsp.writeFile(USAGE_FILE, kept, "utf8");
      await fsp.unlink(tmp).catch(() => {});
    });
  } catch {
    // best-effort
  }
}

function localDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function summarizeUsage(records) {
  const mk = () => ({
    requests: 0,
    promptTokens: 0,
    cachedTokens: 0,
    cachePromptTokens: 0,
    cacheHitTokens: 0,
    cacheUnknown: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
    unpriced: 0,
    missingUsage: 0,
  });
  const add = (b, r) => {
    b.requests += 1;
    b.promptTokens += r.promptTokens || 0;
    b.cachedTokens += r.cachedTokens || 0;
    const known = r.cacheEligible ?? (r.promptTokens > 0 && r.cachedTokens > 0);
    if (known) {
      b.cachePromptTokens += r.promptTokens || 0;
      b.cacheHitTokens += r.cachedTokens || 0;
    } else {
      b.cacheUnknown += 1;
    }
    b.completionTokens += r.completionTokens || 0;
    b.reasoningTokens += r.reasoningTokens || 0;
    if (typeof r.costUsd === "number") b.costUsd += r.costUsd;
    else if (r.hasUsage === false) b.missingUsage += 1;
    else b.unpriced += 1;
  };
  const todayKey = localDateKey(new Date());
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const summary = { session: mk(), today: mk(), last7d: mk(), all: mk(), keepalive: mk(), byModelToday: {} };
  for (const r of records) {
    if (r.source === "keepalive") {
      add(summary.keepalive, r);
      continue;
    }
    if (r.source === "test" || r.source === "healthcheck") continue;
    const t = Date.parse(r.ts);
    add(summary.all, r);
    if (r.session === SESSION_ID) add(summary.session, r);
    if (Number.isFinite(t) && t >= weekAgo) add(summary.last7d, r);
    if (Number.isFinite(t) && localDateKey(new Date(t)) === todayKey) {
      add(summary.today, r);
      const key = r.model || "?";
      summary.byModelToday[key] = summary.byModelToday[key] || mk();
      add(summary.byModelToday[key], r);
    }
  }
  for (const b of [summary.session, summary.today, summary.last7d, summary.all, summary.keepalive, ...Object.values(summary.byModelToday)]) {
    b.costUsd = Math.round(b.costUsd * 1e6) / 1e6;
  }
  return summary;
}

function summaryLine(label, b) {
  const notes = [];
  if (b.unpriced) notes.push(`${b.unpriced} unpriced`);
  if (b.missingUsage) notes.push(`${b.missingUsage} no-usage`);
  const suffix = notes.length ? `, ${notes.join(", ")}` : "";
  return `${label}: ${fmtUsd(b.costUsd)} · ${b.requests} req · ${fmtTokens(b.promptTokens)} in (${fmtTokens(b.cachedTokens)} cached) / ${fmtTokens(b.completionTokens)} out${suffix}`;
}

function effectiveMaxPromptTokens(entry) {
  if (!entry) return null;
  const explicit = nonNegNum(entry.maxPromptTokens);
  if (explicit && explicit > 0) return Math.trunc(explicit);
  const ctx = nonNegNum(entry.contextWindow);
  if (ctx && ctx > 0) return Math.floor(ctx * 0.8);
  return null;
}

function suggestAlternativeModel(config, currentKey, requestBytes, estPromptTokens) {
  const models = config.models || {};
  const candidates = Object.entries(models).filter(([k, m]) => {
    if (k === currentKey) return false;
    if (!gatewayKeys(config, m).length) return false;
    if (m.maxRequestBytes && requestBytes > m.maxRequestBytes) return false;
    const maxP = effectiveMaxPromptTokens(m);
    if (maxP && estPromptTokens > maxP) return false;
    return true;
  });
  if (candidates.length === 0) return null;
  // Prefer paid counterpart when leaving *-free, else highest context window
  if (currentKey.endsWith("-free")) {
    const base = currentKey.slice(0, -5);
    const match = candidates.find(([k]) => k === base);
    if (match) return match[0];
  }
  candidates.sort((a, b) => (b[1].contextWindow || 0) - (a[1].contextWindow || 0));
  return candidates[0][0];
}

function gatewayHost(baseUrl) {
  if (!baseUrl) return null;
  try {
    return new URL(String(baseUrl)).host || String(baseUrl);
  } catch {
    return String(baseUrl);
  }
}

function fileAnchorKey(system, fileAnchor) {
  if (!fileAnchor) return null;
  const prefix = system ? `sys:${system}\nfiles:${fileAnchor}` : `files:${fileAnchor}`;
  return `pfx-${crypto.createHash("sha256").update(prefix).digest("hex").slice(0, 32)}`;
}

function derivePromptCacheKey(args, messages, cacheAnchor) {
  if (typeof cacheAnchor === "string") return cacheAnchor;
  // Prefer file-anchor prefix hash whenever files are present so sibling sessions and parallel fan-outs
  // on the same files route to the same KV cache backend, and remain stable across turns / compact.
  if (cacheAnchor === undefined && Array.isArray(messages) && messages.length > 0) {
    const prefixParts = [];
    let hasFiles = false;
    for (const m of messages) {
      if (!m || typeof m.content !== "string") continue;
      if (m.role === "system") {
        prefixParts.push(`sys:${m.content}`);
      } else if (m.role === "user") {
        const endFileIdx = m.content.lastIndexOf("=== END FILE ===");
        const idx =
          endFileIdx > 0
            ? m.content.indexOf("\n\n[Task Instructions]\n", endFileIdx)
            : m.content.indexOf("\n\n[Task Instructions]\n");
        if (idx > 0 && m.content.startsWith("=== FILE:")) {
          prefixParts.push(`files:${m.content.slice(0, idx)}`);
          hasFiles = true;
        } else if (m.content.startsWith("=== FILE:")) {
          prefixParts.push(`files:${m.content}`);
          hasFiles = true;
        }
        break;
      }
    }
    if (hasFiles) {
      const staticPrefix = prefixParts.join("\n");
      return `pfx-${crypto.createHash("sha256").update(staticPrefix).digest("hex").slice(0, 32)}`;
    }
  }
  const sid = typeof args?.session_id === "string" ? args.session_id.trim() : "";
  if (sid) {
    return sid.length <= 64
      ? sid
      : `sess-${crypto.createHash("sha256").update(sid).digest("hex").slice(0, 48)}`;
  }
  return null;
}

function gatewayApiType(entry) {
  return entry?.apiType === "responses" ? "responses" : "chat_completions";
}

function buildRequestPlan(entry, modelKey, messages, args, config, fileMeta = null) {
  const defaultMaxTokens = entry.defaultMaxTokens ?? config.defaultMaxTokens ?? 128000;
  const coercedMax =
    typeof args.max_tokens === "string" && args.max_tokens.trim() !== ""
      ? Number(args.max_tokens)
      : args.max_tokens;
  let effectiveMaxTokens =
    typeof coercedMax === "number" && Number.isFinite(coercedMax) && coercedMax > 0
      ? Math.trunc(coercedMax)
      : defaultMaxTokens;
  const rawEffort =
    (typeof args.reasoning_effort === "string" && args.reasoning_effort.trim()) ||
    (typeof entry.defaultReasoningEffort === "string" && entry.defaultReasoningEffort.trim()) ||
    (typeof config.defaultReasoningEffort === "string" && config.defaultReasoningEffort.trim()) ||
    "";
  const effectiveReasoningEffort = rawEffort ? rawEffort.toLowerCase() : "";

  // Enforce safe max_tokens floor for medium/high/xhigh reasoning so internal reasoning doesn't exhaust output budget.
  if (effectiveReasoningEffort && effectiveReasoningEffort !== "low") {
    const effortFloor =
      (effectiveReasoningEffort === "xhigh" || effectiveReasoningEffort === "max")
        ? 65536
        : effectiveReasoningEffort === "high"
          ? 32768
          : effectiveReasoningEffort === "medium"
            ? 16384
            : 0;
    if (effortFloor > 0 && effectiveMaxTokens < effortFloor) {
      effectiveMaxTokens = effortFloor;
    }
  }

  const joined = messages.map((m) => String(m.content || "")).join("\n");
  const estPromptTokens = estimateTokens(joined);
  const maxPromptTokens = effectiveMaxPromptTokens(entry);

  if (entry.contextWindow && estPromptTokens > 0) {
    const headroom = entry.contextWindow - estPromptTokens - 2048;
    const clampedHeadroom = Math.max(256, headroom);
    if (effectiveMaxTokens > clampedHeadroom) {
      effectiveMaxTokens =
        clampedHeadroom >= 4096
          ? Math.floor(clampedHeadroom / 4096) * 4096
          : Math.max(256, Math.trunc(clampedHeadroom));
    }
  }

  const responses = gatewayApiType(entry) === "responses";
  if (responses) effectiveMaxTokens = Math.max(16, effectiveMaxTokens);
  const model = entry.model || modelKey;
  const body = responses
    ? { model, input: messages, max_output_tokens: effectiveMaxTokens, stream: true, store: false }
    : { model, messages, max_tokens: effectiveMaxTokens, stream: true };
  if (effectiveReasoningEffort && !reasoningEffortRejected.has(reasoningCapabilityKey(entry, modelKey, effectiveReasoningEffort))) {
    if (responses) body.reasoning = { effort: effectiveReasoningEffort };
    else body.reasoning_effort = effectiveReasoningEffort;
  }
  if (typeof args.temperature === "number") body.temperature = args.temperature;
  if (!responses && entry.streamUsage !== false) body.stream_options = { include_usage: true };
  const wantPromptCacheKey = entry.promptCacheKey === true || (responses && entry.promptCacheKey !== false);
  if (wantPromptCacheKey && !entry.maxRequestBytes && !promptCacheKeyRejected.has(cacheCapabilityKey(entry, modelKey))) {
    const cacheKey = derivePromptCacheKey(args, messages, fileMeta?.cacheAnchor);
    if (cacheKey) body.prompt_cache_key = cacheKey;
  }
  const retention = typeof entry.promptCacheRetention === "string" ? entry.promptCacheRetention.trim() : "";
  if (
    retention &&
    !entry.maxRequestBytes &&
    !promptCacheRetentionRejected.has(cacheCapabilityKey(entry, modelKey))
  ) {
    body.prompt_cache_retention = retention;
  }

  const serialized = JSON.stringify(body);
  const requestBytes = Buffer.byteLength(serialized, "utf8");

  const { pricing } = resolvePricing(entry);
  const { costUsd: estInputCostUsd, tier: pricingTier } = computeCost(
    { promptTokens: estPromptTokens, cachedTokens: 0, completionTokens: 0 },
    pricing
  );

  const errors = [];
  const warnings = [];
  const topFiles = (fileMeta?.attached || [])
    .slice()
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 5);
  const topHint = topFiles.length
    ? ` Largest files: ${topFiles.map((f) => `${path.basename(f.path)} (${(f.bytes / 1024).toFixed(1)} KB / ~${fmtTokens(f.estTokens)} tok)`).join(", ")}.`
    : "";

  const suggestedModel = suggestAlternativeModel(config, modelKey, requestBytes, estPromptTokens);
  const routeHint = suggestedModel
    ? ` Suggested model: "${suggestedModel}".`
    : " Trim or line-slice file_paths (e.g. path:1-200).";

  if (!gatewayKeys(config, entry).length) {
    errors.push(`API key is not configured for "${modelKey}". Add a model or gateway key in ${CONFIG_PATH}`);
  }
  if (entry.maxRequestBytes && requestBytes > entry.maxRequestBytes) {
    errors.push(
      `Payload (${requestBytes} B) exceeds "${modelKey}" gateway limit (${entry.maxRequestBytes} B).${routeHint}${topHint}`
    );
  }
  if (maxPromptTokens && estPromptTokens > maxPromptTokens) {
    errors.push(
      `Estimated prompt (~${fmtTokens(estPromptTokens)} tokens) exceeds "${modelKey}" safe prompt limit (${fmtTokens(maxPromptTokens)} of ${fmtTokens(entry.contextWindow)} context).${routeHint}${topHint}`
    );
  }
  if (pricingTier !== null && pricingTier !== undefined) {
    warnings.push(`Crosses long-context pricing tier (>${fmtThreshold(pricingTier)} tokens); higher per-token rate applies.`);
  }
  if (fileMeta?.skipped?.length) {
    warnings.push(`Auto-skipped ${fileMeta.skipped.length} non-code/ignored/binary item(s).`);
  }
  if (
    /hexide\.fun/i.test(String(entry.baseUrl || "")) &&
    requestBytes > 20_000 &&
    (effectiveReasoningEffort === "xhigh" || effectiveReasoningEffort === "max")
  ) {
    warnings.push(
      "Large payload (>20 KB) with reasoning_effort=xhigh on hexide.fun risks Cloudflare 100s HTTP 524 TTFB timeouts; consider high/medium effort, smaller shards, or subq-savant-1.4."
    );
  }

  return {
    body,
    serialized,
    requestBytes,
    estPromptTokens,
    maxPromptTokens,
    effectiveMaxTokens,
    effectiveReasoningEffort: body.reasoning_effort || body.reasoning?.effort || null,
    estInputCostUsd,
    pricingTier,
    errors,
    warnings,
    suggestedModel: errors.length > 0 ? suggestedModel : null,
    topFiles,
  };
}

async function prepareCall(args) {
  const config = loadConfig();
  const models = config.models || {};

  const hasSessionId =
    args.session_id !== undefined && args.session_id !== null && String(args.session_id).trim() !== "";
  let sessionMeta = null;
  let existing = null;
  let priorSession = null;
  let sessionId = null;
  const resetSession = args.reset_session === true;

  if (hasSessionId) {
    sessionId = validateSessionId(args.session_id);
    if (args.dry_run !== true) {
      cancelKeepalive(sessionId);
    }
    priorSession = await loadSession(sessionId);
    if (!resetSession) existing = priorSession;
  }

  const explicitModel = typeof args.model === "string" && args.model.trim() !== "" ? args.model.trim() : null;
  const sessionWarnings = [];
  let modelKey = explicitModel || existing?.model || config.defaultModel || Object.keys(models)[0];
  // Session pinned to a model alias that was since renamed/deleted from gateways.json: re-pin to the default instead of failing every turn.
  if (!explicitModel && existing?.model && !models[existing.model]) {
    const replacement = config.defaultModel && models[config.defaultModel] ? config.defaultModel : Object.keys(models)[0];
    if (replacement) {
      sessionWarnings.push(
        `Session "${sessionId}" model "${existing.model}" is no longer configured; switched to "${replacement}" (prefix-cache will miss once).`
      );
      modelKey = replacement;
    }
  }
  const entry = models[modelKey];
  if (!entry) {
    throw new Error(`Unknown model "${modelKey}". Available: ${Object.keys(models).join(", ")}`);
  }

  let effectiveSystem = null;
  if (hasSessionId) {
    if (existing) {
      effectiveSystem = existing.system ?? null;
      if (
        typeof args.system === "string" &&
        args.system.length > 0 &&
        args.system !== (existing.system ?? "")
      ) {
        sessionWarnings.push(
          `Ignored conflicting system prompt for session "${sessionId}" to preserve prefix-cache (pass reset_session: true to change system prompt).`
        );
      }
      if (explicitModel && existing.model && explicitModel !== existing.model) {
        sessionWarnings.push(
          `Switched model in session "${sessionId}" from "${existing.model}" to "${explicitModel}"; prefix-cache may miss on the new model.`
        );
      }
    } else {
      effectiveSystem = typeof args.system === "string" && args.system.length > 0 ? args.system : null;
    }
  } else {
    effectiveSystem = typeof args.system === "string" && args.system.length > 0 ? args.system : null;
  }

  const priorAttached = existing ? existing.attached_files || [] : [];
  const hasSensitiveHistory = priorAttached.some((file) => isSensitiveAttachment(parseFileSpec(file).filePath));
  const sensitiveHistoryMessage = "This session contains a previously attached credential file. Use a new session_id to continue.";
  if (hasSensitiveHistory && args.dry_run !== true) throw new Error(sensitiveHistoryMessage);
  const priorMessages = existing ? existing.messages || [] : [];
  const fileMeta = await resolveAndBuildUserContent(
    args.prompt,
    args.file_paths,
    priorAttached,
    existing ? existing.attached_stamps || {} : null,
    {
      attachedMeta: existing ? existing.attached_meta || null : null,
      loadSnapshots: existing && sessionId ? () => readSessionSnapshots(SESSIONS_DIR, sessionId) : null,
      pinnedFiles: args.pinned_files,
      attachmentMode: args.attachment_mode,
    }
  );
  if (hasSessionId && fileMeta.refreshedFiles?.length) {
    sessionWarnings.push(
      `Re-attached ${fileMeta.refreshedFiles.length} file(s) changed on disk since they were first sent in session "${sessionId}".`
    );
  }

  // Stabilize reasoning_effort across turns of an existing session when caller omits reasoning_effort
  const hasExplicitEffort = typeof args.reasoning_effort === "string" && args.reasoning_effort.trim().length > 0;
  const effectiveArgs =
    !hasExplicitEffort && existing?.lastReasoningEffort
      ? { ...args, reasoning_effort: existing.lastReasoningEffort }
      : args;

  const messages = [];
  if (effectiveSystem) {
    messages.push({ role: "system", content: effectiveSystem });
  }
  for (const m of priorMessages) {
    messages.push({ role: m.role, content: m.content });
  }
  messages.push({ role: "user", content: fileMeta.userContent });
  fileMeta.cacheAnchor = priorMessages.length
    ? (existing.cacheAnchor === undefined ? derivePromptCacheKey({}, messages) : existing.cacheAnchor)
    : fileAnchorKey(effectiveSystem, fileMeta.fileAnchor);

  const plan = buildRequestPlan(entry, modelKey, messages, effectiveArgs, config, fileMeta);
  if (hasSensitiveHistory) plan.errors.push(sensitiveHistoryMessage);
  if (sessionWarnings.length > 0) {
    plan.warnings.push(...sessionWarnings);
  }

  if (hasSessionId) {
    const siblings = !existing && !resetSession ? findSiblingSessions(sessionId, modelKey, fileMeta) : [];
    sessionMeta = {
      session_id: sessionId,
      existed: Boolean(existing),
      reset: resetSession,
      effectiveSystem,
      userContent: fileMeta.userContent,
      newlyAttached: fileMeta.newlyAttached || [],
      stamps: fileMeta.stamps || {},
      refreshedFiles: fileMeta.refreshedFiles || [],
      metaUpdates: fileMeta.metaUpdates || [],
      snapshotUpdates: fileMeta.snapshotUpdates || {},
      removedSliceKeys: fileMeta.removedSliceKeys || [],
      binaryClearedFiles: fileMeta.binaryClearedFiles || [],
      historyCount: priorMessages.length,
      previouslyAttached: priorAttached.length,
      baseRevision: sessionRevision(priorSession),
      previousModel: existing?.model ?? null,
      previousUpdatedAt: existing?.updatedAt ?? null,
      previousReasoningEffort: existing?.lastReasoningEffort ?? null,
      previousPromptTokens: existing?.lastPromptTokens || 0,
      requestedModel: explicitModel || (models[existing?.requestedModel] ? existing.requestedModel : modelKey),
      credentialId: existing?.credentialId ?? null,
      cacheAnchor: fileMeta.cacheAnchor,
      siblings,
      sessionWarnings: [...sessionWarnings],
    };
  }

  return {
    config,
    models,
    modelKey,
    entry,
    messages,
    fileMeta,
    plan,
    sessionMeta,
    effectiveArgs,
    keepWarm: typeof args.keep_warm === "boolean" ? args.keep_warm : null,
  };
}

function buildSessionMessages(session) {
  const msgs = [];
  if (session?.system) {
    msgs.push({ role: "system", content: session.system });
  }
  for (const m of session?.messages || []) {
    if (m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string") {
      msgs.push({ role: m.role, content: m.content });
    }
  }
  return msgs;
}

function cancelKeepalive(sessionId) {
  if (!sessionId) return;
  const active = keepaliveTimers.get(sessionId);
  if (active) {
    clearTimeout(active.timer);
    keepaliveTimers.delete(sessionId);
  }
}

function cancelAllKeepalives() {
  for (const [sid, active] of keepaliveTimers) {
    clearTimeout(active.timer);
    keepaliveTimers.delete(sid);
  }
}

process.on("exit", cancelAllKeepalives);

function scheduleKeepaliveStep(sessionId, modelKey, expectedUpdatedAt, remainingPings, token, delayMs = KEEPALIVE_INTERVAL_MS) {
  if (remainingPings <= 0) return;
  const timer = setTimeout(() => {
    void runKeepalivePing(sessionId, modelKey, expectedUpdatedAt, remainingPings, token);
  }, delayMs);
  timer.unref();
  keepaliveTimers.set(sessionId, { timer, token });
}

async function runKeepalivePing(sessionId, modelKey, expectedUpdatedAt, remainingPings, token) {
  if (keepaliveTimers.get(sessionId)?.token !== token) return;
  if (sessionLocks.has(sessionId)) {
    if (keepaliveTimers.get(sessionId)?.token === token) keepaliveTimers.delete(sessionId);
    return;
  }
  const fresh = await loadSession(sessionId).catch(() => null);
  if (keepaliveTimers.get(sessionId)?.token !== token) return;
  if (!fresh || fresh.updatedAt !== expectedUpdatedAt || !Array.isArray(fresh.messages) || fresh.messages.length < 2) {
    keepaliveTimers.delete(sessionId);
    return;
  }
  let config;
  try {
    config = loadConfig();
  } catch {
    keepaliveTimers.delete(sessionId);
    return;
  }
  const resolvedModelKey =
    (modelKey && config.models?.[modelKey] ? modelKey : "") ||
    (fresh.model && config.models?.[fresh.model] ? fresh.model : "");
  const configured = resolvedModelKey ? config.models?.[resolvedModelKey] : null;
  const apiKey = configured ? preferredGatewayKeys(config, configured, fresh.credentialId)[0] : null;
  const entry = configured && apiKey ? { ...configured, apiKey } : null;
  const pk = entry ? cacheCapabilityKey(entry, resolvedModelKey) : "";
  if (
    !entry ||
    !entry.baseUrl ||
    !entry.apiKey ||
    !String(entry.apiKey).trim() ||
    entry.noCache === true ||
    resolvedModelKey.endsWith("-free") ||
    String(entry?.model || "").toLowerCase().endsWith("-free") ||
    /eide\.pro/i.test(String(entry.baseUrl)) ||
    entry.maxRequestBytes ||
    keepaliveDead.has(pk)
  ) {
    keepaliveTimers.delete(sessionId);
    return;
  }
  const kaIntervalMs =
    Number.isFinite(entry.keepaliveIntervalMs) && entry.keepaliveIntervalMs > 0
      ? Math.trunc(entry.keepaliveIntervalMs)
      : KEEPALIVE_INTERVAL_MS;
  const cooldownUntil = keepaliveCooldownUntil.get(pk) || 0;
  if (cooldownUntil > Date.now()) {
    const waitMs = cooldownUntil - Date.now();
    if (waitMs <= kaIntervalMs) {
      scheduleKeepaliveStep(sessionId, modelKey, expectedUpdatedAt, remainingPings, token, waitMs);
    } else {
      keepaliveTimers.delete(sessionId);
    }
    return;
  }

  if (fresh.attached_files.some((file) => isSensitiveAttachment(parseFileSpec(file).filePath))) {
    keepaliveTimers.delete(sessionId);
    return;
  }
  const kaMessages = [...buildSessionMessages(fresh), { role: "user", content: "." }];
  const kaIsResponses = gatewayApiType(entry) === "responses";
  const body = kaIsResponses
    ? { model: entry.model || resolvedModelKey, input: kaMessages, max_output_tokens: 16, stream: false, store: false }
    : { model: entry.model || resolvedModelKey, messages: kaMessages, max_tokens: 1, stream: false };
  const kaEffort = fresh.lastReasoningEffort || "low";
  if (!reasoningEffortRejected.has(reasoningCapabilityKey(entry, resolvedModelKey, kaEffort))) {
    if (kaIsResponses) body.reasoning = { effort: kaEffort };
    else body.reasoning_effort = kaEffort;
  }
  const kaWantPromptCacheKey = entry.promptCacheKey === true || (kaIsResponses && entry.promptCacheKey !== false);
  const kaCacheKey = derivePromptCacheKey({ session_id: sessionId }, kaMessages, fresh.cacheAnchor);
  if (kaWantPromptCacheKey && !promptCacheKeyRejected.has(pk) && kaCacheKey) {
    body.prompt_cache_key = kaCacheKey;
  }
  const kaRetention = typeof entry.promptCacheRetention === "string" ? entry.promptCacheRetention.trim() : "";
  if (kaRetention && !promptCacheRetentionRejected.has(pk)) {
    body.prompt_cache_retention = kaRetention;
  }
  const stickyHeaderName =
    typeof entry.stickySessionHeader === "string" ? entry.stickySessionHeader.trim() : "";
  const baseUrl = entry.baseUrl.replace(/\/+$/, "");
  const kaEndpoint = `${baseUrl}/${kaIsResponses ? "responses" : "chat/completions"}`;
  const startedAt = Date.now();
  let uncachedPing = false;
  try {
    const res = await fetch(kaEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${entry.apiKey}`,
        ...(entry.headers && typeof entry.headers === "object" ? entry.headers : {}),
        ...(stickyHeaderName && kaCacheKey ? { [stickyHeaderName]: kaCacheKey } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(KEEPALIVE_TIMEOUT_MS),
    });
    if (!res.ok) {
      const rawText = await res.text().catch(() => "");
      if ((res.status === 400 || res.status === 422) && body.prompt_cache_key && /prompt_cache_key/i.test(rawText)) {
        promptCacheKeyRejected.add(pk);
        if (keepaliveTimers.get(sessionId)?.token === token) keepaliveTimers.delete(sessionId);
        return;
      }
      if ((res.status === 400 || res.status === 422) && body.prompt_cache_retention && /prompt_cache_retention/i.test(rawText)) {
        promptCacheRetentionRejected.add(pk);
        if (keepaliveTimers.get(sessionId)?.token === token) keepaliveTimers.delete(sessionId);
        return;
      }
      if (res.status === 429) {
        if (QUOTA_EXHAUSTED_RX.test(rawText)) {
          keepaliveDead.add(pk);
          if (keepaliveTimers.get(sessionId)?.token === token) keepaliveTimers.delete(sessionId);
          return;
        }
        const retryAfterMs = Math.min(300_000, parseRetryAfterMs(res.headers.get("retry-after")));
        const cooldownMs = Math.max(retryAfterMs, Math.min(60_000, kaIntervalMs * 2));
        keepaliveCooldownUntil.set(pk, Date.now() + cooldownMs);
        if (keepaliveTimers.get(sessionId)?.token === token) {
          if (remainingPings > 1 && !sessionLocks.has(sessionId)) {
            scheduleKeepaliveStep(sessionId, resolvedModelKey, expectedUpdatedAt, remainingPings - 1, token, cooldownMs);
          } else {
            keepaliveTimers.delete(sessionId);
          }
        }
        return;
      }
      if (KEEPALIVE_DEAD_STATUSES.has(res.status)) {
        keepaliveDead.add(pk);
      }
      if (keepaliveTimers.get(sessionId)?.token === token) keepaliveTimers.delete(sessionId);
      return;
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    let usageObj = null;
    let upstreamModel = entry.model || resolvedModelKey;
    let finishReason = "?";
    if (ct.includes("text/event-stream") && res.body) {
      const sse = await readSseStream(res);
      usageObj = sse.usage;
      upstreamModel = sse.model || upstreamModel;
      finishReason = sse.finishReason || "?";
    } else {
      const rawText = await res.text().catch(() => "");
      let data = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        // ignore non-JSON ok body
      }
      usageObj = mergeResponseUsage(data);
      upstreamModel = data?.model || upstreamModel;
      finishReason =
        data?.choices?.[0]?.finish_reason ??
        (kaIsResponses ? readResponsesOutput(data).finishReason : null) ??
        "?";
    }
    const norm = normalizeUsage(usageObj);
    uncachedPing = !norm?.cacheEligible || norm.cachedTokens < norm.promptTokens * 0.5;
    const { pricing } = resolvePricing(entry);
    const { costUsd, tier } = computeCost(norm, pricing);
    const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    void recordUsage({
      ts: new Date().toISOString(),
      session: SESSION_ID,
      chatSessionId: sessionId || null,
      turnIndex: Math.floor(fresh.messages.length / 2),
      gateway: gatewayHost(entry.baseUrl),
      fallbackFrom: null,
      cacheKeyStatus: body.prompt_cache_key ? "sent" : "not_sent",
      source: "keepalive",
      jobId: null,
      model: resolvedModelKey,
      upstreamModel,
      hasUsage: Boolean(norm),
      promptTokens: norm?.promptTokens ?? 0,
      inputTokensKnown: norm?.inputTokensKnown ?? false,
      cachedTokens: norm?.cachedTokens ?? 0,
      cacheWriteTokens: norm?.cacheWriteTokens ?? 0,
      cacheStatus: norm?.cacheStatus ?? "unknown",
      cacheEligible: norm?.cacheEligible ?? false,
      completionTokens: norm?.completionTokens ?? 0,
      reasoningTokens: norm?.reasoningTokens ?? 0,
      costUsd,
      tier,
      finishReason,
      elapsedSec,
    });
  } catch {
    if (keepaliveTimers.get(sessionId)?.token === token) keepaliveTimers.delete(sessionId);
    return;
  }

  if (keepaliveTimers.get(sessionId)?.token !== token) return;
  if (!uncachedPing && remainingPings > 1 && !sessionLocks.has(sessionId) && !keepaliveDead.has(pk)) {
    scheduleKeepaliveStep(sessionId, resolvedModelKey, expectedUpdatedAt, remainingPings - 1, token, kaIntervalMs);
  } else {
    keepaliveTimers.delete(sessionId);
  }
}

function armSessionKeepalive(session, prepared, callRes) {
  if (!session || !session.session_id) return;
  const sessionId = session.session_id;
  cancelKeepalive(sessionId);
  if (KEEPALIVE_MAX_PINGS <= 0) return;
  if (!Array.isArray(session.messages) || session.messages.length < 2) return;

  const actualCandidate = callRes?._actualModel;
  const modelKey =
    (actualCandidate && prepared?.models?.[actualCandidate] ? actualCandidate : "") ||
    session.model ||
    prepared?.modelKey ||
    "";
  const configured = (modelKey && prepared?.models?.[modelKey]) || prepared?.entry || null;
  if (!configured?.baseUrl || configured.noCache === true) return;
  const apiKey = preferredGatewayKeys(prepared.config, configured, session.credentialId)[0];
  if (!apiKey) return;
  const entry = { ...configured, apiKey };
  const optedIn = prepared?.keepWarm ?? entry.keepWarm ?? KEEPALIVE_ENABLED;
  if (!optedIn) return;
  if (modelKey.endsWith("-free") || /eide\.pro/i.test(String(entry.baseUrl)) || entry.maxRequestBytes) return;
  const pk = cacheCapabilityKey(entry, modelKey);
  if (keepaliveDead.has(pk)) return;

  const estPromptTokens = estimateTokens(buildSessionMessages(session).map((m) => m.content).join("\n"));
  if (estPromptTokens < KEEPALIVE_MIN_PROMPT_TOKENS) return;
  const maxKeepalivePromptTokens =
    Number.isFinite(entry.keepaliveMaxInputTokens) && entry.keepaliveMaxInputTokens > 0
      ? Math.trunc(entry.keepaliveMaxInputTokens)
      : KEEPALIVE_MAX_INPUT_TOKENS;
  if (maxKeepalivePromptTokens <= 0 || estPromptTokens > maxKeepalivePromptTokens) return;
  const budgetedPings = KEEPALIVE_MAX_PINGS;
  if (budgetedPings < 1) return;

  const intervalMs =
    Number.isFinite(entry.keepaliveIntervalMs) && entry.keepaliveIntervalMs > 0
      ? Math.trunc(entry.keepaliveIntervalMs)
      : KEEPALIVE_INTERVAL_MS;

  // Measure first keepalive delay from prefill start (subtract turn duration) so slow turns don't miss ~5m TTL;
  // if the turn itself already exceeded 1.5x the keepalive interval, skip arming instead of burning uncached tokens.
  const elapsedMs = Number.isFinite(callRes?._elapsedMs) ? Math.max(0, Math.trunc(callRes._elapsedMs)) : 0;
  if (elapsedMs >= Math.round(intervalMs * 1.5)) return;
  const minFirstDelayMs = Math.min(5_000, Math.max(50, Math.floor(intervalMs * 0.4)));
  const adjustedFirstDelayMs = Math.max(minFirstDelayMs, intervalMs - elapsedMs);

  const cooldownUntil = keepaliveCooldownUntil.get(pk) || 0;
  const delayMs = cooldownUntil > Date.now() ? Math.max(adjustedFirstDelayMs, cooldownUntil - Date.now()) : adjustedFirstDelayMs;
  const token = Symbol("keepalive");
  scheduleKeepaliveStep(sessionId, modelKey, session.updatedAt, budgetedPings, token, delayMs);
}

async function commitSessionTurn(prepared, callRes) {
  if (!prepared?.sessionMeta) return null;
  const now = new Date().toISOString();
  const {
    session_id, reset, effectiveSystem, userContent, newlyAttached, stamps, refreshedFiles,
    metaUpdates = [], snapshotUpdates = {}, binaryClearedFiles = [],
    baseRevision, requestedModel, cacheAnchor,
  } = prepared.sessionMeta;
  const cleanAssistant = stripReasoningBlocks(callRes?._assistantContent ?? "");
  const aliasCandidate = callRes?._actualModel;
  const actualModel =
    aliasCandidate && prepared.models?.[aliasCandidate] ? aliasCandidate : prepared.modelKey;
  const preferredPrimary = prepared.sessionMeta?.previousModel || prepared.sessionMeta?.requestedModel || null;
  const fallbackIsNoCache =
    Boolean(callRes?._fallbackUsed) &&
    Boolean(prepared.models?.[actualModel]?.noCache) &&
    Boolean(preferredPrimary && prepared.models?.[preferredPrimary] && preferredPrimary !== actualModel);
  const persistedModel = fallbackIsNoCache ? preferredPrimary : actualModel;
  const upstreamModel =
    callRes?._usage?.upstreamModel || prepared.models?.[persistedModel]?.model || persistedModel;
  const lastReasoningEffort =
    callRes?._reasoningEffort ?? prepared.plan?.effectiveReasoningEffort ?? null;

  // Avoid poisoning session history with an empty assistant turn (e.g. reasoning exhausted max_tokens),
  // but still persist a reset_session: true request so the new system/model is not silently dropped.
  if (!cleanAssistant) {
    if (!reset) return await loadSession(session_id);
    const resetCandidate = {
      session_id,
      model: actualModel,
      requestedModel,
      upstreamModel,
      credentialId: callRes?._credentialId ?? null,
      cacheAnchor,
      system: effectiveSystem ?? null,
      messages: [],
      attached_files: [],
      attached_stamps: {},
      attached_meta: {},
      cachedTokens: 0,
      lastPromptTokens: 0,
      createdAt: now,
      updatedAt: now,
    };
    const committedReset = await withSessionFileLock(session_id, async () => {
      const latest = await loadSession(session_id, true);
      if (sessionRevision(latest) !== baseRevision) return null;
      await deleteSessionSnapshots(SESSIONS_DIR, session_id);
      await persistSession(resetCandidate);
      sessions.set(session_id, resetCandidate);
      return resetCandidate;
    });
    return committedReset;
  }

  const committed = await withSessionFileLock(session_id, async () => {
    const latest = await loadSession(session_id, true);
    if (sessionRevision(latest) !== baseRevision) return null;
    const base = reset ? null : latest;
    const candidate = base
      ? {
          ...base,
          messages: base.messages.slice(),
          attached_files: base.attached_files.slice(),
          attached_stamps: { ...(base.attached_stamps || {}) },
          attached_meta: cloneAttachedMeta(base.attached_meta),
        }
      : {
          session_id,
          model: actualModel,
          upstreamModel,
          system: effectiveSystem ?? null,
          messages: [],
          attached_files: [],
          attached_stamps: {},
          attached_meta: {},
          cachedTokens: 0,
          lastPromptTokens: 0,
          createdAt: now,
          updatedAt: now,
        };
    candidate.model = persistedModel;
    candidate.requestedModel = requestedModel;
    candidate.upstreamModel = fallbackIsNoCache ? (base?.upstreamModel || upstreamModel) : upstreamModel;
    candidate.credentialId = fallbackIsNoCache ? (base?.credentialId ?? null) : (callRes?._credentialId ?? null);
    candidate.cacheAnchor = cacheAnchor;
    candidate.lastReasoningEffort = lastReasoningEffort ?? candidate.lastReasoningEffort ?? null;
    const userMsgIdx = candidate.messages.length;
    candidate.messages.push({ role: "user", content: userContent });
    candidate.messages.push({ role: "assistant", content: cleanAssistant });

    // Remove files that turned binary on disk from attached_meta
    for (const binFk of binaryClearedFiles) {
      delete candidate.attached_meta[binFk];
    }

    // Apply structured attached_meta updates (preserves independent slices & tracks baseMsgIdx/lastMsgIdx/diffChainLen)
    for (const upd of metaUpdates) {
      const fk = upd.fullFileKey;
      if (!fk) continue;
      if (upd.kind === "touch_full") {
        if (candidate.attached_meta[fk]?.full && upd.stamp) {
          candidate.attached_meta[fk].full.stamp = upd.stamp;
        }
        continue;
      }
      if (upd.kind === "touch_slice") {
        const s = candidate.attached_meta[fk]?.slices?.[upd.sliceKey];
        if (s) {
          if (upd.stamp) s.stamp = upd.stamp;
          if (upd.totalLines !== undefined) s.totalLines = upd.totalLines;
        }
        continue;
      }
      if (upd.kind === "verify_slice") {
        if (!candidate.attached_meta[fk]) candidate.attached_meta[fk] = {};
        if (!candidate.attached_meta[fk].slices) candidate.attached_meta[fk].slices = {};
        candidate.attached_meta[fk].slices[upd.sliceKey] = {
          start: upd.start,
          end: upd.end,
          stamp: upd.stamp ?? null,
          sha256: upd.sha256 ?? null,
          totalLines: upd.totalLines ?? null,
          bytes: upd.bytes ?? null,
          baseMsgIdx: upd.baseMsgIdx ?? null,
          lastMsgIdx: upd.lastMsgIdx ?? null,
          diffChainLen: upd.diffChainLen ?? 0,
          diffMsgIdxs: Array.isArray(upd.diffMsgIdxs) ? [...upd.diffMsgIdxs] : [],
          snapshotKey: upd.snapshotKey ?? null,
          anchorSnapshotKey: upd.anchorSnapshotKey ?? null,
          anchorSha256: upd.anchorSha256 ?? null,
        };
        continue;
      }
      if (upd.kind === "shift_slice") {
        const prevSlice = candidate.attached_meta[fk]?.slices?.[upd.oldSliceKey];
        if (!candidate.attached_meta[fk]) candidate.attached_meta[fk] = {};
        if (!candidate.attached_meta[fk].slices) candidate.attached_meta[fk].slices = {};
        if (prevSlice) {
          delete candidate.attached_meta[fk].slices[upd.oldSliceKey];
          candidate.attached_meta[fk].slices[upd.sliceKey] = {
            ...prevSlice,
            start: upd.start,
            end: upd.end,
            stamp: upd.stamp ?? prevSlice.stamp,
            totalLines: upd.totalLines ?? prevSlice.totalLines,
            bytes: upd.bytes ?? prevSlice.bytes,
            lastMsgIdx: userMsgIdx,
            diffMsgIdxs: [...(Array.isArray(prevSlice.diffMsgIdxs) ? prevSlice.diffMsgIdxs : []), userMsgIdx],
            anchorSnapshotKey: null,
            anchorSha256: null,
          };
        }
        continue;
      }
      if (upd.kind === "full") {
        if (!candidate.attached_meta[fk]) candidate.attached_meta[fk] = {};
        const prevFull = candidate.attached_meta[fk].full || null;
        const resetBase = upd.isBaseReset || !prevFull;
        candidate.attached_meta[fk].full = {
          stamp: upd.stamp ?? null,
          sha256: upd.sha256 ?? null,
          totalLines: upd.totalLines ?? null,
          bytes: upd.bytes ?? null,
          baseMsgIdx: resetBase ? userMsgIdx : (prevFull.baseMsgIdx ?? userMsgIdx),
          lastMsgIdx: userMsgIdx,
          diffChainLen: resetBase ? 0 : (upd.diffChainLen ?? 0),
          diffMsgIdxs: resetBase ? [] : [...(Array.isArray(prevFull.diffMsgIdxs) ? prevFull.diffMsgIdxs : []), userMsgIdx],
          snapshotKey: upd.snapshotKey ?? null,
          anchorSnapshotKey: resetBase
            ? (userMsgIdx === 0 ? (upd.snapshotKey ?? null) : null)
            : (prevFull.anchorSnapshotKey ?? null),
          anchorSha256: resetBase
            ? (userMsgIdx === 0 ? (upd.sha256 ?? null) : null)
            : (prevFull.anchorSha256 ?? null),
        };
        // Full resync supersedes stale slices of the same file
        delete candidate.attached_meta[fk].slices;
        continue;
      }
      if (upd.kind === "slice") {
        if (!candidate.attached_meta[fk]) candidate.attached_meta[fk] = {};
        if (!candidate.attached_meta[fk].slices) candidate.attached_meta[fk].slices = {};
        const prevSlice = candidate.attached_meta[fk].slices[upd.sliceKey] || null;
        const resetBase = upd.isBaseReset;
        candidate.attached_meta[fk].slices[upd.sliceKey] = {
          start: upd.start,
          end: upd.end,
          stamp: upd.stamp ?? null,
          sha256: upd.sha256 ?? null,
          totalLines: upd.totalLines ?? null,
          bytes: upd.bytes ?? null,
          baseMsgIdx: resetBase ? userMsgIdx : (upd.baseMsgIdx ?? prevSlice?.baseMsgIdx ?? userMsgIdx),
          lastMsgIdx: userMsgIdx,
          diffChainLen: resetBase ? 0 : (upd.diffChainLen ?? 0),
          diffMsgIdxs: resetBase
            ? []
            : [
                ...(Array.isArray(upd.prevDiffMsgIdxs) && upd.prevDiffMsgIdxs.length > 0
                  ? upd.prevDiffMsgIdxs
                  : Array.isArray(prevSlice?.diffMsgIdxs)
                    ? prevSlice.diffMsgIdxs
                    : []),
                userMsgIdx,
              ],
          snapshotKey: upd.snapshotKey ?? null,
          anchorSnapshotKey: resetBase
            ? (userMsgIdx === 0 ? (upd.snapshotKey ?? null) : null)
            : (upd.anchorSnapshotKey ?? prevSlice?.anchorSnapshotKey ?? null),
          anchorSha256: resetBase
            ? (userMsgIdx === 0 ? (upd.sha256 ?? null) : null)
            : (upd.anchorSha256 ?? prevSlice?.anchorSha256 ?? null),
        };
      }
    }

    // Persist snapshot sidecar atomically inside session file lock
    const hasSnapWrites = Object.keys(snapshotUpdates).length > 0;
    const activeSnapKeys = collectActiveSnapshotKeys(candidate.attached_meta);
    if (reset && activeSnapKeys.size === 0) {
      await deleteSessionSnapshots(SESSIONS_DIR, session_id);
    } else if (reset || hasSnapWrites || binaryClearedFiles.length > 0) {
      const snaps = reset ? {} : await readSessionSnapshots(SESSIONS_DIR, session_id);
      for (const [k, v] of Object.entries(snapshotUpdates)) {
        if (Object.hasOwn(snaps, k)) delete snaps[k];
        snaps[k] = v;
      }
      const keptKeys = await writeSessionSnapshots(SESSIONS_DIR, session_id, snaps, activeSnapKeys);
      pruneEvictedSnapshotKeys(candidate.attached_meta, keptKeys);
    }

    const synced = syncLegacyFieldsFromMeta(candidate.attached_meta, [
      ...candidate.attached_files,
      ...newlyAttached,
    ]);
    candidate.attached_files = synced.attached_files;
    candidate.attached_stamps = synced.attached_stamps;
    const turnCached = Math.max(0, Math.trunc(Number(callRes?._usage?.cachedTokens) || 0));
    candidate.cachedTokens = (Number(candidate.cachedTokens) || 0) + turnCached;
    candidate.lastCachedTokens = turnCached;
    if (Number(callRes?._usage?.promptTokens) > 0) {
      const turnPrompt = Math.trunc(Number(callRes._usage.promptTokens));
      candidate.lastPromptTokens = turnPrompt;
      candidate.totalPromptTokens = (Number(candidate.totalPromptTokens) || 0) + turnPrompt;
    }
    candidate.updatedAt = now;
    await persistSession(candidate);
    sessions.set(session_id, candidate);
    return candidate;
  });
  if (!committed) {
    const message = "[Session history changed during the request. This answer was not added to the session.]";
    const content = callRes.content?.[0];
    if (content?.type === "text") content.text = `${message}\n\n${content.text}`;
    return null;
  }
  armSessionKeepalive(committed, prepared, callRes);
  return committed;
}

function formatDryRunReport(prepared) {
  const { modelKey, entry, fileMeta, plan, sessionMeta } = prepared;
  return {
    dry_run: true,
    model: modelKey,
    upstream_model: entry.model || modelKey,
    base_url: entry.baseUrl,
    would_succeed: plan.errors.length === 0,
    request_bytes: plan.requestBytes,
    max_request_bytes: entry.maxRequestBytes ?? null,
    est_prompt_tokens: plan.estPromptTokens,
    max_prompt_tokens: plan.maxPromptTokens,
    context_window: entry.contextWindow ?? null,
    api_type: gatewayApiType(entry),
    effective_max_tokens: plan.effectiveMaxTokens,
    reasoning_effort: plan.effectiveReasoningEffort,
    est_input_cost_usd: plan.estInputCostUsd,
    pricing_tier: plan.pricingTier,
    suggested_model: plan.suggestedModel,
    errors: plan.errors,
    warnings: plan.warnings,
    attached_count: fileMeta.attached.length,
    attached_files: fileMeta.attached,
    skipped_count: fileMeta.skipped.length,
    skipped_files: fileMeta.skipped,
    cache_key_would_send: Boolean(plan.body.prompt_cache_key),
    cache_prefix_scope: fileMeta.cacheAnchor ? "files" : sessionMeta ? "session" : null,
    ...(sessionMeta
      ? {
          session_id: sessionMeta.session_id,
          session_existed: sessionMeta.existed,
          reset_session: sessionMeta.reset,
          history_messages: sessionMeta.historyCount,
          previously_attached_files: sessionMeta.previouslyAttached,
        }
      : {}),
  };
}

// ctx: { signal, maxRetries, backoffBaseMs, jitter, slowSkipMs, includeReasoning, source, jobId, fileMeta, plan }
async function invokeEntry(entry, modelKey, messages, args, config, ctx = {}) {
  const keys = preferredGatewayKeys(config, entry, ctx.credentialId);
  if (!keys.length) {
    throw new Error(`API key is not configured for "${modelKey}".`);
  }
  for (const [index, apiKey] of keys.entries()) {
    const credential = credentialId(apiKey);
    try {
      const result = await invokeWithCredential(
        { ...entry, apiKey }, modelKey, messages, args, config,
        { ...ctx, plan: apiKey === entry.apiKey ? ctx.plan : null }
      );
      return { ...result, _credentialId: credential };
    } catch (error) {
      if (typeof error?.message === "string") {
        error.message = error.message.replaceAll(apiKey, "[redacted]");
      }
      error._failedApiKey = apiKey;
      if (error?.httpStatus !== 401 || index === keys.length - 1 || ctx.signal?.aborted) throw error;
    }
  }
}

async function invokeWithCredential(entry, modelKey, messages, args, config, ctx) {
  const plan = ctx.plan || buildRequestPlan(entry, modelKey, messages, args, config, ctx.fileMeta || null);
  if (plan.errors.length > 0) {
    throw new Error(plan.errors[0]);
  }

  const baseUrl = entry.baseUrl.replace(/\/+$/, "");
  const endpoint = `${baseUrl}/${gatewayApiType(entry) === "responses" ? "responses" : "chat/completions"}`;
  const body = plan.body;
  let serialized = plan.serialized;
  const effectiveMaxTokens = plan.effectiveMaxTokens;

  const startedAt = Date.now();
  const dispatcher = ctx.useLongDispatcher ? await getAsyncDispatcher() : undefined;
  const stickyHeaderName =
    typeof entry.stickySessionHeader === "string" ? entry.stickySessionHeader.trim() : "";
  const stickySessionVal =
    body.prompt_cache_key || derivePromptCacheKey(args, messages, ctx.fileMeta?.cacheAnchor);
  const fetchOpts = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${entry.apiKey}`,
      ...(entry.headers && typeof entry.headers === "object" ? entry.headers : {}),
      ...(stickyHeaderName && stickySessionVal ? { [stickyHeaderName]: stickySessionVal } : {}),
    },
    body: serialized,
  };
  const retryOpts = {
    maxRetries: ctx.maxRetries,
    backoffBaseMs: ctx.backoffBaseMs,
    jitter: ctx.jitter,
    slowSkipMs: ctx.slowSkipMs,
    slowMaxRetries: ctx.slowMaxRetries,
    hasFallback: ctx.hasFallback,
    signal: ctx.signal,
    dispatcher,
  };

  const result = await fetchWithRetries(endpoint, fetchOpts, retryOpts);
  let finalResult = result;
  // Some gateways reject prompt_cache_key, prompt_cache_retention, stream_options, or reasoning_effort with 400/422; strip and retry.
  let retryBody = null;
  for (let stripAttempt = 0; stripAttempt < 4; stripAttempt += 1) {
    if (finalResult.ok || (finalResult.status !== 400 && finalResult.status !== 422)) break;
    const errTxt = String(finalResult.rawText || "");
    const cur = retryBody || { ...body };
    let changed = false;
    if (
      cur.prompt_cache_key !== undefined &&
      /prompt_cache_key/i.test(errTxt)
    ) {
      delete cur.prompt_cache_key;
      promptCacheKeyRejected.add(cacheCapabilityKey(entry, modelKey));
      changed = true;
    }
    if (
      cur.prompt_cache_retention !== undefined &&
      /prompt_cache_retention/i.test(errTxt)
    ) {
      delete cur.prompt_cache_retention;
      promptCacheRetentionRejected.add(cacheCapabilityKey(entry, modelKey));
      changed = true;
    }
    if (cur.stream_options !== undefined && /stream_options|include_usage/i.test(errTxt)) {
      delete cur.stream_options;
      changed = true;
    }
    const sentEffort = cur.reasoning_effort || cur.reasoning?.effort;
    if (sentEffort && /reasoning[._]effort/i.test(errTxt) &&
        /unsupported|not support|invalid|must be|allowed|one of|unexpected/i.test(errTxt)) {
      reasoningEffortRejected.add(reasoningCapabilityKey(entry, modelKey, sentEffort));
      delete cur.reasoning_effort;
      delete cur.reasoning;
      changed = true;
    }
    if (!changed) break;
    retryBody = cur;
    serialized = JSON.stringify(retryBody);
    finalResult = await fetchWithRetries(endpoint, { ...fetchOpts, body: serialized }, retryOpts);
  }
  const finalBody = retryBody || body;
  return finishInvoke(finalResult, {
    entry, modelKey, startedAt, effectiveMaxTokens,
    ctx: {
      ...ctx,
      cacheKeyStatus: finalBody.prompt_cache_key ? "sent" : body.prompt_cache_key ? "stripped" : "not_sent",
      reasoningEffort: finalBody.reasoning_effort || finalBody.reasoning?.effort || null,
      inputBytes: Buffer.byteLength(serialized, "utf8"),
    },
  });
}

function finishInvoke(result, { entry, modelKey, startedAt, effectiveMaxTokens, ctx }) {
  if (!result.ok) {
    const clean = cleanErrorBody(result.rawText);
    const cf524Hint =
      result.status === 524
        ? " (Cloudflare ~100s TTFB timeout — lower reasoning_effort to medium/high, split file_paths, or use gpt-6.2-sol / subq-savant-1.4)"
        : "";
    const err = new Error(`Gateway HTTP ${result.status}: ${clean}${cf524Hint}`);
    err.httpStatus = result.status;
    if (result.providerQuotaDead) err.providerQuotaDead = true;
    throw err;
  }

  const elapsedMs = Math.max(0, Date.now() - startedAt);
  const elapsedSec = (elapsedMs / 1000).toFixed(1);
  let content = "";
  let reasoning = "";
  let finishReason = "?";
  let modelName = modelKey;
  let usageObj = null;

  if (result.sse) {
    if (!result.sse.content && !result.sse.finishReason) {
      throw new Error("Gateway returned empty SSE stream (0 content, no finish_reason)");
    }
    content = result.sse.content;
    reasoning = result.sse.reasoning;
    finishReason = result.sse.finishReason || "?";
    modelName = result.sse.model || modelKey;
    usageObj = result.sse.usage;
  } else {
    let data;
    try {
      data = JSON.parse(result.rawText);
    } catch {
      throw new Error(`Gateway returned non-JSON body: ${cleanErrorBody(result.rawText, 200)}`);
    }
    if (data.error) {
      const jsonErr = new Error(`Gateway error: ${data.error.message || JSON.stringify(data.error)}`);
      const errStatus = Number(data.error.status ?? data.error.statusCode ?? data.error.code);
      if (Number.isFinite(errStatus)) jsonErr.httpStatus = errStatus;
      throw jsonErr;
    }
    if (gatewayApiType(entry) === "responses") {
      const completed = readResponsesOutput(data);
      if (!completed.finishReason && !completed.content) throw new Error("Gateway returned no completed Responses result");
      content = completed.content;
      finishReason = completed.finishReason || "?";
    } else {
      const choice = data.choices?.[0];
      if (!choice) {
        throw new Error(`Gateway returned empty choices: ${result.rawText.slice(0, 300)}`);
      }
      const rawContent = choice.message?.content ?? "";
      content = Array.isArray(rawContent)
        ? rawContent.map((p) => (typeof p === "string" ? p : p?.text || "")).join("")
        : String(rawContent);
      reasoning = choice.message?.reasoning ?? choice.message?.reasoning_content ?? "";
      finishReason = choice.finish_reason ?? "?";
    }
    modelName = data.model || modelKey;
    usageObj = mergeResponseUsage(data);
  }

  const hasReadableReasoning =
    ctx.includeReasoning === true &&
    typeof reasoning === "string" &&
    reasoning.trim().length > 0 &&
    !reasoning.startsWith("rt1.0.");

  const norm = normalizeUsage(usageObj);
  const { pricing } = resolvePricing(entry);
  const { costUsd, tier } = computeCost(norm, pricing);
  const usageRecord = {
    ts: new Date().toISOString(),
    session: SESSION_ID,
    chatSessionId: ctx.chatSessionId || null,
    turnIndex: typeof ctx.turnIndex === "number" ? ctx.turnIndex : null,
    gateway: gatewayHost(entry.baseUrl),
    fallbackFrom: ctx.fallbackFrom || null,
    priorRouteFailures: ctx.priorRouteFailures ?? 0,
    cacheKeyStatus: ctx.cacheKeyStatus ?? null,
    inputBytes: ctx.inputBytes ?? null,
    source: ctx.source || "ask",
    jobId: ctx.jobId || null,
    model: modelKey,
    upstreamModel: modelName,
    hasUsage: Boolean(norm),
    promptTokens: norm?.promptTokens ?? 0,
    inputTokensKnown: norm?.inputTokensKnown ?? false,
    cachedTokens: norm?.cachedTokens ?? 0,
    cacheWriteTokens: norm?.cacheWriteTokens ?? 0,
    cacheStatus: norm?.cacheStatus ?? "unknown",
    cacheEligible: norm?.cacheEligible ?? false,
    completionTokens: norm?.completionTokens ?? 0,
    reasoningTokens: norm?.reasoningTokens ?? 0,
    costUsd,
    tier,
    finishReason,
    elapsedSec: Number(elapsedSec),
  };
  void recordUsage(usageRecord);

  let cacheMissDiag = "";
  if (
    typeof ctx.turnIndex === "number" &&
    ctx.turnIndex >= 2 &&
    !entry?.noCache &&
    norm?.cacheEligible === true &&
    typeof ctx.prevPromptTokens === "number" &&
    ctx.prevPromptTokens >= 1024 &&
    norm.cachedTokens < ctx.prevPromptTokens * 0.2
  ) {
    const reasons = [];
    const prevTs = ctx.prevUpdatedAt ? Date.parse(ctx.prevUpdatedAt) : NaN;
    if (Number.isFinite(prevTs) && startedAt - prevTs > 5 * 60 * 1000) {
      reasons.push("idle>5m");
    }
    if (ctx.prevReasoningEffort && ctx.reasoningEffort && ctx.prevReasoningEffort !== ctx.reasoningEffort) {
      reasons.push(`effort changed (${ctx.prevReasoningEffort}->${ctx.reasoningEffort})`);
    }
    if (ctx.prevModel && ctx.prevModel !== modelKey) {
      reasons.push(`model changed (${ctx.prevModel}->${modelKey})`);
    }
    if (ctx.fallbackFrom) {
      reasons.push(`fallback from ${ctx.fallbackFrom}`);
    }
    if (reasons.length === 0) {
      reasons.push("idle>5m? / effort changed? / relay rotated?");
    }
    cacheMissDiag = ` [cache-miss: ${reasons.join(" / ")}]`;
  }

  const sessionPart = ctx.chatSessionId
    ? ` | session=${ctx.chatSessionId} (turn ${typeof ctx.turnIndex === "number" ? ctx.turnIndex : 1})`
    : "";

  let coldSessionDiag = "";
  if (
    ctx.chatSessionId &&
    ctx.turnIndex === 1 &&
    Array.isArray(ctx.siblings) &&
    ctx.siblings.length > 0
  ) {
    const s = ctx.siblings[0];
    const promptPart = s.lastPromptTokens > 0 ? `, ~${Math.round(s.lastPromptTokens / 1000)}K prompt` : "";
    coldSessionDiag = ` [cold-session: sibling lane "${s.id}" exists (same model, ${s.turns} turn${s.turns === 1 ? "" : "s"}${promptPart}, ${s.ageMin}m ago) — continue via session_id:"${s.id}" (new stage ≠ new session)]`;
  }

  const sessionWarningsDiag =
    Array.isArray(ctx.sessionWarnings) && ctx.sessionWarnings.length > 0
      ? ctx.sessionWarnings.map((w) => ` [session-warning: ${w}]`).join("")
      : "";

  const usage = `\n\n[${formatUsageLine(norm, costUsd, tier)} | model=${modelName} | finish=${finishReason} | ${elapsedSec}s${sessionPart}]${cacheMissDiag}${coldSessionDiag}${sessionWarningsDiag}`;

  let warning = "";
  if (!content.trim() && finishReason === "length") {
    const comp = norm?.completionTokens;
    if (typeof comp === "number" && comp < effectiveMaxTokens) {
      warning = `[WARNING: Hit upstream context ceiling (prompt=${norm?.promptTokens ?? "?"} + completion=${comp}). Shrink/chunk input files rather than raising max_tokens.]`;
    } else {
      warning = `[WARNING: Model exhausted max_tokens=${effectiveMaxTokens} on internal reasoning before producing text. Retry with higher max_tokens or start_external_task.]`;
    }
  }

  const bodyText = hasReadableReasoning
    ? `<reasoning>\n${reasoning}\n</reasoning>\n\n${content}`
    : `${content}`;

  return {
    content: [{ type: "text", text: `${warning}${bodyText}${usage}` }],
    _usage: usageRecord,
    _assistantContent: stripReasoningBlocks(content),
    _reasoningEffort: ctx.reasoningEffort ?? null,
    _elapsedMs: elapsedMs,
  };
}

function isHopViable(entry, key, messages, args, config) {
  if (!entry) return false;
  const plan = buildRequestPlan(entry, key, messages, args, config);
  return plan.errors.length === 0;
}

function normalizeFallbackList(fb) {
  if (Array.isArray(fb)) {
    return fb.map((s) => String(s || "").trim()).filter(Boolean);
  }
  if (typeof fb === "string" && fb.trim()) {
    return [fb.trim()];
  }
  return [];
}

function enqueueFallbacks(key, models, queue, seen) {
  for (const next of normalizeFallbackList(models[key]?.fallbackModel)) {
    if (seen.has(next)) continue;
    seen.add(next);
    const target = models[next];
    if (target && (target.disabled === true || target.enabled === false)) {
      enqueueFallbacks(next, models, queue, seen);
      continue;
    }
    queue.push(next);
  }
}

function providerKey(entry) {
  const baseUrl = String(entry?.baseUrl || "").trim().replace(/\/+$/, "");
  const apiKey = String(entry?.apiKey || "").trim();
  return `${baseUrl}::${credentialId(apiKey)}`;
}

function cacheCapabilityKey(entry, modelKey) {
  return `${providerKey(entry)}::${entry.model || modelKey || ""}`;
}

function reasoningCapabilityKey(entry, modelKey, effort) {
  return `${cacheCapabilityKey(entry, modelKey)}::${effort}`;
}

function providerModelKey(entry, modelKey) {
  return `${providerKey(entry)}::${String(modelKey || "").trim()}`;
}

function isProviderOrModelDead(entry, modelKey, deadProviders) {
  if (!deadProviders || deadProviders.size === 0) return false;
  return deadProviders.has(providerKey(entry)) || deadProviders.has(providerModelKey(entry, modelKey));
}

function findNextViableFallback(queue, seen, models, messages, args, config, deadProviders = null) {
  while (queue.length > 0) {
    const candidate = queue.shift();
    if (!candidate || !models[candidate]) continue;
    const entry = models[candidate];
    if (
      !isProviderOrModelDead(entry, candidate, deadProviders) &&
      isHopViable(entry, candidate, messages, args, config)
    ) {
      return candidate;
    }
    enqueueFallbacks(candidate, models, queue, seen);
  }
  return null;
}

/**
 * Calls a model with multi-hop fallback guarded by a persistent BFS queue and seen set (gateways.json may contain cycles,
 * e.g. gpt-6.2-astra-free <-> gpt-6.2-sol-free). Skips fallbacks that cannot accept the payload
 * (e.g. eide.pro 8KB limit) or share a provider/key that failed with HTTP 401/402/403 so large payloads keep 100% of their
 * deadline budget and jump straight to an alternate provider, while preserving unvisited siblings across hops.
 * opts: { deadlineMs, maxRetries, backoffBaseMs, jitter, slowSkipMs, hopShare, prepared }
 */
async function callExternalModel(args, opts = {}) {
  const prepared = opts.prepared || (await prepareCall(args));
  const { config, models, modelKey, messages, fileMeta, plan } = prepared;
  const effectiveArgs = prepared.effectiveArgs || args;
  if (plan.errors.length > 0) {
    throw new Error(plan.errors[0]);
  }

  const deadlineMs = opts.deadlineMs || SYNC_DEADLINE_MS;
  const startedAt = Date.now();
  const controller = new AbortController();
  const deadlineTimer = setTimeout(
    () => controller.abort(new Error(`Total deadline of ${Math.round(deadlineMs / 1000)}s exceeded`)),
    deadlineMs
  );

  const seen = new Set([modelKey]);
  const queue = [];
  const deadProviders = new Set();
  const failures = [];
  let currentKey = modelKey;
  try {
    while (currentKey && models[currentKey]) {
      enqueueFallbacks(currentKey, models, queue, seen);
      const currentEntry = models[currentKey];
      const nextKey = findNextViableFallback(queue, seen, models, messages, effectiveArgs, config, deadProviders);
      const hasNext = Boolean(nextKey);

      // Leave budget for a viable fallback only: cap this hop to a share of the remaining shared deadline
      const remaining = Math.max(1000, deadlineMs - (Date.now() - startedAt));
      const hopMs = hasNext ? Math.floor(remaining * (opts.hopShare || 0.6)) : remaining;
      const hopSignal =
        typeof AbortSignal.any === "function"
          ? AbortSignal.any([controller.signal, AbortSignal.timeout(hopMs)])
          : controller.signal;

      try {
        const res = await invokeEntry(currentEntry, currentKey, messages, effectiveArgs, config, {
          signal: hopSignal,
          maxRetries: opts.maxRetries,
          backoffBaseMs: opts.backoffBaseMs,
          jitter: opts.jitter,
          slowSkipMs: opts.slowSkipMs,
          slowMaxRetries: opts.slowMaxRetries,
          hasFallback: hasNext,
          useLongDispatcher: opts.useLongDispatcher,
          includeReasoning: effectiveArgs.include_reasoning === true,
          source: opts.source,
          jobId: opts.jobId,
          credentialId: currentKey === prepared.sessionMeta?.previousModel ? prepared.sessionMeta?.credentialId : null,
          chatSessionId: prepared.sessionMeta?.session_id || null,
          turnIndex: prepared.sessionMeta ? Math.floor((prepared.sessionMeta.historyCount || 0) / 2) + 1 : 1,
          siblings: prepared.sessionMeta?.siblings || [],
          sessionWarnings: prepared.sessionMeta?.sessionWarnings || [],
          prevPromptTokens: prepared.sessionMeta?.previousPromptTokens || 0,
          prevUpdatedAt: prepared.sessionMeta?.previousUpdatedAt || null,
          prevReasoningEffort: prepared.sessionMeta?.previousReasoningEffort || null,
          prevModel: prepared.sessionMeta?.previousModel || null,
          fallbackFrom: currentKey !== modelKey ? modelKey : null,
          priorRouteFailures: failures.length,
          fileMeta,
          plan: currentKey === modelKey ? plan : undefined,
        });
        const rawText = res.content?.[0]?.text ?? "";
        const finalText =
          failures.length === 0
            ? rawText
            : `[Fallback: ${failures.map((f) => `${f.key}: ${f.message.slice(0, 140)}`).join("; ")}; used ${currentKey}]\n\n${rawText}`;
        const spilled = await maybeSpillOutput(
          finalText,
          { model: currentKey, jobId: opts.jobId },
          { inline: args.inline === true }
        );
        return {
          _usage: res._usage,
          _spill: spilled,
          _assistantContent: res._assistantContent,
          _credentialId: res._credentialId,
          _reasoningEffort: res._reasoningEffort ?? null,
          _elapsedMs: res._elapsedMs ?? null,
          _actualModel: currentKey,
          _fallbackUsed: failures.length > 0,
          _providerDeadFallback: failures.length > 0 && deadProviders.size > 0,
          content: [{ type: "text", text: spilled.text }],
        };
      } catch (err) {
        const isModelUnavailable =
          err?.httpStatus === 404 ||
          /model_not_found|not supported by any configured account|model .* does not exist/i.test(String(err?.message || ""));
        failures.push({ key: currentKey, message: String(err?.message || err), unavailable: isModelUnavailable });
        if (controller.signal.aborted) break;
        if (PROVIDER_DEAD_STATUSES.has(err?.httpStatus) || err?.providerQuotaDead || isModelUnavailable) {
          const failedEntry = err?._failedApiKey ? { ...currentEntry, apiKey: err._failedApiKey } : currentEntry;
          if (err?.httpStatus === 403 || isModelUnavailable) {
            deadProviders.add(providerModelKey(failedEntry, currentKey));
          } else {
            deadProviders.add(providerKey(failedEntry));
          }
        }
        if (nextKey && models[nextKey] && isProviderOrModelDead(models[nextKey], nextKey, deadProviders)) {
          enqueueFallbacks(nextKey, models, queue, seen);
          currentKey = findNextViableFallback(queue, seen, models, messages, effectiveArgs, config, deadProviders);
        } else {
          currentKey = nextKey;
        }
      }
    }
  } finally {
    clearTimeout(deadlineTimer);
  }

  const baseErr =
    failures.length === 1
      ? failures[0].message
      : failures.map((f) => `"${f.key}" failed (${f.message})`).join("; ");
  const unavailableKeys = [...new Set(failures.filter((f) => f.unavailable).map((f) => f.key))];
  if (unavailableKeys.length > 0) {
    const candidates = Object.entries(models)
      .filter(([k, e]) => e && !e.disabled && k !== modelKey && !isProviderOrModelDead(e, k, deadProviders))
      .map(([k]) => k);
    throw new Error(
      `${baseErr} [MODEL_UNAVAILABLE: ${unavailableKeys.map((k) => `"${k}"`).join(", ")} rejected as unavailable; configured fallback candidates: ${candidates.join(", ") || "none"}. Retry with an available alias if suitable.]`
    );
  }
  throw new Error(baseErr);
}

const SYNC_OPTS = { deadlineMs: SYNC_DEADLINE_MS, maxRetries: 2, backoffBaseMs: 1000, jitter: false, slowSkipMs: 45_000 };
const ASYNC_OPTS = {
  deadlineMs: ASYNC_DEADLINE_MS,
  maxRetries: 4,
  backoffBaseMs: 2000,
  jitter: true,
  slowSkipMs: 90_000,
  slowMaxRetries: 1,
  hopShare: 0.9,
  useLongDispatcher: true,
};

function describeJob(id, j) {
  if (!j) return { job_id: id, status: "unknown" };
  if (j.status === "running") {
    return {
      job_id: id,
      status: "running",
      elapsed_seconds: Math.round((Date.now() - Date.parse(j.startedAt)) / 1000),
    };
  }
  if (j.status === "error") return { job_id: id, status: "error", error: j.error };
  if (j.spilled && j.outputPath) {
    return {
      job_id: id,
      status: "done",
      spilled: true,
      output_path: j.outputPath,
      bytes: j.outputBytes ?? null,
      lines: j.outputLines ?? null,
      output: j.text,
    };
  }
  return { job_id: id, status: "done", output: j.text };
}

// Long-poll: blocks (without polling loops) until jobs finish via Promise.race, up to waitMs.
async function collectJobs(ids, waitMs, mode) {
  const loaded = await Promise.all(ids.map((id) => loadJob(id)));
  const known = loaded.filter(Boolean);
  if (waitMs > 0) {
    const deadline = Date.now() + waitMs;
    while (true) {
      const running = known.filter((j) => j.status === "running");
      if (running.length === 0) break;
      if (mode === "any" && running.length < known.length) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, remaining);
      });
      await Promise.race([timeout, ...running.map((j) => j.promise || timeout)]);
      clearTimeout(timer);
    }
  }
  const results = ids.map((id, i) => describeJob(id, loaded[i]));
  return {
    results,
    still_running: results.filter((r) => r.status === "running").map((r) => r.job_id),
  };
}

function parseWaitSeconds(raw, fallback) {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_WAIT_SECONDS, Math.max(0, n));
}

function runningInstruction(jobIds, waitedSec, isStart = true) {
  const ids = JSON.stringify(jobIds);
  const lead =
    waitedSec > 0
      ? `CRITICAL: Still running after waiting ${Math.round(waitedSec)}s.`
      : isStart
        ? "CRITICAL: Started in background (wait_seconds: 0)."
        : "CRITICAL: Task is still running (peeked with wait_seconds: 0).";
  return `${lead} Do NOT end your turn, do NOT write 'checking back later', and do NOT use schedule(). Your very next tool call must be get_external_task({ job_ids: ${ids}, wait_seconds: 120 }) (after starting any other parallel jobs, include all their job_ids); repeat while status is running.`;
}

// Shapes a single-job MCP result (shared by start_external_task and get_external_task).
function singleJobResponse(r, extra = {}, waitedSec = 0, isStart = true) {
  if (r.status === "unknown") {
    return { isError: true, content: [{ type: "text", text: `Unknown job_id: ${r.job_id}` }] };
  }
  if (r.status === "error") {
    return { isError: true, content: [{ type: "text", text: `Task ${r.job_id} failed: ${r.error}` }] };
  }
  if (r.status === "running") {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ ...r, ...extra, next_step: runningInstruction([r.job_id], waitedSec, isStart) }),
        },
      ],
    };
  }
  return { content: [{ type: "text", text: r.output ?? "" }] };
}

function startBackgroundJob(args, prepared, sessionId = null) {
  const resolvedModel = prepared?.modelKey || args.model || loadConfig().defaultModel || "?";
  const jobId = crypto.randomUUID().slice(0, 8);
  const job = {
    id: jobId,
    ownerPid: process.pid,
    status: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    model: resolvedModel,
    text: null,
    spilled: false,
    outputPath: null,
    outputBytes: null,
    outputLines: null,
    error: null,
    usage: null,
    promise: null,
    sessionId: sessionId || null,
    chatSessionId: sessionId || null,
    turnIndex: prepared?.sessionMeta ? Math.floor((prepared.sessionMeta.historyCount || 0) / 2) + 1 : 1,
    gateway: gatewayHost(prepared?.entry?.baseUrl),
    fallbackFrom: null,
  };
  jobs.set(jobId, job);
  void persistJob(job);

  const runTask = async () => {
    let activePrepared = prepared;
    if (sessionId) {
      const current = await loadSession(sessionId);
      const currentRevision = sessionRevision(current);
      if (!activePrepared || activePrepared.sessionMeta?.baseRevision !== currentRevision) {
        activePrepared = await prepareCall(args);
      }
      job.model = activePrepared.modelKey;
    }
    const res = await callExternalModel(args, { ...ASYNC_OPTS, source: "task", jobId, prepared: activePrepared });
    if (res._actualModel) {
      job.model = res._actualModel;
    }
    if (sessionId) {
      await commitSessionTurn(activePrepared, res);
    }
    return res;
  };

  const execPromise = sessionId ? withSessionLock(sessionId, runTask) : runTask();

  job.promise = execPromise
    .then((res) => {
      job.status = "done";
      job.text = res.content?.[0]?.text ?? "";
      job.usage = res._usage ?? null;
      if (res._usage) {
        if (res._usage.chatSessionId !== undefined) job.chatSessionId = res._usage.chatSessionId;
        if (typeof res._usage.turnIndex === "number") job.turnIndex = res._usage.turnIndex;
        if (res._usage.gateway !== undefined) job.gateway = res._usage.gateway;
        if (res._usage.fallbackFrom !== undefined) job.fallbackFrom = res._usage.fallbackFrom;
      }
      if (res._spill?.spilled) {
        job.spilled = true;
        job.outputPath = res._spill.outputPath;
        job.outputBytes = res._spill.bytes;
        job.outputLines = res._spill.lines;
      }
    })
    .catch((err) => {
      job.status = "error";
      job.error = err?.message || String(err);
    })
    .then(() => {
      job.finishedAt = new Date().toISOString();
      return persistJob(job);
    })
    .catch(() => {});
  return { jobId, resolvedModel };
}

async function runSyncAsk(args, opts = {}) {
  const hasSessionId =
    args.session_id !== undefined && args.session_id !== null && String(args.session_id).trim() !== "";
  if (hasSessionId) {
    const sid = validateSessionId(args.session_id);
    if (args.dry_run === true) {
      const prepared = await prepareCall(args);
      return { dryRun: true, report: formatDryRunReport(prepared) };
    }
    return withSessionLock(
      sid,
      async () => {
        const prepared = await prepareCall(args);
        const result = await callExternalModel(args, { ...SYNC_OPTS, source: opts.source || "ask", prepared });
        const session = await commitSessionTurn(prepared, result);
        return { dryRun: false, result, session, prepared };
      },
      { waitMs: SYNC_SESSION_LOCK_WAIT_MS, busyError: sessionBusyError }
    );
  }
  const prepared = await prepareCall(args);
  if (args.dry_run === true) {
    return { dryRun: true, report: formatDryRunReport(prepared) };
  }
  const result = await callExternalModel(args, { ...SYNC_OPTS, source: opts.source || "ask", prepared });
  return { dryRun: false, result, session: null, prepared };
}

function maskConfigForUi(config) {
  const maskedModels = {};
  for (const [alias, m] of Object.entries(config?.models || {})) {
    const rawKey = typeof m?.apiKey === "string" ? m.apiKey : "";
    maskedModels[alias] = { ...m, apiKey: rawKey ? "***" : "", hasApiKey: Boolean(rawKey) };
  }
  const gatewayCredentials = Object.fromEntries(
    Object.keys(config?.gatewayCredentials || {}).map((url) => [
      url, { keys: sharedGatewayKeys(config, url).map((key) => ({ id: credentialId(key) })) },
    ])
  );
  return withPricingMeta({ ...config, gatewayCredentials, models: maskedModels });
}

function withPricingMeta(config) {
  const pricingInfo = {};
  for (const [alias, entry] of Object.entries(config.models || {})) {
    const { pricing, source } = resolvePricing(entry);
    pricingInfo[alias] = { text: formatPricing(pricing), source };
  }
  return { ...config, _pricing: pricingInfo };
}

async function listJobsForUi(limit = 50) {
  const merged = new Map();
  for (const [id, j] of jobs) {
    merged.set(id, j);
  }
  const onDisk = new Set();
  try {
    const entries = await fsp.readdir(JOBS_DIR);
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      onDisk.add(id);
      if (merged.has(id)) continue;
      const fp = path.join(JOBS_DIR, name);
      try {
        const st = await fsp.stat(fp);
        const cached = diskJobCache.get(id);
        if (cached && cached.mtimeMs === st.mtimeMs) {
          merged.set(id, cached.job);
          continue;
        }
        const raw = await fsp.readFile(fp, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && parsed.id) {
          if (parsed.status === "running") {
            parsed.status = "error";
            parsed.error = parsed.error || "Server restarted before background task completed";
          }
          diskJobCache.set(id, { mtimeMs: st.mtimeMs, job: parsed });
          merged.set(parsed.id, parsed);
        }
      } catch {
        diskJobCache.delete(id);
      }
    }
  } catch {
    // JOBS_DIR may not exist yet
  }
  for (const id of [...diskJobCache.keys()]) {
    if (!onDisk.has(id)) diskJobCache.delete(id);
  }
  const now = Date.now();
  const allJobs = [...merged.values()];
  const activeCount = allJobs.filter((j) => j.status === "running").length;
  const list = allJobs
    .sort((a, b) => Date.parse(b.startedAt || 0) - Date.parse(a.startedAt || 0))
    .slice(0, limit)
    .map((j) => {
      const startMs = Date.parse(j.startedAt || 0);
      const endMs = j.finishedAt ? Date.parse(j.finishedAt) : now;
      const elapsedSec = Number.isFinite(startMs) ? Math.max(0, Math.round((endMs - startMs) / 100) / 10) : 0;
      return {
        id: j.id,
        model: j.model || "?",
        status: j.status || "unknown",
        startedAt: j.startedAt || null,
        finishedAt: j.finishedAt || null,
        elapsedSec,
        spilled: Boolean(j.spilled),
        outputPath: j.outputPath || null,
        outputBytes: j.outputBytes ?? null,
        outputLines: j.outputLines ?? null,
        costUsd: j.usage?.costUsd ?? null,
        error: j.error || null,
      };
    });
  return { activeCount, jobs: list };
}

async function handleRequest(msg) {
  const { id, method, params } = msg;

  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === "initialize") {
      sendResult(id, {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: { listChanged: true }, resources: {} },
        serverInfo: { name: "external-models", version: "2.0.0" },
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "resources/list") {
      sendResult(id, {
        resources: [
          {
            uri: APP_URI,
            name: "External Models Panel",
            mimeType: "text/html;profile=mcp-app",
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
      return;
    }

    if (method === "resources/read") {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        sendError(id, -32602, `Unknown resource URI: ${uri}`);
        return;
      }
      const html = fs.readFileSync(PANEL_HTML_PATH, "utf8");
      sendResult(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: "text/html;profile=mcp-app",
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
      return;
    }

    if (method === "tools/list") {
      const config = loadConfig();
      sendResult(id, { tools: getTools(config) });
      return;
    }

    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments || {};

      if (name === "open_external_models_panel") {
        const config = loadConfig();
        const names = Object.keys(config.models || {});
        sendResult(id, {
          content: [
            {
              type: "text",
              text: `Opened External Models panel (${names.length} models configured: ${names.join(", ")}).`,
            },
          ],
          structuredContent: {
            count: names.length,
            defaultModel: config.defaultModel,
          },
        });
        return;
      }

      if (name === "app_get_config") {
        sendResult(id, {
          content: [{ type: "text", text: "ok" }],
          structuredContent: maskConfigForUi(loadConfig()),
        });
        return;
      }

      if (name === "app_get_usage") {
        const limit = Math.min(500, Math.max(1, Math.trunc(Number(args.limit) || 50)));
        const records = await readUsageRecords();
        const summary = summarizeUsage(records);
        const recent = records.slice(-limit).reverse();
        sendResult(id, {
          content: [
            {
              type: "text",
              text: [
                summaryLine("Session", summary.session),
                summaryLine("Today", summary.today),
                summaryLine("7 days", summary.last7d),
                summaryLine("All", summary.all),
              ].join("\n"),
            },
          ],
          structuredContent: { summary, recent, sessionStartedAt: SESSION_STARTED_AT, usageFile: USAGE_FILE },
        });
        return;
      }

      if (name === "app_get_jobs") {
        const limit = Math.min(200, Math.max(1, Math.trunc(Number(args.limit) || 50)));
        const data = await listJobsForUi(limit);
        sendResult(id, {
          content: [{ type: "text", text: `${data.activeCount} running, ${data.jobs.length} total jobs` }],
          structuredContent: data,
        });
        return;
      }

      if (name === "app_get_sessions") {
        const list = (await loadAllSessions()).map(summarizeSession);
        sendResult(id, {
          content: [{ type: "text", text: `${list.length} session(s)` }],
          structuredContent: { sessions: list },
        });
        return;
      }

      if (name === "app_get_session_history") {
        const sid = validateSessionId(args.session_id);
        const session = await loadSession(sid);
        if (!session) {
          throw new Error(`Session not found: "${sid}"`);
        }
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(session, null, 2) }],
          structuredContent: { session },
        });
        return;
      }

      if (name === "app_clear_session") {
        const updated = await clearSession(args.session_id);
        const list = (await loadAllSessions()).map(summarizeSession);
        sendResult(id, {
          content: [{ type: "text", text: `Cleared session "${updated.session_id}"` }],
          structuredContent: { session: updated, sessions: list },
        });
        return;
      }

      if (name === "app_delete_session") {
        const res = await deleteSession(args.session_id);
        const list = (await loadAllSessions({ skipAutoPrune: true })).map(summarizeSession);
        sendResult(id, {
          content: [{ type: "text", text: res.deleted ? `Deleted session "${res.session_id}"` : `Session "${res.session_id}" not found` }],
          structuredContent: { ...res, sessions: list },
        });
        return;
      }

      if (name === "app_prune_sessions") {
        const fallbackHours = SESSION_TTL_HOURS > 0 ? SESSION_TTL_HOURS : DEFAULT_SESSION_TTL_HOURS;
        const maxAgeHours = parseMaxAgeHours(args.max_age_hours, fallbackHours);
        const ttlMs = maxAgeHours > 0 ? Math.round(maxAgeHours * 60 * 60 * 1000) : 0;
        const res = await pruneExpiredSessions(ttlMs, { force: true });
        const list = (await loadAllSessions({ skipAutoPrune: true })).map(summarizeSession);
        const summaryText =
          res.prunedCount > 0
            ? `Pruned ${res.prunedCount} session(s) older than ${res.ttlHours}h`
            : `No inactive sessions older than ${res.ttlHours}h`;
        sendResult(id, {
          content: [{ type: "text", text: summaryText }],
          structuredContent: { ...res, sessions: list },
        });
        return;
      }

      if (name === "app_compact_session") {
        const res = await compactSession(args.session_id, {
          keepTurns: args.keep_turns,
          localOnly: args.local_only === true,
        });
        const { _fullSession, ...publicRes } = res;
        const list = (await loadAllSessions({ skipAutoPrune: true })).map(summarizeSession);
        const text = publicRes.compacted
          ? `Compacted "${publicRes.session_id}" (${publicRes.beforeMessages} -> ${publicRes.afterMessages} msgs, saved ${publicRes.savedChars} chars via ${publicRes.mode})`
          : publicRes.reason || "Session is already compact";
        sendResult(id, {
          content: [{ type: "text", text }],
          structuredContent: { ...publicRes, session: _fullSession, sessions: list },
        });
        return;
      }

      if (name === "app_send_session_message") {
        const sid = validateSessionId(args.session_id);
        const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
        if (!prompt) {
          throw new Error("prompt must be a non-empty string.");
        }
        const out = await runSyncAsk(
          {
            session_id: sid,
            prompt,
            ...(args.model ? { model: args.model } : {}),
            ...(args.system ? { system: args.system } : {}),
            ...(args.reasoning_effort ? { reasoning_effort: args.reasoning_effort } : {}),
            ...(args.reset_session === true ? { reset_session: true } : {}),
            inline: true,
          },
          { source: "ui_chat" }
        );
        const list = (await loadAllSessions()).map(summarizeSession);
        sendResult(id, {
          content: out.result.content,
          structuredContent: {
            reply: out.result._assistantContent ?? "",
            committed: Boolean(String(out.result._assistantContent ?? "").trim()),
            usage: out.result._usage ?? null,
            session: out.session,
            sessions: list,
          },
        });
        return;
      }

      if (name === "manage_external_session") {
        const action = String(args.action || "").trim();
        if (action === "list") {
          const list = (await loadAllSessions()).map((s) => {
            const sum = summarizeSession(s);
            if (typeof sum.system === "string" && sum.system.length > 160) {
              sum.system = `${sum.system.slice(0, 159)}…`;
            }
            sum.attachedFilesCount = Array.isArray(s?.attached_files) ? s.attached_files.length : 0;
            return sum;
          });
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify(list, null, 2) }],
            structuredContent: { sessions: list },
          });
          return;
        }
        if (action === "get_history") {
          const sid = validateSessionId(args.session_id);
          const session = await loadSession(sid);
          if (!session) {
            throw new Error(`Session not found: "${sid}"`);
          }
          const { attached_meta: _omitMeta, ...publicSession } = session;
          const slim = {
            ...publicSession,
            messages: (session.messages || []).map((m) => ({
              ...m,
              content: stripAttachedFileBlocksForSummary(m?.content),
            })),
          };
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify(slim, null, 2) }],
            structuredContent: { session: slim },
          });
          return;
        }
        if (action === "clear") {
          const updated = await clearSession(args.session_id);
          const summary = summarizeSession(updated);
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify({ cleared: true, session: summary }, null, 2) }],
            structuredContent: { cleared: true, session: summary },
          });
          return;
        }
        if (action === "delete") {
          const res = await deleteSession(args.session_id);
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
          });
          return;
        }
        if (action === "prune") {
          const fallbackHours = SESSION_TTL_HOURS > 0 ? SESSION_TTL_HOURS : DEFAULT_SESSION_TTL_HOURS;
          const maxAgeHours = parseMaxAgeHours(args.max_age_hours, fallbackHours);
          const ttlMs = maxAgeHours > 0 ? Math.round(maxAgeHours * 60 * 60 * 1000) : 0;
          const res = await pruneExpiredSessions(ttlMs, { force: true });
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
            structuredContent: res,
          });
          return;
        }
        if (action === "compact") {
          const res = await compactSession(args.session_id, {
            keepTurns: args.keep_turns,
            localOnly: args.local_only === true,
          });
          const { _fullSession, ...publicRes } = res;
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify(publicRes, null, 2) }],
            structuredContent: publicRes,
          });
          return;
        }
        if (action === "send") {
          const sid = validateSessionId(args.session_id);
          const prompt = typeof args.prompt === "string" ? args.prompt : "";
          if (!prompt.trim()) {
            throw new Error("manage_external_session action 'send' requires a non-empty prompt.");
          }
          const out = await runSyncAsk(
            {
              session_id: sid,
              prompt,
              ...(args.model ? { model: args.model } : {}),
              ...(args.system ? { system: args.system } : {}),
              ...(Array.isArray(args.file_paths) ? { file_paths: args.file_paths } : {}),
              ...(Array.isArray(args.pinned_files) ? { pinned_files: args.pinned_files } : {}),
              ...(typeof args.attachment_mode === "string" ? { attachment_mode: args.attachment_mode } : {}),
              ...(args.reasoning_effort ? { reasoning_effort: args.reasoning_effort } : {}),
              ...(args.reset_session === true ? { reset_session: true } : {}),
              ...(typeof args.keep_warm === "boolean" ? { keep_warm: args.keep_warm } : {}),
              ...(args.inline === true ? { inline: true } : {}),
            },
            { source: "session_send" }
          );
          sendResult(id, {
            content: out.result.content,
            structuredContent: {
              session: out.session ? summarizeSession(out.session) : null,
              committed: Boolean(String(out.result._assistantContent ?? "").trim()),
              usage: out.result._usage ?? null,
            },
          });
          return;
        }
        throw new Error(`Unknown manage_external_session action: "${action}"`);
      }

      if (name === "app_set_defaults") {
        const config = loadConfig();
        if (args.defaultModel && config.models?.[args.defaultModel]) {
          config.defaultModel = args.defaultModel;
        }
        if (typeof args.defaultMaxTokens === "number" && args.defaultMaxTokens >= 256) {
          config.defaultMaxTokens = args.defaultMaxTokens;
        }
        if (args.defaultReasoningEffort) {
          config.defaultReasoningEffort = args.defaultReasoningEffort;
        }
        saveConfig(config);
        sendResult(id, {
          content: [{ type: "text", text: "Defaults updated" }],
          structuredContent: maskConfigForUi(config),
        });
        return;
      }

      if (name === "app_save_gateway_credentials") {
        const baseUrl = normalizedGateway(args.baseUrl);
        const config = loadConfig();
        if (!baseUrl || !Object.values(config.models || {}).some((model) => normalizedGateway(model.baseUrl) === baseUrl)) {
          throw new Error("Choose the exact URL of a saved gateway.");
        }
        const additions = Array.isArray(args.addKeys) ? args.addKeys.map((key) => typeof key === "string" ? key.trim() : "") : [];
        if (additions.some((key) => !key || /\s/.test(key) || key.length > 4096)) {
          throw new Error("Enter a non-empty API key with no internal whitespace.");
        }
        const removed = new Set(Array.isArray(args.removeIds) ? args.removeIds : []);
        const previous = sharedGatewayKeys(config, baseUrl).filter((key) => !removed.has(credentialId(key)));
        const keys = [...new Set([...previous, ...additions])];
        if (keys.length > 20) throw new Error("A gateway can store up to 20 additional API keys.");
        config.gatewayCredentials = { ...config.gatewayCredentials };
        if (keys.length > 0) config.gatewayCredentials[baseUrl] = keys;
        else delete config.gatewayCredentials[baseUrl];
        saveConfig(config);
        sendResult(id, {
          content: [{ type: "text", text: "Gateway credentials updated" }],
          structuredContent: maskConfigForUi(config),
        });
        return;
      }

      if (name === "app_save_model") {
        const alias = String(args.alias || "").trim();
        const baseUrl = String(args.baseUrl || "").trim();
        if (!alias) {
          throw new Error("Model alias must not be blank.");
        }
        if (!baseUrl) {
          throw new Error("Model baseUrl must not be blank.");
        }
        const config = loadConfig();
        config.models = config.models || {};
        const prevAlias = typeof args.previousAlias === "string" ? args.previousAlias.trim() : "";
        const lookupKey = prevAlias || alias;
        const prev = config.models[lookupKey] || {};
        const gateway = normalizedGateway(baseUrl);
        const sameGateway = gateway && gateway === normalizedGateway(prev.baseUrl);
        const entry = {
          baseUrl,
          apiKey: args.clearApiKey
            ? ""
            : args.apiKey
              ? String(args.apiKey).trim()
              : sameGateway ? (prev.apiKey || "") : "",
          model: (args.model && String(args.model).trim()) || prev.model || alias,
          apiType: args.apiType === "responses" || args.apiType === "chat_completions"
            ? args.apiType
            : gatewayApiType(prev),
        };
        if (typeof args.contextWindow === "number" && args.contextWindow > 0) {
          entry.contextWindow = Math.trunc(args.contextWindow);
        } else if (args.contextWindow === undefined && prev.contextWindow) {
          entry.contextWindow = prev.contextWindow;
        }
        if (typeof args.defaultMaxTokens === "number" && args.defaultMaxTokens >= 256) {
          entry.defaultMaxTokens = Math.trunc(args.defaultMaxTokens);
        } else if (args.defaultMaxTokens === undefined && prev.defaultMaxTokens) {
          entry.defaultMaxTokens = prev.defaultMaxTokens;
        }
        if (typeof args.defaultReasoningEffort === "string" && args.defaultReasoningEffort.trim()) {
          entry.defaultReasoningEffort = args.defaultReasoningEffort.trim();
        } else if (args.defaultReasoningEffort === undefined && prev.defaultReasoningEffort) {
          entry.defaultReasoningEffort = prev.defaultReasoningEffort;
        }
        if (typeof args.maxRequestBytes === "number" && args.maxRequestBytes > 0) {
          entry.maxRequestBytes = Math.trunc(args.maxRequestBytes);
        } else if (args.maxRequestBytes === undefined && prev.maxRequestBytes) {
          entry.maxRequestBytes = prev.maxRequestBytes;
        }
        if (typeof args.maxPromptTokens === "number" && args.maxPromptTokens > 0) {
          entry.maxPromptTokens = Math.trunc(args.maxPromptTokens);
        } else if (args.maxPromptTokens === undefined && prev.maxPromptTokens) {
          entry.maxPromptTokens = prev.maxPromptTokens;
        }
        if (args.fallbackModel === undefined) {
          if (prev.fallbackModel !== undefined) entry.fallbackModel = prev.fallbackModel;
        } else if (Array.isArray(args.fallbackModel)) {
          const list = args.fallbackModel.map((s) => String(s || "").trim()).filter(Boolean);
          if (list.length > 0) entry.fallbackModel = list;
        } else if (typeof args.fallbackModel === "string" && args.fallbackModel.trim()) {
          const parts = args.fallbackModel
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          if (parts.length > 1) entry.fallbackModel = parts;
          else if (parts.length === 1) entry.fallbackModel = parts[0];
        }
        for (const option of ["streamUsage", "keepWarm", "promptCacheKey", "noCache", "disabled"]) {
          if (typeof args[option] === "boolean") entry[option] = args[option];
          else if (args[option] === undefined && typeof prev[option] === "boolean") entry[option] = prev[option];
        }
        for (const strOpt of ["promptCacheRetention", "stickySessionHeader"]) {
          if (typeof args[strOpt] === "string" && args[strOpt].trim()) entry[strOpt] = args[strOpt].trim();
          else if (args[strOpt] === undefined && typeof prev[strOpt] === "string" && prev[strOpt].trim()) {
            entry[strOpt] = prev[strOpt].trim();
          }
        }
        for (const intOpt of ["keepaliveMaxInputTokens", "keepaliveIntervalMs"]) {
          if (typeof args[intOpt] === "number" && args[intOpt] > 0) entry[intOpt] = Math.trunc(args[intOpt]);
          else if (args[intOpt] === undefined && typeof prev[intOpt] === "number" && prev[intOpt] > 0) {
            entry[intOpt] = Math.trunc(prev[intOpt]);
          }
        }
        if (prev.headers && typeof prev.headers === "object" && !Array.isArray(prev.headers)) {
          entry.headers = { ...prev.headers };
        }
        if (args.pricing === undefined) {
          if (prev.pricing !== undefined) entry.pricing = prev.pricing;
        } else if (args.pricing !== null && args.pricing !== "") {
          const parsed =
            typeof args.pricing === "string"
              ? parsePricingString(args.pricing)
              : normalizePricingObject(args.pricing);
          if (!parsed) {
            throw new Error(
              `Invalid pricing "${typeof args.pricing === "string" ? args.pricing : JSON.stringify(args.pricing)}". Use USD per 1M tokens: "input/cachedInput/output", e.g. "2/0.10/10; >272K: 4/0.20/15" (or "free").`
            );
          }
          entry.pricing = parsed;
        }
        if (args.description !== undefined) {
          entry.description = String(args.description);
        } else if (prev.description !== undefined) {
          entry.description = prev.description;
        }
        if (prevAlias && prevAlias !== alias) {
          delete config.models[prevAlias];
          if (config.defaultModel === prevAlias) {
            config.defaultModel = alias;
          }
        }
        config.models[alias] = entry;
        if (args.setAsDefault) {
          config.defaultModel = alias;
        }
        saveConfig(config);
        sendNotification("notifications/tools/list_changed", {});
        sendResult(id, {
          content: [{ type: "text", text: `Saved ${alias}` }],
          structuredContent: maskConfigForUi(config),
        });
        return;
      }

      if (name === "app_delete_model") {
        const config = loadConfig();
        if (config.models && config.models[args.alias]) {
          delete config.models[args.alias];
          if (config.defaultModel === args.alias) {
            config.defaultModel = Object.keys(config.models)[0] || "";
          }
          saveConfig(config);
          sendNotification("notifications/tools/list_changed", {});
        }
        sendResult(id, {
          content: [{ type: "text", text: `Deleted ${args.alias}` }],
          structuredContent: maskConfigForUi(config),
        });
        return;
      }

      if (name === "app_test_model") {
        const config = loadConfig();
        const entry = config.models?.[args.alias];
        if (!entry) {
          throw new Error(`Unknown model: ${args.alias}`);
        }
        const res = await invokeEntry(
          entry,
          args.alias,
          [{ role: "user", content: "Reply with just OK" }],
          { max_tokens: 512, reasoning_effort: "low" },
          config,
          { signal: AbortSignal.timeout(30_000), maxRetries: 1, source: "test" }
        );
        sendResult(id, { content: res.content });
        return;
      }

      if (name === "app_test_all_models") {
        const config = loadConfig();
        const entries = Object.entries(config.models || {});
        const checkedAt = new Date().toISOString();
        const settled = await Promise.all(
          entries.map(async ([alias, entry]) => {
            const started = Date.now();
            if (!gatewayKeys(config, entry).length) {
              return {
                alias,
                model: entry.model || alias,
                baseUrl: entry.baseUrl,
                ok: false,
                status: "no_key",
                latencyMs: 0,
                reply: null,
                error: "API key not configured",
              };
            }
            try {
              const res = await invokeEntry(
                entry,
                alias,
                [{ role: "user", content: "Reply with just OK" }],
                { max_tokens: 512, reasoning_effort: "low" },
                config,
                { signal: AbortSignal.timeout(20_000), maxRetries: 0, source: "healthcheck" }
              );
              const latencyMs = Date.now() - started;
              const rawText = res.content?.[0]?.text ?? "";
              const firstLine = rawText.split(/\r?\n/)[0].trim().slice(0, 80);
              return {
                alias,
                model: entry.model || alias,
                baseUrl: entry.baseUrl,
                ok: true,
                status: "ok",
                latencyMs,
                reply: firstLine || "OK",
                error: null,
              };
            } catch (err) {
              return {
                alias,
                model: entry.model || alias,
                baseUrl: entry.baseUrl,
                ok: false,
                status: "error",
                latencyMs: Date.now() - started,
                reply: null,
                error: String(err?.message || err).slice(0, 180),
              };
            }
          })
        );
        const summary = {
          total: settled.length,
          ok: settled.filter((r) => r.status === "ok").length,
          failed: settled.filter((r) => r.status === "error").length,
          noKey: settled.filter((r) => r.status === "no_key").length,
        };
        sendResult(id, {
          content: [
            {
              type: "text",
              text: `Health check: ${summary.ok}/${summary.total} OK (${summary.failed} failed, ${summary.noKey} missing key)`,
            },
          ],
          structuredContent: { checkedAt, summary, results: settled },
        });
        return;
      }

      if (name === "list_external_models") {
        const config = loadConfig();
        const summary = Object.entries(config.models || {}).map(([k, v]) => ({
          alias: k,
          model: v.model,
          baseUrl: v.baseUrl,
          apiType: gatewayApiType(v),
          contextWindow: v.contextWindow ?? null,
          maxRequestBytes: v.maxRequestBytes ?? null,
          maxPromptTokens: effectiveMaxPromptTokens(v),
          defaultReasoningEffort:
            v.defaultReasoningEffort ?? config.defaultReasoningEffort ?? null,
          fallbackModel: v.fallbackModel ?? null,
          hasApiKey: gatewayKeys(config, v).length > 0,
          pricing: formatPricing(resolvePricing(v).pricing) || null,
          description: v.description,
          disabled: v.disabled === true || v.enabled === false,
          isDefault: k === config.defaultModel,
          server_started_at: SESSION_STARTED_AT,
        }));
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
          structuredContent: { server_started_at: SESSION_STARTED_AT, models: summary },
        });
        return;
      }

      if (name === "ask_external_model") {
        const out = await runSyncAsk(args, { source: "ask" });
        if (out.dryRun) {
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify(out.report, null, 2) }],
          });
          return;
        }
        sendResult(id, { content: out.result.content });
        return;
      }

      if (name === "start_external_task") {
        void pruneJobs();
        const { wait_seconds: rawWait, ...modelArgs } = args;
        const hasSessionId =
          modelArgs.session_id !== undefined &&
          modelArgs.session_id !== null &&
          String(modelArgs.session_id).trim() !== "";
        const sid = hasSessionId ? validateSessionId(modelArgs.session_id) : null;

        if (modelArgs.dry_run === true) {
          const prepared = await prepareCall(modelArgs);
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify(formatDryRunReport(prepared), null, 2) }],
          });
          return;
        }

        let prepared = null;
        if (sid && sessionLocks.has(sid)) {
          // Concurrent task on the same session: validate explicit model synchronously, then prepare inside session lock.
          const cfg = loadConfig();
          if (modelArgs.model && !cfg.models?.[modelArgs.model]) {
            throw new Error(
              `Unknown model "${modelArgs.model}". Available: ${Object.keys(cfg.models || {}).join(", ")}`
            );
          }
        } else {
          prepared = await prepareCall(modelArgs);
          if (prepared.plan.errors.length > 0) {
            throw new Error(prepared.plan.errors[0]);
          }
        }

        const waitSec = parseWaitSeconds(rawWait, DEFAULT_START_WAIT_SECONDS);
        const { jobId, resolvedModel } = startBackgroundJob(modelArgs, prepared, sid);
        const out = await collectJobs([jobId], waitSec * 1000, "all");
        sendResult(id, singleJobResponse(out.results[0], { model: resolvedModel }, waitSec));
        return;
      }

      if (name === "wait_external_tasks") {
        const ids = Array.isArray(args.job_ids) ? args.job_ids.map(String) : [];
        const timeoutMs = Math.min(150_000, Math.max(1000, Number(args.timeout_ms) || 140_000));
        const waitFor = args.wait_for === "any" ? "any" : "all";
        const out = await collectJobs(ids, timeoutMs, waitFor);
        if (out.still_running?.length > 0) {
          out.next_step =
            "CRITICAL: Jobs still running (" +
            out.still_running.join(", ") +
            "). Do NOT end your turn or use schedule(). Call get_external_task({ job_ids: " +
            JSON.stringify(out.still_running) +
            ", wait_seconds: " +
            DEFAULT_GET_WAIT_SECONDS +
            " }) again right now.";
        }
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
        });
        return;
      }

      if (name === "get_external_task") {
        const ids = [
          ...(Array.isArray(args.job_ids) ? args.job_ids : []),
          ...(args.job_id ? [args.job_id] : []),
        ]
          .map(String)
          .filter((v, i, a) => v && a.indexOf(v) === i);
        if (ids.length === 0) {
          sendResult(id, {
            isError: true,
            content: [{ type: "text", text: "Provide job_id or job_ids." }],
          });
          return;
        }
        const waitSec = parseWaitSeconds(args.wait_seconds, DEFAULT_GET_WAIT_SECONDS);
        const mode = args.mode === "any" ? "any" : "all";
        const out = await collectJobs(ids, waitSec * 1000, mode);

        if (ids.length === 1) {
          sendResult(id, singleJobResponse(out.results[0], {}, waitSec, false));
          return;
        }
        if (out.still_running?.length > 0) {
          out.next_step =
            "CRITICAL: Jobs still running (" +
            out.still_running.join(", ") +
            "). Do NOT end your turn or use schedule(). Call get_external_task({ job_ids: " +
            JSON.stringify(out.still_running) +
            ", wait_seconds: " +
            DEFAULT_GET_WAIT_SECONDS +
            " }) again right now.";
        }
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
        });
        return;
      }

      sendError(id, -32601, `Unknown tool: ${name}`);
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendResult(id, {
      isError: true,
      content: [{ type: "text", text: `Error: ${err.message}` }],
    });
  }
}

export {
  DEFAULT_START_WAIT_SECONDS,
  SESSION_TTL_HOURS,
  buildExtractiveSummary,
  fetchWithRetries,
  getAsyncDispatcher,
  pruneExpiredSessions,
};

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  void pruneJobs({ force: true });
  void loadAllSessions();
  const periodicPruneTimer = setInterval(() => {
    void maybeAutoPruneSessions();
    void pruneJobs();
  }, 15 * 60 * 1000);
  periodicPruneTimer.unref();
  usageWriteChain = usageWriteChain.then(compactUsageFile).catch(() => {});
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      void handleRequest(msg);
    } catch (err) {
      sendError(null, -32700, "Parse error", err.message);
    }
  });
}
