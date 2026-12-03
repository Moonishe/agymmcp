import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH =
  (process.env.EXTERNAL_MODELS_CONFIG_PATH || "").trim() || path.join(__dirname, "gateways.json");
const PANEL_HTML_PATH = path.join(__dirname, "panel.html");
const JOBS_DIR =
  (process.env.EXTERNAL_MODELS_JOBS_DIR || "").trim() ||
  path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "external-models", "jobs");
const OUTPUTS_DIR =
  (process.env.EXTERNAL_MODELS_OUTPUTS_DIR || "").trim() ||
  path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "external-models", "outputs");
const USAGE_FILE =
  (process.env.EXTERNAL_MODELS_USAGE_FILE || "").trim() ||
  path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "external-models", "usage.jsonl");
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
const DEFAULT_START_WAIT_SECONDS = 95;
const MAX_WAIT_SECONDS = 150;
const APP_URI = "ui://external-models/panel.html";
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_STORED_JOBS = 200;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const SYNC_DEADLINE_MS = 165_000;
const ASYNC_DEADLINE_MS = 15 * 60 * 1000;
const jobs = new Map();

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

function saveConfig(config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf8");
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

async function persistJob(job) {
  const fp = jobFilePath(job.id);
  if (!fp) return;
  try {
    await fsp.mkdir(JOBS_DIR, { recursive: true });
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
    };
    const payload = JSON.stringify(serializable, null, 2) + "\n";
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

async function pruneJobs() {
  const now = Date.now();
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
}

void pruneJobs();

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
      enum: ["low", "medium", "high", "xhigh"],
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
      description:
        "Check status or long-poll for completion of one (job_id) or more (job_ids) background tasks started with start_external_task. Pass wait_seconds (up to 150) to block server-side instead of schedule-polling.",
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
            description: "Seconds to long-poll server-side for completion (0..150, default 0).",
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
          apiKey: { type: "string" },
          clearApiKey: { type: "boolean" },
          contextWindow: { type: ["integer", "null"] },
          defaultMaxTokens: { type: ["integer", "null"] },
          defaultReasoningEffort: { type: ["string", "null"] },
          maxRequestBytes: { type: ["integer", "null"] },
          maxPromptTokens: { type: ["integer", "null"] },
          fallbackModel: { type: ["string", "null"] },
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
        if (IGNORED_DIRS.has(ent.name.toLowerCase())) {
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
      return {
        root: prefix.length ? prefix.join("/") || "/" : ".",
        relPattern: segs.slice(i).join("/"),
      };
    }
    prefix.push(segs[i]);
  }
  return { root: norm, relPattern: "" };
}

async function resolveAndBuildUserContent(prompt, filePaths) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return { userContent: prompt, attached: [], skipped: [] };
  }
  const candidates = [];
  const skipped = [];

  for (const rawSpec of filePaths) {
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
      const matcher = (relPosix) => path.matchesGlob(relPosix, relPattern);
      await walkFilteredDir(absRoot, candidates, skipped, matcher, absRoot);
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
      await walkFilteredDir(absPath, candidates, skipped);
      continue;
    }

    const ign = checkIgnoredFilename(absPath, false);
    if (ign === "binary_extension") {
      skipped.push({ path: absPath, reason: ign });
      continue;
    }
    if (ign === "lockfile" && start === null) {
      skipped.push({ path: absPath, reason: "lockfile (use :start-end to inspect a slice)" });
      continue;
    }
    candidates.push({ filePath: absPath, displayPath: filePath, start, end, fromWalk: false });
  }

  const seen = new Set();
  const attached = [];
  const parts = [`[Task Overview]\n${String(prompt || "").slice(0, 600)}`];

  for (const item of candidates) {
    const dedupKey = `${item.filePath.toLowerCase()}|${item.start ?? ""}|${item.end ?? ""}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    let buf;
    try {
      buf = await fsp.readFile(item.filePath);
    } catch (err) {
      if (item.fromWalk) {
        skipped.push({ path: item.filePath, reason: `read_error (${err?.code || err?.message})` });
        continue;
      }
      throw err;
    }
    if (isBinaryBuffer(buf)) {
      skipped.push({ path: item.filePath, reason: "binary_content" });
      continue;
    }
    const content = buf.toString("utf8");
    const labelPath = item.displayPath || item.filePath;
    let block;
    let sliceBytes;
    let lineCount;
    let rangeStr = null;

    if (item.start !== null && item.end !== null) {
      const lines = content.split(/\r?\n/);
      const clampedEnd = Math.min(item.end, lines.length);
      const slice = lines
        .slice(item.start - 1, item.end)
        .map((line, i) => `${item.start + i}: ${line}`)
        .join("\n");
      block = `=== FILE: ${labelPath} (lines ${item.start}-${clampedEnd} of ${lines.length}) ===\n${slice}\n=== END FILE ===`;
      sliceBytes = Buffer.byteLength(slice, "utf8");
      lineCount = Math.max(0, clampedEnd - item.start + 1);
      rangeStr = `${item.start}-${clampedEnd}`;
    } else {
      block = `=== FILE: ${labelPath} ===\n${content}\n=== END FILE ===`;
      sliceBytes = buf.length;
      lineCount = content === "" ? 0 : content.split(/\r?\n/).length;
    }
    parts.push(block);
    attached.push({
      path: labelPath,
      range: rangeStr,
      bytes: sliceBytes,
      lines: lineCount,
      estTokens: estimateTokens(block),
    });
  }

  parts.push(`[Task Instructions]\n${prompt}`);
  return { userContent: parts.join("\n\n"), attached, skipped };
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

async function readSseStream(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf8");
  let buffer = "";
  let content = "";
  let reasoning = "";
  let finishReason = null;
  let model = null;
  let usage = null;

  const processLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const chunk = JSON.parse(payload);
      if (chunk.error) {
        throw new Error(chunk.error.message || JSON.stringify(chunk.error));
      }
      if (chunk.model) model = chunk.model;
      if (chunk.usage && typeof chunk.usage === "object" && Object.keys(chunk.usage).length > 0) {
        usage = chunk.usage;
      }
      const c = chunk.choices?.[0];
      if (c) {
        const delta = c.delta || {};
        if (typeof delta.content === "string") content += delta.content;
        const r = delta.reasoning ?? delta.reasoning_content;
        if (typeof r === "string") reasoning += r;
        if (c.finish_reason) finishReason = c.finish_reason;
      }
    } catch (e) {
      if (e instanceof SyntaxError) return;
      throw e;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      processLine(line);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const line of buffer.split("\n")) {
      processLine(line);
    }
  }
  return { model, content, reasoning, finishReason, usage };
}

// opts: { maxRetries, backoffBaseMs, jitter, slowSkipMs, signal }
async function fetchWithRetries(url, options, opts = {}) {
  const { maxRetries = 2, backoffBaseMs = 1000, jitter = false, slowSkipMs = 45_000, signal } = opts;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const attemptStart = Date.now();
    try {
      const res = await fetch(url, { ...options, signal });
      const ct = res.headers.get("content-type") || "";
      if (res.ok && ct.includes("text/event-stream") && res.body) {
        const sse = await readSseStream(res);
        return { ok: true, status: res.status, sse };
      }
      const rawText = await res.text();
      if (res.ok) {
        return { ok: true, status: res.status, rawText };
      }
      const elapsedMs = Date.now() - attemptStart;
      // Don't waste retries on slow upstream timeouts (e.g., Nginx 500/504) when slowSkipMs is set
      if (!RETRY_STATUSES.has(res.status) || (slowSkipMs && elapsedMs > slowSkipMs) || attempt === maxRetries) {
        return { ok: false, status: res.status, rawText };
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
      if (isAbortLike(err) || signal?.aborted || attempt === maxRetries) {
        throw new Error(formatErrorWithCause(err));
      }
    }
    try {
      await sleepAbortable(backoffDelay(attempt, backoffBaseMs, jitter), signal);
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

function nonNegNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeUsage(u) {
  if (!u || typeof u !== "object") return null;
  const prompt = nonNegNum(u.prompt_tokens ?? u.input_tokens);
  const completion = nonNegNum(u.completion_tokens ?? u.output_tokens);
  if (prompt === null && completion === null) return null;
  const cached = nonNegNum(
    u.prompt_tokens_details?.cached_tokens ??
      u.input_tokens_details?.cached_tokens ??
      u.cached_tokens ??
      u.prompt_cache_hit_tokens
  );
  const reasoning = nonNegNum(
    u.completion_tokens_details?.reasoning_tokens ??
      u.output_tokens_details?.reasoning_tokens ??
      u.reasoning_tokens
  );
  const promptTokens = prompt ?? 0;
  return {
    promptTokens,
    cachedTokens: Math.min(cached ?? 0, promptTokens),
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
  if (!u || !p) return { costUsd: null, tier: null };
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
  return `Usage: ${fmtTokens(u.promptTokens)} in${cached} / ${fmtTokens(u.completionTokens)} out${reasoning} (${cost})`;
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

usageWriteChain = usageWriteChain.then(compactUsageFile).catch(() => {});

function localDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function summarizeUsage(records) {
  const mk = () => ({
    requests: 0,
    promptTokens: 0,
    cachedTokens: 0,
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
    b.completionTokens += r.completionTokens || 0;
    b.reasoningTokens += r.reasoningTokens || 0;
    if (typeof r.costUsd === "number") b.costUsd += r.costUsd;
    else if (r.hasUsage === false) b.missingUsage += 1;
    else b.unpriced += 1;
  };
  const todayKey = localDateKey(new Date());
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const summary = { session: mk(), today: mk(), last7d: mk(), all: mk(), byModelToday: {} };
  for (const r of records) {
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
  for (const b of [summary.session, summary.today, summary.last7d, summary.all, ...Object.values(summary.byModelToday)]) {
    b.costUsd = Math.round(b.costUsd * 1e6) / 1e6;
  }
  return summary;
}

function summaryLine(label, b) {
  const unpriced = b.unpriced ? `, ${b.unpriced} unpriced` : "";
  return `${label}: ${fmtUsd(b.costUsd)} · ${b.requests} req · ${fmtTokens(b.promptTokens)} in (${fmtTokens(b.cachedTokens)} cached) / ${fmtTokens(b.completionTokens)} out${unpriced}`;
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
    if (!m.apiKey || !String(m.apiKey).trim()) return false;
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
  const effectiveReasoningEffort =
    args.reasoning_effort || entry.defaultReasoningEffort || config.defaultReasoningEffort;

  const joined = messages.map((m) => String(m.content || "")).join("\n");
  const estPromptTokens = estimateTokens(joined);
  const maxPromptTokens = effectiveMaxPromptTokens(entry);

  if (entry.contextWindow && estPromptTokens > 0) {
    const headroom = entry.contextWindow - estPromptTokens - 2048;
    if (headroom > 4096 && effectiveMaxTokens > headroom) {
      effectiveMaxTokens = headroom;
    }
  }

  const body = {
    model: entry.model || modelKey,
    messages,
    max_tokens: effectiveMaxTokens,
    stream: true,
  };
  if (effectiveReasoningEffort) body.reasoning_effort = effectiveReasoningEffort;
  if (typeof args.temperature === "number") body.temperature = args.temperature;
  if (entry.streamUsage !== false) body.stream_options = { include_usage: true };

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

  if (!entry.apiKey || !String(entry.apiKey).trim()) {
    errors.push(`API key is not configured for "${modelKey}". Set "apiKey" in ${CONFIG_PATH}`);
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

  return {
    body,
    serialized,
    requestBytes,
    estPromptTokens,
    maxPromptTokens,
    effectiveMaxTokens,
    effectiveReasoningEffort: effectiveReasoningEffort || null,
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
  const modelKey = args.model || config.defaultModel || Object.keys(models)[0];
  const entry = models[modelKey];
  if (!entry) {
    throw new Error(`Unknown model "${modelKey}". Available: ${Object.keys(models).join(", ")}`);
  }
  const fileMeta = await resolveAndBuildUserContent(args.prompt, args.file_paths);
  const messages = [];
  if (args.system) {
    messages.push({ role: "system", content: args.system });
  }
  messages.push({ role: "user", content: fileMeta.userContent });
  const plan = buildRequestPlan(entry, modelKey, messages, args, config, fileMeta);
  return { config, models, modelKey, entry, messages, fileMeta, plan };
}

function formatDryRunReport(prepared) {
  const { modelKey, entry, fileMeta, plan } = prepared;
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
  };
}

// ctx: { signal, maxRetries, backoffBaseMs, jitter, slowSkipMs, includeReasoning, source, jobId, fileMeta }
async function invokeEntry(entry, modelKey, messages, args, config, ctx = {}) {
  const plan = buildRequestPlan(entry, modelKey, messages, args, config, ctx.fileMeta || null);
  if (plan.errors.length > 0) {
    throw new Error(plan.errors[0]);
  }

  const baseUrl = entry.baseUrl.replace(/\/+$/, "");
  const body = plan.body;
  let serialized = plan.serialized;
  const effectiveMaxTokens = plan.effectiveMaxTokens;

  const startedAt = Date.now();
  const fetchOpts = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${entry.apiKey}`,
    },
    body: serialized,
  };

  const result = await fetchWithRetries(`${baseUrl}/chat/completions`, fetchOpts, {
    maxRetries: ctx.maxRetries,
    backoffBaseMs: ctx.backoffBaseMs,
    jitter: ctx.jitter,
    slowSkipMs: ctx.slowSkipMs,
    signal: ctx.signal,
  });
  let finalResult = result;
  // Some gateways reject stream_options; retry once without it.
  if (
    !result.ok &&
    (result.status === 400 || result.status === 422) &&
    body.stream_options &&
    /stream_options|include_usage/i.test(String(result.rawText || ""))
  ) {
    delete body.stream_options;
    serialized = JSON.stringify(body);
    finalResult = await fetchWithRetries(`${baseUrl}/chat/completions`, { ...fetchOpts, body: serialized }, {
      maxRetries: ctx.maxRetries,
      backoffBaseMs: ctx.backoffBaseMs,
      jitter: ctx.jitter,
      slowSkipMs: ctx.slowSkipMs,
      signal: ctx.signal,
    });
  }
  return finishInvoke(finalResult, { entry, modelKey, startedAt, effectiveMaxTokens, ctx });
}

function finishInvoke(result, { entry, modelKey, startedAt, effectiveMaxTokens, ctx }) {
  if (!result.ok) {
    throw new Error(`Gateway HTTP ${result.status}: ${cleanErrorBody(result.rawText)}`);
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  let content = "";
  let reasoning = "";
  let finishReason = "?";
  let modelName = modelKey;
  let usageObj = null;

  if (result.sse) {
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
      throw new Error(`Gateway error: ${data.error.message || JSON.stringify(data.error)}`);
    }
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
    modelName = data.model || modelKey;
    usageObj = data.usage;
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
    source: ctx.source || "ask",
    jobId: ctx.jobId || null,
    model: modelKey,
    upstreamModel: modelName,
    hasUsage: Boolean(norm),
    promptTokens: norm?.promptTokens ?? 0,
    cachedTokens: norm?.cachedTokens ?? 0,
    completionTokens: norm?.completionTokens ?? 0,
    reasoningTokens: norm?.reasoningTokens ?? 0,
    costUsd,
    tier,
    finishReason,
    elapsedSec: Number(elapsedSec),
  };
  void recordUsage(usageRecord);

  const usage = `\n\n[${formatUsageLine(norm, costUsd, tier)} | model=${modelName} | finish=${finishReason} | ${elapsedSec}s]`;

  let warning = "";
  if (!content.trim() && finishReason === "length") {
    const comp = usageObj?.completion_tokens;
    if (typeof comp === "number" && comp < effectiveMaxTokens) {
      warning = `[WARNING: Hit upstream context ceiling (prompt=${usageObj?.prompt_tokens ?? "?"} + completion=${comp}). Shrink/chunk input files rather than raising max_tokens.]`;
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
  };
}

function isHopViable(entry, key, messages, args, config) {
  if (!entry) return false;
  const plan = buildRequestPlan(entry, key, messages, args, config);
  return plan.errors.length === 0;
}

function findNextViableFallback(startKey, models, visited, messages, args, config) {
  let cursor = models[startKey]?.fallbackModel;
  const localSeen = new Set(visited);
  while (cursor && models[cursor] && !localSeen.has(cursor)) {
    localSeen.add(cursor);
    if (isHopViable(models[cursor], cursor, messages, args, config)) {
      return cursor;
    }
    cursor = models[cursor].fallbackModel;
  }
  return null;
}

/**
 * Calls a model with multi-hop fallback guarded by a visited set (gateways.json may contain cycles,
 * e.g. gpt-6.2-astra-free <-> gpt-6.2-sol-free). Skips fallbacks that cannot accept the payload
 * (e.g. eide.pro 8KB limit) so large payloads keep 100% of their deadline budget.
 * opts: { deadlineMs, maxRetries, backoffBaseMs, jitter, slowSkipMs, hopShare, prepared }
 */
async function callExternalModel(args, opts = {}) {
  const prepared = opts.prepared || (await prepareCall(args));
  const { config, models, modelKey, messages, fileMeta, plan } = prepared;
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

  const visited = new Set();
  const failures = [];
  let currentKey = modelKey;
  try {
    while (currentKey && models[currentKey] && !visited.has(currentKey)) {
      visited.add(currentKey);
      const currentEntry = models[currentKey];
      const nextKey = findNextViableFallback(currentKey, models, visited, messages, args, config);
      const hasNext = Boolean(nextKey);

      // Leave budget for a viable fallback only: cap this hop to a share of the remaining shared deadline
      const remaining = Math.max(1000, deadlineMs - (Date.now() - startedAt));
      const hopMs = hasNext ? Math.floor(remaining * (opts.hopShare || 0.6)) : remaining;
      const hopSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(hopMs)]);

      try {
        const res = await invokeEntry(currentEntry, currentKey, messages, args, config, {
          signal: hopSignal,
          maxRetries: opts.maxRetries,
          backoffBaseMs: opts.backoffBaseMs,
          jitter: opts.jitter,
          slowSkipMs: opts.slowSkipMs,
          includeReasoning: args.include_reasoning === true,
          source: opts.source,
          jobId: opts.jobId,
          fileMeta,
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
          content: [{ type: "text", text: spilled.text }],
        };
      } catch (err) {
        failures.push({ key: currentKey, message: String(err?.message || err) });
        if (controller.signal.aborted) break;
        currentKey = nextKey;
      }
    }
  } finally {
    clearTimeout(deadlineTimer);
  }

  if (failures.length === 1) throw new Error(failures[0].message);
  throw new Error(failures.map((f) => `"${f.key}" failed (${f.message})`).join("; "));
}

const SYNC_OPTS = { deadlineMs: SYNC_DEADLINE_MS, maxRetries: 2, backoffBaseMs: 1000, jitter: false, slowSkipMs: 45_000 };
const ASYNC_OPTS = { deadlineMs: ASYNC_DEADLINE_MS, maxRetries: 4, backoffBaseMs: 2000, jitter: true, slowSkipMs: 0, hopShare: 0.6 };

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
  if (waitMs > 0) {
    const deadline = Date.now() + waitMs;
    while (true) {
      const running = loaded.filter((j) => j && j.status === "running");
      if (running.length === 0) break;
      if (mode === "any" && running.length < loaded.length) break;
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

function runningInstruction(jobIds, waitedSec) {
  const ids = JSON.stringify(jobIds);
  const lead =
    waitedSec > 0
      ? `CRITICAL: Still running after waiting ${Math.round(waitedSec)}s.`
      : "CRITICAL: Started in background (wait_seconds: 0).";
  return `${lead} Do NOT end your turn, do NOT write 'checking back later', and do NOT use schedule(). Your very next tool call must be get_external_task({ job_ids: ${ids}, wait_seconds: 120 }) (after starting any other parallel jobs, include all their job_ids); repeat while status is running.`;
}

// Shapes a single-job MCP result (shared by start_external_task and get_external_task).
function singleJobResponse(r, extra = {}, waitedSec = 0) {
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
          text: JSON.stringify({ ...r, ...extra, next_step: runningInstruction([r.job_id], waitedSec) }),
        },
      ],
    };
  }
  return { content: [{ type: "text", text: r.output ?? "" }] };
}

function startBackgroundJob(args, prepared) {
  const resolvedModel = prepared.modelKey;
  const jobId = crypto.randomUUID().slice(0, 8);
  const job = {
    id: jobId,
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
  };
  jobs.set(jobId, job);
  void persistJob(job);

  job.promise = callExternalModel(args, { ...ASYNC_OPTS, source: "task", jobId, prepared })
    .then((res) => {
      job.status = "done";
      job.text = res.content?.[0]?.text ?? "";
      job.usage = res._usage ?? null;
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
  try {
    const entries = await fsp.readdir(JOBS_DIR);
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (merged.has(id)) continue;
      try {
        const raw = await fsp.readFile(path.join(JOBS_DIR, name), "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && parsed.id) {
          if (parsed.status === "running") {
            parsed.status = "error";
            parsed.error = parsed.error || "Server restarted before background task completed";
          }
          merged.set(parsed.id, parsed);
        }
      } catch {
        // skip unreadable job file
      }
    }
  } catch {
    // JOBS_DIR may not exist yet
  }
  const now = Date.now();
  const list = [...merged.values()]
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
  const activeCount = list.filter((j) => j.status === "running").length;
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
        const config = loadConfig();
        sendResult(id, {
          content: [{ type: "text", text: "ok" }],
          structuredContent: withPricingMeta(config),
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
          structuredContent: withPricingMeta(config),
        });
        return;
      }

      if (name === "app_save_model") {
        const config = loadConfig();
        config.models = config.models || {};
        const lookupKey = args.previousAlias || args.alias;
        const prev = config.models[lookupKey] || {};
        const entry = {
          baseUrl: String(args.baseUrl).trim(),
          apiKey: args.clearApiKey
            ? ""
            : args.apiKey
              ? String(args.apiKey).trim()
              : prev.apiKey || "",
          model: (args.model && String(args.model).trim()) || args.alias,
          apiType: prev.apiType || "chat_completions",
        };
        if (typeof args.contextWindow === "number" && args.contextWindow > 0) {
          entry.contextWindow = args.contextWindow;
        }
        if (typeof args.defaultMaxTokens === "number" && args.defaultMaxTokens >= 256) {
          entry.defaultMaxTokens = args.defaultMaxTokens;
        }
        if (args.defaultReasoningEffort) {
          entry.defaultReasoningEffort = args.defaultReasoningEffort;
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
        if (args.fallbackModel && String(args.fallbackModel).trim()) {
          entry.fallbackModel = String(args.fallbackModel).trim();
        }
        if (prev.streamUsage === false) entry.streamUsage = false;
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
        }
        if (args.previousAlias && args.previousAlias !== args.alias) {
          delete config.models[args.previousAlias];
          if (config.defaultModel === args.previousAlias) {
            config.defaultModel = args.alias;
          }
        }
        config.models[args.alias] = entry;
        if (args.setAsDefault) {
          config.defaultModel = args.alias;
        }
        saveConfig(config);
        sendNotification("notifications/tools/list_changed", {});
        sendResult(id, {
          content: [{ type: "text", text: `Saved ${args.alias}` }],
          structuredContent: withPricingMeta(config),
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
          structuredContent: withPricingMeta(config),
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
            if (!entry.apiKey || !String(entry.apiKey).trim()) {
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
          contextWindow: v.contextWindow ?? null,
          maxRequestBytes: v.maxRequestBytes ?? null,
          maxPromptTokens: effectiveMaxPromptTokens(v),
          defaultReasoningEffort:
            v.defaultReasoningEffort ?? config.defaultReasoningEffort ?? null,
          fallbackModel: v.fallbackModel ?? null,
          hasApiKey: Boolean(v.apiKey && String(v.apiKey).trim()),
          pricing: formatPricing(resolvePricing(v).pricing) || null,
          description: v.description,
          isDefault: k === config.defaultModel,
        }));
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
        });
        return;
      }

      if (name === "ask_external_model") {
        const prepared = await prepareCall(args);
        if (args.dry_run === true) {
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify(formatDryRunReport(prepared), null, 2) }],
          });
          return;
        }
        const result = await callExternalModel(args, { ...SYNC_OPTS, source: "ask", prepared });
        sendResult(id, { content: result.content });
        return;
      }

      if (name === "start_external_task") {
        void pruneJobs();
        const { wait_seconds: rawWait, ...modelArgs } = args;
        const prepared = await prepareCall(modelArgs);
        if (modelArgs.dry_run === true) {
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify(formatDryRunReport(prepared), null, 2) }],
          });
          return;
        }
        if (prepared.plan.errors.length > 0) {
          throw new Error(prepared.plan.errors[0]);
        }
        const waitSec = parseWaitSeconds(rawWait, DEFAULT_START_WAIT_SECONDS);
        const { jobId, resolvedModel } = startBackgroundJob(modelArgs, prepared);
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
            ", wait_seconds: 120 }) again right now.";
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
        const waitSec = parseWaitSeconds(args.wait_seconds, 0);
        const mode = args.mode === "any" ? "any" : "all";
        const out = await collectJobs(ids, waitSec * 1000, mode);

        if (ids.length === 1) {
          sendResult(id, singleJobResponse(out.results[0], {}, waitSec));
          return;
        }
        if (out.still_running?.length > 0) {
          out.next_step =
            "CRITICAL: Jobs still running (" +
            out.still_running.join(", ") +
            "). Do NOT end your turn or use schedule(). Call get_external_task({ job_ids: " +
            JSON.stringify(out.still_running) +
            ", wait_seconds: 120 }) again right now.";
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
