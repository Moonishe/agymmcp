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
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 14px;
    background: var(--color-background-primary, #111827);
    color: var(--color-text-primary, #f3f4f6);
    font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
    font-size: 13px;
    line-height: 1.45;
  }
  .wrap { max-width: 1080px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
  .top { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 16px; font-weight: 600; }
  .sub { margin: 2px 0 0; color: var(--color-text-secondary, #9ca3af); font-size: 12px; }
  .card {
    background: var(--color-background-secondary, #1f2937);
    border: 1px solid var(--color-border-primary, #374151);
    border-radius: 10px;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .card-title { font-weight: 600; font-size: 13px; color: var(--color-text-primary, #f3f4f6); }
  .split { display: grid; grid-template-columns: minmax(260px, 1fr) minmax(320px, 1.35fr); gap: 12px; }
  @media (max-width: 720px) { .split { grid-template-columns: 1fr; } }
  .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
  @media (max-width: 560px) { .grid-2, .grid-3 { grid-template-columns: 1fr; } }
  label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--color-text-secondary, #9ca3af); }
  label.check { flex-direction: row; align-items: center; gap: 8px; color: var(--color-text-primary, #f3f4f6); cursor: pointer; }
  input, select {
    width: 100%;
    padding: 6px 8px;
    border-radius: 6px;
    border: 1px solid var(--color-border-primary, #4b5563);
    background: var(--color-background-primary, #111827);
    color: var(--color-text-primary, #f3f4f6);
    font: inherit;
  }
  input[type="checkbox"] { width: auto; }
  .key-row { display: flex; gap: 6px; }
  .row-end { display: flex; justify-content: flex-end; gap: 8px; }
  .btn {
    padding: 6px 12px;
    border-radius: 6px;
    border: 1px solid var(--color-border-primary, #4b5563);
    background: var(--color-background-tertiary, #374151);
    color: var(--color-text-primary, #f3f4f6);
    font: inherit;
    font-weight: 500;
    cursor: pointer;
  }
  .btn:hover:not(:disabled) { opacity: 0.9; }
  .btn:disabled { opacity: 0.5; cursor: default; }
  .btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  .btn.sm { padding: 3px 8px; font-size: 11px; }
  .btn.danger { color: #fca5a5; border-color: #7f1d1d; }
  .list { display: flex; flex-direction: column; gap: 8px; max-height: 460px; overflow-y: auto; }
  .item {
    border: 1px solid var(--color-border-primary, #374151);
    border-radius: 8px;
    padding: 8px 10px;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 4px;
    background: var(--color-background-primary, #111827);
  }
  .item.active { border-color: #3b82f6; box-shadow: 0 0 0 1px #3b82f6; }
  .item-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; flex-wrap: wrap; }
  .badges { display: flex; gap: 4px; flex-wrap: wrap; }
  .badge {
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid var(--color-border-primary, #4b5563);
    color: var(--color-text-secondary, #9ca3af);
  }
  .badge.accent { background: #1d4ed8; border-color: #1d4ed8; color: #fff; }
  .item-url { font-size: 11px; color: var(--color-text-secondary, #9ca3af); word-break: break-all; }
  .item-actions { display: flex; gap: 6px; margin-top: 2px; }
  .test-res { font-size: 11px; margin-top: 2px; word-break: break-word; }
  .test-res.ok { color: #34d399; }
  .test-res.err { color: #f87171; }
  .banner { padding: 8px 10px; border-radius: 8px; font-size: 12px; }
  .banner.ok { background: rgba(16, 185, 129, 0.15); border: 1px solid #10b981; color: #34d399; }
  .banner.err { background: rgba(239, 68, 68, 0.15); border: 1px solid #ef4444; color: #f87171; }
</style>
</head>
<body>
<div id="app">Loading External Models...</div>
<script>${js}</script>
</body>
</html>`;

fs.writeFileSync(path.join(root, "dist", "panel.html"), html, "utf8");
console.log("Built dist/panel.html", html.length, "bytes");
