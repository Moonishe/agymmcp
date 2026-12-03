# External Models Routing & Guardrails

| Task | Preferred Tool & Model | Why |
| :--- | :--- | :--- |
| Small prompt (`< 8 KB` total) | `ask_external_model` (`gpt-6.2-sol-free` or `gpt-6.2-astra-free`, `low`/`medium`/`high`) | Fast & free via `eide.pro` (strict `8,000 B` HTTP body limit). |
| Medium/large code review (`>= 8 KB` or `xhigh`) | `start_external_task` + `get_external_task({ job_ids, wait_seconds: 120 })` (`gpt-6.2-sol` or `gpt-6.2-astra` on `hexide.fun`) | Supports 1M context and large payloads without `eide.pro`'s `8 KB` limit or 180s sync timeouts. |
| Massive multi-file / log audit (`<= 800K` tokens) | `start_external_task` + `get_external_task({ job_ids, wait_seconds: 120 })` (`subq-savant-1.4`) | Total window is `1,048,576` tokens (`prompt + completion`); keep prompt `<= 800K` so output isn't cut off. |
| Waiting for background jobs | `get_external_task({ job_ids: [...], wait_seconds: 120, mode: "all" })` | Long-polls server-side in 1 call (never use `schedule` polling loops). |
| Targeted file inspection | Pass `"C:\\path\\to\\file.rs:100-350"` in `file_paths` | Cuts payload size and prevents `eide.pro` `8 KB` / gateway errors. |

## Rules
- **NEVER use `schedule` AND NEVER end your turn while `start_external_task` jobs are running**: Never output a message like *"I'll check back in 60s"* and stop — ending your turn puts the chat to sleep permanently. Always call `get_external_task({ job_ids: [...], wait_seconds: 120 })` (or `mode: "any"`) immediately in your next tool call, and repeat it if any job is still `running`.
- **Never send `>= 8 KB` payloads to `*-free` (`eide.pro`)**: it has a hard `8,192 B` Nginx body limit; use `gpt-6.2-sol` / `gpt-6.2-astra` (`hexide.fun`) instead.
- **Token budget**: Leave `max_tokens` omitted (`128000` default) or `>= 16384` (`>= 32768` for `xhigh`).
