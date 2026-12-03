# agymmcp (External Models for Antigravity)

An Antigravity plugin that connects external OpenAI-compatible API gateways as MCP tools, allowing **Gemini 4 Neon** (or any Antigravity model) to orchestrate external models with an interactive **MCP App** configuration panel.

## Features
- **Interactive UI Panel (`open_external_models_panel`)**: Add, edit, rename, delete, and live-test providers/models, configure `contextWindow`, `max_tokens`, `reasoning_effort` (`low` / `medium` / `high` / `xhigh`), and `fallbackModel` right inside Antigravity (`aux_pane` `+` menu or left sidebar).
- **SSE Streaming (`stream: true`)**: Avoids Node.js 300s `headersTimeout` and upstream Nginx idle timeouts.
- **Background Tasks + Server-Side Long Polling**: `start_external_task` + `get_external_task({ job_ids, wait_seconds: 120 })` avoids Antigravity's 180s MCP tool timeout.
- **Line-Range File Slicing**: Pass `"C:\\path\\to\\file.rs:100-350"` in `file_paths`.
- **PreToolUse Guard (`hooks/ask-guard.mjs`)**: Enforces safe `max_tokens` for reasoning models and prevents slow sync `xhigh` timeouts.

## Installation
1. Clone into your Antigravity plugins directory:
   ```bash
   git clone https://github.com/Moonishe/agymmcp ~/.gemini/config/plugins/external-models
   cd ~/.gemini/config/plugins/external-models
   ```
2. Copy the example config and add your API keys (or configure them in the UI panel after restarting Antigravity):
   ```bash
   cp dist/gateways.example.json dist/gateways.json
   ```
3. *(Optional, to rebuild `dist/panel.html`)*:
   ```bash
   npm install
   npm run build
   ```
4. Restart Antigravity to load the plugin and MCP server.
