#!/usr/bin/env node
/**
 * Reproducible single-file builder for the Magpie Swarm MCP App (`assets/swarm-ui.html`).
 *
 * Installs `@modelcontextprotocol/ext-apps` and `esbuild` in an external temp
 * directory (`os.tmpdir()/magpie-agy-ui-build`) so ZERO `node_modules` or `package.json`
 * files are ever created inside the plugin repository.
 *
 * Usage:
 *   node scripts/build-ui.mjs           # build (reuses temp cache if present)
 *   node scripts/build-ui.mjs --clean   # wipe temp cache and reinstall before building
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const OUTPUT_HTML = path.join(REPO_ROOT, "assets", "swarm-ui.html");
const BUILD_DIR = path.join(os.tmpdir(), "magpie-agy-ui-build");
const MAX_HTML_BYTES = 1024 * 1024; // 1 MiB strict budget (host resource limit is 10 MiB)

const REQUIRED_PACKAGES = [
  "@modelcontextprotocol/ext-apps",
  "esbuild",
];

// =============================================================================
// Embedded Stylesheet (Antigravity host CSS variables + Light/Dark fallbacks)
// =============================================================================

const APP_CSS = `
:root,
[data-theme="light"] {
  --fb-bg-primary: #ffffff;
  --fb-bg-secondary: #f6f8fa;
  --fb-bg-tertiary: #eef1f5;
  --fb-bg-inverse: #111827;
  --fb-bg-info: #eff6ff;
  --fb-bg-success: #ecfdf5;
  --fb-bg-warning: #fffbeb;
  --fb-bg-danger: #fef2f2;
  --fb-text-primary: #111827;
  --fb-text-secondary: #4b5563;
  --fb-text-tertiary: #6b7280;
  --fb-text-inverse: #f9fafb;
  --fb-text-info: #1d4ed8;
  --fb-text-success: #047857;
  --fb-text-warning: #b45309;
  --fb-text-danger: #b91c1c;
  --fb-border-primary: #d8dee4;
  --fb-border-secondary: #e5e7eb;
  --fb-border-info: #bfdbfe;
  --fb-border-success: #a7f3d0;
  --fb-border-warning: #fde68a;
  --fb-border-danger: #fecaca;
  --fb-ring-primary: rgba(29, 78, 216, 0.25);
  --fb-accent: #0284c7;
  --fb-accent-hover: #0369a1;
  --fb-accent-soft: rgba(2, 132, 199, 0.1);
  --fb-purple-text: #6d28d9;
  --fb-purple-bg: rgba(109, 40, 217, 0.08);
  --fb-purple-border: rgba(109, 40, 217, 0.22);
  --fb-shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.05);
}

[data-theme="dark"] {
  --fb-bg-primary: #14161a;
  --fb-bg-secondary: #1b1e24;
  --fb-bg-tertiary: #232730;
  --fb-bg-inverse: #f3f4f6;
  --fb-bg-info: rgba(56, 189, 248, 0.12);
  --fb-bg-success: rgba(16, 185, 129, 0.13);
  --fb-bg-warning: rgba(245, 158, 11, 0.14);
  --fb-bg-danger: rgba(239, 68, 68, 0.14);
  --fb-text-primary: #eceff4;
  --fb-text-secondary: #a7b0be;
  --fb-text-tertiary: #7c8594;
  --fb-text-inverse: #111827;
  --fb-text-info: #60a5fa;
  --fb-text-success: #34d399;
  --fb-text-warning: #fbbf24;
  --fb-text-danger: #f87171;
  --fb-border-primary: #2e3440;
  --fb-border-secondary: #252a34;
  --fb-border-info: rgba(96, 165, 250, 0.3);
  --fb-border-success: rgba(52, 211, 153, 0.3);
  --fb-border-warning: rgba(251, 191, 36, 0.3);
  --fb-border-danger: rgba(248, 113, 113, 0.32);
  --fb-ring-primary: rgba(56, 189, 248, 0.3);
  --fb-accent: #38bdf8;
  --fb-accent-hover: #0ea5e9;
  --fb-accent-soft: rgba(56, 189, 248, 0.13);
  --fb-purple-text: #c4b5fd;
  --fb-purple-bg: rgba(167, 139, 250, 0.12);
  --fb-purple-border: rgba(167, 139, 250, 0.28);
  --fb-shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.28);
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --fb-bg-primary: #14161a;
    --fb-bg-secondary: #1b1e24;
    --fb-bg-tertiary: #232730;
    --fb-bg-inverse: #f3f4f6;
    --fb-bg-info: rgba(56, 189, 248, 0.12);
    --fb-bg-success: rgba(16, 185, 129, 0.13);
    --fb-bg-warning: rgba(245, 158, 11, 0.14);
    --fb-bg-danger: rgba(239, 68, 68, 0.14);
    --fb-text-primary: #eceff4;
    --fb-text-secondary: #a7b0be;
    --fb-text-tertiary: #7c8594;
    --fb-text-inverse: #111827;
    --fb-text-info: #60a5fa;
    --fb-text-success: #34d399;
    --fb-text-warning: #fbbf24;
    --fb-text-danger: #f87171;
    --fb-border-primary: #2e3440;
    --fb-border-secondary: #252a34;
    --fb-border-info: rgba(96, 165, 250, 0.3);
    --fb-border-success: rgba(52, 211, 153, 0.3);
    --fb-border-warning: rgba(251, 191, 36, 0.3);
    --fb-border-danger: rgba(248, 113, 113, 0.32);
    --fb-ring-primary: rgba(56, 189, 248, 0.3);
    --fb-accent: #38bdf8;
    --fb-accent-hover: #0ea5e9;
    --fb-accent-soft: rgba(56, 189, 248, 0.13);
    --fb-purple-text: #c4b5fd;
    --fb-purple-bg: rgba(167, 139, 250, 0.12);
    --fb-purple-border: rgba(167, 139, 250, 0.28);
    --fb-shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.28);
  }
}

:root {
  --bg-1: var(--color-background-primary, var(--fb-bg-primary));
  --bg-2: var(--color-background-secondary, var(--fb-bg-secondary));
  --bg-3: var(--color-background-tertiary, var(--fb-bg-tertiary));
  --bg-info: var(--color-background-info, var(--fb-bg-info));
  --bg-success: var(--color-background-success, var(--fb-bg-success));
  --bg-warning: var(--color-background-warning, var(--fb-bg-warning));
  --bg-danger: var(--color-background-danger, var(--fb-bg-danger));
  --tx-1: var(--color-text-primary, var(--fb-text-primary));
  --tx-2: var(--color-text-secondary, var(--fb-text-secondary));
  --tx-3: var(--color-text-tertiary, var(--fb-text-tertiary));
  --tx-inv: var(--color-text-inverse, var(--fb-text-inverse));
  --tx-info: var(--color-text-info, var(--fb-text-info));
  --tx-success: var(--color-text-success, var(--fb-text-success));
  --tx-warning: var(--color-text-warning, var(--fb-text-warning));
  --tx-danger: var(--color-text-danger, var(--fb-text-danger));
  --bd-1: var(--color-border-primary, var(--fb-border-primary));
  --bd-2: var(--color-border-secondary, var(--fb-border-secondary));
  --bd-info: var(--color-border-info, var(--fb-border-info));
  --bd-success: var(--color-border-success, var(--fb-border-success));
  --bd-warning: var(--color-border-warning, var(--fb-border-warning));
  --bd-danger: var(--color-border-danger, var(--fb-border-danger));
  --ring: var(--color-ring-primary, var(--fb-ring-primary));
  --sans: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen, Ubuntu, Cantarell, sans-serif);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  --r-sm: 4px;
  --r-md: 6px;
  --r-lg: 8px;
}

*, *::before, *::after {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  background: var(--bg-1);
  color: var(--tx-1);
  font-family: var(--sans);
  font-size: 13px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}

html[data-surface="full"],
html[data-surface="full"] body {
  height: 100%;
  overflow: hidden;
}

.app-shell {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  background: var(--bg-1);
}

html[data-surface="full"] .app-shell {
  height: 100vh;
  overflow: hidden;
}

/* Header Bar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  background: var(--bg-2);
  border-bottom: 1px solid var(--bd-1);
}

.topbar-left,
.topbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.brand-mark {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  font-size: 13px;
  color: var(--tx-1);
  letter-spacing: -0.01em;
  white-space: nowrap;
}

.brand-mark svg {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
}

.swarm-select {
  max-width: 260px;
  min-width: 140px;
  height: 28px;
  padding: 0 24px 0 8px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-1);
  background: var(--bg-1);
  color: var(--tx-1);
  font-family: var(--sans);
  font-size: 12px;
  font-weight: 500;
  outline: none;
  cursor: pointer;
}

.swarm-select:focus {
  border-color: var(--fb-accent);
  box-shadow: 0 0 0 2px var(--ring);
}

/* Buttons */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-1);
  background: var(--bg-1);
  color: var(--tx-1);
  font-family: var(--sans);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease, opacity 140ms ease;
}

.btn:hover:not(:disabled) {
  background: var(--bg-3);
}

.btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--ring);
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn-primary {
  background: var(--fb-accent);
  border-color: var(--fb-accent);
  color: #ffffff;
}

.btn-primary:hover:not(:disabled) {
  background: var(--fb-accent-hover);
  border-color: var(--fb-accent-hover);
}

.btn-danger {
  background: var(--bg-danger);
  border-color: var(--bd-danger);
  color: var(--tx-danger);
}

.btn-danger:hover:not(:disabled) {
  filter: brightness(0.96);
}

.btn-success {
  background: var(--bg-success);
  border-color: var(--bd-success);
  color: var(--tx-success);
}

.btn-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--tx-2);
}

.btn-ghost:hover:not(:disabled) {
  background: var(--bg-3);
  color: var(--tx-1);
}

.btn-sm {
  height: 24px;
  padding: 0 8px;
  font-size: 11px;
}

.btn-icon {
  width: 28px;
  padding: 0;
}

/* Status Pill & Pulse */
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--bd-1);
  background: var(--bg-3);
  color: var(--tx-2);
  white-space: nowrap;
}

.status-pill.st-running,
.status-pill.st-working {
  background: var(--bg-info);
  border-color: var(--bd-info);
  color: var(--tx-info);
}

.status-pill.st-completed,
.status-pill.st-done {
  background: var(--bg-success);
  border-color: var(--bd-success);
  color: var(--tx-success);
}

.status-pill.st-failed {
  background: var(--bg-danger);
  border-color: var(--bd-danger);
  color: var(--tx-danger);
}

.status-pill.st-waiting {
  background: var(--bg-warning);
  border-color: var(--bd-warning);
  color: var(--tx-warning);
}

.status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  flex-shrink: 0;
}

.status-dot.pulse {
  animation: magpiePulse 1.5s ease-in-out infinite;
}

@keyframes magpiePulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.4; transform: scale(0.8); }
}

@media (prefers-reduced-motion: reduce) {
  .status-dot.pulse { animation: none; }
}

.elapsed-badge {
  font-family: var(--mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--tx-2);
  padding: 2px 6px;
  border-radius: var(--r-sm);
  background: var(--bg-3);
}

/* Alert & Telemetry Strips */
.telemetry-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  background: var(--bg-1);
  border-bottom: 1px solid var(--bd-2);
  font-size: 11px;
  color: var(--tx-2);
}

.telemetry-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-variant-numeric: tabular-nums;
  min-width: 0;
}

.telemetry-path {
  font-family: var(--mono);
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--tx-1);
}

.banner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 12px;
  font-size: 12px;
  border-bottom: 1px solid var(--bd-1);
}

.banner-warning {
  background: var(--bg-warning);
  color: var(--tx-warning);
  border-bottom-color: var(--bd-warning);
}

.banner-danger {
  background: var(--bg-danger);
  color: var(--tx-danger);
  border-bottom-color: var(--bd-danger);
}

.banner-success {
  background: var(--bg-success);
  color: var(--tx-success);
  border-bottom-color: var(--bd-success);
}

.banner-info {
  background: var(--bg-info);
  color: var(--tx-info);
  border-bottom-color: var(--bd-info);
}

/* Drawer */
.drawer-panel {
  border-bottom: 1px solid var(--bd-1);
  background: var(--bg-2);
  padding: 12px;
  max-height: 70vh;
  overflow-y: auto;
}

.hidden {
  display: none !important;
}

/* Main Active Workspace */
.workspace {
  flex: 1 1 auto;
  display: grid;
  grid-template-columns: 1fr;
  min-height: 0;
}

@media (min-width: 880px) {
  .workspace {
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
  }
}

.pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
}

.pane-workflow {
  border-bottom: 1px solid var(--bd-1);
}

@media (min-width: 880px) {
  .pane-workflow {
    border-bottom: none;
    border-right: 1px solid var(--bd-1);
  }
}

.pane-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  background: var(--bg-2);
  border-bottom: 1px solid var(--bd-2);
  flex-shrink: 0;
}

.pane-title {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--tx-2);
}

.pane-scroll {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 10px 12px;
  min-height: 0;
}

html[data-surface="inline"] .pane-workflow .pane-scroll {
  max-height: 360px;
}

html[data-surface="inline"] .pane-board .pane-scroll {
  max-height: 320px;
}

/* DAG Phase Lanes */
.phase-lane {
  margin-bottom: 12px;
}

.phase-lane:last-child {
  margin-bottom: 0;
}

.phase-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 7px;
}

.phase-tag {
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 600;
  color: var(--tx-1);
  background: var(--bg-3);
  border: 1px solid var(--bd-1);
  border-radius: var(--r-sm);
  padding: 1px 6px;
}

.phase-meta {
  font-size: 11px;
  color: var(--tx-3);
  font-variant-numeric: tabular-nums;
}

.phase-divider {
  flex: 1;
  height: 1px;
  background: var(--bd-2);
}

.phase-arrow {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 14px;
  margin: -4px 0 6px;
  color: var(--tx-3);
  font-size: 11px;
}

.workers-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
  gap: 8px;
}

.worker-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 10px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-1);
  background: var(--bg-1);
  box-shadow: var(--fb-shadow-sm);
  transition: border-color 140ms ease;
}

.worker-card.st-working {
  border-color: var(--bd-info);
}

.worker-card.st-failed {
  border-color: var(--bd-danger);
}

.worker-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.worker-identity {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.worker-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--tx-3);
}

.worker-dot.st-working { background: var(--tx-info); animation: magpiePulse 1.5s ease-in-out infinite; }
.worker-dot.st-waiting { background: var(--tx-warning); }
.worker-dot.st-done { background: var(--tx-success); }
.worker-dot.st-failed { background: var(--tx-danger); }
.worker-dot.st-pending { background: var(--tx-3); opacity: 0.55; }
.worker-dot.st-stopped { background: var(--tx-3); }

.worker-name-btn {
  background: none;
  border: none;
  padding: 0;
  font-family: var(--mono);
  font-size: 12px;
  font-weight: 700;
  color: var(--tx-1);
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.worker-name-btn:hover {
  color: var(--fb-accent);
  text-decoration: underline;
}

.badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: var(--r-sm);
  font-size: 10px;
  font-weight: 600;
  border: 1px solid var(--bd-1);
  background: var(--bg-3);
  color: var(--tx-2);
  white-space: nowrap;
}

.badge-author {
  background: var(--bg-info);
  border-color: var(--bd-info);
  color: var(--tx-info);
}

.badge-verifier {
  background: var(--fb-purple-bg);
  border-color: var(--fb-purple-border);
  color: var(--fb-purple-text);
}

.badge-researcher {
  background: var(--bg-warning);
  border-color: var(--bd-warning);
  color: var(--tx-warning);
}

.badge-model {
  font-family: var(--mono);
  font-weight: 500;
  max-width: 170px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.badge-pass {
  background: var(--bg-success);
  border-color: var(--bd-success);
  color: var(--tx-success);
}

.badge-fail {
  background: var(--bg-danger);
  border-color: var(--bd-danger);
  color: var(--tx-danger);
}

.badge-worktree {
  font-family: var(--mono);
  color: var(--tx-2);
}

.worker-subrow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.dep-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--tx-3);
}

.dep-pill {
  font-family: var(--mono);
  font-size: 10px;
  padding: 0 5px;
  border-radius: var(--r-sm);
  border: 1px solid var(--bd-1);
  background: var(--bg-2);
  color: var(--tx-2);
}

.dep-pill.dep-done {
  border-color: var(--bd-success);
  background: var(--bg-success);
  color: var(--tx-success);
}

.worker-metrics {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  color: var(--tx-2);
}

.worker-summary {
  font-size: 12px;
  color: var(--tx-2);
  background: var(--bg-2);
  border-radius: var(--r-sm);
  padding: 5px 7px;
  border: 1px solid var(--bd-2);
  white-space: pre-wrap;
  word-break: break-word;
}

.worker-summary.clamped {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  cursor: pointer;
}

.worker-error {
  font-size: 11px;
  font-family: var(--mono);
  color: var(--tx-danger);
  background: var(--bg-danger);
  border: 1px solid var(--bd-danger);
  border-radius: var(--r-sm);
  padding: 5px 7px;
  white-space: pre-wrap;
  word-break: break-word;
}

.files-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
}

.file-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 2px 6px;
  border-radius: var(--r-sm);
  border: 1px solid var(--bd-1);
  background: var(--bg-2);
  color: var(--tx-1);
  font-family: var(--mono);
  font-size: 11px;
  cursor: pointer;
  transition: border-color 120ms ease, background 120ms ease;
}

.file-chip:hover {
  border-color: var(--fb-accent);
  background: var(--fb-accent-soft);
  color: var(--tx-1);
}

.file-chip-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 190px;
}

.files-read-hint {
  font-size: 10px;
  color: var(--tx-3);
  font-family: var(--mono);
}

/* Message Board */
.filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  background: var(--bg-1);
  border-bottom: 1px solid var(--bd-2);
  flex-shrink: 0;
}

.filter-select {
  height: 24px;
  padding: 0 6px;
  border-radius: var(--r-sm);
  border: 1px solid var(--bd-1);
  background: var(--bg-1);
  color: var(--tx-1);
  font-size: 11px;
  font-family: var(--sans);
}

.filter-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  align-items: center;
}

.chip-toggle {
  height: 22px;
  padding: 0 7px;
  border-radius: 999px;
  border: 1px solid var(--bd-1);
  background: var(--bg-1);
  color: var(--tx-2);
  font-size: 11px;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
}

.chip-toggle.active {
  background: var(--fb-accent-soft);
  border-color: var(--fb-accent);
  color: var(--tx-1);
  font-weight: 600;
}

.autoscroll-label {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--tx-2);
  cursor: pointer;
  user-select: none;
}

.board-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.msg-card {
  padding: 8px 10px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-2);
  background: var(--bg-1);
}

.msg-card.kind-fix_request {
  border-left: 3px solid var(--tx-warning);
}

.msg-card.kind-done {
  border-left: 3px solid var(--tx-success);
}

.msg-card.kind-review {
  border-left: 3px solid var(--fb-purple-text);
}

.msg-card.kind-brief {
  border-left: 3px solid var(--tx-info);
}

.msg-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-bottom: 4px;
  font-size: 11px;
}

.msg-seq {
  font-family: var(--mono);
  color: var(--tx-3);
  font-weight: 600;
}

.msg-from {
  font-family: var(--mono);
  font-weight: 700;
  color: var(--tx-1);
}

.msg-arrow {
  color: var(--tx-3);
}

.msg-to-chip {
  font-family: var(--mono);
  font-size: 10px;
  padding: 0 5px;
  border-radius: var(--r-sm);
  background: var(--bg-3);
  color: var(--tx-2);
}

.kind-badge {
  font-family: var(--mono);
  font-size: 10px;
  font-weight: 600;
  padding: 0 5px;
  border-radius: var(--r-sm);
  border: 1px solid var(--bd-1);
  background: var(--bg-2);
  color: var(--tx-2);
}

.kind-badge.k-brief,
.kind-badge.k-handoff {
  background: var(--bg-info);
  border-color: var(--bd-info);
  color: var(--tx-info);
}

.kind-badge.k-review {
  background: var(--fb-purple-bg);
  border-color: var(--fb-purple-border);
  color: var(--fb-purple-text);
}

.kind-badge.k-fix_request {
  background: var(--bg-warning);
  border-color: var(--bd-warning);
  color: var(--tx-warning);
}

.kind-badge.k-done {
  background: var(--bg-success);
  border-color: var(--bd-success);
  color: var(--tx-success);
}

.msg-time {
  margin-left: auto;
  font-family: var(--mono);
  font-size: 10px;
  color: var(--tx-3);
  font-variant-numeric: tabular-nums;
}

.msg-body {
  font-size: 12px;
  color: var(--tx-1);
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.5;
}

.msg-body code {
  font-family: var(--mono);
  font-size: 11px;
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--bg-3);
}

.msg-body .mention {
  font-family: var(--mono);
  font-weight: 600;
  color: var(--tx-info);
}

/* Sticky Composer Bar */
.composer {
  position: sticky;
  bottom: 0;
  z-index: 10;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px;
  background: var(--bg-2);
  border-top: 1px solid var(--bd-1);
  flex-shrink: 0;
}

.composer-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.composer-select {
  height: 28px;
  padding: 0 6px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-1);
  background: var(--bg-1);
  color: var(--tx-1);
  font-size: 12px;
  font-family: var(--mono);
}

.composer-input {
  flex: 1 1 180px;
  min-width: 140px;
  height: 28px;
  padding: 4px 8px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-1);
  background: var(--bg-1);
  color: var(--tx-1);
  font-family: var(--sans);
  font-size: 12px;
  outline: none;
}

.composer-input:focus {
  border-color: var(--fb-accent);
  box-shadow: 0 0 0 2px var(--ring);
}

/* Idle / Empty View & Quick Launch Form */
.idle-wrap {
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  overflow-y: auto;
  flex: 1 1 auto;
}

.idle-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 14px;
}

@media (min-width: 840px) {
  .idle-grid {
    grid-template-columns: minmax(260px, 0.85fr) minmax(0, 1.15fr);
    align-items: start;
  }
}

.panel-card {
  border: 1px solid var(--bd-1);
  border-radius: var(--r-lg);
  background: var(--bg-1);
  overflow: hidden;
}

.panel-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  background: var(--bg-2);
  border-bottom: 1px solid var(--bd-2);
  font-size: 12px;
  font-weight: 600;
}

.panel-card-body {
  padding: 11px 12px;
}

.gateway-meta {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
}

.gateway-url {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--tx-2);
  word-break: break-all;
}

.model-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
}

.recent-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.recent-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  text-align: left;
  padding: 8px 10px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-2);
  background: var(--bg-1);
  color: var(--tx-1);
  cursor: pointer;
  font-family: var(--sans);
  transition: border-color 120ms ease, background 120ms ease;
}

.recent-item:hover {
  border-color: var(--fb-accent);
  background: var(--bg-2);
}

.recent-main {
  min-width: 0;
  flex: 1;
}

.recent-title {
  font-size: 12px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recent-sub {
  font-size: 11px;
  color: var(--tx-3);
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}

/* Quick Launch Form */
.form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px;
  margin-bottom: 10px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.field label {
  font-size: 11px;
  font-weight: 600;
  color: var(--tx-2);
}

.input,
.textarea,
.select {
  width: 100%;
  padding: 5px 8px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-1);
  background: var(--bg-1);
  color: var(--tx-1);
  font-family: var(--sans);
  font-size: 12px;
  outline: none;
}

.input.mono,
.textarea.mono {
  font-family: var(--mono);
}

.input:focus,
.textarea:focus,
.select:focus {
  border-color: var(--fb-accent);
  box-shadow: 0 0 0 2px var(--ring);
}

.textarea {
  min-height: 52px;
  resize: vertical;
}

.checks-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--tx-1);
}

.check-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}

.preset-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
}

.worker-draft-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 10px;
}

.worker-draft-row {
  padding: 8px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-1);
  background: var(--bg-2);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.worker-draft-top {
  display: grid;
  grid-template-columns: minmax(90px, 1fr) 105px minmax(110px, 1.1fr) minmax(90px, 1fr) auto;
  gap: 6px;
  align-items: center;
}

@media (max-width: 640px) {
  .worker-draft-top {
    grid-template-columns: 1fr 1fr;
  }
}

.form-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.empty-note {
  padding: 16px 8px;
  text-align: center;
  color: var(--tx-3);
  font-size: 12px;
}

/* Floating Toast */
.toast {
  position: fixed;
  right: 12px;
  bottom: 52px;
  z-index: 50;
  max-width: 340px;
  padding: 7px 10px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-1);
  background: var(--bg-2);
  color: var(--tx-1);
  font-size: 12px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.18);
}

.toast.t-danger {
  border-color: var(--bd-danger);
  background: var(--bg-danger);
  color: var(--tx-danger);
}

.toast.t-success {
  border-color: var(--bd-success);
  background: var(--bg-success);
  color: var(--tx-success);
}
`;

// =============================================================================
// Embedded Client Application (Bundled with @modelcontextprotocol/ext-apps)
// =============================================================================

const CLIENT_JS = String.raw`
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

// Standard Schema v1 + Zod-like safeParse schema for Antigravity toggle-aux-pane extension
const TOGGLE_AUX_PANE_RESULT_SCHEMA = {
  "~standard": {
    version: 1,
    vendor: "magpie-swarm-ui",
    validate(value) {
      return { value: value && typeof value === "object" ? value : {} };
    },
  },
  safeParse(value) {
    return { success: true, data: value && typeof value === "object" ? value : {} };
  },
  parse(value) {
    return value && typeof value === "object" ? value : {};
  },
};

const POLL_INTERVAL_MS = 2000;
const MAX_CONCURRENT_SERVER_CALLS = 2;

const state = {
  connected: false,
  canMessage: false,
  canCallTools: true,
  loading: true,
  loadingNote: "Connecting to Magpie Swarm...",
  activeSwarm: null,
  swarms: [],
  gateway: null,
  mergeResult: null,
  errorBanner: null,
  drawerOpen: false,
  filterWorker: "all",
  filterKind: "all",
  autoScroll: true,
  expandedWorkers: new Set(),
  lastRenderedBoardKey: "",
  lastRenderedSeqCount: 0,
  lastWorkerSignature: "",
  busyAction: null,
  draft: {
    title: "",
    model: "",
    workspaceRoot: "",
    allowWrite: true,
    allowShell: false,
    isolatedWorktree: false,
    workers: [
      {
        name: "author",
        role: "author",
        model: "",
        dependsOn: "",
        verifyCommand: "",
        task: "",
      },
      {
        name: "verifier",
        role: "verifier",
        model: "",
        dependsOn: "author",
        verifyCommand: "",
        task: "",
      },
    ],
  },
};

let pollTimer = null;
let elapsedTimer = null;
let pollInFlight = false;
let inFlightCalls = 0;
const toolCallQueue = [];
let toastTimer = null;
let receivedInitialResult = false;

// -----------------------------------------------------------------------------
// Safe HTML Escaping & Formatting (Zero XSS)
// -----------------------------------------------------------------------------

function escapeHtml(val) {
  return String(val == null ? "" : val)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const INLINE_CODE_RE = new RegExp("\\x60([^\\x60\\n]+)\\x60", "g");
const MENTION_RE = /(^|[\s([,])(@[a-zA-Z0-9_-]+)/g;

function formatSafeMessageText(raw) {
  let escaped = escapeHtml(raw);
  escaped = escaped.replace(INLINE_CODE_RE, "<code>$1</code>");
  escaped = escaped.replace(MENTION_RE, '$1<span class="mention">$2</span>');
  return escaped;
}

function normalizeRecipients(to) {
  if (Array.isArray(to)) {
    return to
      .map((t) => String(t || "").trim())
      .filter(Boolean)
      .map((t) => (t.startsWith("@") ? t : "@" + t));
  }
  if (typeof to === "string" && to.trim()) {
    return to
      .split(/[\s,]+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .map((t) => (t.startsWith("@") ? t : "@" + t));
  }
  return [];
}

function normalizeModels(models) {
  if (!Array.isArray(models)) return [];
  const seen = new Set();
  const out = [];
  for (const m of models) {
    if (typeof m === "string") {
      const id = m.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, displayName: id, provider: "", reasoning: false, toolCall: false });
      continue;
    }
    if (m && typeof m === "object") {
      const id = String(m.id || m.model || m.name || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        displayName: String(m.displayName || m.name || id),
        provider: String(m.provider || ""),
        reasoning: Boolean(m.reasoning),
        toolCall: Boolean(m.toolCall),
      });
    }
  }
  return out;
}

function formatDuration(ms) {
  const safe = Math.max(0, Number(ms) || 0);
  const totalSec = Math.floor(safe / 1000);
  if (totalSec < 60) {
    const tenths = Math.floor((safe % 1000) / 100);
    return totalSec + "." + tenths + "s";
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return mins + "m " + String(secs).padStart(2, "0") + "s";
  }
  const hrs = Math.floor(mins / 60);
  return hrs + "h " + String(mins % 60).padStart(2, "0") + "m";
}

function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) return (num / 1000000).toFixed(1) + "M";
  if (num >= 1000) return (num / 1000).toFixed(1) + "k";
  return String(num);
}

function formatClockTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return (
    String(d.getHours()).padStart(2, "0") +
    ":" +
    String(d.getMinutes()).padStart(2, "0") +
    ":" +
    String(d.getSeconds()).padStart(2, "0")
  );
}

function getBasename(p) {
  const norm = String(p || "").replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function toFileUri(filePath, baseDir) {
  const raw = String(filePath || "").trim();
  if (!raw) return "";
  if (/^file:\/\//i.test(raw)) return raw;

  let normFile = raw.replace(/\\/g, "/");
  const isWinAbs = /^[a-zA-Z]:\//.test(normFile);
  const isPosixAbs = normFile.startsWith("/");
  const isUnc = normFile.startsWith("//");

  let full = normFile;
  if (!isWinAbs && !isPosixAbs && !isUnc && baseDir) {
    const normBase = String(baseDir).replace(/\\/g, "/").replace(/\/+$/, "");
    full = normBase + "/" + normFile.replace(/^\/+/, "");
  }

  // Normalize . and .. segments cleanly
  const isWinFull = /^[a-zA-Z]:\//.test(full);
  const isUncFull = full.startsWith("//");
  let prefix = "";
  let rest = full;
  if (isWinFull) {
    prefix = full.slice(0, 2); // e.g. E:
    rest = full.slice(2);
  } else if (isUncFull) {
    prefix = "//";
    rest = full.slice(2);
  }

  const stack = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(encodeURIComponent(seg));
    }
  }

  if (isWinFull) {
    return "file:///" + prefix + "/" + stack.join("/");
  }
  if (isUncFull) {
    return "file://" + stack.join("/");
  }
  return "file:///" + stack.join("/");
}

function getSwarmElapsedMs(swarm) {
  if (!swarm) return 0;
  if (swarm.status === "running" && swarm.createdAt) {
    const start = new Date(swarm.createdAt).getTime();
    if (!Number.isNaN(start)) {
      return Math.max(Number(swarm.wallTimeMs) || 0, Date.now() - start);
    }
  }
  return Number(swarm.wallTimeMs) || 0;
}

function getVerifyBadgeInfo(verifyResult) {
  if (verifyResult == null) return null;
  if (typeof verifyResult === "boolean") {
    return {
      ok: verifyResult,
      label: verifyResult ? "Verify PASS" : "Verify FAIL",
      detail: "",
    };
  }
  if (typeof verifyResult === "string") {
    const lower = verifyResult.toLowerCase();
    const ok = lower.includes("pass") || lower === "ok" || lower === "true";
    return {
      ok,
      label: ok ? "Verify PASS" : "Verify FAIL",
      detail: verifyResult,
    };
  }
  if (typeof verifyResult === "object") {
    const ok =
      typeof verifyResult.ok === "boolean"
        ? verifyResult.ok
        : typeof verifyResult.passed === "boolean"
        ? verifyResult.passed
        : verifyResult.exitCode === 0;
    const detail =
      verifyResult.summary ||
      verifyResult.output ||
      verifyResult.command ||
      (verifyResult.exitCode != null ? "exit " + verifyResult.exitCode : "");
    return {
      ok,
      label: ok ? "Verify PASS" : "Verify FAIL",
      detail: String(detail || ""),
    };
  }
  return null;
}

function hasIsolatedWorktrees(swarm) {
  if (!swarm || !Array.isArray(swarm.workers)) return false;
  return swarm.workers.some((w) => Boolean(w && (w.isolatedWorktree || w.worktreePath)));
}

function isWorktreeMergedCleanly(swarm) {
  if (!swarm || !swarm.worktreeMergeSummary) return false;
  const s = swarm.worktreeMergeSummary;
  if (typeof s === "object") {
    return s.ok === true && (!Array.isArray(s.conflicts) || s.conflicts.length === 0);
  }
  return false;
}

function normalizeOverlaps(overlappingFiles) {
  if (!overlappingFiles) return [];
  if (Array.isArray(overlappingFiles)) {
    return overlappingFiles
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const f = item.file || item.path || "";
          const ws = Array.isArray(item.workers) ? " (" + item.workers.join(", ") + ")" : "";
          return f ? f + ws : JSON.stringify(item);
        }
        return "";
      })
      .filter(Boolean);
  }
  if (typeof overlappingFiles === "object") {
    return Object.entries(overlappingFiles).map(([file, ws]) =>
      Array.isArray(ws) ? file + " (" + ws.join(", ") + ")" : file
    );
  }
  return [];
}

function extractTextFromResult(result) {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content
    .filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n")
    .trim();
}

// -----------------------------------------------------------------------------
// Toast Helper
// -----------------------------------------------------------------------------

function showToast(msg, variant) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.className = "toast" + (variant ? " t-" + variant : "");
  el.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add("hidden");
  }, 3400);
}

// -----------------------------------------------------------------------------
// MCP App SDK Initialization & Server Tool Queue (<= 2 concurrent calls)
// -----------------------------------------------------------------------------

const app = new App({ name: "Magpie Swarm", version: "2.0.0" }, {});

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles && ctx.styles.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  const hasMaxHeight =
    ctx.containerDimensions &&
    typeof ctx.containerDimensions.maxHeight === "number" &&
    ctx.containerDimensions.maxHeight > 0;
  document.documentElement.setAttribute(
    "data-surface",
    hasMaxHeight ? "inline" : "full"
  );
}

function callServerToolSafe(name, args, opts) {
  const isPoll = Boolean(opts && opts.isPoll);
  if (!state.connected || !state.canCallTools) {
    return Promise.reject(new Error("Server tools unavailable in current host."));
  }
  if (isPoll && inFlightCalls >= 1) {
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    const execute = async () => {
      inFlightCalls += 1;
      try {
        const res = await app.callServerTool({
          name,
          arguments: args || {},
        });
        resolve(res);
      } catch (err) {
        reject(err);
      } finally {
        inFlightCalls -= 1;
        const next = toolCallQueue.shift();
        if (next) next();
      }
    };
    if (inFlightCalls < MAX_CONCURRENT_SERVER_CALLS) {
      execute();
    } else {
      toolCallQueue.push(execute);
    }
  });
}

function upsertSwarmSummary(swarm) {
  if (!swarm || !swarm.swarmId) return;
  const workers = Array.isArray(swarm.workers) ? swarm.workers : [];
  const doneCount = workers.filter((w) => w && w.status === "done").length;
  const boardCount = Array.isArray(swarm.board) ? swarm.board.length : 0;
  const entry = {
    swarmId: swarm.swarmId,
    title: swarm.title || swarm.swarmId,
    status: swarm.status || "running",
    workerCount: workers.length,
    doneCount,
    boardCount,
    createdAt: swarm.createdAt || null,
    updatedAt: swarm.updatedAt || null,
    workspaceRoot: swarm.workspaceRoot || "",
  };
  const idx = state.swarms.findIndex((s) => s && s.swarmId === swarm.swarmId);
  if (idx >= 0) {
    state.swarms[idx] = Object.assign({}, state.swarms[idx], entry);
  } else {
    state.swarms.unshift(entry);
  }
  if (swarm.workspaceRoot && !state.draft.workspaceRoot) {
    state.draft.workspaceRoot = swarm.workspaceRoot;
  }
}

function applyStructuredData(data) {
  if (!data || typeof data !== "object") return;
  state.loading = false;
  state.errorBanner = null;

  if (data.gateway && typeof data.gateway === "object") {
    state.gateway = data.gateway;
  }
  if (Array.isArray(data.swarms)) {
    state.swarms = data.swarms.slice();
    if (!state.draft.workspaceRoot && state.swarms[0] && state.swarms[0].workspaceRoot) {
      state.draft.workspaceRoot = state.swarms[0].workspaceRoot;
    }
  }
  if (Object.prototype.hasOwnProperty.call(data, "mergeResult") && data.mergeResult) {
    state.mergeResult = data.mergeResult;
  }
  if (data.swarm && typeof data.swarm === "object" && data.swarm.swarmId) {
    const switching =
      !state.activeSwarm || state.activeSwarm.swarmId !== data.swarm.swarmId;
    state.activeSwarm = data.swarm;
    if (switching) {
      state.filterWorker = "all";
      state.filterKind = "all";
      state.mergeResult = null;
      state.lastRenderedBoardKey = "";
      state.lastRenderedSeqCount = 0;
      state.lastWorkerSignature = "";
    }
    upsertSwarmSummary(data.swarm);
  }
  syncTimers();
  renderAll();
}

// Register ALL 4 SDK handlers BEFORE app.connect()
app.ontoolinput = (params) => {
  const args = (params && params.arguments) || {};
  state.loading = true;
  state.errorBanner = null;
  if (args.title) {
    state.loadingNote = "Launching swarm: " + String(args.title) + "...";
  } else if (args.swarmId) {
    state.loadingNote = "Loading swarm " + String(args.swarmId) + "...";
  } else {
    state.loadingNote = "Loading Magpie Swarm...";
  }
  renderAll();
};

app.ontoolresult = (result) => {
  receivedInitialResult = true;
  if (result && result.isError) {
    state.loading = false;
    state.errorBanner = extractTextFromResult(result) || "Tool call returned an error.";
    renderAll();
    return;
  }
  if (result && result.structuredContent && typeof result.structuredContent === "object") {
    applyStructuredData(result.structuredContent);
    return;
  }
  // Fallback if result was trimmed or lacked structuredContent
  state.loading = false;
  renderAll();
  if (state.connected && state.canCallTools) {
    refreshSwarmsList();
  }
};

app.ontoolcancelled = () => {
  state.loading = false;
  state.loadingNote = "";
  showToast("Tool call was cancelled.", "info");
  renderAll();
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

// -----------------------------------------------------------------------------
// Live Polling (2000ms ONLY while activeSwarm.status === "running")
// -----------------------------------------------------------------------------

function syncTimers() {
  const shouldPoll =
    state.connected &&
    state.canCallTools &&
    state.activeSwarm &&
    state.activeSwarm.status === "running" &&
    !document.hidden;

  if (shouldPoll && !pollTimer) {
    pollTimer = setInterval(pollActiveSwarm, POLL_INTERVAL_MS);
  } else if (!shouldPoll && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  const shouldTickElapsed =
    state.activeSwarm && state.activeSwarm.status === "running" && !document.hidden;
  if (shouldTickElapsed && !elapsedTimer) {
    elapsedTimer = setInterval(updateElapsedDomOnly, 1000);
  } else if (!shouldTickElapsed && elapsedTimer) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

function updateElapsedDomOnly() {
  const el = document.getElementById("elapsed-display");
  if (!el || !state.activeSwarm) return;
  el.textContent = formatDuration(getSwarmElapsedMs(state.activeSwarm));
}

async function pollActiveSwarm() {
  if (
    pollInFlight ||
    document.hidden ||
    !state.activeSwarm ||
    state.activeSwarm.status !== "running"
  ) {
    return;
  }
  const swarmId = state.activeSwarm.swarmId;
  pollInFlight = true;
  try {
    const res = await callServerToolSafe(
      "magpie_ui_get_swarm",
      { swarmId },
      { isPoll: true }
    );
    if (!res) return;
    if (res.structuredContent && res.structuredContent.swarm) {
      const prevStatus = state.activeSwarm ? state.activeSwarm.status : null;
      applyStructuredData(res.structuredContent);
      if (prevStatus === "running" && state.activeSwarm.status !== "running") {
        // One quiet list refresh on completion to sync counts
        refreshSwarmsList({ silent: true });
      }
    }
  } catch (_) {
    // Transient poll error: keep UI responsive, next tick retries while running
  } finally {
    pollInFlight = false;
  }
}

document.addEventListener("visibilitychange", () => {
  syncTimers();
  if (!document.hidden && state.activeSwarm && state.activeSwarm.status === "running") {
    pollActiveSwarm();
  }
});

// -----------------------------------------------------------------------------
// Server Actions
// -----------------------------------------------------------------------------

async function refreshSwarmsList(opts) {
  const silent = Boolean(opts && opts.silent);
  try {
    const res = await callServerToolSafe("magpie_ui_list_swarms", {});
    if (res && res.isError) {
      if (!silent) showToast(extractTextFromResult(res) || "Failed to list swarms", "danger");
      return;
    }
    if (res && res.structuredContent) {
      applyStructuredData(res.structuredContent);
    }
  } catch (err) {
    if (!silent) showToast("List swarms failed: " + err.message, "danger");
  }
}

async function selectSwarm(swarmId) {
  if (!swarmId) {
    state.activeSwarm = null;
    state.mergeResult = null;
    syncTimers();
    renderAll();
    return;
  }
  state.busyAction = "load";
  renderHeader();
  try {
    const res = await callServerToolSafe("magpie_ui_get_swarm", { swarmId });
    if (res && res.isError) {
      showToast(extractTextFromResult(res) || "Could not load swarm", "danger");
      return;
    }
    if (res && res.structuredContent) {
      applyStructuredData(res.structuredContent);
    }
  } catch (err) {
    showToast("Failed to load swarm: " + err.message, "danger");
  } finally {
    state.busyAction = null;
    renderHeader();
  }
}

async function handleRefreshClick() {
  state.busyAction = "refresh";
  renderHeader();
  try {
    if (state.activeSwarm && state.activeSwarm.swarmId) {
      const res = await callServerToolSafe("magpie_ui_get_swarm", {
        swarmId: state.activeSwarm.swarmId,
      });
      if (res && res.structuredContent) {
        applyStructuredData(res.structuredContent);
      }
    }
    await refreshSwarmsList({ silent: true });
  } catch (err) {
    showToast("Refresh failed: " + err.message, "danger");
  } finally {
    state.busyAction = null;
    renderHeader();
  }
}

async function handleStopSwarm() {
  if (!state.activeSwarm) return;
  state.busyAction = "stop";
  renderHeader();
  try {
    const res = await callServerToolSafe("magpie_ui_stop_swarm", {
      swarmId: state.activeSwarm.swarmId,
    });
    if (res && res.isError) {
      showToast(extractTextFromResult(res) || "Stop failed", "danger");
      return;
    }
    if (res && res.structuredContent) {
      applyStructuredData(res.structuredContent);
      showToast("Swarm stopped.", "info");
    }
  } catch (err) {
    showToast("Stop failed: " + err.message, "danger");
  } finally {
    state.busyAction = null;
    renderHeader();
  }
}

async function handleMergeWorktrees() {
  if (!state.activeSwarm) return;
  state.busyAction = "merge";
  renderHeader();
  try {
    const res = await callServerToolSafe("magpie_ui_merge_worktrees", {
      swarmId: state.activeSwarm.swarmId,
    });
    if (res && res.isError) {
      showToast(extractTextFromResult(res) || "Worktree merge failed", "danger");
      return;
    }
    if (res && res.structuredContent) {
      applyStructuredData(res.structuredContent);
      const mr = res.structuredContent.mergeResult;
      if (mr && mr.ok) {
        const count = Array.isArray(mr.filesApplied) ? mr.filesApplied.length : 0;
        showToast("Merged worktrees (" + count + " files applied).", "success");
      } else {
        showToast("Merge finished with conflicts — see banner.", "danger");
      }
    }
  } catch (err) {
    showToast("Merge failed: " + err.message, "danger");
  } finally {
    state.busyAction = null;
    renderHeader();
  }
}

async function handleSendMessage(e) {
  if (e) e.preventDefault();
  if (!state.activeSwarm) return;
  const input = document.getElementById("composer-input");
  const targetEl = document.getElementById("composer-target");
  const kindEl = document.getElementById("composer-kind");
  const text = input ? input.value.trim() : "";
  if (!text) return;

  const target = targetEl ? targetEl.value : "@all";
  const kind = kindEl ? kindEl.value : "message";

  state.busyAction = "send";
  updateComposerDisabled();
  try {
    const res = await callServerToolSafe("magpie_ui_post_message", {
      swarmId: state.activeSwarm.swarmId,
      to: [target],
      kind,
      text,
    });
    if (res && res.isError) {
      showToast(extractTextFromResult(res) || "Failed to post message", "danger");
      return;
    }
    if (input) input.value = "";
    if (res && res.structuredContent) {
      applyStructuredData(res.structuredContent);
      showToast("Posted to " + target, "success");
    }
  } catch (err) {
    showToast("Send failed: " + err.message, "danger");
  } finally {
    state.busyAction = null;
    updateComposerDisabled();
  }
}

async function handleSendSummaryToChat() {
  if (!state.activeSwarm || !state.canMessage) return;
  const sw = state.activeSwarm;
  const workers = Array.isArray(sw.workers) ? sw.workers : [];
  const lines = [
    "### Magpie Swarm Summary: " + (sw.title || sw.swarmId),
    "- **Swarm ID**: " + sw.swarmId,
    "- **Status**: " + sw.status + " (" + formatDuration(getSwarmElapsedMs(sw)) + ")",
  ];
  if (sw.workspaceRoot) lines.push("- **Workspace**: " + sw.workspaceRoot);
  if (workers.length > 0) {
    lines.push("", "**Workers:**");
    for (const w of workers) {
      const mods = Array.isArray(w.filesModified) && w.filesModified.length
        ? " | modified: " + w.filesModified.join(", ")
        : "";
      const summary = w.lastSummary ? " — " + w.lastSummary.slice(0, 220) : "";
      lines.push(
        "- @" + w.name + " [" + (w.role || "author") + ", Phase " + (w.phase ?? 0) + ", " + w.status + "]" + mods + summary
      );
    }
  }
  const board = Array.isArray(sw.board) ? sw.board : [];
  const recentDone = board.filter((m) => m.kind === "done" || m.kind === "review").slice(-4);
  if (recentDone.length > 0) {
    lines.push("", "**Latest Highlights:**");
    for (const m of recentDone) {
      lines.push("- #" + m.seq + " (" + m.from + ", " + m.kind + "): " + String(m.text || "").slice(0, 260));
    }
  }

  state.busyAction = "chat";
  updateComposerDisabled();
  try {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: lines.join("\n") }],
    });
    showToast("Summary sent to conversation.", "success");
  } catch (err) {
    showToast("Could not send to chat: " + err.message, "danger");
  } finally {
    state.busyAction = null;
    updateComposerDisabled();
  }
}

async function openFileInAuxPane(filePath, baseDir) {
  const uri = toFileUri(filePath, baseDir);
  if (!uri) return;
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/toggle-aux-pane",
        params: { tabType: "fileView", uri },
      },
      TOGGLE_AUX_PANE_RESULT_SCHEMA
    );
    if (res && res.isError) {
      showToast("Side pane unavailable for " + getBasename(filePath), "info");
    }
  } catch (_) {
    showToast("Host does not support file side pane here.", "info");
  }
}

async function handleLaunchSwarm(formRoot) {
  syncDraftFromForm(formRoot);
  const d = state.draft;
  const cleanedWorkers = [];
  const nameSet = new Set();

  for (let i = 0; i < d.workers.length; i++) {
    const w = d.workers[i];
    const name = String(w.name || "").trim();
    const task = String(w.task || "").trim();
    if (!name) {
      showToast("Worker #" + (i + 1) + " needs a name.", "danger");
      return;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
      showToast("Invalid worker name '" + name + "' (use letters, digits, -, _).", "danger");
      return;
    }
    if (nameSet.has(name)) {
      showToast("Duplicate worker name: " + name, "danger");
      return;
    }
    if (!task) {
      showToast("Worker @" + name + " needs a task prompt.", "danger");
      return;
    }
    nameSet.add(name);
    const deps = String(w.dependsOn || "")
      .split(",")
      .map((s) => s.trim().replace(/^@/, ""))
      .filter(Boolean);
    const spec = {
      name,
      role: w.role || "author",
      task,
    };
    if (w.model && w.model.trim()) spec.model = w.model.trim();
    if (deps.length > 0) spec.dependsOn = deps;
    if (w.verifyCommand && w.verifyCommand.trim()) {
      spec.verifyCommand = w.verifyCommand.trim();
    }
    cleanedWorkers.push(spec);
  }

  if (cleanedWorkers.length === 0) {
    showToast("Add at least one worker.", "danger");
    return;
  }

  // Validate dependsOn references
  for (const w of cleanedWorkers) {
    if (!w.dependsOn) continue;
    for (const dep of w.dependsOn) {
      if (dep === w.name) {
        showToast("Worker @" + w.name + " cannot depend on itself.", "danger");
        return;
      }
      if (!nameSet.has(dep)) {
        showToast("Unknown dependency '@" + dep + "' on @" + w.name, "danger");
        return;
      }
    }
  }

  const payload = {
    title: d.title.trim() || "Magpie Swarm (" + cleanedWorkers.length + " workers)",
    allowWrite: Boolean(d.allowWrite),
    allowShell: Boolean(d.allowShell),
    isolatedWorktree: Boolean(d.isolatedWorktree),
    workers: cleanedWorkers,
  };
  if (d.model && d.model.trim()) payload.model = d.model.trim();
  if (d.workspaceRoot && d.workspaceRoot.trim()) {
    payload.workspaceRoot = d.workspaceRoot.trim();
  }

  state.busyAction = "launch";
  renderLauncherPanels();
  try {
    const res = await callServerToolSafe("magpie_ui_start_swarm", payload);
    if (res && res.isError) {
      showToast(extractTextFromResult(res) || "Failed to launch swarm", "danger");
      return;
    }
    state.drawerOpen = false;
    if (res && res.structuredContent) {
      applyStructuredData(res.structuredContent);
      showToast("Swarm launched!", "success");
    }
  } catch (err) {
    showToast("Launch failed: " + err.message, "danger");
  } finally {
    state.busyAction = null;
    renderLauncherPanels();
  }
}

// -----------------------------------------------------------------------------
// Rendering: Header, Telemetry/Banners, DAG Workflow, Board, Composer, Idle
// -----------------------------------------------------------------------------

function renderHeader() {
  const sw = state.activeSwarm;
  const select = document.getElementById("swarm-select");
  if (select) {
    const prevVal = sw ? sw.swarmId : "";
    const opts = ['<option value="">Overview / Swarms (' + state.swarms.length + ")</option>"];
    for (const item of state.swarms) {
      const id = String(item.swarmId || "");
      const label =
        (item.title || id) +
        " [" +
        (item.status || "?") +
        (item.workerCount != null ? " " + (item.doneCount || 0) + "/" + item.workerCount : "") +
        "]";
      opts.push(
        '<option value="' +
          escapeHtml(id) +
          '"' +
          (id === prevVal ? " selected" : "") +
          ">" +
          escapeHtml(label) +
          "</option>"
      );
    }
    select.innerHTML = opts.join("");
  }

  const statusWrap = document.getElementById("header-status");
  if (statusWrap) {
    if (!sw) {
      if (state.gateway) {
        const on = Boolean(state.gateway.online);
        statusWrap.innerHTML =
          '<span class="status-pill ' +
          (on ? "st-completed" : "st-failed") +
          '"><span class="status-dot"></span>' +
          (on ? "Gateway Online" : "Gateway Offline") +
          "</span>";
      } else {
        statusWrap.innerHTML = "";
      }
    } else {
      const st = String(sw.status || "running");
      const label = st.charAt(0).toUpperCase() + st.slice(1);
      const pulse = st === "running" ? " pulse" : "";
      statusWrap.innerHTML =
        '<span class="status-pill st-' +
        escapeHtml(st) +
        '"><span class="status-dot' +
        pulse +
        '"></span>' +
        escapeHtml(label) +
        '</span><span id="elapsed-display" class="elapsed-badge" title="Elapsed wall time">' +
        escapeHtml(formatDuration(getSwarmElapsedMs(sw))) +
        "</span>";
    }
  }

  const stopBtn = document.getElementById("btn-stop");
  if (stopBtn) {
    const showStop = Boolean(sw && sw.status === "running");
    stopBtn.classList.toggle("hidden", !showStop);
    stopBtn.disabled = state.busyAction === "stop";
  }

  const mergeBtn = document.getElementById("btn-merge");
  if (mergeBtn) {
    const showMerge = Boolean(
      sw &&
        sw.status === "completed" &&
        hasIsolatedWorktrees(sw) &&
        !isWorktreeMergedCleanly(sw)
    );
    mergeBtn.classList.toggle("hidden", !showMerge);
    mergeBtn.disabled = state.busyAction === "merge";
  }

  const refreshBtn = document.getElementById("btn-refresh");
  if (refreshBtn) {
    refreshBtn.disabled = state.busyAction === "refresh" || !state.canCallTools;
  }

  const newBtn = document.getElementById("btn-new-swarm");
  if (newBtn) {
    newBtn.textContent = state.drawerOpen ? "Close" : "+ New Swarm";
    newBtn.classList.toggle("btn-primary", !state.drawerOpen);
  }
}

function renderAlertsAndTelemetry() {
  const wrap = document.getElementById("alerts-wrap");
  if (!wrap) return;
  const parts = [];
  const sw = state.activeSwarm;

  if (state.loading && !sw) {
    parts.push(
      '<div class="banner banner-info"><span>' +
        escapeHtml(state.loadingNote || "Loading...") +
        "</span></div>"
    );
  }

  if (state.errorBanner) {
    parts.push(
      '<div class="banner banner-danger"><span>' +
        escapeHtml(state.errorBanner) +
        '</span><button type="button" class="btn btn-sm btn-ghost" data-action="dismiss-error">Dismiss</button></div>'
    );
  }

  if (sw) {
    const workers = Array.isArray(sw.workers) ? sw.workers : [];
    let totalPrompt = 0;
    let totalComp = 0;
    let totalSteps = 0;
    let doneCount = 0;
    for (const w of workers) {
      if (w.status === "done") doneCount += 1;
      totalSteps += Number(w.stepsExecuted) || 0;
      if (w.tokens) {
        totalPrompt += Number(w.tokens.prompt) || 0;
        totalComp += Number(w.tokens.completion) || 0;
      }
    }
    const boardLen = Array.isArray(sw.board) ? sw.board.length : 0;

    parts.push(
      '<div class="telemetry-bar">' +
        (sw.workspaceRoot
          ? '<span class="telemetry-item"><span>Workspace:</span><span class="telemetry-path" title="' +
            escapeHtml(sw.workspaceRoot) +
            '">' +
            escapeHtml(sw.workspaceRoot) +
            "</span></span>"
          : "") +
        '<span class="telemetry-item">Workers: <strong>' +
        doneCount +
        "/" +
        workers.length +
        "</strong></span>" +
        '<span class="telemetry-item">Steps: <strong>' +
        totalSteps +
        "</strong></span>" +
        '<span class="telemetry-item">Tokens: <strong>' +
        escapeHtml(formatTokens(totalPrompt + totalComp)) +
        "</strong> (" +
        escapeHtml(formatTokens(totalPrompt)) +
        " in / " +
        escapeHtml(formatTokens(totalComp)) +
        " out)</span>" +
        '<span class="telemetry-item">Board: <strong>#' +
        boardLen +
        "</strong></span>" +
        (hasIsolatedWorktrees(sw)
          ? '<span class="badge badge-worktree">' +
            (isWorktreeMergedCleanly(sw) ? "Worktrees Merged" : "Isolated Worktrees") +
            "</span>"
          : "") +
        "</div>"
    );

    const overlaps = normalizeOverlaps(sw.overlappingFiles);
    if (overlaps.length > 0) {
      parts.push(
        '<div class="banner banner-warning"><span><strong>Overlapping edits detected:</strong> ' +
          escapeHtml(overlaps.join(", ")) +
          "</span></div>"
      );
    }

    const mergeObj = state.mergeResult || sw.worktreeMergeSummary;
    if (mergeObj) {
      if (typeof mergeObj === "string") {
        parts.push(
          '<div class="banner banner-info"><span><strong>Worktree merge:</strong> ' +
            escapeHtml(mergeObj) +
            "</span></div>"
        );
      } else if (typeof mergeObj === "object") {
        const ok = Boolean(mergeObj.ok);
        const applied = Array.isArray(mergeObj.filesApplied) ? mergeObj.filesApplied : [];
        const conflicts = Array.isArray(mergeObj.conflicts) ? mergeObj.conflicts : [];
        const mergedWorkers = Array.isArray(mergeObj.mergedWorkers)
          ? mergeObj.mergedWorkers
          : [];
        const detail = ok
          ? "Merged " +
            (mergedWorkers.length ? mergedWorkers.join(", ") : "worktrees") +
            " (" +
            applied.length +
            " file" +
            (applied.length === 1 ? "" : "s") +
            " applied)"
          : "Merge conflict" +
            (conflicts.length
              ? ": " +
                conflicts
                  .map((c) => (typeof c === "string" ? c : c.file || c.reason || JSON.stringify(c)))
                  .join("; ")
              : "");
        parts.push(
          '<div class="banner ' +
            (ok ? "banner-success" : "banner-danger") +
            '"><span><strong>Worktrees:</strong> ' +
            escapeHtml(mergeObj.summary || mergeObj.message || detail) +
            "</span></div>"
        );
      }
    }
  }

  wrap.innerHTML = parts.join("");
}

function renderDagLanes() {
  const container = document.getElementById("dag-lanes");
  const countEl = document.getElementById("workflow-count");
  if (!container) return;

  const sw = state.activeSwarm;
  const workers = sw && Array.isArray(sw.workers) ? sw.workers : [];
  if (countEl) {
    const done = workers.filter((w) => w.status === "done").length;
    countEl.textContent = done + "/" + workers.length + " done";
  }

  if (workers.length === 0) {
    container.innerHTML = '<div class="empty-note">No workers in this swarm.</div>';
    return;
  }

  const statusByName = new Map();
  for (const w of workers) {
    statusByName.set(w.name, w.status);
  }

  const phaseMap = new Map();
  for (const w of workers) {
    const p = Number.isFinite(Number(w.phase)) ? Number(w.phase) : 0;
    if (!phaseMap.has(p)) phaseMap.set(p, []);
    phaseMap.get(p).push(w);
  }
  const phases = Array.from(phaseMap.keys()).sort((a, b) => a - b);
  const mergedClean = isWorktreeMergedCleanly(sw);
  const html = [];

  phases.forEach((phaseNum, pIdx) => {
    if (pIdx > 0) {
      html.push('<div class="phase-arrow" aria-hidden="true">&#8595;</div>');
    }
    const group = phaseMap.get(phaseNum);
    const groupDone = group.filter((w) => w.status === "done").length;

    html.push('<section class="phase-lane">');
    html.push(
      '<div class="phase-header">' +
        '<span class="phase-tag">Phase ' +
        phaseNum +
        "</span>" +
        '<span class="phase-meta">' +
        groupDone +
        "/" +
        group.length +
        " done</span>" +
        '<span class="phase-divider"></span>' +
        "</div>"
    );
    html.push('<div class="workers-grid">');

    for (const w of group) {
      const st = String(w.status || "pending");
      const role = String(w.role || "author");
      const roleCls =
        role === "verifier"
          ? "badge-verifier"
          : role === "researcher"
          ? "badge-researcher"
          : "badge-author";
      const deps = Array.isArray(w.dependsOn) ? w.dependsOn : [];
      const mods = Array.isArray(w.filesModified) ? w.filesModified : [];
      const reads = Array.isArray(w.filesRead) ? w.filesRead : [];
      const verify = getVerifyBadgeInfo(w.verifyResult);
      const tokIn = w.tokens ? Number(w.tokens.prompt) || 0 : 0;
      const tokOut = w.tokens ? Number(w.tokens.completion) || 0 : 0;
      const expanded = state.expandedWorkers.has(w.name);
      const baseDir =
        w.isolatedWorktree && w.worktreePath && !mergedClean
          ? w.worktreePath
          : sw.workspaceRoot || "";

      html.push('<article class="worker-card st-' + escapeHtml(st) + '">');
      html.push(
        '<div class="worker-top">' +
          '<div class="worker-identity">' +
          '<span class="worker-dot st-' +
          escapeHtml(st) +
          '" title="Status: ' +
          escapeHtml(st) +
          '"></span>' +
          '<button type="button" class="worker-name-btn" data-action="focus-worker" data-worker="' +
          escapeHtml(w.name) +
          '" title="Filter board &amp; target @' +
          escapeHtml(w.name) +
          '">@' +
          escapeHtml(w.name) +
          "</button>" +
          "</div>" +
          '<span class="badge ' +
          roleCls +
          '">' +
          escapeHtml(role) +
          "</span>" +
          "</div>"
      );

      // Subrow: model + status text + verify + worktree
      html.push('<div class="worker-subrow">');
      if (w.model) {
        html.push(
          '<span class="badge badge-model" title="' +
            escapeHtml(w.model) +
            '">' +
            escapeHtml(w.model) +
            "</span>"
        );
      }
      html.push('<span class="badge">' + escapeHtml(st) + "</span>");
      if (verify) {
        html.push(
          '<span class="badge ' +
            (verify.ok ? "badge-pass" : "badge-fail") +
            '" title="' +
            escapeHtml(verify.detail || verify.label) +
            '">' +
            escapeHtml(verify.label) +
            "</span>"
        );
      }
      if (w.isolatedWorktree) {
        html.push(
          '<span class="badge badge-worktree" title="' +
            escapeHtml(w.worktreePath || "Isolated git worktree") +
            '">worktree</span>'
        );
      }
      html.push("</div>");

      // Dependencies
      if (deps.length > 0) {
        html.push('<div class="dep-row"><span>after</span>');
        for (const dep of deps) {
          const depDone = statusByName.get(dep) === "done";
          html.push(
            '<span class="dep-pill' +
              (depDone ? " dep-done" : "") +
              '">@' +
              escapeHtml(dep) +
              "</span>"
          );
        }
        html.push("</div>");
      }

      // Metrics
      html.push(
        '<div class="worker-metrics">' +
          "<span>steps:" +
          (Number(w.stepsExecuted) || 0) +
          "</span>" +
          "<span>wake:" +
          (Number(w.wakeups) || 0) +
          "</span>" +
          '<span title="Prompt: ' +
          tokIn +
          " / Completion: " +
          tokOut +
          '">tok:' +
          escapeHtml(formatTokens(tokIn + tokOut)) +
          "</span>" +
          (reads.length > 0
            ? '<span class="files-read-hint" title="' +
              escapeHtml(reads.join("\n")) +
              '">read:' +
              reads.length +
              "</span>"
            : "") +
          "</div>"
      );

      // Error or Summary
      if (w.error) {
        html.push('<div class="worker-error">' + escapeHtml(w.error) + "</div>");
      }
      if (w.lastSummary) {
        html.push(
          '<div class="worker-summary' +
            (expanded ? "" : " clamped") +
            '" data-action="toggle-summary" data-worker="' +
            escapeHtml(w.name) +
            '" title="Click to expand/collapse">' +
            escapeHtml(w.lastSummary) +
            "</div>"
        );
      }

      // Modified file chips (clickable -> com.google.antigravity/toggle-aux-pane)
      if (mods.length > 0) {
        html.push('<div class="files-row">');
        for (const fp of mods) {
          html.push(
            '<button type="button" class="file-chip" data-action="open-file" data-file-path="' +
              escapeHtml(fp) +
              '" data-base-dir="' +
              escapeHtml(baseDir) +
              '" title="Open ' +
              escapeHtml(fp) +
              ' in side pane">' +
              '<span aria-hidden="true">&#128196;</span>' +
              '<span class="file-chip-name">' +
              escapeHtml(getBasename(fp)) +
              "</span>" +
              "</button>"
          );
        }
        html.push("</div>");
      }

      html.push("</article>");
    }

    html.push("</div></section>");
  });

  container.innerHTML = html.join("");
}

function renderBoardFilters() {
  const sw = state.activeSwarm;
  const workerSelect = document.getElementById("filter-worker");
  const kindWrap = document.getElementById("filter-kinds");
  if (!sw) return;

  if (workerSelect) {
    const workers = Array.isArray(sw.workers) ? sw.workers : [];
    const names = ["coordinator"];
    for (const w of workers) {
      if (w && w.name && !names.includes(w.name)) names.push(w.name);
    }
    const opts = ['<option value="all">All agents</option>'];
    for (const n of names) {
      opts.push(
        '<option value="' +
          escapeHtml(n) +
          '"' +
          (state.filterWorker === n ? " selected" : "") +
          ">@" +
          escapeHtml(n) +
          "</option>"
      );
    }
    workerSelect.innerHTML = opts.join("");
  }

  if (kindWrap) {
    const kinds = [
      { id: "all", label: "All" },
      { id: "brief", label: "brief" },
      { id: "message", label: "message" },
      { id: "handoff", label: "handoff" },
      { id: "review", label: "review" },
      { id: "fix_request", label: "fix_request" },
      { id: "done", label: "done" },
    ];
    kindWrap.innerHTML = kinds
      .map(
        (k) =>
          '<button type="button" class="chip-toggle' +
          (state.filterKind === k.id ? " active" : "") +
          '" data-action="filter-kind" data-kind="' +
          k.id +
          '">' +
          k.label +
          "</button>"
      )
      .join("");
  }

  const autoEl = document.getElementById("chk-autoscroll");
  if (autoEl) autoEl.checked = state.autoScroll;
}

function renderBoardFeed() {
  const feed = document.getElementById("board-feed");
  const scrollWrap = document.getElementById("board-scroll");
  const countEl = document.getElementById("board-count");
  if (!feed || !state.activeSwarm) return;

  const board = Array.isArray(state.activeSwarm.board) ? state.activeSwarm.board : [];
  const filtered = board.filter((msg) => {
    if (state.filterKind !== "all" && msg.kind !== state.filterKind) return false;
    if (state.filterWorker !== "all") {
      const targetName = state.filterWorker;
      const fromMatch = String(msg.from || "").replace(/^@/, "") === targetName;
      const toList = normalizeRecipients(msg.to);
      const toMatch =
        toList.includes("@" + targetName) || toList.includes("@all");
      if (!fromMatch && !toMatch) return false;
    }
    return true;
  });

  if (countEl) {
    countEl.textContent =
      filtered.length === board.length
        ? board.length + " msgs"
        : filtered.length + "/" + board.length + " msgs";
  }

  const lastSeq = filtered.length ? filtered[filtered.length - 1].seq : 0;
  const renderKey =
    state.activeSwarm.swarmId +
    "|" +
    state.filterWorker +
    "|" +
    state.filterKind +
    "|" +
    filtered.length +
    "|" +
    lastSeq;

  if (renderKey === state.lastRenderedBoardKey) return;
  const hadNewMessages = filtered.length > state.lastRenderedSeqCount;
  state.lastRenderedBoardKey = renderKey;
  state.lastRenderedSeqCount = filtered.length;

  if (filtered.length === 0) {
    feed.innerHTML =
      '<div class="empty-note">' +
      (board.length === 0
        ? "No board messages yet."
        : "No messages match the current filter.") +
      "</div>";
    return;
  }

  const items = [];
  for (const m of filtered) {
    const kind = String(m.kind || "message");
    const toChips = normalizeRecipients(m.to)
      .map((r) => '<span class="msg-to-chip">' + escapeHtml(r) + "</span>")
      .join("");
    items.push(
      '<article class="msg-card kind-' +
        escapeHtml(kind) +
        '">' +
        '<div class="msg-meta">' +
        '<span class="msg-seq">#' +
        escapeHtml(m.seq) +
        "</span>" +
        '<span class="msg-from">' +
        escapeHtml(m.from || "system") +
        "</span>" +
        (toChips ? '<span class="msg-arrow">&#8594;</span>' + toChips : "") +
        '<span class="kind-badge k-' +
        escapeHtml(kind) +
        '">' +
        escapeHtml(kind) +
        "</span>" +
        '<span class="msg-time" title="' +
        escapeHtml(m.timestamp || "") +
        '">' +
        escapeHtml(formatClockTime(m.timestamp)) +
        "</span>" +
        "</div>" +
        '<div class="msg-body">' +
        formatSafeMessageText(m.text || "") +
        "</div>" +
        "</article>"
    );
  }
  feed.innerHTML = items.join("");

  if (scrollWrap && state.autoScroll && (hadNewMessages || scrollWrap.scrollTop === 0)) {
    requestAnimationFrame(() => {
      scrollWrap.scrollTop = scrollWrap.scrollHeight;
    });
  }
}

function renderComposer() {
  const sw = state.activeSwarm;
  const bar = document.getElementById("composer-bar");
  if (!bar) return;
  bar.classList.toggle("hidden", !sw);
  if (!sw) return;

  const workers = Array.isArray(sw.workers) ? sw.workers : [];
  const sig = sw.swarmId + ":" + workers.map((w) => w.name).join(",");
  const targetEl = document.getElementById("composer-target");
  if (targetEl && sig !== state.lastWorkerSignature) {
    const prev = targetEl.value || "@all";
    const opts = ['<option value="@all">@all</option>'];
    for (const w of workers) {
      const val = "@" + w.name;
      opts.push(
        '<option value="' +
          escapeHtml(val) +
          '"' +
          (val === prev ? " selected" : "") +
          ">" +
          escapeHtml(val) +
          "</option>"
      );
    }
    targetEl.innerHTML = opts.join("");
    state.lastWorkerSignature = sig;
  }

  const chatBtn = document.getElementById("btn-send-summary");
  if (chatBtn) {
    // Strictly gated on app.getHostCapabilities()?.message
    chatBtn.classList.toggle("hidden", !state.canMessage);
  }
  updateComposerDisabled();
}

function updateComposerDisabled() {
  const sendBtn = document.getElementById("btn-composer-send");
  const chatBtn = document.getElementById("btn-send-summary");
  const isStopped = Boolean(state.activeSwarm && state.activeSwarm.status === "stopped");
  if (sendBtn) {
    sendBtn.disabled =
      state.busyAction === "send" || !state.canCallTools || isStopped;
    sendBtn.title = isStopped ? "Swarm is stopped" : "Post message to board";
  }
  if (chatBtn) {
    chatBtn.disabled = state.busyAction === "chat" || !state.canMessage;
  }
}

// -----------------------------------------------------------------------------
// Quick Launch Form & Idle View
// -----------------------------------------------------------------------------

function buildModelsDatalistOptions(models) {
  return models
    .map((m) => {
      const label =
        m.displayName && m.displayName !== m.id
          ? m.displayName + (m.provider ? " (" + m.provider + ")" : "")
          : m.provider || "";
      return (
        '<option value="' +
        escapeHtml(m.id) +
        '">' +
        escapeHtml(label) +
        "</option>"
      );
    })
    .join("");
}

function buildLaunchFormHtml(scope) {
  const d = state.draft;
  const models = normalizeModels(state.gateway && state.gateway.models);
  const defaultPlaceholder =
    (state.gateway && state.gateway.defaultModel) ||
    (models[0] && models[0].id) ||
    "gateway default";
  const listId = "magpie-models-" + scope;
  const datalist =
    '<datalist id="' +
    listId +
    '">' +
    buildModelsDatalistOptions(models) +
    "</datalist>";

  const workerRows = d.workers
    .map((w, idx) => {
      return (
        '<div class="worker-draft-row" data-draft-idx="' +
        idx +
        '">' +
        '<div class="worker-draft-top">' +
        '<input class="input mono" data-field="name" placeholder="name (e.g. author)" value="' +
        escapeHtml(w.name) +
        '" />' +
        '<select class="select" data-field="role">' +
        '<option value="author"' +
        (w.role === "author" ? " selected" : "") +
        ">author</option>" +
        '<option value="verifier"' +
        (w.role === "verifier" ? " selected" : "") +
        ">verifier</option>" +
        '<option value="researcher"' +
        (w.role === "researcher" ? " selected" : "") +
        ">researcher</option>" +
        "</select>" +
        '<input class="input mono" data-field="model" list="' +
        listId +
        '" placeholder="model (inherit)" value="' +
        escapeHtml(w.model) +
        '" />' +
        '<input class="input mono" data-field="dependsOn" placeholder="dependsOn (csv)" value="' +
        escapeHtml(w.dependsOn) +
        '" />' +
        '<button type="button" class="btn btn-sm btn-ghost" data-action="remove-worker" data-idx="' +
        idx +
        '"' +
        (d.workers.length <= 1 ? " disabled" : "") +
        ' title="Remove worker">&#10005;</button>' +
        "</div>" +
        '<textarea class="textarea" data-field="task" placeholder="Task instructions for @' +
        escapeHtml(w.name || "worker") +
        ' (owns specific files, clear done criteria)">' +
        escapeHtml(w.task) +
        "</textarea>" +
        '<input class="input mono" data-field="verifyCommand" placeholder="Optional verifyCommand (e.g. npm test or node --check ...)" value="' +
        escapeHtml(w.verifyCommand) +
        '" />' +
        "</div>"
      );
    })
    .join("");

  const launching = state.busyAction === "launch";
  return (
    '<div class="launch-form" data-launch-scope="' +
    scope +
    '">' +
    datalist +
    '<div class="preset-row">' +
    '<span style="font-size:11px;color:var(--tx-2);font-weight:600;">Presets:</span>' +
    '<button type="button" class="btn btn-sm" data-action="preset-dag">Author &#8594; Verifier DAG</button>' +
    '<button type="button" class="btn btn-sm" data-action="preset-parallel">Parallel Researchers</button>' +
    '<button type="button" class="btn btn-sm" data-action="preset-single">Single Worker</button>' +
    "</div>" +
    '<div class="form-grid">' +
    '<div class="field"><label>Swarm Title</label>' +
    '<input class="input" data-top-field="title" placeholder="e.g. Refactor parser &amp; verify tests" value="' +
    escapeHtml(d.title) +
    '" /></div>' +
    '<div class="field"><label>Default Magpie Model</label>' +
    '<input class="input mono" data-top-field="model" list="' +
    listId +
    '" placeholder="' +
    escapeHtml(defaultPlaceholder) +
    '" value="' +
    escapeHtml(d.model) +
    '" /></div>' +
    '<div class="field"><label>Workspace Root</label>' +
    '<input class="input mono" data-top-field="workspaceRoot" placeholder="Optional absolute path" value="' +
    escapeHtml(d.workspaceRoot) +
    '" /></div>' +
    "</div>" +
    '<div class="checks-row">' +
    '<label class="check-label"><input type="checkbox" data-top-check="allowWrite"' +
    (d.allowWrite ? " checked" : "") +
    " /> Allow Write</label>" +
    '<label class="check-label"><input type="checkbox" data-top-check="allowShell"' +
    (d.allowShell ? " checked" : "") +
    " /> Allow Shell</label>" +
    '<label class="check-label"><input type="checkbox" data-top-check="isolatedWorktree"' +
    (d.isolatedWorktree ? " checked" : "") +
    " /> Isolated Git Worktrees</label>" +
    "</div>" +
    '<div class="worker-draft-list">' +
    workerRows +
    "</div>" +
    '<div class="form-actions">' +
    '<button type="button" class="btn btn-sm" data-action="add-worker">+ Add Worker</button>' +
    '<button type="button" class="btn btn-primary" data-action="submit-launch"' +
    (launching || !state.canCallTools ? " disabled" : "") +
    ">" +
    (launching ? "Launching..." : "Launch Magpie Swarm") +
    "</button>" +
    "</div>" +
    "</div>"
  );
}

function syncDraftFromForm(formRoot) {
  if (!formRoot) return;
  const titleEl = formRoot.querySelector('[data-top-field="title"]');
  const modelEl = formRoot.querySelector('[data-top-field="model"]');
  const wsEl = formRoot.querySelector('[data-top-field="workspaceRoot"]');
  const writeEl = formRoot.querySelector('[data-top-check="allowWrite"]');
  const shellEl = formRoot.querySelector('[data-top-check="allowShell"]');
  const wtEl = formRoot.querySelector('[data-top-check="isolatedWorktree"]');

  if (titleEl) state.draft.title = titleEl.value;
  if (modelEl) state.draft.model = modelEl.value;
  if (wsEl) state.draft.workspaceRoot = wsEl.value;
  if (writeEl) state.draft.allowWrite = writeEl.checked;
  if (shellEl) state.draft.allowShell = shellEl.checked;
  if (wtEl) state.draft.isolatedWorktree = wtEl.checked;

  const rows = formRoot.querySelectorAll(".worker-draft-row");
  if (rows.length > 0) {
    const nextWorkers = [];
    rows.forEach((row) => {
      nextWorkers.push({
        name: (row.querySelector('[data-field="name"]') || {}).value || "",
        role: (row.querySelector('[data-field="role"]') || {}).value || "author",
        model: (row.querySelector('[data-field="model"]') || {}).value || "",
        dependsOn: (row.querySelector('[data-field="dependsOn"]') || {}).value || "",
        task: (row.querySelector('[data-field="task"]') || {}).value || "",
        verifyCommand: (row.querySelector('[data-field="verifyCommand"]') || {}).value || "",
      });
    });
    state.draft.workers = nextWorkers;
  }
}

function renderLauncherPanels() {
  const drawer = document.getElementById("launcher-drawer");
  if (drawer) {
    const showDrawer = Boolean(state.drawerOpen && state.activeSwarm);
    drawer.classList.toggle("hidden", !showDrawer);
    if (showDrawer) {
      drawer.innerHTML =
        '<div class="panel-card">' +
        '<div class="panel-card-head"><span>Launch New Magpie Swarm</span>' +
        '<button type="button" class="btn btn-sm btn-ghost" data-action="close-drawer">Close</button></div>' +
        '<div class="panel-card-body">' +
        buildLaunchFormHtml("drawer") +
        "</div></div>";
    }
  }

  const idleLaunch = document.getElementById("idle-launch-body");
  if (idleLaunch && !state.activeSwarm) {
    idleLaunch.innerHTML = buildLaunchFormHtml("idle");
  }
}

function renderIdleView() {
  const idleView = document.getElementById("idle-view");
  const activeView = document.getElementById("active-view");
  const hasSwarm = Boolean(state.activeSwarm);
  if (idleView) idleView.classList.toggle("hidden", hasSwarm);
  if (activeView) activeView.classList.toggle("hidden", !hasSwarm);
  if (hasSwarm) return;

  const gwBody = document.getElementById("idle-gateway-body");
  if (gwBody) {
    const gw = state.gateway;
    if (!gw) {
      gwBody.innerHTML =
        '<div class="empty-note">Waiting for Magpie gateway status...</div>';
    } else {
      const models = normalizeModels(gw.models);
      const shown = models.slice(0, 12);
      const count = gw.modelCount != null ? gw.modelCount : models.length;
      gwBody.innerHTML =
        '<div class="gateway-meta">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
        '<span class="status-pill ' +
        (gw.online ? "st-completed" : "st-failed") +
        '"><span class="status-dot"></span>' +
        (gw.online ? "Online" : "Offline") +
        "</span>" +
        '<span class="badge">' +
        escapeHtml(count) +
        " models</span>" +
        "</div>" +
        '<div class="gateway-url">' +
        escapeHtml(gw.baseUrl || "Local Magpie Gateway") +
        (gw.defaultModel
          ? ' &middot; default: <strong>' + escapeHtml(gw.defaultModel) + "</strong>"
          : "") +
        "</div>" +
        (shown.length > 0
          ? '<div class="model-chips">' +
            shown
              .map((m) => {
                const tip =
                  m.displayName +
                  (m.provider ? " [" + m.provider + "]" : "") +
                  (m.reasoning ? " · reasoning" : "") +
                  (m.toolCall ? " · tools" : "");
                return (
                  '<span class="badge badge-model" title="' +
                  escapeHtml(tip) +
                  '">' +
                  escapeHtml(m.id) +
                  "</span>"
                );
              })
              .join("") +
            (models.length > shown.length
              ? '<span class="badge">+' + (models.length - shown.length) + " more</span>"
              : "") +
            "</div>"
          : "") +
        "</div>";
    }
  }

  const recBody = document.getElementById("idle-recent-body");
  if (recBody) {
    if (state.swarms.length === 0) {
      recBody.innerHTML =
        '<div class="empty-note">No swarms yet. Use Quick Launch to start one.</div>';
    } else {
      recBody.innerHTML =
        '<div class="recent-list">' +
        state.swarms
          .slice(0, 12)
          .map((s) => {
            const st = String(s.status || "completed");
            return (
              '<button type="button" class="recent-item" data-action="open-swarm" data-swarm-id="' +
              escapeHtml(s.swarmId) +
              '">' +
              '<div class="recent-main">' +
              '<div class="recent-title">' +
              escapeHtml(s.title || s.swarmId) +
              "</div>" +
              '<div class="recent-sub">' +
              escapeHtml(s.doneCount || 0) +
              "/" +
              escapeHtml(s.workerCount || 0) +
              " workers &middot; #" +
              escapeHtml(s.boardCount || 0) +
              " msgs" +
              (s.updatedAt ? " &middot; " + escapeHtml(formatClockTime(s.updatedAt)) : "") +
              "</div>" +
              "</div>" +
              '<span class="status-pill st-' +
              escapeHtml(st) +
              '"><span class="status-dot' +
              (st === "running" ? " pulse" : "") +
              '"></span>' +
              escapeHtml(st) +
              "</span>" +
              "</button>"
            );
          })
          .join("") +
        "</div>";
    }
  }

  // Populate idle launch form if empty; otherwise refresh only datalist & untouched placeholders
  const idleLaunch = document.getElementById("idle-launch-body");
  if (idleLaunch) {
    if (!idleLaunch.querySelector(".launch-form")) {
      idleLaunch.innerHTML = buildLaunchFormHtml("idle");
    } else {
      syncLaunchFormDynamicHints(idleLaunch, "idle");
    }
  }
}

function syncLaunchFormDynamicHints(root, scope) {
  const models = normalizeModels(state.gateway && state.gateway.models);
  const dl = root.querySelector("#magpie-models-" + scope);
  if (dl) {
    dl.innerHTML = buildModelsDatalistOptions(models);
  }
  const modelInput = root.querySelector('[data-top-field="model"]');
  if (modelInput) {
    const ph =
      (state.gateway && state.gateway.defaultModel) ||
      (models[0] && models[0].id) ||
      "gateway default";
    modelInput.placeholder = ph;
  }
  const wsInput = root.querySelector('[data-top-field="workspaceRoot"]');
  if (wsInput && !wsInput.value && document.activeElement !== wsInput && state.draft.workspaceRoot) {
    wsInput.value = state.draft.workspaceRoot;
  }
}

function renderAll() {
  renderHeader();
  renderAlertsAndTelemetry();
  renderIdleView();
  if (state.activeSwarm) {
    renderDagLanes();
    renderBoardFilters();
    renderBoardFeed();
    renderComposer();
  }
  if (state.drawerOpen) {
    const drawer = document.getElementById("launcher-drawer");
    if (drawer) {
      if (!drawer.querySelector(".launch-form")) {
        renderLauncherPanels();
      } else {
        syncLaunchFormDynamicHints(drawer, "drawer");
      }
    }
  }
}

// -----------------------------------------------------------------------------
// Event Wiring (Delegated — Zero inline event handlers)
// -----------------------------------------------------------------------------

function wireEvents() {
  const swarmSelect = document.getElementById("swarm-select");
  if (swarmSelect) {
    swarmSelect.addEventListener("change", () => {
      selectSwarm(swarmSelect.value);
    });
  }

  const refreshBtn = document.getElementById("btn-refresh");
  if (refreshBtn) refreshBtn.addEventListener("click", handleRefreshClick);

  const stopBtn = document.getElementById("btn-stop");
  if (stopBtn) stopBtn.addEventListener("click", handleStopSwarm);

  const mergeBtn = document.getElementById("btn-merge");
  if (mergeBtn) mergeBtn.addEventListener("click", handleMergeWorktrees);

  const newBtn = document.getElementById("btn-new-swarm");
  if (newBtn) {
    newBtn.addEventListener("click", () => {
      if (!state.activeSwarm) {
        const el = document.getElementById("idle-launch-card");
        if (el) el.scrollIntoView({ behavior: "smooth" });
        return;
      }
      state.drawerOpen = !state.drawerOpen;
      renderHeader();
      renderLauncherPanels();
    });
  }

  const filterWorker = document.getElementById("filter-worker");
  if (filterWorker) {
    filterWorker.addEventListener("change", () => {
      state.filterWorker = filterWorker.value;
      renderBoardFeed();
    });
  }

  const autoChk = document.getElementById("chk-autoscroll");
  if (autoChk) {
    autoChk.addEventListener("change", () => {
      state.autoScroll = autoChk.checked;
      if (state.autoScroll) {
        const sc = document.getElementById("board-scroll");
        if (sc) sc.scrollTop = sc.scrollHeight;
      }
    });
  }

  const boardScroll = document.getElementById("board-scroll");
  if (boardScroll) {
    boardScroll.addEventListener("scroll", () => {
      const dist =
        boardScroll.scrollHeight - boardScroll.scrollTop - boardScroll.clientHeight;
      const nearBottom = dist < 36;
      if (state.autoScroll && !nearBottom) {
        state.autoScroll = false;
        const chk = document.getElementById("chk-autoscroll");
        if (chk) chk.checked = false;
      }
    });
  }

  const composerForm = document.getElementById("composer-form");
  if (composerForm) {
    composerForm.addEventListener("submit", handleSendMessage);
  }

  const chatBtn = document.getElementById("btn-send-summary");
  if (chatBtn) {
    chatBtn.addEventListener("click", handleSendSummaryToChat);
  }

  document.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");

    if (action === "dismiss-error") {
      state.errorBanner = null;
      renderAlertsAndTelemetry();
      return;
    }

    if (action === "open-file") {
      const fp = btn.getAttribute("data-file-path") || "";
      const base = btn.getAttribute("data-base-dir") || "";
      openFileInAuxPane(fp, base);
      return;
    }

    if (action === "toggle-summary") {
      const name = btn.getAttribute("data-worker");
      if (!name) return;
      if (state.expandedWorkers.has(name)) state.expandedWorkers.delete(name);
      else state.expandedWorkers.add(name);
      renderDagLanes();
      return;
    }

    if (action === "focus-worker") {
      const name = btn.getAttribute("data-worker");
      if (!name) return;
      state.filterWorker = state.filterWorker === name ? "all" : name;
      const targetEl = document.getElementById("composer-target");
      if (targetEl) targetEl.value = "@" + name;
      renderBoardFilters();
      renderBoardFeed();
      return;
    }

    if (action === "filter-kind") {
      state.filterKind = btn.getAttribute("data-kind") || "all";
      renderBoardFilters();
      renderBoardFeed();
      return;
    }

    if (action === "open-swarm") {
      const id = btn.getAttribute("data-swarm-id");
      if (id) selectSwarm(id);
      return;
    }

    if (action === "close-drawer") {
      state.drawerOpen = false;
      renderHeader();
      renderLauncherPanels();
      return;
    }

    const formRoot = btn.closest(".launch-form");
    if (formRoot) {
      if (action === "add-worker") {
        syncDraftFromForm(formRoot);
        state.draft.workers.push({
          name: "worker-" + (state.draft.workers.length + 1),
          role: "author",
          model: "",
          dependsOn: "",
          verifyCommand: "",
          task: "",
        });
        renderLauncherPanels();
        return;
      }
      if (action === "remove-worker") {
        syncDraftFromForm(formRoot);
        const idx = Number(btn.getAttribute("data-idx"));
        if (state.draft.workers.length > 1 && idx >= 0) {
          state.draft.workers.splice(idx, 1);
          renderLauncherPanels();
        }
        return;
      }
      if (action === "preset-dag") {
        syncDraftFromForm(formRoot);
        state.draft.workers = [
          {
            name: "author",
            role: "author",
            model: "",
            dependsOn: "",
            verifyCommand: "",
            task: "Implement the requested changes cleanly and post a concise handoff to @verifier.",
          },
          {
            name: "verifier",
            role: "verifier",
            model: "",
            dependsOn: "author",
            verifyCommand: "",
            task: "Review @author's diff and verify correctness; post fix_request to @author if issues exist, or finish_task when clean.",
          },
        ];
        renderLauncherPanels();
        return;
      }
      if (action === "preset-parallel") {
        syncDraftFromForm(formRoot);
        state.draft.workers = [
          {
            name: "analyst-a",
            role: "researcher",
            model: "",
            dependsOn: "",
            verifyCommand: "",
            task: "Inspect architecture, contracts, and edge cases in the workspace and post key findings.",
          },
          {
            name: "analyst-b",
            role: "researcher",
            model: "",
            dependsOn: "",
            verifyCommand: "",
            task: "Audit error handling, performance, and test coverage in the workspace and cross-check @analyst-a.",
          },
        ];
        renderLauncherPanels();
        return;
      }
      if (action === "preset-single") {
        syncDraftFromForm(formRoot);
        state.draft.workers = [
          {
            name: "worker",
            role: "author",
            model: "",
            dependsOn: "",
            verifyCommand: "",
            task: "",
          },
        ];
        renderLauncherPanels();
        return;
      }
      if (action === "submit-launch") {
        handleLaunchSwarm(formRoot);
      }
    }
  });
}

// -----------------------------------------------------------------------------
// Bootstrap
// -----------------------------------------------------------------------------

async function main() {
  wireEvents();
  renderAll();

  try {
    await app.connect();
    state.connected = true;
    const ctx = app.getHostContext();
    applyHostContext(ctx);
    const caps = app.getHostCapabilities() || {};
    state.canMessage = Boolean(caps.message);
    state.canCallTools = caps.serverTools !== false;
    renderAll();

    // If opened without an immediate ontoolresult (e.g. direct/sidebar reload), fetch list
    setTimeout(() => {
      if (!receivedInitialResult && state.connected && state.canCallTools) {
        refreshSwarmsList({ silent: true }).finally(() => {
          state.loading = false;
          renderAll();
        });
      }
    }, 900);
  } catch (err) {
    state.loading = false;
    state.connected = false;
    state.canCallTools = false;
    state.errorBanner =
      "MCP App host handshake did not complete (" +
      (err && err.message ? err.message : "standalone preview") +
      "). Open inside Antigravity via Magpie Swarm.";
    renderAll();
  }
}

main();
`;

// =============================================================================
// HTML Shell Template (Zero external URLs / scripts / stylesheets / fonts)
// =============================================================================

function minifyCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s*\n\s*/g, "")
    .replace(/\s*([{}:;,])\s*/g, "$1")
    .replace(/;}/g, "}")
    .trim();
}

function buildHtmlDocument(cssText, bundledJs) {
  const safeCss = minifyCss(cssText).replace(/<\/style/gi, "<\\/style");
  const safeJs = bundledJs.replace(/<\/script/gi, "<\\/script");
  return `<!DOCTYPE html>
<html lang="en" data-surface="full">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Magpie Swarm</title>
<style>${safeCss}</style>
</head>
<body>
<div class="app-shell">
  <header class="topbar">
    <div class="topbar-left">
      <span class="brand-mark">
        <svg viewBox="0 0 256 256" fill="none" aria-hidden="true">
          <rect x="16" y="16" width="224" height="224" rx="48" fill="#0F172A" stroke="#38BDF8" stroke-width="12"/>
          <path d="M68 170C88 140 112 108 156 84C174 75 190 78 202 90C186 94 176 102 168 116C186 114 198 122 204 134C178 138 154 150 128 178L68 170Z" fill="#F8FAFC"/>
          <path d="M96 158C116 138 138 120 168 114C158 134 140 152 114 172L96 158Z" fill="#38BDF8"/>
          <circle cx="72" cy="94" r="12" fill="#38BDF8"/>
          <circle cx="72" cy="134" r="12" fill="#818CF8"/>
        </svg>
        <span>Magpie Swarm</span>
      </span>
      <select id="swarm-select" class="swarm-select" aria-label="Select swarm"></select>
      <div id="header-status" style="display:inline-flex;align-items:center;gap:6px;"></div>
    </div>
    <div class="topbar-right">
      <button id="btn-refresh" type="button" class="btn btn-icon" title="Refresh swarm state" aria-label="Refresh">&#8635;</button>
      <button id="btn-stop" type="button" class="btn btn-danger hidden">Stop</button>
      <button id="btn-merge" type="button" class="btn btn-success hidden">Merge Worktrees</button>
      <button id="btn-new-swarm" type="button" class="btn btn-primary">+ New Swarm</button>
    </div>
  </header>

  <div id="alerts-wrap"></div>
  <div id="launcher-drawer" class="drawer-panel hidden"></div>

  <main id="idle-view" class="idle-wrap">
    <div class="idle-grid">
      <div style="display:flex;flex-direction:column;gap:14px;">
        <section class="panel-card">
          <div class="panel-card-head"><span>Magpie Gateway</span></div>
          <div id="idle-gateway-body" class="panel-card-body"></div>
        </section>
        <section class="panel-card">
          <div class="panel-card-head"><span>Recent Swarms</span></div>
          <div id="idle-recent-body" class="panel-card-body"></div>
        </section>
      </div>
      <section id="idle-launch-card" class="panel-card">
        <div class="panel-card-head"><span>Quick Launch Swarm</span></div>
        <div id="idle-launch-body" class="panel-card-body"></div>
      </section>
    </div>
  </main>

  <main id="active-view" class="workspace hidden">
    <section class="pane pane-workflow">
      <div class="pane-header">
        <span class="pane-title">DAG Workflow Lanes</span>
        <span id="workflow-count" class="phase-meta"></span>
      </div>
      <div id="dag-lanes" class="pane-scroll"></div>
    </section>

    <section class="pane pane-board">
      <div class="pane-header">
        <span class="pane-title">Shared Message Board</span>
        <span id="board-count" class="phase-meta"></span>
      </div>
      <div class="filter-bar">
        <select id="filter-worker" class="filter-select" aria-label="Filter by worker"></select>
        <div id="filter-kinds" class="filter-pills"></div>
        <label class="autoscroll-label">
          <input id="chk-autoscroll" type="checkbox" checked />
          Auto-scroll
        </label>
      </div>
      <div id="board-scroll" class="pane-scroll">
        <div id="board-feed" class="board-list"></div>
      </div>
      <div id="composer-bar" class="composer">
        <form id="composer-form" class="composer-row">
          <select id="composer-target" class="composer-select" aria-label="Recipient"></select>
          <select id="composer-kind" class="composer-select" aria-label="Message kind">
            <option value="message">message</option>
            <option value="fix_request">fix_request</option>
          </select>
          <input id="composer-input" class="composer-input" type="text" placeholder="Post to swarm board to wake targeted workers..." autocomplete="off" />
          <button id="btn-composer-send" type="submit" class="btn btn-primary">Send</button>
          <button id="btn-send-summary" type="button" class="btn hidden" title="Post a markdown summary into the conversation">Send Summary to Chat</button>
        </form>
      </div>
    </section>
  </main>
</div>
<div id="toast" class="toast hidden" role="status" aria-live="polite"></div>
<script>${safeJs}</script>
</body>
</html>
`;
}

// =============================================================================
// Temp-Dir Dependency Install, esbuild Bundling & Verification
// =============================================================================

function ensureBuildDirOutsideRepo() {
  const normRepo = path.resolve(REPO_ROOT).toLowerCase();
  const normBuild = path.resolve(BUILD_DIR).toLowerCase();
  if (normBuild === normRepo || normBuild.startsWith(normRepo + path.sep)) {
    throw new Error(`Refusing to install build dependencies inside repo: ${BUILD_DIR}`);
  }
}

function hasInstalledDeps(dir) {
  return (
    fs.existsSync(path.join(dir, "node_modules", "@modelcontextprotocol", "ext-apps", "package.json")) &&
    fs.existsSync(path.join(dir, "node_modules", "esbuild", "lib", "main.js"))
  );
}

async function ensureDependencies(clean) {
  ensureBuildDirOutsideRepo();
  if (clean && fs.existsSync(BUILD_DIR)) {
    await fsp.rm(BUILD_DIR, { recursive: true, force: true });
  }
  await fsp.mkdir(BUILD_DIR, { recursive: true });

  const pkgPath = path.join(BUILD_DIR, "package.json");
  if (!fs.existsSync(pkgPath)) {
    await fsp.writeFile(
      pkgPath,
      JSON.stringify({ name: "magpie-swarm-ui-builder", private: true, type: "module" }, null, 2),
      "utf8"
    );
  }

  if (!clean && hasInstalledDeps(BUILD_DIR)) {
    console.log(`[build-ui] Reusing cached build deps in ${BUILD_DIR}`);
    return;
  }

  console.log(`[build-ui] Installing ${REQUIRED_PACKAGES.join(", ")} in ${BUILD_DIR}...`);
  const isWin = process.platform === "win32";
  // On Windows, invoke via cmd.exe -> npm.cmd to bypass PowerShell npm.ps1 execution policy & Node EINVAL on .cmd
  const result = isWin
    ? spawnSync(
        "cmd.exe",
        ["/d", "/s", "/c", `npm.cmd install --no-audit --no-fund ${REQUIRED_PACKAGES.join(" ")}`],
        { cwd: BUILD_DIR, stdio: "inherit" }
      )
    : spawnSync(
        "npm",
        ["install", "--no-audit", "--no-fund", ...REQUIRED_PACKAGES],
        { cwd: BUILD_DIR, stdio: "inherit" }
      );

  if (result.error) {
    throw new Error(`Failed to invoke npm: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`npm install exited with status ${result.status}`);
  }
  if (!hasInstalledDeps(BUILD_DIR)) {
    throw new Error(`Expected packages missing after npm install in ${BUILD_DIR}`);
  }
}

function verifyBuiltHtml(html) {
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes === 0) throw new Error("Built HTML is empty.");
  if (bytes >= MAX_HTML_BYTES) {
    throw new Error(`Built HTML exceeds 1 MiB budget: ${bytes} bytes.`);
  }

  const forbiddenPatterns = [
    /<script[^>]+src\s*=/i,
    /<link[^>]+href\s*=/i,
    /@import\s+url\s*\(/i,
    /https?:\/\/(cdn\.|cdnjs\.|unpkg\.|fonts\.googleapis|fonts\.gstatic|esm\.sh)/i,
  ];
  for (const re of forbiddenPatterns) {
    if (re.test(html)) {
      throw new Error(`CSP violation: matched forbidden external resource pattern ${re}`);
    }
  }

  const requiredTokens = [
    "ontoolinput",
    "ontoolresult",
    "ontoolcancelled",
    "onhostcontextchanged",
    "com.google.antigravity/toggle-aux-pane",
    "magpie_ui_list_swarms",
    "magpie_ui_get_swarm",
    "magpie_ui_post_message",
    "magpie_ui_stop_swarm",
    "magpie_ui_merge_worktrees",
    "magpie_ui_start_swarm",
  ];
  for (const token of requiredTokens) {
    if (!html.includes(token)) {
      throw new Error(`Verification failed: built HTML missing required token "${token}"`);
    }
  }

  // Ensure repo remains 100% free of node_modules and package.json
  for (const forbiddenFile of ["node_modules", "package.json", "package-lock.json"]) {
    const p = path.join(REPO_ROOT, forbiddenFile);
    if (fs.existsSync(p)) {
      throw new Error(`Repo cleanliness check failed: unexpected ${p}`);
    }
  }

  return bytes;
}

async function main() {
  const clean = process.argv.includes("--clean");
  await ensureDependencies(clean);

  const entryPath = path.join(BUILD_DIR, "swarm-ui-entry.mjs");
  await fsp.writeFile(entryPath, CLIENT_JS, "utf8");

  const esbuildUrl = pathToFileURL(path.join(BUILD_DIR, "node_modules", "esbuild", "lib", "main.js")).href;
  const esbuild = await import(esbuildUrl);

  const buildRes = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    minify: true,
    format: "iife",
    target: ["es2022"],
    write: false,
    legalComments: "none",
    logLevel: "warning",
  });

  if (!buildRes.outputFiles || buildRes.outputFiles.length === 0) {
    throw new Error("esbuild produced no output.");
  }

  const bundledJs = buildRes.outputFiles[0].text;
  const html = buildHtmlDocument(APP_CSS, bundledJs);
  const bytes = verifyBuiltHtml(html);

  await fsp.mkdir(path.dirname(OUTPUT_HTML), { recursive: true });
  await fsp.writeFile(OUTPUT_HTML, html, "utf8");

  const kib = (bytes / 1024).toFixed(1);
  const pct = ((bytes / MAX_HTML_BYTES) * 100).toFixed(1);
  console.log(`[build-ui] Built ${OUTPUT_HTML}`);
  console.log(`[build-ui] Size: ${bytes} bytes (${kib} KiB, ${pct}% of 1 MiB limit)`);
  console.log("[build-ui] Checks passed: 0 external URLs, 0 repo node_modules/package.json.");
}

main().catch((err) => {
  console.error("[build-ui] ERROR:", err && err.stack ? err.stack : err);
  process.exit(1);
});
