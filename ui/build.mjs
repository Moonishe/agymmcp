import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const res = await esbuild.build({
  entryPoints: [path.join(__dirname, "panel.ts")],
  bundle: true,
  minify: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  write: false,
});

const js = res.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>External Models</title>
<style>
  :root {
    color-scheme: light dark;
    --canvas: var(--color-background-primary, Canvas);
    --ink: var(--color-text-primary, CanvasText);
    --muted: var(--color-text-secondary, color-mix(in srgb, var(--ink) 62%, var(--canvas)));
    --surface: var(--color-background-secondary, color-mix(in srgb, var(--ink) 4%, var(--canvas)));
    --surface-2: var(--color-background-tertiary, color-mix(in srgb, var(--ink) 8%, var(--canvas)));
    --line: var(--color-border-primary, color-mix(in srgb, var(--ink) 14%, var(--canvas)));
    --focus: var(--color-ring-primary, Highlight);
    --selected: color-mix(in srgb, var(--focus) 12%, var(--canvas));
    --action: var(--color-background-inverse, var(--ink));
    --on-action: var(--color-text-inverse, var(--canvas));
    --ok: var(--color-text-success, color-mix(in srgb, green 72%, var(--ink)));
    --warn: var(--color-text-warning, color-mix(in srgb, darkorange 78%, var(--ink)));
    --err: var(--color-text-danger, color-mix(in srgb, crimson 78%, var(--ink)));
    --font-ui: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
    --radius: 6px;
  }

  *, *::before, *::after { box-sizing: border-box; }

  body {
    margin: 0;
    padding: 12px 16px 20px;
    background: var(--canvas);
    color: var(--ink);
    font-family: var(--font-ui);
    font-size: 13px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }

  .hidden { display: none !important; }

  .wrap {
    max-width: 1080px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }

  /* Header & Tabs */
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    border-bottom: 1px solid var(--line);
  }

  .topbar-left {
    display: flex;
    align-items: baseline;
    gap: 20px;
    flex-wrap: wrap;
    min-width: 0;
  }

  h1 {
    margin: 0;
    padding: 4px 0 10px;
    font-size: 16px;
    font-weight: 600;
    letter-spacing: -0.015em;
    color: var(--ink);
  }

  .tabs {
    display: flex;
    align-items: stretch;
    gap: 4px;
  }

  .tab {
    position: relative;
    padding: 6px 10px 10px;
    border: none;
    border-radius: var(--radius) var(--radius) 0 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    transition: color 120ms ease;
  }

  .tab:hover { color: var(--ink); }

  .tab:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .tab[aria-selected="true"] {
    color: var(--ink);
    font-weight: 600;
  }

  .tab[aria-selected="true"]::after {
    content: "";
    position: absolute;
    left: 6px;
    right: 6px;
    bottom: -1px;
    height: 2px;
    background: var(--focus);
    border-radius: 1px;
  }

  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 9px;
    margin-bottom: 6px;
    border-radius: 999px;
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--muted);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
    background: var(--muted);
  }
  .dot.ok { background: var(--ok); }
  .dot.warn { background: var(--warn); }
  .dot.err { background: var(--err); }
  .dot.busy { background: var(--focus); }

  /* Global Banner */
  .banner {
    padding: 7px 10px;
    border-radius: var(--radius);
    font-size: 12px;
    border: 1px solid var(--line);
    background: var(--surface);
  }
  .banner.ok {
    color: var(--ok);
    background: color-mix(in srgb, var(--ok) 10%, var(--canvas));
    border-color: color-mix(in srgb, var(--ok) 30%, var(--canvas));
  }
  .banner.err {
    color: var(--err);
    background: color-mix(in srgb, var(--err) 10%, var(--canvas));
    border-color: color-mix(in srgb, var(--err) 30%, var(--canvas));
  }

  /* Panes */
  .pane {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }

  /* Defaults Disclosure Strip */
  .defaults-bar {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    min-width: 0;
  }

  .defaults-bar > summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 11px;
    cursor: pointer;
    list-style: none;
    font-size: 12px;
    color: var(--muted);
    border-radius: var(--radius);
    transition: background 120ms ease, color 120ms ease;
    user-select: none;
  }

  .defaults-bar > summary::-webkit-details-marker { display: none; }
  .defaults-bar > summary:hover {
    background: var(--surface-2);
    color: var(--ink);
  }
  .defaults-bar > summary:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .defaults-summary-left {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    overflow: hidden;
  }

  .defaults-summary-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .defaults-summary-text strong {
    color: var(--ink);
    font-weight: 600;
  }

  .defaults-summary-hint {
    font-size: 11px;
    color: var(--muted);
    flex-shrink: 0;
  }

  .chevron {
    display: inline-block;
    width: 6px;
    height: 6px;
    border-right: 1.5px solid currentColor;
    border-bottom: 1.5px solid currentColor;
    transform: rotate(-45deg);
    transition: transform 120ms ease;
    flex-shrink: 0;
    margin-right: 2px;
  }

  details[open] > summary .chevron {
    transform: rotate(45deg);
  }

  .defaults-body {
    padding: 10px 12px 12px;
    border-top: 1px solid var(--line);
    background: var(--canvas);
    border-radius: 0 0 var(--radius) var(--radius);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  /* Split View */
  .split {
    display: grid;
    grid-template-columns: 270px minmax(0, 1fr);
    border-top: 1px solid var(--line);
    min-width: 0;
  }

  .rail {
    border-right: 1px solid var(--line);
    padding: 12px 12px 12px 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }

  .editor {
    padding: 12px 0 12px 18px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
  }

  .sec-title {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--ink);
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .count-num {
    color: var(--muted);
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }

  .rail-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
  }

  .rail-actions {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .model-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: 540px;
    overflow-y: auto;
    padding: 1px;
  }

  .model-row {
    position: relative;
    width: 100%;
    text-align: left;
    border: none;
    border-radius: var(--radius);
    background: transparent;
    color: var(--ink);
    padding: 7px 9px 7px 11px;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    font: inherit;
    transition: background 120ms ease;
  }

  .model-row:hover {
    background: var(--surface);
  }

  .model-row:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }

  .model-row.selected {
    background: var(--selected);
  }

  .model-row.selected::before {
    content: "";
    position: absolute;
    left: 0;
    top: 5px;
    bottom: 5px;
    width: 2px;
    border-radius: 1px;
    background: var(--focus);
  }

  .model-row-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    width: 100%;
    min-width: 0;
  }

  .model-name {
    font-size: 13px;
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  .model-row.selected .model-name {
    font-weight: 600;
  }

  .model-meta {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .model-url {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    width: 100%;
  }

  /* Quiet Tags / Badges */
  .tag {
    display: inline-flex;
    align-items: center;
    padding: 1px 5px;
    border-radius: 4px;
    font-size: 10px;
    font-weight: 500;
    line-height: 1.4;
    border: 1px solid var(--line);
    color: var(--muted);
    background: var(--surface);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .tag-default {
    color: var(--ink);
    background: var(--surface-2);
    border-color: color-mix(in srgb, var(--ink) 18%, var(--canvas));
  }

  .tag-ok {
    color: var(--ok);
    background: color-mix(in srgb, var(--ok) 10%, var(--canvas));
    border-color: color-mix(in srgb, var(--ok) 28%, var(--canvas));
  }

  .tag-warn {
    color: var(--warn);
    background: color-mix(in srgb, var(--warn) 10%, var(--canvas));
    border-color: color-mix(in srgb, var(--warn) 28%, var(--canvas));
  }

  .tag-err {
    color: var(--err);
    background: color-mix(in srgb, var(--err) 10%, var(--canvas));
    border-color: color-mix(in srgb, var(--err) 28%, var(--canvas));
  }

  .tag-active {
    color: var(--focus);
    background: color-mix(in srgb, var(--focus) 12%, var(--canvas));
    border-color: color-mix(in srgb, var(--focus) 32%, var(--canvas));
  }

  /* Editor Header & Form */
  .editor-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--line);
  }

  .editor-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .mono-inline {
    font-family: var(--mono);
    font-size: 12px;
    font-weight: 500;
  }

  #model-form {
    display: grid;
    gap: 14px;
    min-width: 0;
  }

  .form-section {
    display: grid;
    gap: 10px;
    min-width: 0;
  }

  .grid-2 {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    min-width: 0;
  }

  .grid-3 {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
    min-width: 0;
  }

  .form-disclosure {
    border-top: 1px solid var(--line);
    padding-top: 10px;
    min-width: 0;
  }

  .form-disclosure > summary {
    display: flex;
    align-items: center;
    gap: 6px;
    cursor: pointer;
    list-style: none;
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
    padding: 2px 0;
    user-select: none;
    transition: color 120ms ease;
  }

  .form-disclosure > summary::-webkit-details-marker { display: none; }
  .form-disclosure > summary:hover { color: var(--ink); }
  .form-disclosure > summary:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
    border-radius: 3px;
  }

  .disclosure-body {
    display: grid;
    gap: 10px;
    margin-top: 10px;
    min-width: 0;
  }

  label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    color: var(--muted);
    min-width: 0;
  }

  label.check {
    flex-direction: row;
    align-items: center;
    gap: 7px;
    color: var(--ink);
    cursor: pointer;
    font-size: 12px;
    user-select: none;
  }

  input, select, textarea {
    width: 100%;
    min-width: 0;
    height: 31px;
    padding: 0 9px;
    border-radius: var(--radius);
    border: 1px solid var(--line);
    background: var(--canvas);
    color: var(--ink);
    font-family: var(--font-ui);
    font-size: 13px;
    transition: border-color 120ms ease, background 120ms ease;
  }

  textarea {
    height: auto;
    min-height: 68px;
    padding: 7px 9px;
    resize: vertical;
    line-height: 1.45;
  }

  input.mono {
    font-family: var(--mono);
    font-size: 12px;
  }

  input[type="number"] {
    font-variant-numeric: tabular-nums;
  }

  input[type="checkbox"] {
    width: 14px;
    height: 14px;
    padding: 0;
    margin: 0;
    accent-color: var(--focus);
    cursor: pointer;
  }

  input:hover:not(:disabled), select:hover:not(:disabled), textarea:hover:not(:disabled) {
    border-color: color-mix(in srgb, var(--ink) 28%, var(--canvas));
  }

  input:focus-visible, select:focus-visible, textarea:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
    border-color: var(--focus);
  }

  .key-row {
    display: flex;
    gap: 6px;
    min-width: 0;
  }

  .key-row input {
    flex: 1 1 auto;
  }

  .form-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding-top: 10px;
    border-top: 1px solid var(--line);
  }

  .editor-status {
    font-size: 12px;
    color: var(--muted);
    min-width: 0;
    overflow-wrap: anywhere;
    flex: 1 1 180px;
  }
  .editor-status.ok { color: var(--ok); }
  .editor-status.err { color: var(--err); }

  /* Buttons */
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 30px;
    padding: 0 11px;
    border-radius: var(--radius);
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--ink);
    font-family: var(--font-ui);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease, color 120ms ease;
  }

  .btn:hover:not(:disabled) {
    background: var(--surface-2);
    border-color: color-mix(in srgb, var(--ink) 24%, var(--canvas));
  }

  .btn:focus-visible {
    outline: 2px solid var(--focus);
    outline-offset: 1px;
  }

  .btn:disabled {
    opacity: 0.48;
    cursor: default;
  }

  .btn.sm {
    height: 26px;
    padding: 0 8px;
    font-size: 12px;
  }

  .btn.primary {
    background: var(--action);
    border-color: var(--action);
    color: var(--on-action);
  }

  .btn.primary:hover:not(:disabled) {
    opacity: 0.88;
    background: var(--action);
    border-color: var(--action);
  }

  .btn.ghost {
    background: transparent;
    border-color: transparent;
    color: var(--muted);
  }

  .btn.ghost:hover:not(:disabled) {
    background: var(--surface);
    border-color: transparent;
    color: var(--ink);
  }

  .btn.danger {
    background: transparent;
    border-color: transparent;
    color: var(--err);
  }

  .btn.danger:hover:not(:disabled) {
    background: color-mix(in srgb, var(--err) 10%, var(--canvas));
    border-color: color-mix(in srgb, var(--err) 28%, var(--canvas));
  }

  .btn.danger-confirm {
    color: var(--err);
    background: color-mix(in srgb, var(--err) 12%, var(--canvas));
    border-color: color-mix(in srgb, var(--err) 40%, var(--canvas));
    font-weight: 600;
  }

  .btn.danger-confirm:hover:not(:disabled) {
    background: color-mix(in srgb, var(--err) 18%, var(--canvas));
  }

  .row-end {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .row-inline {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
  }

  .muted {
    color: var(--muted);
    font-size: 12px;
  }

  /* Monitoring Flat Sections */
  .mon-section {
    padding: 14px 0;
    border-top: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }

  .mon-section:first-child {
    border-top: none;
    padding-top: 2px;
  }

  .mon-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }

  /* 4-column KPI Strip */
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 8px;
    min-width: 0;
  }

  .kpi {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 9px 11px;
    background: var(--surface);
    min-width: 0;
  }

  .kpi-label {
    font-size: 11px;
    font-weight: 500;
    color: var(--muted);
  }

  .kpi-value {
    font-size: 18px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.015em;
    margin: 2px 0 3px;
    color: var(--ink);
  }

  .kpi-sub {
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    line-height: 1.35;
  }

  .model-breakdown {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .model-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border-radius: var(--radius);
    border: 1px solid var(--line);
    background: var(--canvas);
    color: var(--muted);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }

  .model-chip strong {
    color: var(--ink);
    font-weight: 500;
  }

  /* Tabular Tables */
  .table-wrap {
    max-height: 280px;
    overflow: auto;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
  }

  table.data {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
  }

  table.data th,
  table.data td {
    padding: 6px 10px;
    text-align: left;
    white-space: nowrap;
    border-bottom: 1px solid color-mix(in srgb, var(--line) 65%, transparent);
  }

  table.data th {
    position: sticky;
    top: 0;
    z-index: 1;
    background: var(--surface);
    font-size: 11px;
    font-weight: 600;
    color: var(--muted);
    border-bottom: 1px solid var(--line);
  }

  table.data tbody tr:hover td {
    background: var(--surface);
  }

  table.data tbody tr:last-child td {
    border-bottom: none;
  }

  table.data .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }

  table.data .mono-cell {
    font-family: var(--mono);
    font-size: 11px;
  }

  table.data .wrap-cell {
    white-space: normal;
    word-break: break-word;
    max-width: 300px;
  }

  .empty-state {
    padding: 16px 10px;
    text-align: center;
    color: var(--muted);
    font-size: 12px;
  }

  /* Chats Tab */
  .chat-meta-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--muted);
  }

  .chat-prefix-details {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    padding: 6px 10px;
    font-size: 12px;
  }

  .chat-prefix-details > summary {
    cursor: pointer;
    color: var(--muted);
    font-weight: 500;
    list-style: none;
    display: flex;
    align-items: center;
    gap: 6px;
    user-select: none;
  }

  .chat-prefix-details > summary::-webkit-details-marker { display: none; }

  .chat-prefix-body {
    margin-top: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    border-top: 1px solid var(--line);
    padding-top: 8px;
  }

  .chat-pre-compact {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--mono);
    font-size: 11px;
    color: var(--ink);
    max-height: 120px;
    overflow-y: auto;
  }

  .chat-history {
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-height: 360px;
    overflow-y: auto;
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    min-height: 140px;
  }

  .chat-msg {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    padding: 8px 10px;
    background: var(--canvas);
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }

  .chat-msg.user {
    border-left: 2px solid var(--focus);
  }

  .chat-msg.assistant {
    border-left: 2px solid var(--ok);
  }

  .chat-msg-role {
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
  }

  .chat-msg-body {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--font-ui);
    font-size: 12.5px;
    line-height: 1.48;
    color: var(--ink);
  }

  .chat-composer {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .chat-composer-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }

  .chat-composer-bar select {
    width: auto;
    height: 28px;
    font-size: 12px;
  }

  /* Responsive Breakpoints */
  @media (max-width: 720px) {
    .split {
      grid-template-columns: minmax(0, 1fr);
    }
    .rail {
      border-right: none;
      border-bottom: 1px solid var(--line);
      padding: 12px 0 14px;
    }
    .editor {
      padding: 14px 0 4px;
    }
    .model-list {
      max-height: 240px;
    }
    .kpi-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  @media (max-width: 560px) {
    body {
      padding: 10px 12px 16px;
    }
    .grid-2,
    .grid-3 {
      grid-template-columns: minmax(0, 1fr);
    }
    .topbar-left {
      gap: 10px;
    }
  }

  @media (max-width: 360px) {
    body {
      padding: 8px 10px 14px;
    }
    .kpi-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
</head>
<body>
<div id="app">Loading External Models...</div>
<script>${js}</script>
</body>
</html>`;

fs.writeFileSync(path.join(root, "dist", "panel.html"), html, "utf8");
console.log("Built dist/panel.html", html.length, "bytes");
