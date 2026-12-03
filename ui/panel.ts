import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

type Effort = "low" | "medium" | "high" | "xhigh";

interface ModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  apiType?: string;
  contextWindow?: number | null;
  defaultMaxTokens?: number | null;
  defaultReasoningEffort?: Effort | "";
  fallbackModel?: string;
  description?: string;
}

interface GatewaysConfig {
  defaultModel: string;
  defaultMaxTokens: number;
  defaultReasoningEffort: Effort;
  models: Record<string, ModelConfig>;
}

const app = new App({ name: "External Models", version: "1.3.0" }, {});

let state: GatewaysConfig = {
  defaultModel: "subq-savant-1.4",
  defaultMaxTokens: 128000,
  defaultReasoningEffort: "high",
  models: {},
};
let selectedAlias: string | null = null;
let testStatus: Record<string, { ok?: boolean; text: string; busy?: boolean }> = {};
let banner: { type: "ok" | "err"; text: string } | null = null;

function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtCtx(n?: number | null): string {
  if (!n || n <= 0) return "auto";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

async function refreshConfig() {
  const res = await app.callServerTool({
    name: "app_get_config",
    arguments: {},
  });
  const sc = res.structuredContent as GatewaysConfig | undefined;
  if (sc && sc.models) {
    state = sc;
    if (selectedAlias && !state.models[selectedAlias]) {
      selectedAlias = null;
    }
    if (!selectedAlias) {
      selectedAlias = state.defaultModel || Object.keys(state.models)[0] || null;
    }
    render();
  }
}

function showBanner(type: "ok" | "err", text: string) {
  banner = { type, text };
  render();
  setTimeout(() => {
    if (banner?.text === text) {
      banner = null;
      render();
    }
  }, 4000);
}

async function saveDefaults() {
  const defModel = (document.getElementById("g-default-model") as HTMLSelectElement).value;
  const defMax = Number((document.getElementById("g-default-max") as HTMLInputElement).value) || 128000;
  const defEffort = (document.getElementById("g-default-effort") as HTMLSelectElement).value as Effort;
  const res = await app.callServerTool({
    name: "app_set_defaults",
    arguments: {
      defaultModel: defModel,
      defaultMaxTokens: defMax,
      defaultReasoningEffort: defEffort,
    },
  });
  if (res.isError) {
    showBanner("err", res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to save defaults");
    return;
  }
  await refreshConfig();
  showBanner("ok", "Global defaults saved");
}

async function saveModelForm(e: Event) {
  e.preventDefault();
  const alias = (document.getElementById("f-alias") as HTMLInputElement).value.trim();
  const model = (document.getElementById("f-model") as HTMLInputElement).value.trim() || alias;
  const baseUrl = (document.getElementById("f-baseurl") as HTMLInputElement).value.trim();
  const apiKey = (document.getElementById("f-apikey") as HTMLInputElement).value.trim();
  const ctxRaw = (document.getElementById("f-ctx") as HTMLInputElement).value.trim();
  const maxRaw = (document.getElementById("f-max") as HTMLInputElement).value.trim();
  const effort = (document.getElementById("f-effort") as HTMLSelectElement).value;
  const fallback = (document.getElementById("f-fallback") as HTMLInputElement).value.trim();
  const desc = (document.getElementById("f-desc") as HTMLInputElement).value.trim();
  const isDefault = (document.getElementById("f-default") as HTMLInputElement).checked;

  if (!alias || !baseUrl) {
    showBanner("err", "Alias and Base URL are required");
    return;
  }

  const res = await app.callServerTool({
    name: "app_save_model",
    arguments: {
      alias,
      previousAlias: selectedAlias,
      model,
      baseUrl,
      apiKey,
      clearApiKey: apiKey === "",
      contextWindow: ctxRaw ? Number(ctxRaw) : null,
      defaultMaxTokens: maxRaw ? Number(maxRaw) : null,
      defaultReasoningEffort: effort || null,
      fallbackModel: fallback || null,
      description: desc || "",
      setAsDefault: isDefault,
    },
  });

  if (res.isError) {
    showBanner("err", res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to save model");
    return;
  }
  selectedAlias = alias;
  await refreshConfig();
  showBanner("ok", `Saved "${alias}"`);
}

async function deleteModel(alias: string) {
  const res = await app.callServerTool({
    name: "app_delete_model",
    arguments: { alias },
  });
  if (res.isError) {
    showBanner("err", res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to delete");
    return;
  }
  if (selectedAlias === alias) selectedAlias = null;
  await refreshConfig();
  showBanner("ok", `Deleted "${alias}"`);
}

async function testModel(alias: string) {
  testStatus[alias] = { busy: true, text: "Testing..." };
  render();
  try {
    const res = await app.callServerTool({
      name: "app_test_model",
      arguments: { alias },
    });
    const text = res.content?.[0]?.type === "text" ? res.content[0].text : "Done";
    testStatus[alias] = { ok: !res.isError, text, busy: false };
  } catch (err) {
    testStatus[alias] = { ok: false, text: String(err), busy: false };
  }
  render();
}

function render() {
  const root = document.getElementById("app")!;
  const aliases = Object.keys(state.models);
  const current = selectedAlias && state.models[selectedAlias]
    ? { alias: selectedAlias, ...state.models[selectedAlias] }
    : {
        alias: "",
        baseUrl: "https://",
        apiKey: "",
        model: "",
        contextWindow: 1000000,
        defaultMaxTokens: state.defaultMaxTokens,
        defaultReasoningEffort: "",
        fallbackModel: "",
        description: "",
      };

  root.innerHTML = `
    <div class="wrap">
      <header class="top">
        <div>
          <h1>External Models &amp; Gateways</h1>
          <p class="sub">Manage OpenAI-compatible providers, context windows, max tokens &amp; reasoning effort</p>
        </div>
        <button id="btn-new" class="btn primary">+ Add Provider / Model</button>
      </header>

      ${banner ? `<div class="banner ${banner.type}">${esc(banner.text)}</div>` : ""}

      <section class="card defaults">
        <div class="card-title">Global Defaults</div>
        <div class="grid-3">
          <label>
            <span>Default Model</span>
            <select id="g-default-model">
              ${aliases.map((a) => `<option value="${esc(a)}" ${a === state.defaultModel ? "selected" : ""}>${esc(a)}</option>`).join("")}
            </select>
          </label>
          <label>
            <span>Default Max Tokens</span>
            <input id="g-default-max" type="number" min="256" step="1024" value="${esc(state.defaultMaxTokens)}" />
          </label>
          <label>
            <span>Default Reasoning</span>
            <select id="g-default-effort">
              ${(["low", "medium", "high", "xhigh"] as const).map((e) => `<option value="${e}" ${e === state.defaultReasoningEffort ? "selected" : ""}>${e}</option>`).join("")}
            </select>
          </label>
        </div>
        <div class="row-end">
          <button id="btn-save-defaults" class="btn">Save Defaults</button>
        </div>
      </section>

      <div class="split">
        <section class="card list-card">
          <div class="card-title">Configured Models (${aliases.length})</div>
          <div class="list">
            ${aliases.map((a) => {
              const m = state.models[a];
              const active = a === selectedAlias;
              const isDef = a === state.defaultModel;
              const effort = m.defaultReasoningEffort || state.defaultReasoningEffort;
              const st = testStatus[a];
              return `
                <div class="item ${active ? "active" : ""}" data-select="${esc(a)}">
                  <div class="item-head">
                    <strong>${esc(a)}</strong>
                    <div class="badges">
                      ${isDef ? `<span class="badge accent">default</span>` : ""}
                      <span class="badge">${esc(fmtCtx(m.contextWindow))}</span>
                      <span class="badge">${esc(effort)}</span>
                    </div>
                  </div>
                  <div class="item-url">${esc(m.baseUrl)}</div>
                  <div class="item-actions">
                    <button class="btn sm" data-test="${esc(a)}" ${st?.busy ? "disabled" : ""}>${st?.busy ? "Testing..." : "Test"}</button>
                    <button class="btn sm danger" data-del="${esc(a)}">Delete</button>
                  </div>
                  ${st ? `<div class="test-res ${st.ok ? "ok" : st.ok === false ? "err" : ""}">${esc(st.text)}</div>` : ""}
                </div>
              `;
            }).join("")}
          </div>
        </section>

        <section class="card form-card">
          <div class="card-title">${selectedAlias ? `Edit: ${esc(selectedAlias)}` : "New Provider / Model"}</div>
          <form id="model-form">
            <div class="grid-2">
              <label>
                <span>Alias (tool model name)</span>
                <input id="f-alias" type="text" placeholder="e.g. gpt-6.2-sol" value="${esc(current.alias)}" required />
              </label>
              <label>
                <span>Model ID (sent to API)</span>
                <input id="f-model" type="text" placeholder="e.g. gpt-6.2-sol" value="${esc(current.model)}" />
              </label>
            </div>
            <label>
              <span>Base URL (OpenAI /v1)</span>
              <input id="f-baseurl" type="url" placeholder="https://gateway.hexide.fun/v1" value="${esc(current.baseUrl)}" required />
            </label>
            <label>
              <span>API Key</span>
              <div class="key-row">
                <input id="f-apikey" type="password" placeholder="sk-..." value="${esc(current.apiKey)}" />
                <button type="button" id="btn-toggle-key" class="btn sm">Show</button>
              </div>
            </label>
            <div class="grid-3">
              <label>
                <span>Context Window</span>
                <input id="f-ctx" type="number" min="1024" step="1024" placeholder="1000000" value="${esc(current.contextWindow ?? "")}" />
              </label>
              <label>
                <span>Max Output Tokens</span>
                <input id="f-max" type="number" min="256" step="1024" placeholder="${esc(state.defaultMaxTokens)}" value="${esc(current.defaultMaxTokens ?? "")}" />
              </label>
              <label>
                <span>Reasoning Effort</span>
                <select id="f-effort">
                  <option value="" ${!current.defaultReasoningEffort ? "selected" : ""}>inherit (${esc(state.defaultReasoningEffort)})</option>
                  ${(["low", "medium", "high", "xhigh"] as const).map((e) => `<option value="${e}" ${current.defaultReasoningEffort === e ? "selected" : ""}>${e}</option>`).join("")}
                </select>
              </label>
            </div>
            <div class="grid-2">
              <label>
                <span>Fallback Model (optional)</span>
                <input id="f-fallback" type="text" placeholder="e.g. gpt-6.2-sol-free" value="${esc(current.fallbackModel ?? "")}" />
              </label>
              <label>
                <span>Description / Pricing notes</span>
                <input id="f-desc" type="text" placeholder="1M context, $2/$10..." value="${esc(current.description ?? "")}" />
              </label>
            </div>
            <label class="check">
              <input id="f-default" type="checkbox" ${selectedAlias === state.defaultModel ? "checked" : ""} />
              <span>Set as default model</span>
            </label>
            <div class="row-end">
              <button type="submit" class="btn primary">Save Model</button>
            </div>
          </form>
        </section>
      </div>
    </div>
  `;

  document.getElementById("btn-new")?.addEventListener("click", () => {
    selectedAlias = null;
    render();
  });
  document.getElementById("btn-save-defaults")?.addEventListener("click", () => {
    void saveDefaults();
  });
  document.getElementById("model-form")?.addEventListener("submit", (e) => {
    void saveModelForm(e);
  });
  document.getElementById("btn-toggle-key")?.addEventListener("click", () => {
    const inp = document.getElementById("f-apikey") as HTMLInputElement;
    const btn = document.getElementById("btn-toggle-key") as HTMLButtonElement;
    if (inp.type === "password") {
      inp.type = "text";
      btn.textContent = "Hide";
    } else {
      inp.type = "password";
      btn.textContent = "Show";
    }
  });

  root.querySelectorAll<HTMLElement>("[data-select]").forEach((el) => {
    el.addEventListener("click", (ev) => {
      if ((ev.target as HTMLElement).closest("button")) return;
      selectedAlias = el.dataset.select || null;
      render();
    });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-test]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const a = btn.dataset.test;
      if (a) void testModel(a);
    });
  });
  root.querySelectorAll<HTMLButtonElement>("[data-del]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const a = btn.dataset.del;
      if (a) void deleteModel(a);
    });
  });
}

app.ontoolinput = () => {
  // Initial render will update once connected & refreshed
};
app.ontoolresult = () => {
  void refreshConfig();
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await refreshConfig();
}

void boot();
