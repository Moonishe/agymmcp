# External Models Routing & Guardrails

| Task | Preferred Tool & Model | Why |
| :--- | :--- | :--- |
| Small prompt (`< 8 KB` total) | `ask_external_model` (`gpt-6.2-sol-free` or `gpt-6.2-astra-free`, `low`/`medium`/`high`) | Fast & free via `eide.pro` (strict `8,000 B` HTTP body limit). |
| Medium/large code review (`>= 8 KB` or `xhigh`) | `start_external_task` (`gpt-6.2-sol` or `gpt-6.2-astra` on `hexide.fun`; default `wait_seconds: 95`) | Supports 1M context and large payloads without `eide.pro`'s `8 KB` limit or 180s sync timeouts. Returns the completed result inline if it finishes within `wait_seconds`. |
| Massive multi-file / log audit (`<= 800K` tokens) | `start_external_task` (`subq-savant-1.4`; default `wait_seconds: 95`) | Total window is `1,048,576` tokens (`prompt + completion`); pre-flight enforces `<= 800K` prompt tokens so output isn't cut off. |
| Pre-flight size & cost check | `ask_external_model` or `start_external_task` with `dry_run: true` | Resolves files/dirs/globs, skips `node_modules`/`target`/lockfiles/binaries, and reports exact bytes, estimated tokens, pricing tier, and limit checks without calling the API. |
| Parallel fan-out (2+ jobs at once) | `start_external_task({ ..., wait_seconds: 0 })` per job, then `get_external_task({ job_ids: [...], wait_seconds: 120, mode: "all" })` | Fire-and-forget each job instantly with `wait_seconds: 0`, then long-poll all `job_ids` in a single call. |
| Waiting for still-running background jobs | `get_external_task({ job_ids: [...], wait_seconds: 120, mode: "all" })` | Long-polls server-side in 1 call (never use `schedule` polling loops). |
| Targeted file inspection | Pass `"C:\\path\\to\\file.rs:100-350"`, a directory, or a glob in `file_paths` | Directories and globs automatically filter out `node_modules`, `target`, `.git`, `dist`, lockfiles (`package-lock.json`, `Cargo.lock`, etc.), and binary files. |

## Rules
- **Adaptive wait in `start_external_task`**: `start_external_task` waits up to `wait_seconds` (default `95`, range `0..150`) and returns the full output inline whenever the job finishes in time. Use `wait_seconds: 0` only when launching multiple parallel jobs before long-polling them together.
- **NEVER use `schedule` AND NEVER end your turn while `start_external_task` jobs are running**: If `start_external_task` returns `status: "running"` (either after `wait_seconds` elapsed or with `wait_seconds: 0`), never output *"I'll check back in 60s"* and stop — ending your turn puts the chat to sleep permanently. Always call `get_external_task({ job_ids: [...], wait_seconds: 120 })` (or `mode: "any"`) immediately in your next tool call, and repeat it if any job is still `running`.
- **Auto spill-to-file (`> 10 KB`)**: Responses larger than `10 KB` are automatically saved to a `.md` file in `plugin_data/external-models/outputs/` and returned as a compact preview + headings outline + usage footer + file path (use `read_file` to inspect specific sections, or pass `inline: true` if full inline text is required).
- **Never send `>= 8 KB` payloads to `*-free` (`eide.pro`)**: enforced by both `hooks/ask-guard.mjs` and server pre-flight; route to `gpt-6.2-sol` / `gpt-6.2-astra` (`hexide.fun`) instead.
- **Token budget**: Leave `max_tokens` omitted (`128000` default) or `>= 16384` (`>= 32768` for `xhigh`).
