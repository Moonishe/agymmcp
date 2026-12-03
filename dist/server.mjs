import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, "gateways.json");
const PANEL_HTML_PATH = path.join(__dirname, "panel.html");
const JOBS_DIR =
  (process.env.EXTERNAL_MODELS_JOBS_DIR || "").trim() ||
  path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "external-models", "jobs");
const APP_URI = "ui://external-models/panel.html";
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_STORED_JOBS = 200;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const SYNC_DEADLINE_MS = 165_000;
const ASYNC_DEADLINE_MS = 15 * 60 * 1000;
const jobs = new Map();

function loadConfig() {
  const raw = fs.readFileSync(CONFIG_PATH, "utf8");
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
      error: job.error ?? null,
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
  while (jobs.size > MAX_STORED_JOBS) {
    const oldest = jobs.keys().next().value;
    if (!oldest) break;
    jobs.delete(oldest);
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
        "Optional list of absolute local file paths (or 'path:start-end' 1-based line ranges) whose contents will be attached to the prompt.",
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
      description: `Query an external gateway model synchronously (default: ${defaultModel}, internal 165s timeout). Note: Antigravity MCP calls time out at 3m; for large multi-file reviews or heavy reasoning, prefer start_external_task + wait_external_tasks.`,
      inputSchema: {
        type: "object",
        properties: askProps,
        required: ["prompt"],
        additionalProperties: false,
      },
    },
    {
      name: "start_external_task",
      description: `Start an external model query in the background using SSE streaming and return a job_id immediately (avoids 180s MCP and 300s headers timeouts). Wait with wait_external_tasks or get_external_task.`,
      inputSchema: {
        type: "object",
        properties: askProps,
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
          fallbackModel: { type: ["string", "null"] },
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
  ];
}

function parseFileSpec(spec) {
  const match = /^(.+):(\d+)-(\d+)$/.exec(spec);
  if (!match) return { filePath: spec, start: null, end: null };
  const start = Math.max(1, Number(match[2]));
  const end = Math.max(start, Number(match[3]));
  return { filePath: match[1], start, end };
}

async function buildUserContent(prompt, filePaths) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return prompt;
  }
  const parts = [`[Task Overview]\n${prompt.slice(0, 600)}`];
  for (const rawSpec of filePaths) {
    const { filePath, start, end } = parseFileSpec(String(rawSpec));
    const content = await fsp.readFile(filePath, "utf8");
    if (start !== null && end !== null) {
      const lines = content.split(/\r?\n/);
      const slice = lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line}`)
        .join("\n");
      parts.push(
        `=== FILE: ${filePath} (lines ${start}-${Math.min(end, lines.length)} of ${lines.length}) ===\n${slice}\n=== END FILE ===`
      );
    } else {
      parts.push(`=== FILE: ${filePath} ===\n${content}\n=== END FILE ===`);
    }
  }
  parts.push(`[Task Instructions]\n${prompt}`);
  return parts.join("\n\n");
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

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const chunk = JSON.parse(payload);
        if (chunk.error) {
          throw new Error(chunk.error.message || JSON.stringify(chunk.error));
        }
        if (chunk.model) model = chunk.model;
        if (chunk.usage) usage = chunk.usage;
        const c = chunk.choices?.[0];
        if (c) {
          const delta = c.delta || {};
          if (typeof delta.content === "string") content += delta.content;
          const r = delta.reasoning ?? delta.reasoning_content;
          if (typeof r === "string") reasoning += r;
          if (c.finish_reason) finishReason = c.finish_reason;
        }
      } catch (e) {
        if (e instanceof SyntaxError) continue;
        throw e;
      }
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

// ctx: { signal, maxRetries, backoffBaseMs, jitter, slowSkipMs, includeReasoning }
async function invokeEntry(entry, modelKey, messages, args, config, ctx = {}) {
  if (!entry.apiKey || !String(entry.apiKey).trim()) {
    throw new Error(
      `API key is not configured for "${modelKey}". Set "apiKey" in ${CONFIG_PATH}`
    );
  }

  const baseUrl = entry.baseUrl.replace(/\/+$/, "");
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

  // Clamp max_tokens so prompt + max_tokens fits inside known contextWindow when needed
  const totalPayloadChars = messages.reduce((acc, m) => acc + String(m.content || "").length, 0);
  const estPromptTokens = Math.ceil(totalPayloadChars / 3.5);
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

  const serialized = JSON.stringify(body);
  const bodyBytes = Buffer.byteLength(serialized, "utf8");
  if (entry.maxRequestBytes && bodyBytes > entry.maxRequestBytes) {
    throw new Error(
      `Payload (${bodyBytes} B) exceeds "${modelKey}" gateway limit (${entry.maxRequestBytes} B). Use a hexide.fun model (gpt-6.2-sol / gpt-6.2-astra) or trim/slice file_paths.`
    );
  }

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

  const usage = usageObj
    ? `\n\n[model=${modelName} | prompt=${usageObj.prompt_tokens ?? "?"} | completion=${usageObj.completion_tokens ?? "?"} | finish=${finishReason} | ${elapsedSec}s]`
    : `\n\n[model=${modelName} | finish=${finishReason} | ${elapsedSec}s]`;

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
  };
}

/**
 * Calls a model with multi-hop fallback guarded by a visited set (gateways.json may contain cycles,
 * e.g. gpt-6.2-astra-free <-> gpt-6.2-sol-free). All hops share one AbortController deadline.
 * opts: { deadlineMs, maxRetries, backoffBaseMs, jitter, slowSkipMs, hopShare }
 */
async function callExternalModel(args, opts = {}) {
  const config = loadConfig();
  const models = config.models || {};
  const modelKey = args.model || config.defaultModel || Object.keys(models)[0];
  const entry = models[modelKey];

  if (!entry) {
    throw new Error(
      `Unknown model "${modelKey}". Available: ${Object.keys(models).join(", ")}`
    );
  }

  const userContent = await buildUserContent(args.prompt, args.file_paths);
  const messages = [];
  if (args.system) {
    messages.push({ role: "system", content: args.system });
  }
  messages.push({ role: "user", content: userContent });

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
      const nextKey = currentEntry.fallbackModel;
      const hasNext = Boolean(nextKey && models[nextKey] && !visited.has(nextKey));

      // Leave budget for the fallback: cap this hop to a share of the remaining shared deadline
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
        });
        if (failures.length === 0) return res;
        const origText = res.content?.[0]?.text ?? "";
        const trail = failures.map((f) => `${f.key}: ${f.message.slice(0, 140)}`).join("; ");
        return {
          content: [
            {
              type: "text",
              text: `[Fallback: ${trail}; used ${currentKey}]\n\n${origText}`,
            },
          ],
        };
      } catch (err) {
        failures.push({ key: currentKey, message: String(err?.message || err) });
        if (controller.signal.aborted) break;
        currentKey = hasNext ? nextKey : null;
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

function startBackgroundJob(args) {
  const config = loadConfig();
  const resolvedModel = args.model || config.defaultModel || "subq-savant-1.4";
  const jobId = crypto.randomUUID().slice(0, 8);
  const job = {
    id: jobId,
    status: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    model: resolvedModel,
    text: null,
    error: null,
    promise: null,
  };
  jobs.set(jobId, job);
  void persistJob(job);

  job.promise = callExternalModel(args, ASYNC_OPTS)
    .then((res) => {
      job.status = "done";
      job.text = res.content?.[0]?.text ?? "";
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
        serverInfo: { name: "external-models", version: "1.4.0" },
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
          structuredContent: config,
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
          structuredContent: config,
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
          entry.maxRequestBytes = args.maxRequestBytes;
        }
        if (args.fallbackModel && String(args.fallbackModel).trim()) {
          entry.fallbackModel = String(args.fallbackModel).trim();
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
          structuredContent: config,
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
          structuredContent: config,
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
          { signal: AbortSignal.timeout(30_000), maxRetries: 1 }
        );
        sendResult(id, res);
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
          defaultReasoningEffort:
            v.defaultReasoningEffort ?? config.defaultReasoningEffort ?? null,
          fallbackModel: v.fallbackModel ?? null,
          hasApiKey: Boolean(v.apiKey && String(v.apiKey).trim()),
          description: v.description,
          isDefault: k === config.defaultModel,
        }));
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
        });
        return;
      }

      if (name === "ask_external_model") {
        const result = await callExternalModel(args, SYNC_OPTS);
        sendResult(id, result);
        return;
      }

      if (name === "start_external_task") {
        void pruneJobs();
        const { jobId, resolvedModel } = startBackgroundJob(args);
        sendResult(id, {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                job_id: jobId,
                status: "running",
                model: resolvedModel,
                hint: "CRITICAL: Do NOT end your turn, do NOT write 'checking in 60s', and do NOT use schedule(). Immediately call get_external_task({ job_ids: [...], wait_seconds: 120 }) in your next tool call.",
              }),
            },
          ],
        });
        return;
      }

      if (name === "wait_external_tasks") {
        const ids = Array.isArray(args.job_ids) ? args.job_ids.map(String) : [];
        const timeoutMs = Math.min(150_000, Math.max(1000, Number(args.timeout_ms) || 140_000));
        const waitFor = args.wait_for === "any" ? "any" : "all";
        const out = await collectJobs(ids, timeoutMs, waitFor);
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
        const rawWait = Number(args.wait_seconds);
        const waitMs = Number.isFinite(rawWait) ? Math.min(150, Math.max(0, rawWait)) * 1000 : 0;
        const mode = args.mode === "any" ? "any" : "all";
        const out = await collectJobs(ids, waitMs, mode);

        if (ids.length === 1) {
          const r = out.results[0];
          if (r.status === "unknown") {
            sendResult(id, {
              isError: true,
              content: [{ type: "text", text: `Unknown job_id: ${r.job_id}` }],
            });
          } else if (r.status === "error") {
            sendResult(id, {
              isError: true,
              content: [{ type: "text", text: `Task ${r.job_id} failed: ${r.error}` }],
            });
          } else if (r.status === "running") {
            sendResult(id, {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ...r,
                    next_step:
                      "CRITICAL: Still running. Do NOT end your turn or use schedule(). Call get_external_task({ job_ids: ['" +
                      r.job_id +
                      "'], wait_seconds: 120 }) again right now.",
                  }),
                },
              ],
            });
          } else {
            sendResult(id, { content: [{ type: "text", text: r.output ?? "" }] });
          }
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
