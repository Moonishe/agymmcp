---
name: mmcp
description: Summon external AI models via the external-models MCP server (claude-opus-5-5, subq-savant-1.4, gpt-6.2-sol, gpt-6.2-sol-free, gpt-6.2-astra, gpt-6.2-astra-free, gemini-4-neon, qwen4-max, glm-5.4, deepseek-v4.1-flash-1017) with persistent server-side prefix-cached sessions (`session_id`). Use when the user invokes `/mmcp` or asks to consult, audit, debate, or offload heavy code/log analysis to external models.
---

# `/mmcp` — External Models MCP (`external-models`)

Summon external models cleanly while preserving the conversation prefix with a stable `session_id` and minimizing tokens in the main Antigravity chat.

## Quick Routing
- **Small prompt (`< 8 KB`)**: `ask_external_model` with `gpt-6.2-sol-free` or `gpt-6.2-astra-free` (fast & free, strict `8 KB` limit).
- **Medium/large code review or multi-turn audit**: `start_external_task` with models that have reported cache hits (`qwen4-max`, `glm-5.4`, `deepseek-v4.1-flash-1017`) or `claude-opus-5-5`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gemini-4-neon` (`reasoning_effort`: `low` | `medium` | `high` | `xhigh` | `max`; `wait_seconds: 135`, or `wait_seconds: 0` for parallel fan-out + `get_external_task`). Reserve `subq-savant-1.4` for one-shot large tasks unless current telemetry shows useful cache hits.
- **Always pass 1 persistent `session_id` per reviewer lane = `<repo>-<model>`** (or `<scope>-<model>`, e.g. `backend-astra`, `oxigram-fable`):
  - ❌ `backend-audit-astra` → `backend-rereview-astra` → `monolith-store-astra` (per-stage IDs cold-start the prefix cache at 0 history every stage). ✅ Reuse `backend-astra` for all stages, re-reviews, and follow-up sub-topics on the same repo.
  - Copy `session=<id>` from the previous response's usage footer (or run `manage_external_session({ action: "list" })`). If a response contains `[cold-session: sibling lane "X" exists ...]`, send the next stage to `X`.
  - Use a new `session_id` only for a different model, a concurrent parallel job, a different repo, or `reset_session`. For long histories, use `manage_external_session({ action: "compact" })` instead of creating a new ID.
  - For parallel fan-outs over the same codebase, pass identical sorted `file_paths` so sibling shards share the canonical file-first Turn-1 prefix.
  - Keep `system` fixed on Turn 1. Omit `model` on a continuation to use the last successful alias. Pass an explicit alias to change routes.
  - Pass compact `path:start-end` slices (found via `agy-fast` `quick_outline` / `batch_search` or `agy-turbo` `astOutline`). Unchanged files deduplicate automatically; modified files auto-refresh.
  - Manage sessions with `manage_external_session` (`list`, `get_history`, `send`, `compact`, `prune`, `clear`, `delete`). `compact` preserves the Turn 1 file-bearing anchor byte-identically and folds middle turns/prior summaries; `send` is guarded by `ask-guard.mjs`.

Use `dry_run: true` to review the resolved session, attachment list, and whether a routing key would be sent. Common credential files are blocked, and recursive discovery respects Git ignore rules when Git is available.
