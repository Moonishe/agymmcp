---
name: mmcp
description: Summon external AI models via the external-models MCP server (claude-opus-5-5, subq-savant-1.4, gpt-6.2-sol, gpt-6.2-sol-free, gpt-6.2-astra, gpt-6.2-astra-free, gemini-4-neon, qwen4-max, glm-5.4, glm-5.4-niceai, deepseek-v4.1-flash-1017) with persistent server-side prefix-cached sessions (`session_id`). Use when the user invokes `/mmcp` or asks to consult, audit, debate, or offload heavy code/log analysis to external models.
---

# `/mmcp` — External Models MCP (`external-models`)

Summon external models cleanly while preserving **server-side prefix-cache** (`session_id`, `<5m` provider cache TTL) and minimizing tokens in the main Antigravity chat.

## Quick Routing
- **Small prompt (`< 8 KB`)**: `ask_external_model` with `gpt-6.2-sol-free` or `gpt-6.2-astra-free` (fast & free, strict `8 KB` limit).
- **Medium/large code review or multi-turn audit**: `start_external_task` with cache-verified models first (`qwen4-max`, `glm-5.4-niceai`, `glm-5.4`, `deepseek-v4.1-flash-1017`) or `claude-opus-5-5`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gemini-4-neon` (`reasoning_effort`: `low` | `medium` | `high` | `xhigh` | `max`; `wait_seconds: 135`, or `wait_seconds: 0` for parallel fan-out + `get_external_task`). Reserve `subq-savant-1.4` (**0% prefix cache**) for massive one-shot mega-dumps only.
- **Always pass 1 persistent `session_id` per reviewer lane**:
  - Reuse one stable `session_id` per reviewer lane across all stages of a multi-stage pipeline (never `stage1-*` / `stage2-*` one-shot IDs) and follow up within `<5m` to hit 90%+ server-side prefix-cache.
  - For parallel fan-outs over the same codebase, pass identical sorted `file_paths` so sibling shards share the canonical file-first Turn-1 prefix.
  - Keep `system` fixed on Turn 1; `session.model` pins the alias (never the upstream model string).
  - Pass compact `path:start-end` slices (found via `agy-fast` `quick_outline` / `batch_search` or `agy-turbo` `astOutline`). Unchanged files deduplicate automatically; modified files auto-refresh.
  - Manage sessions with `manage_external_session` (`list`, `get_history`, `send`, `compact`, `prune`, `clear`, `delete`). `compact` preserves the Turn 1 file-bearing anchor byte-identically and folds middle turns/prior summaries; `send` is guarded by `ask-guard.mjs`.
