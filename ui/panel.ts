import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

type Effort = "low" | "medium" | "high" | "xhigh";
type TabId = "models" | "monitoring";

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
  maxRequestBytes?: number | null;
  maxPromptTokens?: number | null;
  pricing?: unknown;
}

interface GatewaysConfig {
  defaultModel: string;
  defaultMaxTokens: number;
  defaultReasoningEffort: Effort;
  models: Record<string, ModelConfig>;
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
}

interface UsageRecord {
  ts: string;
  source?: string;
  jobId?: string | null;
  model?: string;
  upstreamModel?: string;
  hasUsage?: boolean;
  promptTokens?: number;
  cachedTokens?: number;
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
let testStatus: Record<string, { ok?: boolean; text: string; busy?: boolean }> = {};
let banner: { type: "ok" | "err"; text: string } | null = null;
let usage: UsageData | null = null;
let usageError: string | null = null;
let hideTestsInUsage = false;
let healthReport: HealthReport | null = null;
let healthBusy = false;
let healthError: string | null = null;
let jobsData: JobsData | null = null;
let jobsError: string | null = null;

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
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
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

function fmtPriceBadge(text?: string): string {
  if (!text) return "price n/a";
  if (text === "0/0/0") return "Free";
  return `$ ${text}`;
}

function mountShell() {
  const root = document.getElementById("app")!;
  root.innerHTML = `
    <div class="wrap">
      <header class="top">
        <div>
          <h1>External Models &amp; Gateways</h1>
          <p class="sub">Manage OpenAI-compatible providers, limits, health checks, jobs &amp; spend</p>
        </div>
        <div class="top-right">
          <span id="header-pill" class="pill">Loading...</span>
          <button id="btn-new" class="btn primary">+ Add Provider / Model</button>
        </div>
      </header>

      <nav class="tabs" role="tablist">
        <button id="tab-btn-models" class="tab active" role="tab" data-tab="models">Models &amp; Gateways</button>
        <button id="tab-btn-monitoring" class="tab" role="tab" data-tab="monitoring">Monitoring</button>
      </nav>

      <div id="banner-slot"></div>

      <div id="tab-models" class="pane">
        <section id="defaults-card" class="card defaults"></section>
        <div class="split">
          <section id="models-list-card" class="card list-card"></section>
          <section id="model-form-card" class="card form-card"></section>
        </div>
      </div>

      <div id="tab-monitoring" class="pane hidden">
        <section id="health-card" class="card"></section>
        <section id="jobs-card" class="card"></section>
        <section id="usage-card" class="card"></section>
      </div>
    </div>
  `;

  document.getElementById("btn-new")?.addEventListener("click", () => {
    selectedAlias = null;
    activeTab = "models";
    renderTabs();
    renderModelsList();
    renderModelForm();
  });

  root.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = (btn.dataset.tab as TabId) || "models";
      renderTabs();
      if (activeTab === "monitoring") {
        void refreshJobs();
        void refreshUsage();
      }
    });
  });
}

function renderTabs() {
  document.getElementById("tab-btn-models")?.classList.toggle("active", activeTab === "models");
  document.getElementById("tab-btn-monitoring")?.classList.toggle("active", activeTab === "monitoring");
  document.getElementById("tab-models")?.classList.toggle("hidden", activeTab !== "models");
  document.getElementById("tab-monitoring")?.classList.toggle("hidden", activeTab !== "monitoring");
}

function renderBanner() {
  const el = document.getElementById("banner-slot");
  if (!el) return;
  el.innerHTML = banner ? `<div class="banner ${banner.type}">${esc(banner.text)}</div>` : "";
}

function renderHeaderPill() {
  const el = document.getElementById("header-pill");
  if (!el) return;
  const parts: string[] = [];
  if (usage?.summary) {
    parts.push(`Today: ${fmtUsd(usage.summary.today.costUsd)}`);
  }
  const activeJobs = jobsData?.activeCount ?? 0;
  if (activeJobs > 0) {
    parts.push(`${activeJobs} running`);
  }
  if (healthReport) {
    parts.push(`Health: ${healthReport.summary.ok}/${healthReport.summary.total}`);
  }
  el.textContent = parts.length ? parts.join(" · ") : `${Object.keys(state.models).length} models`;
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
  const el = document.getElementById("defaults-card");
  if (!el) return;
  const aliases = Object.keys(state.models);
  el.innerHTML = `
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
  `;
  document.getElementById("btn-save-defaults")?.addEventListener("click", () => {
    void saveDefaults();
  });
}

function renderModelsList() {
  const el = document.getElementById("models-list-card");
  if (!el) return;
  const aliases = Object.keys(state.models);
  el.innerHTML = `
    <div class="item-head">
      <div class="card-title">Configured Models (${aliases.length})</div>
      <button id="btn-list-check-all" class="btn sm" ${healthBusy ? "disabled" : ""}>${healthBusy ? "Checking..." : "Health Check All"}</button>
    </div>
    <div class="list">
      ${aliases.map((a) => {
        const m = state.models[a];
        const active = a === selectedAlias;
        const isDef = a === state.defaultModel;
        const effort = m.defaultReasoningEffort || state.defaultReasoningEffort;
        const st = testStatus[a];
        const priceText = state._pricing?.[a]?.text;
        return `
          <div class="item ${active ? "active" : ""}" data-select="${esc(a)}">
            <div class="item-head">
              <strong>${esc(a)}</strong>
              <div class="badges">
                ${isDef ? `<span class="badge accent">default</span>` : ""}
                <span class="badge">${esc(fmtCtx(m.contextWindow))}</span>
                <span class="badge">${esc(effort)}</span>
                ${m.maxRequestBytes ? `<span class="badge warn" title="Max HTTP request body bytes">&le;${esc(fmtBytes(m.maxRequestBytes))}</span>` : ""}
                <span class="badge ${priceText === "0/0/0" ? "ok" : ""}" title="USD per 1M tokens: input/cached/output">${esc(fmtPriceBadge(priceText))}</span>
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
  `;

  document.getElementById("btn-list-check-all")?.addEventListener("click", () => {
    void runHealthCheckAll();
  });
  el.querySelectorAll<HTMLElement>("[data-select]").forEach((row) => {
    row.addEventListener("click", (ev) => {
      if ((ev.target as HTMLElement).closest("button")) return;
      selectedAlias = row.dataset.select || null;
      renderModelsList();
      renderModelForm();
    });
  });
  el.querySelectorAll<HTMLButtonElement>("[data-test]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const a = btn.dataset.test;
      if (a) void testModel(a);
    });
  });
  el.querySelectorAll<HTMLButtonElement>("[data-del]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const a = btn.dataset.del;
      if (a) void deleteModel(a);
    });
  });
}

function renderModelForm() {
  const el = document.getElementById("model-form-card");
  if (!el) return;
  const current: ModelConfig & { alias: string } =
    selectedAlias && state.models[selectedAlias]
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

  const pricingMeta = selectedAlias ? state._pricing?.[selectedAlias] : undefined;
  const pricingVal = pricingMeta?.source === "config" ? pricingMeta.text : "";
  const pricingPlaceholder =
    pricingMeta?.source === "description" && pricingMeta.text
      ? `From description: ${pricingMeta.text} (leave blank to inherit)`
      : "e.g. 2/0.10/10; >272K: 4/0.20/15  (or 'free')";

  el.innerHTML = `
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
          <span>Max Request Bytes (optional)</span>
          <input id="f-max-bytes" type="number" min="1024" step="1000" placeholder="e.g. 8000 for eide.pro" value="${esc(current.maxRequestBytes ?? "")}" />
        </label>
        <label>
          <span>Max Prompt Tokens (optional)</span>
          <input id="f-max-prompt" type="number" min="1024" step="10000" placeholder="default: 80% of context" value="${esc(current.maxPromptTokens ?? "")}" />
        </label>
      </div>
      <div class="grid-2">
        <label>
          <span>Fallback Model (optional)</span>
          <input id="f-fallback" type="text" placeholder="e.g. gpt-6.2-sol-free" value="${esc(current.fallbackModel ?? "")}" />
        </label>
        <label>
          <span>Description / Notes</span>
          <input id="f-desc" type="text" placeholder="1M context, $2/$10..." value="${esc(current.description ?? "")}" />
        </label>
      </div>
      <label>
        <span>Pricing (USD per 1M tokens: input/cached/output; optional long-context tiers)</span>
        <input id="f-pricing" type="text" placeholder="${esc(pricingPlaceholder)}" value="${esc(pricingVal)}" />
      </label>
      <label class="check">
        <input id="f-default" type="checkbox" ${selectedAlias === state.defaultModel ? "checked" : ""} />
        <span>Set as default model</span>
      </label>
      <div class="row-end">
        <button type="submit" class="btn primary">Save Model</button>
      </div>
    </form>
  `;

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
}

function renderHealth() {
  const el = document.getElementById("health-card");
  if (!el) return;
  const r = healthReport;
  const rows = (r?.results || [])
    .map((item) => {
      const badgeCls = item.status === "ok" ? "ok" : item.status === "no_key" ? "warn" : "err";
      const badgeText = item.status === "ok" ? "OK" : item.status === "no_key" ? "No Key" : "Error";
      const detail = item.status === "ok" ? item.reply || "OK" : item.error || "";
      return `
        <tr>
          <td><strong>${esc(item.alias)}</strong></td>
          <td class="muted">${esc(item.baseUrl)}</td>
          <td><span class="badge ${badgeCls}">${badgeText}</span></td>
          <td class="num">${item.latencyMs ? `${item.latencyMs} ms` : "—"}</td>
          <td class="wrap-cell">${esc(detail)}</td>
        </tr>`;
    })
    .join("");

  el.innerHTML = `
    <div class="item-head">
      <div class="row-inline">
        <div class="card-title">Model Health Check</div>
        ${r
          ? `<span class="badge ${r.summary.failed === 0 && r.summary.noKey === 0 ? "ok" : r.summary.ok > 0 ? "warn" : "err"}">${r.summary.ok}/${r.summary.total} OK</span>
             <span class="muted">Last checked ${esc(fmtTime(r.checkedAt))}</span>`
          : `<span class="muted">Ping all configured gateways concurrently</span>`}
      </div>
      <button id="btn-health-all" class="btn primary sm" ${healthBusy ? "disabled" : ""}>${healthBusy ? "Checking all..." : "Health Check All"}</button>
    </div>
    ${healthError ? `<div class="banner err">${esc(healthError)}</div>` : ""}
    ${r
      ? `<div class="table-wrap">
           <table class="usage">
             <thead><tr><th>Model</th><th>Endpoint</th><th>Status</th><th class="num">Latency</th><th>Details</th></tr></thead>
             <tbody>${rows || `<tr><td colspan="5" class="muted">No models configured.</td></tr>`}</tbody>
           </table>
         </div>`
      : ""}
  `;

  document.getElementById("btn-health-all")?.addEventListener("click", () => {
    void runHealthCheckAll();
  });
}

function renderJobs() {
  const el = document.getElementById("jobs-card");
  if (!el) return;
  const list = jobsData?.jobs || [];
  const rows = list
    .map((j) => {
      const cls = j.status === "done" ? "ok" : j.status === "running" ? "accent" : "err";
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
          <td><code>${esc(j.id)}</code></td>
          <td>${esc(j.model)}</td>
          <td><span class="badge ${cls}">${esc(j.status)}</span></td>
          <td>${esc(fmtTime(j.startedAt))}</td>
          <td class="num">${j.elapsedSec.toFixed(1)}s</td>
          <td class="num">${j.costUsd !== null ? esc(fmtUsd(j.costUsd)) : "—"}</td>
          <td class="wrap-cell muted">${esc(outInfo)}</td>
        </tr>`;
    })
    .join("");

  el.innerHTML = `
    <div class="item-head">
      <div class="row-inline">
        <div class="card-title">Background Jobs</div>
        ${jobsData ? `<span class="badge ${jobsData.activeCount > 0 ? "accent" : ""}">${jobsData.activeCount} running · ${list.length} recent</span>` : ""}
      </div>
      <button id="btn-jobs-refresh" class="btn sm">Refresh</button>
    </div>
    ${jobsError ? `<div class="banner err">${esc(jobsError)}</div>` : ""}
    <div class="table-wrap">
      <table class="usage">
        <thead><tr><th>Job ID</th><th>Model</th><th>Status</th><th>Started</th><th class="num">Dur</th><th class="num">Cost</th><th>Output</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="7" class="muted">No background jobs recorded.</td></tr>`}</tbody>
      </table>
    </div>
  `;

  document.getElementById("btn-jobs-refresh")?.addEventListener("click", () => {
    void refreshJobs();
  });
}

function statCard(label: string, b?: UsageBucket): string {
  if (!b) return "";
  const extra: string[] = [];
  if (b.unpriced) extra.push(`${b.unpriced} unpriced`);
  if (b.missingUsage) extra.push(`${b.missingUsage} no-usage`);
  const suffix = extra.length ? ` · ${extra.join(", ")}` : "";
  return `
    <div class="stat">
      <div class="stat-label">${esc(label)}</div>
      <div class="stat-value">${esc(fmtUsd(b.costUsd))}</div>
      <div class="stat-sub">${b.requests} req · ${esc(fmtTok(b.promptTokens))} in (${esc(fmtTok(b.cachedTokens))} cached) / ${esc(fmtTok(b.completionTokens))} out${esc(suffix)}</div>
    </div>`;
}

function renderUsage() {
  const el = document.getElementById("usage-card");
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
          <td>${esc(fmtTime(r.ts))}</td>
          <td title="${esc(r.upstreamModel || "")}">${esc(r.model || "?")}</td>
          <td>${esc(r.source || "")}${r.jobId ? ` <span class="muted">${esc(r.jobId)}</span>` : ""}</td>
          <td class="num">${r.hasUsage === false ? "—" : esc(fmtTok(r.promptTokens)) + cached}</td>
          <td class="num">${r.hasUsage === false ? "—" : esc(fmtTok(r.completionTokens)) + reasoning}</td>
          <td class="num">${esc(fmtUsd(r.costUsd ?? null))}${tier}</td>
          <td class="num">${r.elapsedSec !== undefined ? esc(r.elapsedSec.toFixed(1)) + "s" : ""}</td>
        </tr>`;
    })
    .join("");
  el.innerHTML = `
    <div class="item-head">
      <div class="card-title">Spend &amp; Token Usage</div>
      <div class="row-inline">
        <label class="check" style="font-size:11px">
          <input id="chk-hide-tests" type="checkbox" ${hideTestsInUsage ? "checked" : ""} />
          <span>Hide tests/healthchecks</span>
        </label>
        <button id="btn-usage-refresh" class="btn sm">Refresh</button>
      </div>
    </div>
    ${usageError ? `<div class="banner err">${esc(usageError)}</div>` : ""}
    ${s
      ? `<div class="stats">
          ${statCard("Session", s.session)}
          ${statCard("Today", s.today)}
          ${statCard("Last 7 days", s.last7d)}
          ${statCard("All time", s.all)}
        </div>
        ${byModel.length
          ? `<div class="badges">${byModel
              .map(([m, b]) => `<span class="badge">${esc(m)}: ${esc(fmtUsd(b.costUsd))} · ${b.requests} req</span>`)
              .join("")}</div>`
          : ""}
        <div class="table-wrap">
          <table class="usage">
            <thead><tr><th>Time</th><th>Model</th><th>Source</th><th class="num">In</th><th class="num">Out</th><th class="num">Cost</th><th class="num">Dur</th></tr></thead>
            <tbody>${rows || `<tr><td colspan="7" class="muted">No requests recorded yet.</td></tr>`}</tbody>
          </table>
        </div>`
      : `<div class="muted">Loading usage...</div>`}
  `;
  document.getElementById("btn-usage-refresh")?.addEventListener("click", () => {
    void refreshUsage();
  });
  document.getElementById("chk-hide-tests")?.addEventListener("change", (ev) => {
    hideTestsInUsage = (ev.target as HTMLInputElement).checked;
    renderUsage();
  });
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
    renderDefaults();
    renderModelsList();
    if (!formInitialized || resetForm) {
      renderModelForm();
      formInitialized = true;
    }
    renderHeaderPill();
  }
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
  await refreshConfig(false);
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
  const maxBytesRaw = (document.getElementById("f-max-bytes") as HTMLInputElement).value.trim();
  const maxPromptRaw = (document.getElementById("f-max-prompt") as HTMLInputElement).value.trim();
  const effort = (document.getElementById("f-effort") as HTMLSelectElement).value;
  const fallback = (document.getElementById("f-fallback") as HTMLInputElement).value.trim();
  const desc = (document.getElementById("f-desc") as HTMLInputElement).value.trim();
  const pricingRaw = (document.getElementById("f-pricing") as HTMLInputElement).value.trim();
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
      maxRequestBytes: maxBytesRaw ? Number(maxBytesRaw) : null,
      maxPromptTokens: maxPromptRaw ? Number(maxPromptRaw) : null,
      defaultReasoningEffort: effort || null,
      fallbackModel: fallback || null,
      pricing: pricingRaw || null,
      description: desc || "",
      setAsDefault: isDefault,
    },
  });

  if (res.isError) {
    showBanner("err", res.content?.[0]?.type === "text" ? res.content[0].text : "Failed to save model");
    return;
  }
  selectedAlias = alias;
  await refreshConfig(true);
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
  const wasSelected = selectedAlias === alias;
  if (wasSelected) selectedAlias = null;
  await refreshConfig(wasSelected);
  showBanner("ok", `Deleted "${alias}"`);
}

async function testModel(alias: string) {
  testStatus[alias] = { busy: true, text: "Testing..." };
  renderModelsList();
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
  renderHeaderPill();
  void refreshUsage();
}

app.ontoolinput = () => {};
app.ontoolresult = () => {
  void refreshConfig(false);
  void refreshJobs();
  void refreshUsage();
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
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  await Promise.all([refreshConfig(true), refreshJobs(), refreshUsage()]);
  setInterval(() => {
    if (document.visibilityState !== "hidden") {
      void refreshJobs();
      void refreshUsage();
    }
  }, 15_000);
}

void boot();
