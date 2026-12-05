---
name: mmcp
description: Summon external AI models via the external-models MCP server (subq-savant-1.4, gpt-6.2-sol, gpt-6.2-sol-free, gpt-6.2-astra, gpt-6.2-astra-free, gemini-4-neon, qwen4-max, glm-5.4, glm-5.4-niceai, deepseek-v4.1-flash-1017) with persistent server-side prefix-cached sessions (`session_id`). Use when the user invokes `/mmcp` or asks to consult, audit, debate, or offload heavy code/log analysis to external models.
---

# `/mmcp` — External Models MCP (`external-models`)

Summon external models cleanly while preserving **server-side prefix-cache** (`session_id`, `<5m` provider cache TTL) and minimizing tokens in the main Antigravity chat.

## Quick Routing
- **Small prompt (`< 8 KB`)**: `ask_external_model` with `gpt-6.2-sol-free` or `gpt-6.2-astra-free` (fast & free, strict `8 KB` limit).
- **Medium/large code review or multi-turn audit**: `start_external_task` with `qwen4-max`, `glm-5.4`, `glm-5.4-niceai`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gemini-4-neon`, `deepseek-v4.1-flash-1017`, or `subq-savant-1.4` (`reasoning_effort`: `low` | `medium` | `high` | `xhigh` | `max`; `wait_seconds: 135`, or `wait_seconds: 0` for parallel fan-out + `get_external_task`).
- **Always pass `session_id` for multi-turn work**:
  - Reuse a stable `session_id` per topic/task (e.g. `auth-audit`, `perf-pass`) and follow up within `<5m` to hit server-side prefix-cache.
  - Keep `system` fixed on Turn 1; `session.model` pins the alias (never the upstream model string).
  - Pass compact `path:start-end` slices (found via `agy-fast` `quick_outline` / `batch_search` or `agy-turbo` `astOutline`). Unchanged files deduplicate automatically; modified files auto-refresh.
  - Manage sessions with `manage_external_session` (`list`, `get_history`, `send`, `compact`, `prune`, `clear`, `delete`). `compact` preserves the Turn 1 file-bearing anchor byte-identically and folds middle turns/prior summaries; `send` is guarded by `ask-guard.mjs`.
