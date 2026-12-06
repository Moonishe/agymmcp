import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

type Effort = "low" | "medium" | "high" | "xhigh" | "max";
type TabId = "models" | "monitoring" | "chats";

interface ModelConfig {
  baseUrl: string;
  apiKey?: string;
  hasApiKey?: boolean;
  model: string;
  apiType?: "chat_completions" | "responses";
  contextWindow?: number | null;
  defaultMaxTokens?: number | null;
  defaultReasoningEffort?: Effort | "";
  fallbackModel?: string | string[];
  description?: string;
  maxRequestBytes?: number | null;
  maxPromptTokens?: number | null;
  promptCacheKey?: boolean;
  keepWarm?: boolean;
  streamUsage?: boolean;
  noCache?: boolean;
  pricing?: unknown;
}

interface GatewayCredentialChange {
  addKeys?: string[];
  removeIds?: string[];
}

interface GatewaysConfig {
  defaultModel: string;
  defaultMaxTokens: number;
  defaultReasoningEffort: Effort;
  models: Record<string, ModelConfig>;
  gatewayCredentials?: Record<string, { keys: { id: string }[] }>;
  _pricing?: Record<string, { text: string; source: "config" | "description" | null }>;
}

interface UsageBucket {
  requests: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  costUsd: number;
  unpriced: number;
  missingUsage?: number;
  cachePromptTokens?: number;
  cacheHitTokens?: number;
  cacheUnknown?: number;
}

interface UsageRecord {
  ts: string;
  source?: string;
  jobId?: string | null;
  model?: string;
  upstreamModel?: string;
  hasUsage?: boolean;
  promptTokens?: number;
  inputTokensKnown?: boolean;
  cachedTokens?: number;
  cacheStatus?: "hit" | "miss" | "unknown";
  cacheEligible?: boolean | null;
  completionTokens?: number;
  reasoningTokens?: number;
  costUsd?: number | null;
  tier?: number | null;
  finishReason?: string;
  elapsedSec?: number;
}

interface UsageData {
  summary: {
    session: UsageBucket;
    today: UsageBucket;
    last7d: UsageBucket;
    all: UsageBucket;
    byModelToday: Record<string, UsageBucket>;
    keepalive?: UsageBucket;
  };
  recent: UsageRecord[];
  sessionStartedAt?: string;
  usageFile?: string;
}

interface HealthItem {
  alias: string;
  model: string;
  baseUrl: string;
  ok: boolean;
  status: "ok" | "error" | "no_key";
  latencyMs: number;
  reply: string | null;
  error: string | null;
}

interface HealthReport {
  checkedAt: string;
  summary: { total: number; ok: number; failed: number; noKey: number };
  results: HealthItem[];
}

interface JobItem {
  id: string;
  model: string;
  status: "running" | "done" | "error" | "unknown";
  startedAt: string | null;
  finishedAt: string | null;
  elapsedSec: number;
  spilled: boolean;
  outputPath: string | null;
  outputBytes: number | null;
  outputLines: number | null;
  costUsd: number | null;
  error: string | null;
}

interface JobsData {
  activeCount: number;
  jobs: JobItem[];
}

interface SessionSummary {
  session_id: string;
  model: string;
  system: string | null;
  messageCount: number;
  attachedFilesCount: number;
  attached_files: string[];
  cachedTokens: number;
  createdAt: string;
  updatedAt: string;
}

interface SessionMessage {
  role: "user" | "assistant";
  content: string;
}

interface SessionDetail {
  session_id: string;
  model: string;
  system: string | null;
  messages: SessionMessage[];
  attached_files: string[];
  cachedTokens: number;
  createdAt: string;
  updatedAt: string;
}

const app = new App({ name: "External Models", version: "2.0.0" }, {});

let state: GatewaysConfig = {
  defaultModel: "subq-savant-1.4",
  defaultMaxTokens: 128000,
  defaultReasoningEffort: "high",
  models: {},
};
let activeTab: TabId = "models";
let selectedAlias: string | null = null;
let formInitialized = false;
let defaultsOpen = false;
let limitsOpen = true;
let routingOpen = true;
let cacheOpen = false;
let gatewayCredentialsOpen = false;
let gatewayCredentialsUpdating = false;
let gatewayCredentialsRevision = 0;
let gatewayFeedback: { baseUrl: string; type: "ok" | "err"; text: string } | null = null;
let confirmDeleteAlias: string | null = null;
let testStatus: Record<string, { ok?: boolean; text: string; busy?: boolean }> = {};
let editorFeedback: { alias: string | null; type: "ok" | "err"; text: string } | null = null;
let banner: { type: "ok" | "err"; text: string } | null = null;
let usage: UsageData | null = null;
let usageError: string | null = null;
let hideTestsInUsage = false;
let healthReport: HealthReport | null = null;
let healthBusy = false;
let healthError: string | null = null;
let jobsData: JobsData | null = null;
let jobsError: string | null = null;
let sessionsList: SessionSummary[] = [];
let sessionsError: string | null = null;
let selectedSessionId: string | null = null;
let selectedSessionDetail: SessionDetail | null = null;
let chatConfirmDeleteId: string | null = null;
let chatConfirmPrune = false;
let chatSending = false;
let chatPruning = false;
let chatCompacting = false;
let sessionsReqSeq = 0;
let historyReqSeq = 0;
let apiKeyDirty = false;
let chatFeedback: { type: "ok" | "err"; text: string } | null = null;
let chatDraftEffort: Effort | "" = "";
let chatReplyDrafts: Record<string, string> = {};
let chatNewDraft: { id: string; model: string; system: string; prompt: string } | null = null;
let chatPrefixOpen = false;
let chatRenderedKey = "";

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

function fmtBytes(n?: number | null): string {
  if (!n || n <= 0) return "";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) {
    const kb = n / 1024;
    return `${(n % 1024 === 0 ? kb.toFixed(0) : kb.toFixed(1)).replace(/\.0$/, "")} KB`;
  }
  return `${n} B`;
}

function fmtTok(n?: number | null): string {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  if (v < 1_000_000) {
    const k = v / 1000;
    return `${(k < 100 ? k.toFixed(1) : k.toFixed(0)).replace(/\.0$/, "")}k`;
  }
  return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
}

function fmtUsd(c?: number | null): string {
  if (c === null || c === undefined || !Number.isFinite(c)) return "n/a";
  if (c === 0) return "$0";
  if (c < 0.0001) return "<$0.0001";
  if (c < 0.01) return `$${c.toFixed(4)}`;
  return `$${c.toFixed(2)}`;
}

function fmtTime(ts: string | null): string {
  if (!ts) return "—";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  const sameDay = d.toDateString() === new Date().toDateString();
  const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return sameDay ? hm : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${hm}`;
}

function mountShell() {
  const root = document.getElementById("app")!;
  root.innerHTML = `
    <div class="wrap">
      <header class="topbar">
        <div class="topbar-left">
          <h1>External Models</h1>
          <nav class="tabs" role="tablist" aria-label="External Models views">
            <button id="tab-btn-models" class="tab" role="tab" aria-selected="true" aria-controls="tab-models" tabindex="0" data-tab="models">Models</button>
            <button id="tab-btn-monitoring" class="tab" role="tab" aria-selected="false" aria-controls="tab-monitoring" tabindex="-1" data-tab="monitoring">Monitoring</button>
            <button id="tab-btn-chats" class="tab" role="tab" aria-selected="false" aria-controls="tab-chats" tabindex="-1" data-tab="chats">Chats</button>
          </nav>
        </div>
        <div id="header-pill" class="status-pill hidden" aria-live="polite"></div>
      </header>

      <div id="banner-slot" role="status" aria-live="polite"></div>

      <div id="tab-models" class="pane" role="tabpanel" aria-labelledby="tab-btn-models">
        <div id="defaults-slot"></div>
        <div class="split">
          <aside id="models-rail" class="rail" aria-label="Configured models"></aside>
          <section id="model-editor" class="editor" aria-label="Model editor"></section>
        </div>
      </div>

      <div id="tab-monitoring" class="pane hidden" role="tabpanel" aria-labelledby="tab-btn-monitoring">
        <section id="health-section" class="mon-section"></section>
        <section id="jobs-section" class="mon-section"></section>
        <section id="usage-section" class="mon-section"></section>
      </div>

      <div id="tab-chats" class="pane hidden" role="tabpanel" aria-labelledby="tab-btn-chats">
        <div class="split">
          <aside id="chats-rail" class="rail" aria-label="Chat sessions"></aside>
          <section id="chat-viewer" class="editor" aria-label="Chat session viewer"></section>
        </div>
      </div>
    </div>
  `;

  const tabButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const activateTab = (tab: TabId, focusBtn = false) => {
    activeTab = tab;
    renderTabs();
    if (focusBtn) {
      document.getElementById(`tab-btn-${tab}`)?.focus();
    }
    if (activeTab === "monitoring") {
      void refreshJobs();
      void refreshUsage();
    } else if (activeTab === "chats") {
      void refreshSessions(true);
    }
  };

  tabButtons.forEach((btn, idx) => {
    btn.addEventListener("click", () => {
      activateTab((btn.dataset.tab as TabId) || "models");
    });
    btn.addEventListener("keydown", (ev) => {
      let nextIdx = -1;
      if (ev.key === "ArrowRight") nextIdx = (idx + 1) % tabButtons.length;
      else if (ev.key === "ArrowLeft") nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
      else if (ev.key === "Home") nextIdx = 0;
      else if (ev.key === "End") nextIdx = tabButtons.length - 1;
      if (nextIdx >= 0) {
        ev.preventDefault();
        const nextTab = (tabButtons[nextIdx].dataset.tab as TabId) || "models";
        activateTab(nextTab, true);
      }
    });
  });
}

function renderTabs() {
  const tabs: TabId[] = ["models", "monitoring", "chats"];
  for (const t of tabs) {
    const selected = activeTab === t;
    const btn = document.getElementById(`tab-btn-${t}`);
    if (btn) {
      btn.setAttribute("aria-selected", String(selected));
      btn.tabIndex = selected ? 0 : -1;
    }
    document.getElementById(`tab-${t}`)?.classList.toggle("hidden", !selected);
  }
}

function renderBanner() {
  const el = document.getElementById("banner-slot");
  if (!el) return;
  el.innerHTML = banner ? `<div class="banner ${banner.type}">${esc(banner.text)}</div>` : "";
}

function renderHeaderPill() {
  const el = document.getElementById("header-pill");
  if (!el) return;
  const activeJobs = jobsData?.activeCount ?? 0;
  if (activeJobs <= 0 && !healthReport) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }

  const parts: string[] = [];
  let dotCls = "ok";
  if (activeJobs > 0) {
    parts.push(`${activeJobs} running`);
    dotCls = "busy";
  }
  if (healthReport) {
    const { ok, total, failed, noKey } = healthReport.summary;
    parts.push(`${ok}/${total} OK`);
    if (activeJobs === 0) {
      dotCls = failed === 0 && noKey === 0 ? "ok" : ok > 0 ? "warn" : "err";
    }
  }

  el.classList.remove("hidden");
  el.innerHTML = `<span class="dot ${dotCls}" aria-hidden="true"></span><span>${esc(parts.join(" · "))}</span>`;
}

function showBanner(type: "ok" | "err", text: string) {
  banner = { type, text };
  renderBanner();
  setTimeout(() => {
    if (banner?.text === text) {
      banner = null;
      renderBanner();
    }
  }, 4000);
}

function renderDefaults() {
  const slot = document.getElementById("defaults-slot");
  if (!slot) return;

  const existing = document.getElementById("defaults-disclosure") as HTMLDetailsElement | null;
  if (existing) {
    defaultsOpen = existing.open;
  }

  const aliases = Object.keys(state.models);
  const defModelLabel = state.defaultModel || aliases[0] || "none";
  const maxTokensLabel = Number(state.defaultMaxTokens || 0).toLocaleString();

  slot.innerHTML = `
    <details id="defaults-disclosure" class="defaults-bar" ${defaultsOpen ? "open" : ""}>
      <summary>
        <span class="defaults-summary-left">
          <span class="chevron" aria-hidden="true"></span>
          <span class="defaults-summary-text">Defaults · <strong>${esc(defModelLabel)}</strong> · ${esc(maxTokensLabel)} output · ${esc(state.defaultReasoningEffort)} reasoning</span>
        </span>
        <span class="defaults-summary-hint">${defaultsOpen ? "Hide" : "Edit"}</span>
      </summary>
      <div class="defaults-body">
        <div class="grid-3">
          <label>
            <span>Default Model</span>
            <select id="g-default-model">
              ${aliases.map((a) => `<option value="${esc(a)}" ${a === state.defaultModel ? "selected" : ""}>${esc(a)}</option>`).join("")}
            </select>
          </label>
          <label>
            <span>Max Output Tokens</span>
            <input id="g-default-max" type="number" min="256" step="1" value="${esc(state.defaultMaxTokens)}" />
          </label>
          <label>
            <span>Reasoning Effort</span>
            <select id="g-default-effort">
              ${(["low", "medium", "high", "xhigh", "max"] as const).map((e) => `<option value="${e}" ${e === state.defaultReasoningEffort ? "selected" : ""}>${e}</option>`).join("")}
            </select>
          </label>
        </div>
        <div class="row-end">
          <button id="btn-save-defaults" type="button" class="btn">Save Defaults</button>
        </div>
      </div>
    </details>
  `;

  const disclosure = document.getElementById("defaults-disclosure") as HTMLDetailsElement | null;
  disclosure?.addEventListener("toggle", () => {
    defaultsOpen = disclosure.open;
    const hint = disclosure.querySelector(".defaults-summary-hint");
    if (hint) hint.textContent = defaultsOpen ? "Hide" : "Edit";
  });

  document.getElementById("btn-save-defaults")?.addEventListener("click", () => {
    void saveDefaults();
  });
}

function renderModelsList() {
  const el = document.getElementById("models-rail");
  if (!el) return;
  const aliases = Object.keys(state.models);
  el.innerHTML = `
    <div class="rail-head">
      <h2 class="sec-title">Models <span class="count-num">(${aliases.length})</span></h2>
      <div class="rail-actions">
        <button id="btn-new" type="button" class="btn sm">+ Add</button>
        <button id="btn-list-check-all" type="button" class="btn sm" ${healthBusy ? "disabled" : ""}>${healthBusy ? "Checking..." : "Check all"}</button>
      </div>
    </div>
    <div class="model-list">
      ${
        aliases.length
          ? aliases
              .map((a) => {
                const m = state.models[a];
                const active = a === selectedAlias;
                const isDef = a === state.defaultModel;
                const st = testStatus[a];
                const priceText = state._pricing?.[a]?.text;
                const dotCls = st?.busy ? "busy" : st?.ok === true ? "ok" : st?.ok === false ? "err" : "";
                return `
                  <button type="button" class="model-row ${active ? "selected" : ""}" data-select="${esc(a)}" aria-current="${active ? "true" : "false"}">
                    <span class="model-row-top">
                      <span class="model-name">${esc(a)}</span>
                      <span class="model-meta">
                        ${isDef ? `<span class="tag tag-default">Default</span>` : ""}
                        ${m.maxRequestBytes ? `<span class="tag tag-warn" title="Max HTTP request body bytes">&le;${esc(fmtBytes(m.maxRequestBytes))}</span>` : ""}
                        ${priceText === "0/0/0" ? `<span class="tag tag-ok">Free</span>` : ""}
                        ${dotCls ? `<span class="dot ${dotCls}" title="${esc(st.text)}" aria-label="${esc(st.text)}"></span>` : ""}
                      </span>
                    </span>
                    <span class="model-url">${esc(m.baseUrl)}</span>
                  </button>
                `;
              })
              .join("")
          : `<div class="empty-state">No models configured yet.</div>`
      }
    </div>
  `;

  document.getElementById("btn-new")?.addEventListener("click", () => {
    selectedAlias = null;
    confirmDeleteAlias = null;
    editorFeedback = null;
    renderModelsList();
    renderModelForm();
  });

  document.getElementById("btn-list-check-all")?.addEventListener("click", () => {
    void runHealthCheckAll();
  });

  el.querySelectorAll<HTMLButtonElement>("[data-select]").forEach((row) => {
    row.addEventListener("click", () => {
      const next = row.dataset.select || null;
      if (next === selectedAlias) return;
      selectedAlias = next;
      confirmDeleteAlias = null;
      editorFeedback = null;
      renderModelsList();
      renderModelForm();
    });
  });
}

function getEditorStatusContent(): { cls: string; text: string } {
  const st = selectedAlias ? testStatus[selectedAlias] : undefined;
  if (st?.busy) {
    return { cls: "", text: st.text };
  }
  if (editorFeedback && editorFeedback.alias === selectedAlias) {
    return {
      cls: editorFeedback.type,
      text: editorFeedback.text,
    };
  }
  if (st) {
    return {
      cls: st.ok === true ? "ok" : st.ok === false ? "err" : "",
      text: st.text,
    };
  }
  return { cls: "", text: "" };
}

function updateEditorInlineStatus() {
  const statusEl = document.getElementById("editor-status");
  if (statusEl) {
    const { cls, text } = getEditorStatusContent();
    statusEl.className = `editor-status${cls ? ` ${cls}` : ""}`;
    statusEl.textContent = text;
  }
  const testBtn = document.getElementById("btn-editor-test") as HTMLButtonElement | null;
  if (testBtn && selectedAlias) {
    const busy = Boolean(testStatus[selectedAlias]?.busy);
    testBtn.disabled = busy;
    testBtn.textContent = busy ? "Testing..." : "Test";
  }
}

function renderEditorHeaderActions() {
  const actionsEl = document.getElementById("editor-actions");
  if (!actionsEl) return;
  if (!selectedAlias || !state.models[selectedAlias]) {
    actionsEl.innerHTML = "";
    return;
  }

  const alias = selectedAlias;
  const st = testStatus[alias];
  const confirming = confirmDeleteAlias === alias;

  actionsEl.innerHTML = `
    <button id="btn-editor-test" type="button" class="btn sm" ${st?.busy ? "disabled" : ""}>${st?.busy ? "Testing..." : "Test"}</button>
    ${
      confirming
        ? `<button id="btn-editor-delete-confirm" type="button" class="btn sm danger-confirm">Confirm delete?</button>
           <button id="btn-editor-delete-cancel" type="button" class="btn sm ghost">Cancel</button>`
        : `<button id="btn-editor-delete" type="button" class="btn sm danger">Delete</button>`
    }
  `;

  document.getElementById("btn-editor-test")?.addEventListener("click", () => {
    void testModel(alias);
  });

  document.getElementById("btn-editor-delete")?.addEventListener("click", () => {
    confirmDeleteAlias = alias;
    renderEditorHeaderActions();
  });

  document.getElementById("btn-editor-delete-cancel")?.addEventListener("click", () => {
    confirmDeleteAlias = null;
    renderEditorHeaderActions();
  });

  document.getElementById("btn-editor-delete-confirm")?.addEventListener("click", () => {
    confirmDeleteAlias = null;
    void deleteModel(alias);
  });
}

function normalizedGatewayUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
      return "";
    }
    return url.href.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function renderGatewayCredentials() {
  const section = document.getElementById("sec-gateway-keys");
  if (!section) return;
  const urlInput = document.getElementById("f-baseurl") as HTMLInputElement;
  const keyInput = document.getElementById("f-gateway-key") as HTMLInputElement;
  const addButton = document.getElementById("btn-gateway-key-add") as HTMLButtonElement;
  const controls = document.getElementById("gateway-key-controls") as HTMLElement;
  const list = document.getElementById("gateway-key-list") as HTMLElement;
  const message = document.getElementById("gateway-key-status") as HTMLElement;
  const address = document.getElementById("gateway-key-address") as HTMLElement;
  const baseUrl = normalizedGatewayUrl(urlInput.value);
  const isConfigured = Boolean(baseUrl && Object.values(state.models).some((entry) => normalizedGatewayUrl(entry.baseUrl) === baseUrl));

  if (keyInput.dataset.baseUrl !== baseUrl) keyInput.value = "";
  keyInput.dataset.baseUrl = baseUrl;
  keyInput.disabled = !isConfigured || gatewayCredentialsUpdating;
  addButton.disabled = keyInput.disabled || !keyInput.value.trim();
  controls.classList.toggle("hidden", !isConfigured);
  address.textContent = isConfigured ? baseUrl : "Save a model with this Base URL to manage its shared keys.";

  const feedback = isConfigured && gatewayFeedback?.baseUrl === baseUrl ? gatewayFeedback : null;
  message.textContent = feedback?.text || "";
  message.className = `editor-status${feedback ? ` ${feedback.type}` : ""}`;

  const keys = isConfigured ? state.gatewayCredentials?.[baseUrl]?.keys || [] : [];
  list.innerHTML = keys.length
    ? keys.map((_, index) => `
        <span class="row-inline">
          <span class="muted">Key ${index + 1}</span>
          <button type="button" class="btn sm ghost" data-key-index="${index}" aria-label="Remove key ${index + 1}" ${gatewayCredentialsUpdating ? "disabled" : ""}>Remove</button>
        </span>`).join("")
    : `<span class="muted">No shared keys configured.</span>`;
  list.querySelectorAll<HTMLButtonElement>("[data-key-index]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = keys[Number(btn.dataset.keyIndex)];
      if (key) void saveGatewayCredentials(baseUrl, { removeIds: [key.id] });
    });
  });
}

async function saveGatewayCredentials(baseUrl: string, change: GatewayCredentialChange) {
  if (gatewayCredentialsUpdating || !baseUrl) return;
  const keyInput = document.getElementById("f-gateway-key") as HTMLInputElement;
  gatewayCredentialsUpdating = true;
  gatewayFeedback = null;
  renderGatewayCredentials();
  try {
    const res = await app.callServerTool({
      name: "app_save_gateway_credentials",
      arguments: { baseUrl, ...change },
    });
    const sc = res.structuredContent as GatewaysConfig | undefined;
    if (res.isError || !sc?.models) throw new Error("Gateway credential update failed");
    state.gatewayCredentials = sc.gatewayCredentials;
    gatewayCredentialsRevision += 1;
    if (change.addKeys) keyInput.value = "";
    gatewayFeedback = {
      baseUrl,
      type: "ok",
      text: change.addKeys ? "Shared gateway key added." : "Shared gateway key removed.",
    };
  } catch {
    gatewayFeedback = { baseUrl, type: "err", text: "Could not update shared gateway keys." };
  } finally {
    gatewayCredentialsUpdating = false;
    renderGatewayCredentials();
  }
}

function booleanOptions(value?: boolean): string {
  return `<option value="" ${value == null ? "selected" : ""}>Default</option>
    <option value="true" ${value === true ? "selected" : ""}>Enabled</option>
    <option value="false" ${value === false ? "selected" : ""}>Disabled</option>`;
}

function renderModelForm() {
  const el = document.getElementById("model-editor");
  if (!el) return;
  apiKeyDirty = false;

  const existingLimits = document.getElementById("sec-limits") as HTMLDetailsElement | null;
  if (existingLimits) limitsOpen = existingLimits.open;
  const existingRouting = document.getElementById("sec-routing") as HTMLDetailsElement | null;
  if (existingRouting) routingOpen = existingRouting.open;
  const existingCache = document.getElementById("sec-cache") as HTMLDetailsElement | null;
  if (existingCache) cacheOpen = existingCache.open;
  const existingGatewayCredentials = document.getElementById("sec-gateway-keys") as HTMLDetailsElement | null;
  if (existingGatewayCredentials) gatewayCredentialsOpen = existingGatewayCredentials.open;

  const isEditing = Boolean(selectedAlias && state.models[selectedAlias]);
  const current: ModelConfig & { alias: string } =
    isEditing && selectedAlias
      ? { alias: selectedAlias, ...state.models[selectedAlias] }
      : {
          alias: "",
          baseUrl: "https://",
          apiKey: "",
          model: "",
          contextWindow: 1000000,
          defaultMaxTokens: state.defaultMaxTokens,
          defaultReasoningEffort: "",
          maxRequestBytes: null,
          maxPromptTokens: null,
          fallbackModel: "",
          description: "",
        };

  const pricingMeta = isEditing && selectedAlias ? state._pricing?.[selectedAlias] : undefined;
  const pricingVal = pricingMeta?.source === "config" ? pricingMeta.text : "";
  const pricingPlaceholder =
    pricingMeta?.source === "description" && pricingMeta.text
      ? `Inherited: ${pricingMeta.text}`
      : "e.g. 2/0.10/10; >272K: 4/0.20/15 or 'free'";
  const fallbackVal = Array.isArray(current.fallbackModel)
    ? current.fallbackModel.join(", ")
    : current.fallbackModel ?? "";
  const statusInfo = getEditorStatusContent();

  el.innerHTML = `
    <div class="editor-head">
      <h2 class="sec-title">${isEditing && selectedAlias ? `Edit: <span class="mono-inline">${esc(selectedAlias)}</span>` : "New Model"}</h2>
      <div id="editor-actions" class="editor-actions"></div>
    </div>

    <form id="model-form">
      <div class="form-section">
        <div class="grid-2">
          <label>
            <span>Alias</span>
            <input id="f-alias" class="mono" type="text" placeholder="e.g. gpt-6.2-sol" value="${esc(current.alias)}" required />
          </label>
          <label>
            <span>Model ID</span>
            <input id="f-model" class="mono" type="text" placeholder="e.g. gpt-6.2-sol" value="${esc(current.model)}" />
          </label>
        </div>

        <label>
          <span>Base URL</span>
          <input id="f-baseurl" class="mono" type="url" placeholder="https://gateway.example.com/v1" value="${esc(current.baseUrl)}" required />
        </label>
        <label>API protocol
          <select id="f-api-type">
            <option value="chat_completions" ${current.apiType !== "responses" ? "selected" : ""}>Chat Completions</option>
            <option value="responses" ${current.apiType === "responses" ? "selected" : ""}>Responses</option>
          </select>
        </label>

        <label>
          <span>API Key</span>
          <div class="key-row">
            <input id="f-apikey" class="mono" type="password" placeholder="${current.hasApiKey || current.apiKey ? "Configured (leave blank to keep)" : "sk-..."}" value="" />
            <button type="button" id="btn-toggle-key" class="btn">Show</button>
          </div>
        </label>
      </div>

      <details id="sec-gateway-keys" class="form-disclosure" ${gatewayCredentialsOpen ? "open" : ""}>
        <summary><span class="chevron" aria-hidden="true"></span><span>Shared Gateway Keys</span></summary>
        <div class="disclosure-body">
          <div id="gateway-key-address" class="editor-status mono"></div>
          <div id="gateway-key-controls" class="form-section">
            <div class="muted">New sessions try the model key first. Existing sessions prefer their last working key. The next key is tried only after HTTP 401.</div>
            <div id="gateway-key-list" class="row-inline"></div>
            <div class="key-row">
              <input id="f-gateway-key" type="password" class="mono" autocomplete="new-password" placeholder="New shared key" aria-label="New shared key" />
              <button id="btn-gateway-key-add" type="button" class="btn">Add Key</button>
            </div>
            <div id="gateway-key-status" class="editor-status" role="status" aria-live="polite"></div>
          </div>
        </div>
      </details>

      <details id="sec-limits" class="form-disclosure" ${limitsOpen ? "open" : ""}>
        <summary><span class="chevron" aria-hidden="true"></span><span>Limits &amp; Reasoning</span></summary>
        <div class="disclosure-body">
          <div class="grid-3">
            <label>
              <span>Context Window</span>
              <input id="f-ctx" type="number" min="1024" step="1" placeholder="1000000" value="${esc(current.contextWindow ?? "")}" />
            </label>
            <label>
              <span>Max Output Tokens</span>
              <input id="f-max" type="number" min="256" step="1" placeholder="${esc(state.defaultMaxTokens)}" value="${esc(current.defaultMaxTokens ?? "")}" />
            </label>
            <label>
              <span>Reasoning Effort</span>
              <select id="f-effort">
                <option value="" ${!current.defaultReasoningEffort ? "selected" : ""}>inherit (${esc(state.defaultReasoningEffort)})</option>
                ${(["low", "medium", "high", "xhigh", "max"] as const).map((e) => `<option value="${e}" ${current.defaultReasoningEffort === e ? "selected" : ""}>${e}</option>`).join("")}
              </select>
            </label>
          </div>
          <div class="grid-2">
            <label>
              <span>Max Request Bytes</span>
              <input id="f-max-bytes" type="number" min="1024" step="1" placeholder="e.g. 8000" value="${esc(current.maxRequestBytes ?? "")}" />
            </label>
            <label>
              <span>Max Prompt Tokens</span>
              <input id="f-max-prompt" type="number" min="1024" step="1" placeholder="default: 80% of context" value="${esc(current.maxPromptTokens ?? "")}" />
            </label>
          </div>
        </div>
      </details>

      <details id="sec-routing" class="form-disclosure" ${routingOpen ? "open" : ""}>
        <summary><span class="chevron" aria-hidden="true"></span><span>Routing &amp; Pricing</span></summary>
        <div class="disclosure-body">
          <div class="grid-2">
            <div>
              <label>
                <span>Fallback Chain (priority order)</span>
                <input id="f-fallback" class="mono" type="text" placeholder="comma-separated aliases" value="${esc(fallbackVal)}" />
              </label>
              <div id="fallback-chips" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;"></div>
              <div style="display:flex;gap:6px;margin-top:6px;">
                <select id="f-fallback-add" style="flex:1;">
                  <option value="">+ Add fallback model...</option>
                  ${Object.keys(state.models)
                    .filter((m) => m !== selectedAlias)
                    .map((m) => `<option value="${esc(m)}">${esc(m)}</option>`)
                    .join("")}
                </select>
              </div>
            </div>
            <label>
              <span>Pricing (USD / 1M tokens)</span>
              <input id="f-pricing" class="mono" type="text" placeholder="${esc(pricingPlaceholder)}" value="${esc(pricingVal)}" />
            </label>
          </div>
          <label>
            <span>Description / Notes</span>
            <input id="f-desc" type="text" placeholder="Context limits, tier notes..." value="${esc(current.description ?? "")}" />
          </label>
          <label class="check">
            <input id="f-default" type="checkbox" ${isEditing && selectedAlias === state.defaultModel ? "checked" : ""} />
            <span>Set as default model</span>
          </label>
        </div>
      </details>

      <details id="sec-cache" class="form-disclosure" ${cacheOpen ? "open" : ""}>
        <summary><span class="chevron" aria-hidden="true"></span><span>Prompt Caching</span></summary>
        <div class="disclosure-body grid-3">
          <label>
            <span>Prompt cache key</span>
            <select id="f-prompt-cache-key">${booleanOptions(current.promptCacheKey)}</select>
          </label>
          <label>
            <span>Keep session cache warm</span>
            <select id="f-keep-warm">${booleanOptions(current.keepWarm)}</select>
          </label>
          <label>
            <span>Usage in streaming responses</span>
            <select id="f-stream-usage">${booleanOptions(current.streamUsage)}</select>
          </label>
          <label>
            <span>No server cache (one-shot)</span>
            <select id="f-no-cache">${booleanOptions(current.noCache)}</select>
          </label>
        </div>
      </details>

      <div class="form-footer">
        <div id="editor-status" class="editor-status${statusInfo.cls ? ` ${statusInfo.cls}` : ""}" role="status" aria-live="polite">${esc(statusInfo.text)}</div>
        <button type="submit" class="btn primary">Save Model</button>
      </div>
    </form>
  `;

  renderEditorHeaderActions();

  document.getElementById("sec-limits")?.addEventListener("toggle", (ev) => {
    limitsOpen = (ev.currentTarget as HTMLDetailsElement).open;
  });

  document.getElementById("sec-routing")?.addEventListener("toggle", (ev) => {
    routingOpen = (ev.currentTarget as HTMLDetailsElement).open;
  });

  const modelForm = document.getElementById("model-form");
  modelForm?.addEventListener(
    "invalid",
    (ev) => {
      const target = ev.target as HTMLElement | null;
      const details = target?.closest("details") as HTMLDetailsElement | null;
      if (details && !details.open) {
        details.open = true;
      }
    },
    true
  );
  modelForm?.addEventListener("submit", (e) => {
    void saveModelForm(e);
  });

  document.getElementById("f-apikey")?.addEventListener("input", () => {
    apiKeyDirty = true;
  });

  renderGatewayCredentials();
  document.getElementById("f-baseurl")?.addEventListener("input", renderGatewayCredentials);
  const gatewayKeyInput = document.getElementById("f-gateway-key") as HTMLInputElement;
  const gatewayKeyAdd = document.getElementById("btn-gateway-key-add") as HTMLButtonElement;
  const addGatewayKey = () => {
    if (gatewayKeyAdd.disabled) return;
    const baseUrl = gatewayKeyInput.dataset.baseUrl;
    const key = gatewayKeyInput.value.trim();
    if (baseUrl && key) void saveGatewayCredentials(baseUrl, { addKeys: [key] });
  };
  gatewayKeyInput.addEventListener("input", () => {
    gatewayKeyAdd.disabled = gatewayKeyInput.disabled || !gatewayKeyInput.value.trim();
  });
  gatewayKeyInput.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" || ev.isComposing) return;
    ev.preventDefault();
    addGatewayKey();
  });
  gatewayKeyAdd.addEventListener("click", addGatewayKey);

  const fallbackInput = document.getElementById("f-fallback") as HTMLInputElement | null;
  const fallbackChips = document.getElementById("fallback-chips");
  const fallbackAdd = document.getElementById("f-fallback-add") as HTMLSelectElement | null;

  const parseFallbacks = () =>
    (fallbackInput?.value || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  const renderFallbackChips = () => {
    if (!fallbackChips || !fallbackInput) return;
    const list = parseFallbacks();
    fallbackChips.innerHTML = list
      .map(
        (alias, idx) =>
          `<span class="badge" style="display:inline-flex;align-items:center;gap:4px;padding:3px 7px;">` +
          `<span class="mono">${esc(alias)}</span>` +
          (idx > 0
            ? `<button type="button" class="btn-fb-move" data-idx="${idx}" data-dir="-1" title="Move up" style="background:none;border:none;color:inherit;cursor:pointer;padding:0 2px;">←</button>`
            : "") +
          (idx < list.length - 1
            ? `<button type="button" class="btn-fb-move" data-idx="${idx}" data-dir="1" title="Move down" style="background:none;border:none;color:inherit;cursor:pointer;padding:0 2px;">→</button>`
            : "") +
          `<button type="button" class="btn-fb-del" data-idx="${idx}" title="Remove" style="background:none;border:none;color:inherit;cursor:pointer;padding:0 2px;">×</button>` +
          `</span>`
      )
      .join("");
    fallbackChips.querySelectorAll<HTMLButtonElement>(".btn-fb-move").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.idx);
        const dir = Number(btn.dataset.dir);
        const arr = parseFallbacks();
        const swap = idx + dir;
        if (swap >= 0 && swap < arr.length) {
          [arr[idx], arr[swap]] = [arr[swap], arr[idx]];
          fallbackInput.value = arr.join(", ");
          renderFallbackChips();
        }
      });
    });
    fallbackChips.querySelectorAll<HTMLButtonElement>(".btn-fb-del").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.idx);
        const arr = parseFallbacks();
        arr.splice(idx, 1);
        fallbackInput.value = arr.join(", ");
        renderFallbackChips();
      });
    });
  };

  renderFallbackChips();
  fallbackInput?.addEventListener("input", renderFallbackChips);
  fallbackAdd?.addEventListener("change", () => {
    const val = fallbackAdd.value.trim();
    if (!val || !fallbackInput) return;
    const arr = parseFallbacks();
    if (!arr.includes(val)) {
      arr.push(val);
      fallbackInput.value = arr.join(", ");
      renderFallbackChips();
    }
    fallbackAdd.value = "";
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
}

function renderHealth() {
  const el = document.getElementById("health-section");
  if (!el) return;
  const r = healthReport;
  const rows = (r?.results || [])
    .map((item) => {
      const tagCls = item.status === "ok" ? "tag-ok" : item.status === "no_key" ? "tag-warn" : "tag-err";
      const tagText = item.status === "ok" ? "OK" : item.status === "no_key" ? "No Key" : "Error";
      const detail = item.status === "ok" ? item.reply || "OK" : item.error || "";
      return `
        <tr>
          <td><strong>${esc(item.alias)}</strong></td>
          <td class="mono-cell muted">${esc(item.baseUrl)}</td>
          <td><span class="tag ${tagCls}">${tagText}</span></td>
          <td class="num">${item.latencyMs ? `${item.latencyMs} ms` : "—"}</td>
          <td class="wrap-cell">${esc(detail)}</td>
        </tr>`;
    })
    .join("");

  el.innerHTML = `
    <div class="mon-head">
      <div class="row-inline">
        <h2 class="sec-title">Health Check</h2>
        ${
          r
            ? `<span class="tag ${r.summary.failed === 0 && r.summary.noKey === 0 ? "tag-ok" : r.summary.ok > 0 ? "tag-warn" : "tag-err"}">${r.summary.ok}/${r.summary.total} OK</span>
               <span class="muted">Checked ${esc(fmtTime(r.checkedAt))}</span>`
            : `<span class="muted">Ping all configured gateways concurrently</span>`
        }
      </div>
      <button id="btn-health-all" type="button" class="btn sm" ${healthBusy ? "disabled" : ""}>${healthBusy ? "Checking..." : "Health Check All"}</button>
    </div>
    ${healthError ? `<div class="banner err">${esc(healthError)}</div>` : ""}
    ${
      r
        ? `<div class="table-wrap">
             <table class="data">
               <thead><tr><th>Model</th><th>Endpoint</th><th>Status</th><th class="num">Latency</th><th>Details</th></tr></thead>
               <tbody>${rows || `<tr><td colspan="5" class="muted">No models configured.</td></tr>`}</tbody>
             </table>
           </div>`
        : ""
    }
  `;

  document.getElementById("btn-health-all")?.addEventListener("click", () => {
    void runHealthCheckAll();
  });
}

function renderJobs() {
  const el = document.getElementById("jobs-section");
  if (!el) return;
  const list = jobsData?.jobs || [];
  const rows = list
    .map((j) => {
      const cls = j.status === "done" ? "tag-ok" : j.status === "running" ? "tag-active" : "tag-err";
      const outInfo =
        j.status === "error"
          ? j.error || "Failed"
          : j.spilled && j.outputPath
            ? `Spilled (${fmtBytes(j.outputBytes)}, ${j.outputLines ?? "?"} lines): ${j.outputPath}`
            : j.status === "running"
              ? "In progress..."
              : "Inline";
      return `
        <tr>
          <td class="mono-cell">${esc(j.id)}</td>
          <td>${esc(j.model)}</td>
          <td><span class="tag ${cls}">${esc(j.status)}</span></td>
          <td class="num">${esc(fmtTime(j.startedAt))}</td>
          <td class="num">${(j.elapsedSec ?? 0).toFixed(1)}s</td>
          <td class="num">${j.costUsd !== null ? esc(fmtUsd(j.costUsd)) : "—"}</td>
          <td class="wrap-cell muted">${esc(outInfo)}</td>
        </tr>`;
    })
    .join("");

  el.innerHTML = `
    <div class="mon-head">
      <div class="row-inline">
        <h2 class="sec-title">Background Jobs</h2>
        ${jobsData ? `<span class="tag ${jobsData.activeCount > 0 ? "tag-active" : ""}">${jobsData.activeCount} running · ${list.length} recent</span>` : ""}
      </div>
      <button id="btn-jobs-refresh" type="button" class="btn sm">Refresh</button>
    </div>
    ${jobsError ? `<div class="banner err">${esc(jobsError)}</div>` : ""}
    <div class="table-wrap">
      <table class="data">
        <thead><tr><th>Job ID</th><th>Model</th><th>Status</th><th class="num">Started</th><th class="num">Dur</th><th class="num">Cost</th><th>Output</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="7" class="muted">No background jobs recorded.</td></tr>`}</tbody>
      </table>
    </div>
  `;

  document.getElementById("btn-jobs-refresh")?.addEventListener("click", () => {
    void refreshJobs();
  });
}

function kpiCard(label: string, b?: UsageBucket): string {
  if (!b) return "";
  const extra: string[] = [];
  if (b.unpriced) extra.push(`${b.unpriced} unpriced`);
  if (b.missingUsage) extra.push(`${b.missingUsage} no-usage`);
  if (b.cacheUnknown) extra.push(`${b.cacheUnknown} cache unknown`);
  const suffix = extra.length ? ` · ${extra.join(", ")}` : "";
  const cacheRate = b.cachePromptTokens && typeof b.cacheHitTokens === "number"
    ? `<div class="kpi-sub" title="Share of eligible input with reported cache usage">${Math.round(100 * b.cacheHitTokens / b.cachePromptTokens)}% of eligible input cached</div>`
    : "";
  return `
    <div class="kpi">
      <div class="kpi-label">${esc(label)}</div>
      <div class="kpi-value">${esc(fmtUsd(b.costUsd))}</div>
      <div class="kpi-sub">${b.requests} req · ${esc(fmtTok(b.promptTokens))} in (${esc(fmtTok(b.cachedTokens))} cached) / ${esc(fmtTok(b.completionTokens))} out${esc(suffix)}</div>
      ${cacheRate}
    </div>`;
}

function renderCacheStatus(record: UsageRecord): string {
  if (record.cacheStatus === "hit" || (!record.cacheStatus && (record.cachedTokens ?? 0) > 0)) {
    return `<span class="tag tag-ok">Hit</span>`;
  }
  if (record.cacheStatus === "miss") return `<span class="tag tag-warn">Miss</span>`;
  return `<span class="muted">Unknown</span>`;
}

function renderUsage() {
  const el = document.getElementById("usage-section");
  if (!el) return;
  const s = usage?.summary;
  const byModel = s ? Object.entries(s.byModelToday).sort((a, b) => b[1].costUsd - a[1].costUsd) : [];
  const filteredRecent = (usage?.recent || []).filter(
    (r) => !hideTestsInUsage || (r.source !== "test" && r.source !== "healthcheck")
  );
  const rows = filteredRecent
    .map((r) => {
      const cached = r.cachedTokens ? ` <span class="muted">(${esc(fmtTok(r.cachedTokens))} cached)</span>` : "";
      const reasoning = r.reasoningTokens ? ` <span class="muted">(${esc(fmtTok(r.reasoningTokens))} rsn)</span>` : "";
      const tier = r.tier ? ` <span class="muted">&gt;${esc(fmtCtx(r.tier))}</span>` : "";
      return `
        <tr>
          <td class="num">${esc(fmtTime(r.ts))}</td>
          <td title="${esc(r.upstreamModel || "")}">${esc(r.model || "?")}</td>
          <td>${esc(r.source || "")}${r.jobId ? ` <span class="mono-cell muted">${esc(r.jobId)}</span>` : ""}</td>
          <td class="num">${(r.hasUsage === false || r.inputTokensKnown === false ? "—" : esc(fmtTok(r.promptTokens))) + cached}</td>
          <td>${renderCacheStatus(r)}</td>
          <td class="num">${r.hasUsage === false ? "—" : esc(fmtTok(r.completionTokens)) + reasoning}</td>
          <td class="num">${esc(fmtUsd(r.costUsd ?? null))}${tier}</td>
          <td class="num">${typeof r.elapsedSec === "number" ? esc(r.elapsedSec.toFixed(1)) + "s" : ""}</td>
        </tr>`;
    })
    .join("");

  el.innerHTML = `
    <div class="mon-head">
      <h2 class="sec-title">Spend &amp; Token Usage</h2>
      <div class="row-inline">
        <label class="check">
          <input id="chk-hide-tests" type="checkbox" ${hideTestsInUsage ? "checked" : ""} />
          <span>Hide tests/healthchecks</span>
        </label>
        <button id="btn-usage-refresh" type="button" class="btn sm">Refresh</button>
      </div>
    </div>
    ${usageError ? `<div class="banner err">${esc(usageError)}</div>` : ""}
    ${
      s
        ? `<div class="kpi-grid">
             ${kpiCard("Session", s.session)}
             ${kpiCard("Today", s.today)}
             ${kpiCard("Last 7d", s.last7d)}
             ${kpiCard("All time", s.all)}
           </div>
           ${
             byModel.length || s.keepalive?.requests
               ? `<div class="model-breakdown">${byModel
                   .map(
                     ([m, b]) =>
                       `<span class="model-chip"><strong>${esc(m)}</strong><span>${esc(fmtUsd(b.costUsd))} · ${b.requests} req</span></span>`
                   )
                   .join("")}${s.keepalive?.requests
                     ? `<span class="model-chip"><strong>Keepalive</strong><span>${esc(fmtUsd(s.keepalive.costUsd))} · ${s.keepalive.requests} req · ${esc(fmtTok(s.keepalive.cachedTokens))} cached</span></span>`
                     : ""}</div>`
               : ""
           }
           <div class="table-wrap">
             <table class="data">
               <thead><tr><th class="num">Time</th><th>Model</th><th>Source</th><th class="num">In</th><th>Cache</th><th class="num">Out</th><th class="num">Cost</th><th class="num">Dur</th></tr></thead>
               <tbody>${rows || `<tr><td colspan="8" class="muted">No requests recorded yet.</td></tr>`}</tbody>
             </table>
           </div>`
        : `<div class="muted">Loading usage...</div>`
    }
  `;

  document.getElementById("btn-usage-refresh")?.addEventListener("click", () => {
    void refreshUsage();
  });
  document.getElementById("chk-hide-tests")?.addEventListener("change", (ev) => {
    hideTestsInUsage = (ev.target as HTMLInputElement).checked;
    renderUsage();
  });
}

function renderChatsRail() {
  const el = document.getElementById("chats-rail");
  if (!el) return;
  el.innerHTML = `
    <div class="rail-head">
      <h2 class="sec-title">Chats <span class="count-num">(${sessionsList.length})</span></h2>
      <div class="rail-actions">
        <button id="btn-chat-new" type="button" class="btn sm">+ New</button>
        <button id="btn-chat-prune" type="button" class="btn sm${chatConfirmPrune ? " danger" : ""}" title="Remove inactive sessions older than 24h" ${chatPruning ? "disabled" : ""}>${chatPruning ? "Pruning..." : chatConfirmPrune ? "Confirm prune?" : "Prune >24h"}</button>
        <button id="btn-chat-refresh" type="button" class="btn sm">Refresh</button>
      </div>
    </div>
    ${sessionsError ? `<div class="banner err">${esc(sessionsError)}</div>` : ""}
    <div class="model-list">
      ${
        sessionsList.length
          ? sessionsList
              .map((s) => {
                const active = s.session_id === selectedSessionId;
                return `
                  <button type="button" class="model-row ${active ? "selected" : ""}" data-chat-select="${esc(s.session_id)}" aria-current="${active ? "true" : "false"}">
                    <span class="model-row-top">
                      <span class="model-name mono-inline">${esc(s.session_id)}</span>
                      <span class="model-meta">
                        ${s.cachedTokens > 0 ? `<span class="tag tag-ok" title="Prefix-cached tokens">${esc(fmtTok(s.cachedTokens))} cached</span>` : ""}
                        <span class="tag">${s.messageCount} msgs</span>
                      </span>
                    </span>
                    <span class="model-url">${esc(s.model || "default")} · ${esc(fmtTime(s.updatedAt))}</span>
                  </button>
                `;
              })
              .join("")
          : `<div class="empty-state">No active chat sessions yet. Start one with + New or pass session_id to MCP tools.</div>`
      }
    </div>
  `;

  document.getElementById("btn-chat-new")?.addEventListener("click", () => {
    selectedSessionId = null;
    selectedSessionDetail = null;
    chatConfirmDeleteId = null;
    chatConfirmPrune = false;
    chatFeedback = null;
    chatNewDraft = null;
    renderChatsRail();
    renderChatViewer();
  });

  document.getElementById("btn-chat-prune")?.addEventListener("click", () => {
    if (!chatConfirmPrune) {
      chatConfirmPrune = true;
      renderChatsRail();
      return;
    }
    chatConfirmPrune = false;
    void pruneOldSessions();
  });

  document.getElementById("btn-chat-refresh")?.addEventListener("click", () => {
    chatConfirmPrune = false;
    void refreshSessions(true);
  });

  el.querySelectorAll<HTMLButtonElement>("[data-chat-select]").forEach((row) => {
    row.addEventListener("click", () => {
      const sid = row.dataset.chatSelect || null;
      if (!sid) return;
      selectedSessionId = sid;
      chatConfirmDeleteId = null;
      chatConfirmPrune = false;
      chatFeedback = null;
      renderChatsRail();
      void loadSessionHistory(sid);
    });
  });
}

function renderChatViewer() {
  const el = document.getElementById("chat-viewer");
  if (!el) return;

  const aliases = Object.keys(state.models);
  const defModel = state.defaultModel || aliases[0] || "";

  if (!selectedSessionId) {
    if (!chatNewDraft) {
      chatNewDraft = {
        id: `chat-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Math.random().toString(36).slice(2, 6)}`,
        model: defModel,
        system: "",
        prompt: "",
      };
    }
    const draft = chatNewDraft;
    const selectedNewModel = aliases.includes(draft.model) ? draft.model : defModel;
    el.innerHTML = `
      <div class="editor-head">
        <h2 class="sec-title">New Chat Session</h2>
      </div>
      <form id="new-chat-form" class="chat-composer">
        <div class="grid-2">
          <label>
            <span>Session ID</span>
            <input id="c-new-id" class="mono" type="text" placeholder="e.g. review-auth" value="${esc(draft.id)}" ${chatSending ? "disabled" : ""} required />
          </label>
          <label>
            <span>Model</span>
            <select id="c-new-model" ${chatSending ? "disabled" : ""}>
              ${aliases.map((a) => `<option value="${esc(a)}" ${a === selectedNewModel ? "selected" : ""}>${esc(a)}</option>`).join("")}
            </select>
          </label>
        </div>
        <label>
          <span>Fixed System Prompt (optional — locked across turns for prefix-cache)</span>
          <textarea id="c-new-system" rows="2" placeholder="e.g. You are a concise senior engineer reviewing code." ${chatSending ? "disabled" : ""}>${esc(draft.system)}</textarea>
        </label>
        <label>
          <span>Message</span>
          <textarea id="c-new-prompt" rows="4" placeholder="Enter your first message..." ${chatSending ? "disabled" : ""} required>${esc(draft.prompt)}</textarea>
        </label>
        <div class="chat-composer-bar">
          <div class="row-inline">
            <select id="c-new-effort" aria-label="Reasoning effort" ${chatSending ? "disabled" : ""}>
              <option value="" ${!chatDraftEffort ? "selected" : ""}>effort: default</option>
              ${(["low", "medium", "high", "xhigh", "max"] as const).map((e) => `<option value="${e}" ${chatDraftEffort === e ? "selected" : ""}>${e}</option>`).join("")}
            </select>
            ${chatFeedback ? `<span class="editor-status ${chatFeedback.type}">${esc(chatFeedback.text)}</span>` : ""}
          </div>
          <button id="btn-chat-start" type="submit" class="btn primary" ${chatSending ? "disabled" : ""}>${chatSending ? "Sending..." : "Start Session & Send"}</button>
        </div>
      </form>
    `;

    document.getElementById("new-chat-form")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const sid = (document.getElementById("c-new-id") as HTMLInputElement)?.value.trim() || "";
      const model = (document.getElementById("c-new-model") as HTMLSelectElement)?.value || defModel;
      const system = (document.getElementById("c-new-system") as HTMLTextAreaElement)?.value.trim() || "";
      const prompt = (document.getElementById("c-new-prompt") as HTMLTextAreaElement)?.value.trim() || "";
      const effort = ((document.getElementById("c-new-effort") as HTMLSelectElement)?.value || "") as Effort | "";
      chatDraftEffort = effort;
      chatNewDraft = { id: sid, model, system, prompt };
      if (!sid || !prompt) return;
      void sendChatMessage({ session_id: sid, prompt, model, system: system || undefined, reasoning_effort: effort || undefined });
    });
    // Keep unsent new-chat fields across re-renders (Refresh, send errors) instead of only capturing them on submit.
    const syncNewDraft = () => {
      chatNewDraft = {
        id: (document.getElementById("c-new-id") as HTMLInputElement | null)?.value ?? draft.id,
        model: (document.getElementById("c-new-model") as HTMLSelectElement | null)?.value ?? draft.model,
        system: (document.getElementById("c-new-system") as HTMLTextAreaElement | null)?.value ?? draft.system,
        prompt: (document.getElementById("c-new-prompt") as HTMLTextAreaElement | null)?.value ?? draft.prompt,
      };
    };
    for (const fid of ["c-new-id", "c-new-model", "c-new-system", "c-new-prompt"]) {
      document.getElementById(fid)?.addEventListener("input", syncNewDraft);
    }
    document.getElementById("c-new-prompt")?.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        (document.getElementById("new-chat-form") as HTMLFormElement | null)?.requestSubmit();
      }
    });
    return;
  }

  const summary = sessionsList.find((s) => s.session_id === selectedSessionId) || null;
  const detail = selectedSessionDetail?.session_id === selectedSessionId ? selectedSessionDetail : null;
  const modelName = detail?.model || summary?.model || defModel;
  const msgCount = detail ? detail.messages.length : summary?.messageCount ?? 0;
  const cachedTokens = detail ? detail.cachedTokens : summary?.cachedTokens ?? 0;
  const updatedAt = detail?.updatedAt || summary?.updatedAt || null;
  const attachedFiles = detail?.attached_files || summary?.attached_files || [];
  const fixedSystem = detail?.system ?? summary?.system ?? null;
  const confirmingDelete = chatConfirmDeleteId === selectedSessionId;
  // Preserve the reader's scroll position on re-renders that add no messages (polls, Clear/Delete toggles).
  const renderKey = `${selectedSessionId}:${detail ? detail.messages.length : -1}`;
  const prevBox = document.getElementById("chat-history-box");
  const keepScrollTop = prevBox && renderKey === chatRenderedKey ? prevBox.scrollTop : null;

  el.innerHTML = `
    <div class="editor-head">
      <div style="display:flex;flex-direction:column;gap:4px;min-width:0;">
        <h2 class="sec-title"><span class="mono-inline">${esc(selectedSessionId)}</span></h2>
        <div class="chat-meta-bar">
          <span class="tag tag-default">${esc(modelName || "default")}</span>
          <span class="tag">${msgCount} msgs</span>
          <span class="tag ${cachedTokens > 0 ? "tag-ok" : ""}">${esc(fmtTok(cachedTokens))} cached tok</span>
          ${attachedFiles.length ? `<span class="tag">${attachedFiles.length} file${attachedFiles.length === 1 ? "" : "s"} cached</span>` : ""}
          <span>Updated ${esc(fmtTime(updatedAt))}</span>
        </div>
      </div>
      <div class="editor-actions">
        <button id="btn-chat-reload" type="button" class="btn sm" ${chatSending || chatCompacting ? "disabled" : ""}>Refresh</button>
        ${msgCount > 4 ? `<button id="btn-chat-compact" type="button" class="btn sm" title="Compact older turns into a summary (keeps last 2 turns)" ${chatSending || chatCompacting ? "disabled" : ""}>${chatCompacting ? "Compacting..." : "Compact"}</button>` : ""}
        <button id="btn-chat-clear" type="button" class="btn sm" ${chatSending || chatCompacting ? "disabled" : ""}>Clear</button>
        ${
          confirmingDelete
            ? `<button id="btn-chat-del-confirm" type="button" class="btn sm danger-confirm" ${chatSending || chatCompacting ? "disabled" : ""}>Confirm delete?</button>
               <button id="btn-chat-del-cancel" type="button" class="btn sm ghost">Cancel</button>`
            : `<button id="btn-chat-del" type="button" class="btn sm danger" ${chatSending || chatCompacting ? "disabled" : ""}>Delete</button>`
        }
      </div>
    </div>

    ${
      fixedSystem || attachedFiles.length
        ? `<details id="chat-prefix-details" class="chat-prefix-details" ${chatPrefixOpen ? "open" : ""}>
             <summary><span class="chevron" aria-hidden="true"></span><span>Cached Prefix Context${fixedSystem ? " · fixed system" : ""}${attachedFiles.length ? ` · ${attachedFiles.length} attached file(s)` : ""}</span></summary>
             <div class="chat-prefix-body">
               ${fixedSystem ? `<div><div class="muted">Fixed System Prompt</div><pre class="chat-pre-compact">${esc(fixedSystem)}</pre></div>` : ""}
               ${attachedFiles.length ? `<div><div class="muted">Attached Files (deduplicated across turns)</div><pre class="chat-pre-compact">${esc(attachedFiles.join("\n"))}</pre></div>` : ""}
             </div>
           </details>`
        : ""
    }

    <div id="chat-history-box" class="chat-history" aria-live="polite">
      ${
        !detail
          ? `<div class="empty-state">Loading history...</div>`
          : detail.messages.length === 0
            ? `<div class="empty-state">Session has no messages yet. Send a message below.</div>`
            : detail.messages
                .map(
                  (m) => `
                  <div class="chat-msg ${m.role === "user" ? "user" : "assistant"}">
                    <div class="chat-msg-role">${esc(m.role)}</div>
                    <pre class="chat-msg-body">${esc(m.content)}</pre>
                  </div>`
                )
                .join("")
      }
    </div>

    <form id="chat-send-form" class="chat-composer">
      <textarea id="c-reply-prompt" rows="3" placeholder="Send a follow-up message in this prefix-cached session (Ctrl+Enter to send)..." ${chatSending ? "disabled" : ""} required>${esc(chatReplyDrafts[selectedSessionId] || "")}</textarea>
      <div class="chat-composer-bar">
        <div class="row-inline">
          <select id="c-reply-effort" aria-label="Reasoning effort" ${chatSending ? "disabled" : ""}>
            <option value="" ${!chatDraftEffort ? "selected" : ""}>effort: default</option>
            ${(["low", "medium", "high", "xhigh", "max"] as const).map((e) => `<option value="${e}" ${chatDraftEffort === e ? "selected" : ""}>${e}</option>`).join("")}
          </select>
          ${chatFeedback ? `<span class="editor-status ${chatFeedback.type}">${esc(chatFeedback.text)}</span>` : ""}
        </div>
        <button id="btn-chat-send" type="submit" class="btn primary" ${chatSending ? "disabled" : ""}>${chatSending ? "Sending..." : "Send"}</button>
      </div>
    </form>
  `;

  const historyBox = document.getElementById("chat-history-box");
  if (historyBox) {
    historyBox.scrollTop = keepScrollTop ?? historyBox.scrollHeight;
  }
  chatRenderedKey = renderKey;
  const prefixDetails = document.getElementById("chat-prefix-details") as HTMLDetailsElement | null;
  prefixDetails?.addEventListener("toggle", () => {
    chatPrefixOpen = prefixDetails.open;
  });

  const sid = selectedSessionId;
  document.getElementById("btn-chat-reload")?.addEventListener("click", () => {
    void loadSessionHistory(sid);
  });
  document.getElementById("btn-chat-compact")?.addEventListener("click", () => {
    void compactSelectedSession(sid);
  });
  document.getElementById("btn-chat-clear")?.addEventListener("click", () => {
    void clearSelectedSession(sid);
  });
  document.getElementById("btn-chat-del")?.addEventListener("click", () => {
    chatConfirmDeleteId = sid;
    renderChatViewer();
  });
  document.getElementById("btn-chat-del-cancel")?.addEventListener("click", () => {
    chatConfirmDeleteId = null;
    renderChatViewer();
  });
  document.getElementById("btn-chat-del-confirm")?.addEventListener("click", () => {
    chatConfirmDeleteId = null;
    void deleteSelectedSession(sid);
  });

  const promptEl = document.getElementById("c-reply-prompt") as HTMLTextAreaElement | null;
  promptEl?.addEventListener("input", () => {
    chatReplyDrafts[sid] = promptEl.value;
  });
  promptEl?.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
      ev.preventDefault();
      (document.getElementById("chat-send-form") as HTMLFormElement | null)?.requestSubmit();
    }
  });

  document.getElementById("chat-send-form")?.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const prompt = promptEl?.value.trim() || "";
    const effort = ((document.getElementById("c-reply-effort") as HTMLSelectElement)?.value || "") as Effort | "";
    chatDraftEffort = effort;
    chatReplyDrafts[sid] = prompt;
    if (!prompt || chatSending) return;
    void sendChatMessage({ session_id: sid, prompt, reasoning_effort: effort || undefined });
  });
}

function isChatComposerDirty(): boolean {
  const active = document.activeElement;
  const replyEl = document.getElementById("c-reply-prompt") as HTMLTextAreaElement | null;
  const newEl = document.getElementById("c-new-prompt") as HTMLTextAreaElement | null;
  const sysEl = document.getElementById("c-new-system") as HTMLTextAreaElement | null;
  if (replyEl && (active === replyEl || replyEl.value.trim().length > 0)) return true;
  if (newEl && (active === newEl || newEl.value.trim().length > 0)) return true;
  if (sysEl && (active === sysEl || sysEl.value.trim().length > 0)) return true;
  return false;
}

async function refreshSessions(loadDetail = false, fromPoll = false) {
  const seq = ++sessionsReqSeq;
  try {
    const res = await app.callServerTool({ name: "app_get_sessions", arguments: {} });
    if (seq !== sessionsReqSeq) return;
    const sc = res.structuredContent as { sessions?: SessionSummary[] } | undefined;
    if (res.isError || !Array.isArray(sc?.sessions)) {
      sessionsError = res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to load sessions";
    } else {
      sessionsList = sc.sessions;
      sessionsError = null;
      if (selectedSessionId && !sessionsList.some((s) => s.session_id === selectedSessionId)) {
        selectedSessionId = null;
        selectedSessionDetail = null;
      }
      if (!selectedSessionId && sessionsList.length > 0 && loadDetail && !selectedSessionDetail && !fromPoll) {
        selectedSessionId = sessionsList[0].session_id;
      }
    }
  } catch (err) {
    if (seq !== sessionsReqSeq) return;
    sessionsError = String(err);
  }
  renderChatsRail();
  if (fromPoll && isChatComposerDirty()) {
    return;
  }
  if (loadDetail && selectedSessionId) {
    // Poll: skip the history round-trip + re-render when the selected session has not changed.
    const summary = sessionsList.find((s) => s.session_id === selectedSessionId);
    if (
      fromPoll &&
      summary &&
      selectedSessionDetail?.session_id === selectedSessionId &&
      summary.updatedAt === selectedSessionDetail.updatedAt &&
      summary.messageCount === selectedSessionDetail.messages.length
    ) {
      return;
    }
    await loadSessionHistory(selectedSessionId);
  } else if (!fromPoll) {
    renderChatViewer();
  }
}

async function loadSessionHistory(sessionId: string) {
  const seq = ++historyReqSeq;
  try {
    const res = await app.callServerTool({
      name: "app_get_session_history",
      arguments: { session_id: sessionId },
    });
    if (seq !== historyReqSeq) return;
    const sc = res.structuredContent as { session?: SessionDetail } | undefined;
    if (res.isError || !sc?.session) {
      chatFeedback = {
        type: "err",
        text: res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to load session history",
      };
    } else if (selectedSessionId === sessionId) {
      selectedSessionDetail = sc.session;
    }
  } catch (err) {
    if (seq !== historyReqSeq) return;
    chatFeedback = { type: "err", text: String(err) };
  }
  renderChatViewer();
}

async function pruneOldSessions() {
  if (chatPruning) return;
  chatPruning = true;
  renderChatsRail();
  try {
    const res = await app.callServerTool({
      name: "app_prune_sessions",
      arguments: {},
    });
    const sc = res.structuredContent as
      | { prunedCount?: number; skippedActive?: number; ttlHours?: number; sessions?: SessionSummary[] }
      | undefined;
    if (res.isError) {
      showBanner("err", res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to prune old sessions");
    } else {
      if (Array.isArray(sc?.sessions)) sessionsList = sc.sessions;
      if (selectedSessionId && !sessionsList.some((s) => s.session_id === selectedSessionId)) {
        selectedSessionId = sessionsList[0]?.session_id || null;
        selectedSessionDetail = null;
      }
      const n = Number(sc?.prunedCount) || 0;
      const ttl = sc?.ttlHours ?? 24;
      const skipped = Number(sc?.skippedActive) || 0;
      const skipNote = skipped > 0 ? ` (${skipped} active skipped)` : "";
      showBanner(
        "ok",
        n > 0
          ? `Pruned ${n} inactive session${n === 1 ? "" : "s"} older than ${ttl}h${skipNote}`
          : `No inactive sessions older than ${ttl}h${skipNote}`
      );
    }
  } catch (err) {
    showBanner("err", `Failed to prune sessions: ${String(err)}`);
  }
  chatPruning = false;
  renderChatsRail();
  if (selectedSessionId && !selectedSessionDetail) {
    await loadSessionHistory(selectedSessionId);
  } else {
    renderChatViewer();
  }
}

async function compactSelectedSession(sessionId: string) {
  if (chatCompacting || chatSending) return;
  chatCompacting = true;
  chatFeedback = null;
  renderChatViewer();
  try {
    const res = await app.callServerTool({
      name: "app_compact_session",
      arguments: { session_id: sessionId },
    });
    const sc = res.structuredContent as
      | {
          compacted?: boolean;
          reason?: string;
          beforeMessages?: number;
          afterMessages?: number;
          savedChars?: number;
          mode?: string;
          session?: SessionDetail;
          sessions?: SessionSummary[];
        }
      | undefined;
    if (res.isError) {
      chatFeedback = {
        type: "err",
        text: res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to compact session",
      };
    } else {
      if (Array.isArray(sc?.sessions)) sessionsList = sc.sessions;
      if (sc?.session && selectedSessionId === sessionId) selectedSessionDetail = sc.session;
      if (sc?.compacted) {
        const saved = sc.savedChars ? `, saved ${fmtBytes(sc.savedChars)}` : "";
        const msg = `Compacted ${sc.beforeMessages} -> ${sc.afterMessages} msgs${saved}`;
        chatFeedback = { type: "ok", text: msg };
        showBanner("ok", `${msg} in "${sessionId}"`);
      } else {
        chatFeedback = { type: "ok", text: sc?.reason || "Session is already compact" };
      }
    }
  } catch (err) {
    chatFeedback = { type: "err", text: String(err) };
  }
  chatCompacting = false;
  renderChatsRail();
  renderChatViewer();
  void refreshUsage();
}

async function clearSelectedSession(sessionId: string) {
  try {
    const res = await app.callServerTool({
      name: "app_clear_session",
      arguments: { session_id: sessionId },
    });
    const sc = res.structuredContent as { session?: SessionDetail; sessions?: SessionSummary[] } | undefined;
    if (res.isError) {
      chatFeedback = {
        type: "err",
        text: res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to clear session",
      };
    } else {
      if (Array.isArray(sc?.sessions)) sessionsList = sc.sessions;
      if (sc?.session && selectedSessionId === sessionId) selectedSessionDetail = sc.session;
      chatFeedback = { type: "ok", text: `Cleared "${sessionId}"` };
      showBanner("ok", `Cleared session "${sessionId}"`);
    }
  } catch (err) {
    chatFeedback = { type: "err", text: String(err) };
  }
  renderChatsRail();
  renderChatViewer();
}

async function deleteSelectedSession(sessionId: string) {
  try {
    const res = await app.callServerTool({
      name: "app_delete_session",
      arguments: { session_id: sessionId },
    });
    const sc = res.structuredContent as { sessions?: SessionSummary[] } | undefined;
    if (res.isError) {
      showBanner("err", res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to delete session");
      return;
    }
    if (Array.isArray(sc?.sessions)) sessionsList = sc.sessions;
    if (selectedSessionId === sessionId) {
      selectedSessionId = sessionsList[0]?.session_id || null;
      selectedSessionDetail = null;
    }
    chatFeedback = null;
    showBanner("ok", `Deleted session "${sessionId}"`);
    renderChatsRail();
    if (selectedSessionId) {
      await loadSessionHistory(selectedSessionId);
    } else {
      renderChatViewer();
    }
  } catch (err) {
    showBanner("err", `Failed to delete "${sessionId}": ${String(err)}`);
  }
}

async function sendChatMessage(params: {
  session_id: string;
  prompt: string;
  model?: string;
  system?: string;
  reasoning_effort?: Effort;
}) {
  if (chatSending) return;
  chatSending = true;
  chatFeedback = null;
  renderChatViewer();
  try {
    const res = await app.callServerTool({
      name: "app_send_session_message",
      arguments: params,
    });
    const sc = res.structuredContent as
      | {
          session?: SessionDetail;
          sessions?: SessionSummary[];
          usage?: UsageRecord | null;
          committed?: boolean;
        }
      | undefined;
    if (res.isError || !sc?.session || sc.committed === false) {
      // Empty reply (e.g. reasoning exhausted max_tokens) is not persisted: keep the draft so the user can retry.
      if (sc?.session) {
        if (Array.isArray(sc.sessions)) sessionsList = sc.sessions;
        selectedSessionId = sc.session.session_id;
        selectedSessionDetail = sc.session;
      }
      chatFeedback = {
        type: "err",
        text: res.content?.[0]?.type === "text" ? res.content[0].text.slice(0, 400) : "Failed to send message",
      };
    } else {
      if (Array.isArray(sc.sessions)) sessionsList = sc.sessions;
      selectedSessionId = sc.session.session_id;
      selectedSessionDetail = sc.session;
      delete chatReplyDrafts[params.session_id];
      delete chatReplyDrafts[sc.session.session_id];
      chatNewDraft = null;
      const cached = sc.usage?.cachedTokens ? ` (${fmtTok(sc.usage.cachedTokens)} cached)` : "";
      chatFeedback = { type: "ok", text: `Reply received${cached}` };
    }
  } catch (err) {
    chatFeedback = { type: "err", text: String(err) };
  }
  chatSending = false;
  renderChatsRail();
  renderChatViewer();
  void refreshUsage();
}

async function refreshUsage() {
  try {
    const res = await app.callServerTool({ name: "app_get_usage", arguments: { limit: 60 } });
    const sc = res.structuredContent as UsageData | undefined;
    if (res.isError || !sc?.summary) {
      usageError = res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to load usage";
    } else {
      usage = sc;
      usageError = null;
    }
  } catch (err) {
    usageError = String(err);
  }
  renderUsage();
  renderHeaderPill();
}

async function refreshJobs() {
  try {
    const res = await app.callServerTool({ name: "app_get_jobs", arguments: { limit: 30 } });
    const sc = res.structuredContent as JobsData | undefined;
    if (res.isError || !sc?.jobs) {
      jobsError = res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to load jobs";
    } else {
      jobsData = sc;
      jobsError = null;
    }
  } catch (err) {
    jobsError = String(err);
  }
  renderJobs();
  renderHeaderPill();
}

async function refreshConfig(resetForm = false) {
  const credentialRevision = gatewayCredentialsRevision;
  try {
    const res = await app.callServerTool({
      name: "app_get_config",
      arguments: {},
    });
    if (res.isError) {
      showBanner("err", res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to load config");
      return;
    }
    const sc = res.structuredContent as GatewaysConfig | undefined;
    if (sc && sc.models) {
      state = credentialRevision === gatewayCredentialsRevision
        ? sc
        : { ...sc, gatewayCredentials: state.gatewayCredentials };
      if (selectedAlias && !state.models[selectedAlias]) {
        selectedAlias = null;
      }
      if (!selectedAlias && !formInitialized) {
        selectedAlias = state.defaultModel || Object.keys(state.models)[0] || null;
      }
      renderDefaults();
      renderModelsList();
      if (!formInitialized || resetForm) {
        if (!selectedAlias && Object.keys(state.models).length > 0 && resetForm) {
          selectedAlias = state.defaultModel || Object.keys(state.models)[0] || null;
        }
        renderModelForm();
        formInitialized = true;
      } else {
        renderGatewayCredentials();
      }
      renderHeaderPill();
    }
  } catch (err) {
    showBanner("err", `Failed to load config: ${String(err)}`);
  }
}

async function saveDefaults() {
  const defModel = (document.getElementById("g-default-model") as HTMLSelectElement).value;
  const defMax = Number((document.getElementById("g-default-max") as HTMLInputElement).value) || 128000;
  const defEffort = (document.getElementById("g-default-effort") as HTMLSelectElement).value as Effort;
  try {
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
    await refreshConfig(false);
    showBanner("ok", "Global defaults saved");
  } catch (err) {
    showBanner("err", `Failed to save defaults: ${String(err)}`);
  }
}

let savingModelForm = false;

function readBooleanOption(id: string): boolean | null {
  const value = (document.getElementById(id) as HTMLSelectElement).value;
  return value ? value === "true" : null;
}

async function saveModelForm(e: Event) {
  e.preventDefault();
  if (savingModelForm) return;
  savingModelForm = true;
  const alias = (document.getElementById("f-alias") as HTMLInputElement).value.trim();
  const model = (document.getElementById("f-model") as HTMLInputElement).value.trim() || alias;
  const baseUrl = (document.getElementById("f-baseurl") as HTMLInputElement).value.trim();
  const apiType = (document.getElementById("f-api-type") as HTMLSelectElement).value;
  const apiKey = (document.getElementById("f-apikey") as HTMLInputElement).value.trim();
  const ctxRaw = (document.getElementById("f-ctx") as HTMLInputElement).value.trim();
  const maxRaw = (document.getElementById("f-max") as HTMLInputElement).value.trim();
  const maxBytesRaw = (document.getElementById("f-max-bytes") as HTMLInputElement).value.trim();
  const maxPromptRaw = (document.getElementById("f-max-prompt") as HTMLInputElement).value.trim();
  const effort = (document.getElementById("f-effort") as HTMLSelectElement).value;
  const fallbackItems = (document.getElementById("f-fallback") as HTMLInputElement).value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const fallbackModel =
    fallbackItems.length > 1
      ? fallbackItems
      : fallbackItems.length === 1
        ? fallbackItems[0]
        : null;
  const desc = (document.getElementById("f-desc") as HTMLInputElement).value.trim();
  const pricingRaw = (document.getElementById("f-pricing") as HTMLInputElement).value.trim();
  const isDefault = (document.getElementById("f-default") as HTMLInputElement).checked;

  if (!alias || !baseUrl) {
    savingModelForm = false;
    editorFeedback = { alias: selectedAlias, type: "err", text: "Alias and Base URL are required" };
    updateEditorInlineStatus();
    return;
  }

  try {
    const res = await app.callServerTool({
      name: "app_save_model",
      arguments: {
        alias,
        previousAlias: selectedAlias,
        model,
        baseUrl,
        apiType,
        ...(apiKeyDirty && apiKey
          ? { apiKey }
          : !selectedAlias && apiKey
            ? { apiKey }
            : {}),
        contextWindow: ctxRaw ? Number(ctxRaw) : null,
        defaultMaxTokens: maxRaw ? Number(maxRaw) : null,
        maxRequestBytes: maxBytesRaw ? Number(maxBytesRaw) : null,
        maxPromptTokens: maxPromptRaw ? Number(maxPromptRaw) : null,
        defaultReasoningEffort: effort || null,
        fallbackModel,
        pricing: pricingRaw || null,
        description: desc || "",
        promptCacheKey: readBooleanOption("f-prompt-cache-key"),
        keepWarm: readBooleanOption("f-keep-warm"),
        streamUsage: readBooleanOption("f-stream-usage"),
        noCache: readBooleanOption("f-no-cache"),
        setAsDefault: isDefault,
      },
    });

    if (res.isError) {
      const msg = res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to save model";
      editorFeedback = { alias: selectedAlias, type: "err", text: msg };
      updateEditorInlineStatus();
      return;
    }
    delete testStatus[alias];
    selectedAlias = alias;
    confirmDeleteAlias = null;
    editorFeedback = { alias, type: "ok", text: `Saved "${alias}"` };
    await refreshConfig(true);
  } catch (err) {
    editorFeedback = { alias: selectedAlias, type: "err", text: `Failed to save model: ${String(err)}` };
    updateEditorInlineStatus();
  } finally {
    savingModelForm = false;
  }
}

async function deleteModel(alias: string) {
  try {
    const res = await app.callServerTool({
      name: "app_delete_model",
      arguments: { alias },
    });
    if (res.isError) {
      showBanner("err", res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to delete");
      return;
    }
    delete testStatus[alias];
    const wasSelected = selectedAlias === alias;
    if (wasSelected) {
      selectedAlias = null;
      editorFeedback = null;
    }
    await refreshConfig(wasSelected);
    showBanner("ok", `Deleted "${alias}"`);
  } catch (err) {
    showBanner("err", `Failed to delete "${alias}": ${String(err)}`);
  }
}

async function testModel(alias: string) {
  if (editorFeedback?.alias === alias) {
    editorFeedback = null;
  }
  testStatus[alias] = { busy: true, text: "Testing connection..." };
  renderModelsList();
  if (selectedAlias === alias) updateEditorInlineStatus();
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
  renderModelsList();
  if (selectedAlias === alias) updateEditorInlineStatus();
  void refreshUsage();
}

async function runHealthCheckAll() {
  if (healthBusy) return;
  healthBusy = true;
  healthError = null;
  renderHealth();
  renderModelsList();
  try {
    const res = await app.callServerTool({
      name: "app_test_all_models",
      arguments: {},
    });
    const sc = res.structuredContent as HealthReport | undefined;
    if (res.isError || !sc?.results) {
      healthError = res.content?.[0]?.type === "text" ? res.content[0].text : "Health check failed";
    } else {
      healthReport = sc;
      for (const item of sc.results) {
        if (editorFeedback?.alias === item.alias) {
          editorFeedback = null;
        }
        testStatus[item.alias] = {
          ok: item.ok,
          busy: false,
          text: item.ok
            ? `OK (${item.latencyMs}ms): ${item.reply || "OK"}`
            : `${item.status === "no_key" ? "No API key" : item.error || "Error"}`,
        };
      }
      showBanner(
        sc.summary.failed === 0 ? "ok" : "err",
        `Health check: ${sc.summary.ok}/${sc.summary.total} OK (${sc.summary.failed} failed, ${sc.summary.noKey} no key)`
      );
    }
  } catch (err) {
    healthError = String(err);
  }
  healthBusy = false;
  renderHealth();
  renderModelsList();
  updateEditorInlineStatus();
  renderHeaderPill();
  void refreshUsage();
}

app.ontoolinput = () => {};
app.ontoolresult = () => {
  void refreshConfig(false);
  void refreshJobs();
  void refreshUsage();
  if (activeTab === "chats") {
    void refreshSessions(Boolean(selectedSessionId), true);
  }
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  mountShell();
  renderHealth();
  renderJobs();
  renderUsage();
  renderChatsRail();
  renderChatViewer();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await Promise.all([refreshConfig(true), refreshJobs(), refreshUsage(), refreshSessions(false, true)]);
  setInterval(() => {
    if (document.visibilityState !== "hidden") {
      void refreshJobs();
      void refreshUsage();
      if (activeTab === "chats" && !chatSending && !chatCompacting && !chatPruning) {
        void refreshSessions(Boolean(selectedSessionId), true);
      }
    }
  }, 15_000);
}

void boot();
