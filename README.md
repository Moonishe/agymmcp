# External Models — Antigravity MCP Plugin

Connect any OpenAI-compatible AI gateway (SubQ, Hexide.fun, EIDE Pro, OpenRouter, LiteLLM, local vLLM/Ollama, etc.) to Antigravity as MCP tools with an interactive MCP App UI.

## Features

- **Adaptive Async Jobs (`start_external_task`)**: Streams via SSE to avoid HTTP header/MCP timeouts, blocks server-side up to `wait_seconds` (default `135s`), returns results inline if fast, or hands back a `job_id` for `get_external_task` long-polling (`wait_seconds: 0` for instant parallel fan-out).
- **Token & USD Cost Accounting**: Requests `stream_options: { include_usage: true }` (with automatic 400/422 retry fallback), tracks cached & reasoning tokens, supports long-context pricing tiers (e.g. `>272K`, `>200K`), appends a concise usage footer, and persists history to `usage.jsonl`.
- **Automatic Spill-to-File (`> 10 KB`)**: Long responses (>10 KB UTF-8 by default) are automatically saved as `.md` files in `plugin_data/external-models/outputs/` (with 7-day / 500-file auto-pruning) and returned as a concise outline + head/tail preview + file path. Multi-job responses remain valid JSON (`spilled: true`, `output_path`). Pass `inline: true` to force inline return.
- **Pre-Flight Estimation, `dry_run`, & Smart File Filtering**:
  - `file_paths` accepts individual files, `path:start-end` 1-based line ranges, directories, and globs.
  - Automatically excludes `node_modules`, `target`, `.git`, `dist`, `build`, lockfiles (`package-lock.json`, `Cargo.lock`, `yarn.lock`, `pnpm-lock.yaml`, etc.), minified/map artifacts, and binary files (extension + content sniff).
  - `dry_run: true` returns exact UTF-8 request bytes, estimated tokens, projected input USD cost & pricing tier, attached/skipped files, and gateway limit checks without calling any API.
  - Enforces per-model `maxRequestBytes` (e.g. `8 KB` on `eide.pro`) and `maxPromptTokens` (e.g. `800K` on `subq-savant-1.4`) pre-flight with routing suggestions, and skips unviable fallbacks so large payloads keep 100% of their deadline budget.
- **PreToolUse Guard Hook (`hooks/ask-guard.mjs`)**: Allows `dry_run: true`, blocks oversized `maxRequestBytes` calls before hitting the server, redirects heavy sync calls to `start_external_task`, and enforces `max_tokens` floors for reasoning models.
- **Interactive MCP App UI (`open_external_models_panel`)**:
  - **Models & Gateways** tab: add/edit/delete providers, set global defaults, configure `maxRequestBytes`, `maxPromptTokens`, `fallbackModel`, and tiered `pricing`.
  - **Monitoring** tab: **1-click Health Check All** (concurrent ping with latency & status badges), **Background Jobs** tracker (status, duration, spill paths), and **Spend & Token Usage** dashboard (Session / Today / 7d / All-time + per-model breakdown + recent history).

## Quickstart

1. **Install dependencies**:
   ```bash
   npm install
   ```
2. **Create your local config** (gitignored — never commit `dist/gateways.json`):
   ```bash
   cp dist/gateways.example.json dist/gateways.json
   ```
   Edit `dist/gateways.json` (or open the **External Models** UI panel in Antigravity) and replace placeholder keys (`YOUR_*_API_KEY`) with your gateway API keys.
3. **Build UI & run tests**:
   ```bash
   npm run build:ui
   npm test
   ```

## MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `ask_external_model` | Synchronous query (165s deadline). Best for quick prompts `< 8 KB`. Supports `file_paths`, `dry_run`, `inline`. |
| `start_external_task` | Adaptive SSE background task (`wait_seconds` default `135`, `0` for parallel fan-out). Returns result inline if completed in time. Supports `file_paths`, `dry_run`, `inline`. |
| `get_external_task` | Check or server-side long-poll (`wait_seconds: 0..150`) one (`job_id`) or many (`job_ids`) tasks (`mode: "all" \| "any"`). |
| `wait_external_tasks` | Multi-job server-side wait (`job_ids`, `timeout_ms`, `wait_for`). |
| `list_external_models` | List configured aliases, endpoints, context windows, byte/prompt limits, pricing, and key status. |
| `open_external_models_panel` | Open the interactive Models & Monitoring MCP App UI. |

## Configuration (`dist/gateways.json`)

See [`dist/gateways.example.json`](dist/gateways.example.json) for a full annotated template. Key per-model fields:

- `baseUrl`: OpenAI-compatible `/v1` base URL.
- `apiKey`: Bearer token (stays local in `dist/gateways.json`, excluded via `.gitignore`).
- `model`: Upstream model identifier.
- `contextWindow`: Total token window (used to clamp `max_tokens` and derive default `maxPromptTokens = 80%`).
- `maxPromptTokens`: Explicit safe prompt token ceiling (e.g. `800000` for `subq-savant-1.4`).
- `maxRequestBytes`: Hard HTTP request body limit in bytes (e.g. `8000` for `eide.pro`).
- `fallbackModel`: Optional alias or ordered array of aliases (e.g. `"gpt-6.2-sol-free"` or `["gpt-6.2-sol-free", "gemini-4-neon", "subq-savant-1.4"]`) to try on failure (automatically skipped if payload exceeds fallback's limits; cycle-safe).
- `pricing`: Structured object `{ input, cachedInput, output, tiers: [{ above, input, cachedInput, output }] }` or shorthand string `"2/0.10/10; >272K: 4/0.20/15"` (USD per 1M tokens, or `"free"`).
- `streamUsage`: Set `false` to opt out of `stream_options: { include_usage: true }`.

### API protocol

Choose **Responses** for models whose gateway provides `/v1/responses`. The plugin sends the conversation, reasoning effort and output budget using the native Responses schema and reads usage from the terminal event. Choose **Chat Completions** for `/v1/chat/completions`. Gateway client restrictions still apply.

### Additional keys for one gateway

In **Models & Gateways**, select a saved model and open **Shared Gateway Keys**. The keys apply to models with the same exact base URL. New sessions prefer the model's API key, then try the saved gateway keys in order after HTTP 401. An existing session prefers its last successful key. Rate limits keep the current credential. The panel only returns masked key records.

You can also configure `gatewayCredentials` in the local `dist/gateways.json`:

```json
{
  "gatewayCredentials": {
    "https://eide.pro/v1": ["YOUR_EIDE_BACKUP_API_KEY"]
  }
}
```

The cache monitor distinguishes missing metrics, explicit misses and hits. Background keepalive has a separate usage bucket and a default estimated input limit of 64,000 tokens per idle period (`EXTERNAL_MODELS_KEEPALIVE_MAX_INPUT_TOKENS`), in addition to the ping limit.

### Environment Overrides

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `EXTERNAL_MODELS_CONFIG_PATH` | `dist/gateways.json` | Custom config path |
| `EXTERNAL_MODELS_JOBS_DIR` | `~/.gemini/antigravity/plugin_data/external-models/jobs` | Job state persistence directory |
| `EXTERNAL_MODELS_OUTPUTS_DIR` | `~/.gemini/antigravity/plugin_data/external-models/outputs` | Spilled `.md` outputs directory |
| `EXTERNAL_MODELS_USAGE_FILE` | `~/.gemini/antigravity/plugin_data/external-models/usage.jsonl` | Usage telemetry JSONL file |
| `EXTERNAL_MODELS_SPILL_BYTES` | `10240` | Auto spill-to-file threshold in UTF-8 bytes (`0` disables) |

## Requirements

- Node.js `>= 22` (tested on Node `24.x`; uses built-in `fetch`, `AbortSignal.any`, `path.matchesGlob`, and `node:test`).

## Security Note

`dist/gateways.json` is listed in `.gitignore`. Always use `dist/gateways.example.json` (placeholder keys only) when publishing or sharing this repository.
