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
 *   node scripts/build-ui.mjs --check   # build in memory and fail if assets/swarm-ui.html differs
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const OUTPUT_HTML = path.join(REPO_ROOT, "assets", "swarm-ui.html");
const BUILD_DIR = path.join(os.tmpdir(), "magpie-agy-ui-build");
const MAX_HTML_BYTES = 1024 * 1024; // 1 MiB strict budget (host resource limit is 10 MiB)

const REQUIRED_PACKAGES = ["@modelcontextprotocol/ext-apps@2.2.0", "esbuild@0.28.2"];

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
  --fb-text-tertiary: #59636e;
  --fb-text-inverse: #f9fafb;
  --fb-text-info: #1d4ed8;
  --fb-text-success: #047857;
  --fb-text-warning: #b45309;
  --fb-text-danger: #b91c1c;
  --fb-border-primary: #78828f;
  --fb-border-secondary: #e5e7eb;
  --fb-border-info: #bfdbfe;
  --fb-border-success: #a7f3d0;
  --fb-border-warning: #fde68a;
  --fb-border-danger: #fecaca;
  --fb-ring-primary: #1d4ed8;
  --fb-accent: #0369a1;
  --fb-accent-hover: #075985;
  --fb-accent-text: #ffffff;
  --fb-accent-soft: rgba(3, 105, 161, 0.1);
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
  --fb-text-tertiary: #8f99a8;
  --fb-text-inverse: #111827;
  --fb-text-info: #60a5fa;
  --fb-text-success: #34d399;
  --fb-text-warning: #fbbf24;
  --fb-text-danger: #f87171;
  --fb-border-primary: #6c7687;
  --fb-border-secondary: #252a34;
  --fb-border-info: rgba(96, 165, 250, 0.3);
  --fb-border-success: rgba(52, 211, 153, 0.3);
  --fb-border-warning: rgba(251, 191, 36, 0.3);
  --fb-border-danger: rgba(248, 113, 113, 0.32);
  --fb-ring-primary: #38bdf8;
  --fb-accent: #38bdf8;
  --fb-accent-hover: #7dd3fc;
  --fb-accent-text: #0f172a;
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
    --fb-text-tertiary: #8f99a8;
    --fb-text-inverse: #111827;
    --fb-text-info: #60a5fa;
    --fb-text-success: #34d399;
    --fb-text-warning: #fbbf24;
    --fb-text-danger: #f87171;
    --fb-border-primary: #6c7687;
    --fb-border-secondary: #252a34;
    --fb-border-info: rgba(96, 165, 250, 0.3);
    --fb-border-success: rgba(52, 211, 153, 0.3);
    --fb-border-warning: rgba(251, 191, 36, 0.3);
    --fb-border-danger: rgba(248, 113, 113, 0.32);
    --fb-ring-primary: #38bdf8;
    --fb-accent: #38bdf8;
    --fb-accent-hover: #7dd3fc;
    --fb-accent-text: #0f172a;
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
  --sans: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", Roboto, Oxygen, Ubuntu, Cantarell, sans-serif);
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

.main-content {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.main-content:focus {
  outline: none;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.skip-link {
  position: absolute;
  left: -9999px;
  top: auto;
  width: 1px;
  height: 1px;
  overflow: hidden;
  z-index: 100;
  padding: 6px 12px;
  border-radius: var(--r-md);
  background: var(--fb-accent);
  color: var(--fb-accent-text);
  font-size: 12px;
  font-weight: 600;
  text-decoration: none;
}

.skip-link:focus,
.skip-link:focus-visible {
  left: 8px;
  top: 8px;
  width: auto;
  height: auto;
  overflow: visible;
  outline: 2px solid var(--tx-1);
  outline-offset: 2px;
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
  margin: 0;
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
  cursor: pointer;
}

.swarm-select:focus {
  border-color: var(--fb-accent);
}

/* Shared Forced-Colors-Safe Keyboard Focus Indicator */
.btn:focus-visible,
.swarm-select:focus-visible,
.composer-input:focus-visible,
.composer-select:focus-visible,
.filter-select:focus-visible,
.input:focus-visible,
.textarea:focus-visible,
.select:focus-visible,
.file-chip:focus-visible,
.chip-toggle:focus-visible,
.recent-item:focus-visible,
.worker-name-btn:focus-visible,
.worker-summary:focus-visible,
.badge-verify-toggle:focus-visible,
.form-error-summary a:focus-visible,
#board-scroll:focus-visible,
input[type="checkbox"]:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
  box-shadow: 0 0 0 2px var(--bg-1);
}

#board-scroll:focus-visible {
  outline-offset: -2px;
}

@media (forced-colors: active) {
  .skip-link:focus-visible,
  .btn:focus-visible,
  .swarm-select:focus-visible,
  .composer-input:focus-visible,
  .composer-select:focus-visible,
  .filter-select:focus-visible,
  .input:focus-visible,
  .textarea:focus-visible,
  .select:focus-visible,
  .file-chip:focus-visible,
  .chip-toggle:focus-visible,
  .recent-item:focus-visible,
  .worker-name-btn:focus-visible,
  .worker-summary:focus-visible,
  .badge-verify-toggle:focus-visible,
  .form-error-summary a:focus-visible,
  #board-scroll:focus-visible,
  input[type="checkbox"]:focus-visible {
    outline: 2px solid Highlight;
    outline-offset: 2px;
    box-shadow: none;
  }

  #board-scroll:focus-visible {
    outline-offset: -2px;
  }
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

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.btn-primary {
  background: var(--fb-accent);
  border-color: var(--fb-accent);
  color: var(--fb-accent-text);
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

.banner-stack {
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
}

.banner-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.conflict-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.conflict-item {
  padding: 7px 9px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-danger);
  background: var(--bg-1);
  color: var(--tx-1);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.conflict-item-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.conflict-file {
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 600;
  color: var(--tx-1);
  word-break: break-all;
}

.conflict-guide {
  font-size: 11px;
  color: var(--tx-2);
  line-height: 1.45;
}

.conflict-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}

.confirm-panel {
  border-bottom: 1px solid var(--bd-warning);
  background: var(--bg-warning);
  padding: 10px 12px;
}

.confirm-panel.confirm-danger {
  border-bottom-color: var(--bd-danger);
  background: var(--bg-danger);
}

.confirm-card {
  border: 1px solid var(--bd-1);
  border-radius: var(--r-md);
  background: var(--bg-1);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.confirm-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--tx-1);
}

.confirm-desc {
  margin: 0;
  font-size: 12px;
  color: var(--tx-2);
  line-height: 1.45;
}

.confirm-list {
  margin: 0;
  padding-left: 18px;
  font-size: 11px;
  color: var(--tx-2);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.confirm-list code {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--tx-1);
}

.confirm-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.confirm-error {
  display: none;
  padding: 6px 8px;
  border-radius: var(--r-sm);
  border: 1px solid var(--bd-danger);
  background: var(--bg-danger);
  color: var(--tx-danger);
  font-size: 12px;
  line-height: 1.45;
}

.confirm-error.has-error {
  display: block;
}

/* Slide-Over Drawer Overlay */
.drawer-panel {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: flex;
  justify-content: flex-end;
  background: transparent;
  padding: 0;
  border: none;
  max-height: none;
  overflow: hidden;
}

.drawer-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
}

.drawer-sheet {
  position: relative;
  z-index: 1;
  width: min(640px, 94vw);
  height: 100%;
  display: flex;
  flex-direction: column;
  border-radius: 0;
  border: none;
  border-left: 1px solid var(--bd-1);
  background: var(--bg-1);
  box-shadow: -8px 0 28px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}

.drawer-sheet .panel-card-head {
  flex-shrink: 0;
}

.drawer-sheet .panel-card-body {
  flex: 1 1 auto;
  overflow-y: auto;
  min-height: 0;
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
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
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
  margin: 0;
  font-family: var(--sans);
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
  border-left: 3px solid var(--tx-danger);
}

.worker-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.worker-top-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.worker-retry-btn {
  padding: 2px 7px;
  font-size: 11px;
  line-height: 1.3;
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

.worker-name-btn:hover,
.worker-name-btn.active {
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

.badge-verify-toggle {
  font-family: var(--mono);
  cursor: pointer;
  appearance: none;
  -webkit-appearance: none;
  transition: filter 120ms ease, box-shadow 120ms ease;
}

.badge-verify-toggle:hover {
  filter: brightness(0.96);
}

.badge-verify-toggle.expanded {
  box-shadow: inset 0 0 0 1px currentColor;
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
  display: block;
  width: 100%;
  text-align: left;
  font-family: inherit;
  font-size: 12px;
  line-height: inherit;
  color: var(--tx-2);
  background: var(--bg-2);
  border-radius: var(--r-sm);
  padding: 5px 7px;
  border: 1px solid var(--bd-2);
  white-space: pre-wrap;
  word-break: break-word;
  cursor: pointer;
  appearance: none;
  -webkit-appearance: none;
}

.worker-summary-text {
  display: block;
}

.worker-summary.clamped .worker-summary-text {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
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

.verify-drawer {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--bd-1);
  border-radius: var(--r-md);
  background: var(--bg-2);
  overflow: hidden;
  min-width: 0;
}

.verify-drawer-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 9px;
  background: var(--bg-3);
  border-bottom: 1px solid var(--bd-2);
  min-width: 0;
}

.verify-drawer-cmd {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--tx-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  flex: 1 1 auto;
}

.verify-drawer-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.verify-drawer-duration {
  font-family: var(--mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--tx-2);
}

.verify-drawer-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  max-height: 320px;
  overflow-y: auto;
  min-width: 0;
}

.verify-pane {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 8px;
  border-radius: var(--r-sm);
  border: 1px solid var(--bd-2);
  background: var(--bg-1);
  min-width: 0;
}

.verify-pane-stderr {
  background: var(--bg-danger);
  border-color: var(--bd-danger);
}

.verify-pane-label {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--tx-3);
}

.verify-pane-stderr .verify-pane-label {
  color: var(--tx-danger);
}

.verify-pane-pre {
  margin: 0;
  font-family: var(--mono);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 140px;
  overflow: auto;
  color: var(--tx-2);
}

.verify-pane-stderr .verify-pane-pre {
  color: var(--tx-danger);
}

.verify-pane-pre.verify-pane-empty {
  color: var(--tx-3);
  font-style: italic;
}

.verify-drawer-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  padding: 6px 8px;
  background: var(--bg-1);
  border-top: 1px solid var(--bd-2);
}

.verify-drawer-actions .btn {
  font-size: 11px;
  padding: 3px 8px;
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
  font-family: var(--sans);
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
  font-family: var(--sans);
}

#composer-target {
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
}

.composer-input:focus {
  border-color: var(--fb-accent);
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

.panel-card-title {
  margin: 0;
  font-size: inherit;
  font-weight: inherit;
  line-height: inherit;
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

.gateway-error-box {
  padding: 7px 9px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-danger);
  background: var(--bg-danger);
  color: var(--tx-danger);
  font-size: 11px;
  line-height: 1.45;
  word-break: break-word;
}

.gateway-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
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
  border: 1px solid var(--bd-1);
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
}

.input.mono,
.textarea.mono {
  font-family: var(--mono);
}

.input:focus,
.textarea:focus,
.select:focus {
  border-color: var(--fb-accent);
}

.textarea {
  min-height: 52px;
  resize: vertical;
}

.checks-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--tx-1);
}

.checks-group {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}

.check-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}

.shell-mode-wrap {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.shell-mode-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--tx-2);
}

.shell-mode-group {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-1);
  background: var(--bg-2);
}

.shell-mode-btn {
  border: none;
  background: transparent;
  color: var(--tx-2);
  font-family: var(--sans);
  font-size: 11px;
  font-weight: 500;
  padding: 4px 9px;
  border-radius: calc(var(--r-md) - 2px);
  cursor: pointer;
  line-height: 1.3;
  transition: background 0.12s ease, color 0.12s ease;
}

.shell-mode-btn:hover {
  color: var(--tx-1);
  background: var(--bg-3);
}

.shell-mode-btn.is-active {
  background: var(--fb-accent);
  color: var(--fb-accent-text);
  font-weight: 600;
}

.shell-mode-btn.is-active:hover {
  background: var(--fb-accent-hover);
  color: var(--fb-accent-text);
}

.shell-policy-panel {
  margin-bottom: 10px;
  padding: 10px 12px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-1);
  background: var(--bg-2);
}

.shell-policy-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  align-items: start;
}

.shell-policy-grid.single-col {
  grid-template-columns: minmax(0, 1fr);
}

@media (max-width: 720px) {
  .shell-policy-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.shell-field-hint {
  font-size: 11px;
  color: var(--tx-3);
  line-height: 1.35;
}

.shell-denylist-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.shell-guard-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.shell-guard-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--tx-2);
}

.shell-guard-toggle {
  font-size: 11px;
  color: var(--tx-2);
}

.shell-guard-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.shell-guard-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: var(--r-sm);
  border: 1px solid var(--bd-1);
  background: var(--bg-1);
  color: var(--tx-2);
  font-family: var(--mono);
  font-size: 11px;
  line-height: 1.3;
}

.shell-guard-chips.is-disabled .shell-guard-chip {
  opacity: 0.45;
  text-decoration: line-through;
}

.shell-extra-deny-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.shell-extra-deny-label {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 500;
  color: var(--tx-2);
}

.preset-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
}

.preset-undo-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
  padding: 7px 10px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-info);
  background: var(--bg-info);
  color: var(--tx-info);
  font-size: 12px;
}

.preset-undo-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.worker-draft-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 10px;
}

.worker-draft-row {
  margin: 0;
  padding: 8px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-1);
  background: var(--bg-2);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.worker-draft-legend {
  padding: 0 4px;
  font-size: 11px;
  font-weight: 600;
  color: var(--tx-2);
}

.worker-draft-top {
  display: grid;
  grid-template-columns: minmax(90px, 1fr) 105px minmax(110px, 1.1fr) minmax(90px, 1fr) auto;
  gap: 6px;
  align-items: start;
}

.worker-remove-btn {
  margin-top: 18px;
  height: 28px;
}

.field-error {
  font-size: 11px;
  color: var(--tx-danger);
  line-height: 1.35;
}

.input.input-warning {
  border-color: var(--tx-warning);
  box-shadow: 0 0 0 2px var(--bg-warning);
}

.input[aria-invalid="true"],
.textarea[aria-invalid="true"],
.select[aria-invalid="true"] {
  border-color: var(--tx-danger);
  box-shadow: none;
}

.verify-shell-hint-slot:empty {
  display: none;
}

.verify-shell-note {
  font-size: 11px;
  color: var(--tx-3);
  line-height: 1.35;
}

.verify-shell-warning {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 2px;
  padding: 6px 8px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-warning);
  background: var(--bg-warning);
  color: var(--tx-warning);
  font-size: 11px;
  line-height: 1.4;
}

.verify-shell-warning-text {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.verify-shell-warning-icon {
  flex-shrink: 0;
  font-size: 13px;
  line-height: 1;
}

.verify-shell-warning-code {
  font-family: var(--mono);
  font-size: 11px;
  padding: 1px 5px;
  border-radius: var(--r-sm);
  border: 1px solid var(--bd-warning);
  background: var(--bg-1);
  color: var(--tx-1);
}

.verify-shell-warning-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  flex-shrink: 0;
}

.verify-shell-prefix-btn {
  flex-shrink: 0;
}

.verify-shell-enable-btn {
  flex-shrink: 0;
  border: none;
  background: transparent;
  color: var(--fb-accent);
  font-weight: 500;
  padding: 3px 4px;
}

.verify-shell-enable-btn:hover {
  border: none;
  background: transparent;
  text-decoration: underline;
}

.form-error-summary {
  border-radius: var(--r-md);
  font-size: 12px;
  color: var(--tx-danger);
}

.form-error-summary.has-errors {
  margin-bottom: 10px;
  padding: 8px 10px;
  border: 1px solid var(--bd-danger);
  background: var(--bg-danger);
}

.form-error-summary-title {
  font-weight: 600;
  margin: 0 0 4px 0;
}

.form-error-summary-msg {
  margin: 0;
  line-height: 1.45;
}

.form-error-summary ul {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.form-error-summary li {
  margin: 0;
}

.form-error-summary a {
  display: inline-flex;
  align-items: center;
  min-height: 24px;
  min-width: 24px;
  padding: 2px 4px;
  line-height: 1.35;
  color: inherit;
  text-decoration: underline;
  border-radius: var(--r-sm);
}

@media (max-width: 640px) {
  .worker-draft-row {
    padding: 6px;
    gap: 5px;
  }

  .worker-draft-top {
    grid-template-columns: 1fr 1fr;
    gap: 5px;
  }

  .worker-remove-btn {
    margin-top: 0;
    grid-column: 1 / -1;
    justify-self: end;
    height: 24px;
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
  bottom: 96px;
  z-index: 50;
  max-width: 440px;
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

.toast.t-warning {
  border-color: var(--bd-warning);
  background: var(--bg-warning);
  color: var(--tx-warning);
}

/* Worktree Review & Merge Drawer */
.review-drawer-sheet {
  width: min(1080px, 96vw);
  padding: 16px;
  gap: 10px;
}

.review-drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--bd-1);
}

.review-drawer-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.review-drawer-title {
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: var(--tx-1);
}

.review-drawer-body {
  display: grid;
  grid-template-columns: minmax(220px, 300px) minmax(0, 1fr);
  gap: 10px;
  min-height: 220px;
  flex: 1 1 auto;
  overflow: hidden;
}

.review-sidebar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow-y: auto;
  padding-right: 4px;
}

.review-worker-card {
  border: 1px solid var(--bd-1);
  border-radius: var(--r-md);
  background: var(--bg-1);
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.review-worker-card.is-active {
  border-color: var(--fb-accent);
}

.review-worker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}

.review-worker-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--tx-1);
  cursor: pointer;
}

.review-diffstat {
  margin: 0;
  padding: 5px 6px;
  border-radius: var(--r-sm);
  background: var(--bg-2);
  color: var(--tx-2);
  font-family: var(--mono);
  font-size: 10.5px;
  line-height: 1.35;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 84px;
  overflow-y: auto;
}

.review-file-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.review-file-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  text-align: left;
  padding: 4px 6px;
  border-radius: var(--r-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--tx-1);
  font-family: var(--mono);
  font-size: 11px;
  cursor: pointer;
}

.review-file-btn:hover {
  background: var(--bg-2);
}

.review-file-btn.active {
  background: var(--bg-info);
  border-color: var(--bd-info);
  color: var(--tx-info);
}

.review-file-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1 1 auto;
}

.review-file-status {
  font-size: 10px;
  font-weight: 700;
  padding: 0 4px;
  border-radius: 3px;
  flex-shrink: 0;
}

.review-file-status.st-added {
  background: var(--bg-success);
  color: var(--tx-success);
}

.review-file-status.st-modified {
  background: var(--bg-warning);
  color: var(--tx-warning);
}

.review-file-status.st-deleted {
  background: var(--bg-danger);
  color: var(--tx-danger);
}

.review-diff-pane {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--bd-1);
  border-radius: var(--r-md);
  background: var(--bg-1);
  overflow: hidden;
  min-width: 0;
}

.review-diff-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 10px;
  border-bottom: 1px solid var(--bd-1);
  background: var(--bg-2);
  font-size: 11.5px;
}

.review-diff-path {
  font-family: var(--mono);
  font-weight: 600;
  color: var(--tx-1);
  word-break: break-all;
}

.review-diff-code {
  flex: 1 1 auto;
  overflow: auto;
  padding: 6px 0;
  font-family: var(--mono);
  font-size: 11px;
  line-height: 1.45;
  margin: 0;
}

.diff-line {
  display: block;
  padding: 0 10px;
  white-space: pre-wrap;
  word-break: break-word;
}

.diff-line.diff-add {
  background: var(--bg-success);
  color: var(--tx-success);
}

.diff-line.diff-del {
  background: var(--bg-danger);
  color: var(--tx-danger);
}

.diff-line.diff-hunk {
  background: var(--bg-info);
  color: var(--tx-info);
  font-weight: 600;
}

.diff-line.diff-meta {
  color: var(--tx-3);
}

.review-drawer-foot {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--bd-1);
}

.review-foot-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.review-selection-note {
  font-size: 12px;
  color: var(--tx-2);
}

.review-foot-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.review-confirm-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-warning);
  background: var(--bg-warning);
  color: var(--tx-warning);
  font-size: 12px;
}

.review-confirm-bar.is-danger {
  border-color: var(--bd-danger);
  background: var(--bg-danger);
  color: var(--tx-danger);
}

.review-conflicts-box {
  padding: 7px 10px;
  border-radius: var(--r-md);
  border: 1px solid var(--bd-danger);
  background: var(--bg-danger);
  color: var(--tx-danger);
  font-size: 11.5px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.review-conflict-row,
.review-error-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.review-conflict-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.review-conflict-link {
  border: none;
  background: transparent;
  color: var(--tx-info);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  padding: 1px 4px;
  border-radius: var(--r-sm);
}

.review-conflict-link:hover {
  text-decoration: underline;
  background: var(--bg-info);
}

.review-diff-notice {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  padding: 12px;
  font-size: 12px;
  color: var(--tx-2);
}

.review-diff-notice.is-error {
  color: var(--tx-danger);
}

@media (max-width: 720px) {
  .review-drawer-body {
    grid-template-columns: 1fr;
    overflow-y: auto;
  }

  .review-sidebar {
    max-height: 180px;
  }

  .review-diff-pane {
    min-height: 180px;
  }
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
import {
  DEFAULT_DENIED_COMMANDS,
  evaluateShellPolicy,
  parseShellCommand,
  resolveShellPolicy,
} from "@magpie/shell-policy";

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
  connectError: null,
  canMessage: false,
  canCallTools: true,
  loading: true,
  loadingNote: "正在连接 Magpie 蜂群看板...",
  activeSwarm: null,
  activeRevision: null,
  activeLastSeq: 0,
  swarms: [],
  gateway: null,
  mergeResult: null,
  errorBanner: null,
  pollFailCount: 0,
  pollError: null,
  pausedElapsedMs: null,
  stopConfirmOpen: false,
  discardConfirmOpen: false,
  stopConfirmError: null,
  drawerOpen: false,
  reviewDrawer: {
    open: false,
    loading: false,
    fileLoadingKey: null,
    fileErrorKey: null,
    fileError: null,
    error: null,
    previewNeedsRefresh: false,
    preview: null,
    selectedWorkers: new Set(),
    activeWorker: null,
    activeFile: null,
    confirmAction: null,
    initialMode: "merge",
    preflight: {
      status: "loading",
      conflicts: [],
      workerConflicts: {},
      error: null,
      needsRefresh: false,
      checkedWorkers: [],
      requestId: 0,
      timerId: null,
    },
    slotSignatures: {
      header: "",
      alerts: "",
      sidebar: "",
      diff: "",
      footer: "",
    },
    lastRenderedDiffFileKey: "",
  },
  filterWorker: "all",
  filterKind: "all",
  autoScroll: true,
  expandedWorkers: new Set(),
  expandedVerifyLogs: new Set(),
  lastRenderedBoardKey: "",
  lastRenderedSeqCount: 0,
  lastBoardFilterKey: "",
  lastRenderedBoardSeqs: [],
  lastWorkerSignature: "",
  lastHeaderSelectKey: "",
  lastAlertsKey: "",
  lastDagKey: "",
  lastFilterWorkerKey: "",
  lastFilterKindsKey: "",
  busyAction: null,
  presetUndo: null,
  draft: {
    title: "",
    model: "",
    workspaceRoot: "",
    maxBudgetUsd: "",
    allowWrite: true,
    shellMode: "disabled",
    allowShell: false,
    allowedCommands: "",
    deniedCommands: "",
    keepDefaultDenied: true,
    isolatedWorktree: false,
    workers: [
      {
        name: "author",
        role: "author",
        model: "",
        dependsOn: "",
        verifyCommand: "",
        task: "",
        taskPlaceholder: "",
      },
      {
        name: "verifier",
        role: "verifier",
        model: "",
        dependsOn: "author",
        verifyCommand: "",
        task: "",
        taskPlaceholder: "",
      },
    ],
  },
};

let pollTimer = null;
let elapsedTimer = null;
let pollInFlightEpoch = null;
let swarmEpoch = 0;
let selectRequestSeq = 0;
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
    return totalSec + "." + tenths + "秒";
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return mins + "分" + String(secs).padStart(2, "0") + "秒";
  }
  const hrs = Math.floor(mins / 60);
  return hrs + "时" + String(mins % 60).padStart(2, "0") + "分";
}

function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) return (num / 1000000).toFixed(1) + "M";
  if (num >= 1000) return (num / 1000).toFixed(1) + "k";
  return String(num);
}

function formatUsd(val) {
  if (typeof val !== "number" || !Number.isFinite(val)) return null;
  if (val === 0) return "$0.00";
  const abs = Math.abs(val);
  const sign = val < 0 ? "-" : "";
  if (abs < 0.0001) return sign + "$" + abs.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  if (abs < 0.01) return sign + "$" + abs.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  if (abs < 10) {
    const fixed4 = abs.toFixed(4);
    const trimmed = fixed4.replace(/0+$/, "");
    const parts = trimmed.split(".");
    const decimals = parts[1] || "";
    if (decimals.length <= 2) return sign + "$" + abs.toFixed(2);
    return sign + "$" + trimmed;
  }
  return sign + "$" + abs.toFixed(2);
}

function hasWorkerUnpricedSpend(w) {
  if (!w || !w.tokens) return false;
  const tok = w.tokens;
  const hasCost = typeof tok.estimatedCostUsd === "number" && Number.isFinite(tok.estimatedCostUsd);
  const unpricedCalls =
    Number(tok.unpricedCalls || 0) +
    Number((tok.failedAttemptUsage && tok.failedAttemptUsage.unpricedCalls) || 0);
  if (unpricedCalls > 0) return true;
  const reported = Number(tok.reportedUsageCalls || 0);
  const failed = Number((tok.failedAttemptUsage && tok.failedAttemptUsage.attempts) || 0);
  const totalTok =
    Number(tok.total || tok.totalTokens || 0) ||
    Number(tok.prompt || 0) + Number(tok.completion || 0);
  return !hasCost && (reported > 0 || failed > 0 || totalTok > 0);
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
  if (swarm.status === "running" && state.pollFailCount > 0 && state.pausedElapsedMs != null) {
    return state.pausedElapsedMs;
  }
  if (swarm.status === "running" && swarm.createdAt) {
    const start = new Date(swarm.createdAt).getTime();
    if (!Number.isNaN(start)) {
      return Math.max(Number(swarm.wallTimeMs) || 0, Date.now() - start);
    }
  }
  return Number(swarm.wallTimeMs) || 0;
}

const STATUS_LABELS = {
  running: "运行中",
  completed: "已完成",
  done: "已完成",
  failed: "失败",
  stopped: "已停止",
  pending: "等待中",
  working: "执行中",
  waiting: "待命中",
};

function formatStatusLabel(status) {
  const key = String(status || "").toLowerCase();
  return STATUS_LABELS[key] || String(status || "未知");
}

const ROLE_LABELS = {
  author: "开发",
  verifier: "验收",
  researcher: "调研",
};

function formatRoleLabel(role) {
  const key = String(role || "author").toLowerCase();
  return ROLE_LABELS[key] || String(role || "开发");
}

const KIND_LABELS = {
  brief: "任务指派",
  message: "消息",
  handoff: "交接",
  review: "审查",
  fix_request: "返工要求",
  done: "完成",
  system: "系统",
};

function formatKindLabel(kind) {
  const key = String(kind || "message").toLowerCase();
  return KIND_LABELS[key] || String(kind || "消息");
}

function formatVerifyDuration(ms) {
  if (ms == null) return "";
  const num = Number(ms);
  if (!Number.isFinite(num) || num < 0) return "";
  if (num < 1000) return Math.round(num) + "ms";
  return (num / 1000).toFixed(1) + "s";
}

function getVerifyBadgeInfo(verifyResult) {
  if (verifyResult == null) return null;
  if (typeof verifyResult === "boolean") {
    return {
      ok: verifyResult,
      label: verifyResult ? "校验通过" : "校验失败",
      detail: "",
      command: "",
      exitCode: verifyResult ? 0 : null,
      timedOut: false,
      durationMs: null,
      stdout: "",
      stderr: "",
    };
  }
  if (typeof verifyResult === "string") {
    const lower = verifyResult.toLowerCase();
    const ok = lower.includes("pass") || lower === "ok" || lower === "true";
    return {
      ok,
      label: ok ? "校验通过" : "校验失败",
      detail: verifyResult,
      command: "",
      exitCode: ok ? 0 : null,
      timedOut: false,
      durationMs: null,
      stdout: ok ? verifyResult : "",
      stderr: ok ? "" : verifyResult,
    };
  }
  if (typeof verifyResult === "object") {
    const ok =
      typeof verifyResult.ok === "boolean"
        ? verifyResult.ok
        : typeof verifyResult.passed === "boolean"
        ? verifyResult.passed
        : verifyResult.exitCode === 0;
    const command = typeof verifyResult.command === "string" ? verifyResult.command : "";
    const exitCode =
      verifyResult.exitCode != null && Number.isFinite(Number(verifyResult.exitCode))
        ? Number(verifyResult.exitCode)
        : null;
    const timedOut = Boolean(verifyResult.timedOut);
    const durationMs =
      verifyResult.durationMs != null && Number.isFinite(Number(verifyResult.durationMs))
        ? Number(verifyResult.durationMs)
        : null;
    const stdout = typeof verifyResult.stdout === "string" ? verifyResult.stdout : "";
    const stderr = typeof verifyResult.stderr === "string" ? verifyResult.stderr : "";
    const detail =
      verifyResult.summary ||
      verifyResult.output ||
      command ||
      (timedOut ? "校验超时" : exitCode != null ? "退出码 " + exitCode : "");
    let label = ok ? "校验通过" : "校验失败";
    if (!ok) {
      if (timedOut) {
        label = exitCode != null ? "校验超时 · EXIT " + exitCode : "校验超时";
      } else if (exitCode != null) {
        label = "校验失败 · EXIT " + exitCode;
      }
    }
    return {
      ok,
      label,
      detail: String(detail || ""),
      command,
      exitCode,
      timedOut,
      durationMs,
      stdout,
      stderr,
    };
  }
  return null;
}

function formatVerifyClipboardText(workerName, verify) {
  const parts = [];
  if (workerName) parts.push("Worker: @" + workerName);
  if (verify.command) parts.push("Command: " + verify.command);
  const statusParts = [];
  if (verify.timedOut) statusParts.push("TIMEOUT");
  if (verify.exitCode != null) statusParts.push("EXIT " + verify.exitCode);
  else statusParts.push(verify.ok ? "PASS" : "FAIL");
  const dur = formatVerifyDuration(verify.durationMs);
  if (dur) statusParts.push(dur);
  parts.push("Status: " + statusParts.join(" · "));
  if (verify.stderr) {
    parts.push("");
    parts.push("STDERR:");
    parts.push(verify.stderr);
  }
  if (verify.stdout) {
    parts.push("");
    parts.push("STDOUT:");
    parts.push(verify.stdout);
  }
  return parts.join("\n");
}

async function copyTextToClipboard(text) {
  if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      // fall through to textarea fallback
    }
  }
  if (typeof document !== "undefined" && typeof document.execCommand === "function" && document.body) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "readonly");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    try {
      ta.focus();
      ta.select();
      return Boolean(document.execCommand("copy"));
    } catch (_) {
      return false;
    } finally {
      if (ta.parentNode) ta.parentNode.removeChild(ta);
    }
  }
  return false;
}

function isTerminalSwarmStatus(status) {
  return status === "completed" || status === "stopped" || status === "failed";
}

function getSkippedMergeWorkers(mergeObj) {
  if (!mergeObj || typeof mergeObj !== "object" || !Array.isArray(mergeObj.skippedWorkers)) {
    return [];
  }
  return mergeObj.skippedWorkers.filter(Boolean);
}

function formatWorkerMention(name) {
  const s = String(name || "").trim();
  if (!s) return "";
  return s.startsWith("@") ? s : "@" + s;
}

function formatSkippedWorkersList(skippedWorkers) {
  return (Array.isArray(skippedWorkers) ? skippedWorkers : [])
    .map((item) => {
      if (typeof item === "string") return formatWorkerMention(item);
      if (item && typeof item === "object") {
        const mention = formatWorkerMention(item.name || item.worker || "");
        const st = item.status ? "（状态：" + String(item.status) + "）" : "";
        return mention ? mention + st : String(item.reason || "");
      }
      return "";
    })
    .filter(Boolean)
    .join("、");
}

function hasIsolatedWorktrees(swarm) {
  if (!swarm || !Array.isArray(swarm.workers)) return false;
  return swarm.workers.some((w) => Boolean(w && (w.isolatedWorktree || w.worktreePath)));
}

function isWorktreeMergedCleanly(swarm) {
  if (!swarm || !swarm.worktreeMergeSummary) return false;
  if (getRemainingWorktreeWorkers(swarm).length > 0) return false;
  const s = swarm.worktreeMergeSummary;
  if (typeof s === "object") {
    return (
      s.ok === true &&
      (!Array.isArray(s.conflicts) || s.conflicts.length === 0) &&
      getSkippedMergeWorkers(s).length === 0
    );
  }
  return false;
}

function isWorktreePartiallyMerged(swarm) {
  if (!swarm || !swarm.worktreeMergeSummary) return false;
  const s = swarm.worktreeMergeSummary;
  if (typeof s === "object") {
    return (
      s.ok === true &&
      (!Array.isArray(s.conflicts) || s.conflicts.length === 0) &&
      getSkippedMergeWorkers(s).length > 0
    );
  }
  return false;
}

function hasEligibleUnmergedDoneWorkers(swarm) {
  if (!swarm || !Array.isArray(swarm.workers)) return false;
  if (swarm.worktreesCleanedUp === true || isWorktreeMergedCleanly(swarm)) return false;
  const summary =
    swarm.worktreeMergeSummary && typeof swarm.worktreeMergeSummary === "object"
      ? swarm.worktreeMergeSummary
      : null;
  const mergedSet = new Set(
    summary && summary.ok === true && Array.isArray(summary.mergedWorkers)
      ? summary.mergedWorkers
      : []
  );
  return swarm.workers.some((w) => {
    if (!w || w.status !== "done") return false;
    if (mergedSet.has(w.name)) return false;
    if (typeof w.worktreePath === "string") return w.worktreePath.trim().length > 0;
    if (w.worktreePath === null) return false;
    return Boolean(w.isolatedWorktree);
  });
}

function getRemainingWorktreeWorkers(swarm) {
  if (!swarm || !Array.isArray(swarm.workers)) return [];
  return swarm.workers.filter((w) => Boolean(w && w.worktreePath));
}

function hasWorktreeCleanupErrors(swarm) {
  return Boolean(
    swarm &&
      !swarm.worktreesCleanedUp &&
      Array.isArray(swarm.worktreeCleanupErrors) &&
      swarm.worktreeCleanupErrors.length > 0
  );
}

function hasPreservedWorktrees(swarm) {
  if (!swarm || !hasIsolatedWorktrees(swarm)) return false;
  if (isWorktreeMergedCleanly(swarm)) return false;
  if (swarm.worktreesCleanedUp === true) return false;
  return true;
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
// Toast & Shared Live-Region Helpers
// -----------------------------------------------------------------------------

const liveRegionCache = new Map();

function updateLiveRegion(elOrId, contentKey, html, opts) {
  const el = typeof elOrId === "string" ? document.getElementById(elOrId) : elOrId;
  if (!el) return false;
  const cacheKey = el.id || String(elOrId);
  if (liveRegionCache.get(cacheKey) === contentKey) {
    return false;
  }
  liveRegionCache.set(cacheKey, contentKey);
  if (opts && opts.append && html) {
    el.insertAdjacentHTML("beforeend", html);
  } else {
    el.innerHTML = html;
  }
  return true;
}

function renderBannerHtml(variant, contentHtml, actionHtml) {
  return (
    '<div class="banner banner-' +
    escapeHtml(variant) +
    '"><span>' +
    contentHtml +
    "</span>" +
    (actionHtml || "") +
    "</div>"
  );
}

function showToast(msg, variant) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.className = "toast" + (variant ? " t-" + variant : "");
  el.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  const durationMs = variant === "warning" ? 5200 : 3400;
  toastTimer = setTimeout(() => {
    el.classList.add("hidden");
  }, durationMs);
}

function isSwarmRetryableLive(sw) {
  return Boolean(sw && sw.status === "failed" && sw.canRetryLive === true);
}

function getRetryableFailedWorkers(sw) {
  if (!sw || sw.status !== "failed" || !Array.isArray(sw.workers)) return [];
  const statusByName = new Map();
  for (const w of sw.workers) {
    if (w && w.name) statusByName.set(w.name, w.status);
  }
  return sw.workers.filter((w) => {
    if (!w || w.status !== "failed") return false;
    const deps = Array.isArray(w.dependsOn) ? w.dependsOn : [];
    return deps.every((dep) => statusByName.get(dep) === "done");
  });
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
    return Promise.reject(new Error("当前宿主环境不支持调用服务端工具。"));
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

function resetRenderGuards() {
  state.lastRenderedBoardKey = "";
  state.lastRenderedSeqCount = 0;
  state.lastBoardFilterKey = "";
  state.lastRenderedBoardSeqs = [];
  state.lastWorkerSignature = "";
  state.lastHeaderSelectKey = "";
  state.lastAlertsKey = "";
  state.lastDagKey = "";
  state.lastFilterWorkerKey = "";
  state.lastFilterKindsKey = "";
}

function computeLastBoardSeq(board) {
  if (!Array.isArray(board) || board.length === 0) return 0;
  let maxSeq = 0;
  for (const m of board) {
    const seq = Number(m && m.seq) || 0;
    if (seq > maxSeq) maxSeq = seq;
  }
  return maxSeq;
}

function mergeBoardEntries(existingBoard, deltaEntries) {
  const merged = Array.isArray(existingBoard) ? existingBoard.slice() : [];
  if (!Array.isArray(deltaEntries) || deltaEntries.length === 0) {
    return merged;
  }
  const seen = new Set();
  for (const m of merged) {
    if (m && m.seq != null) seen.add(m.seq);
  }
  for (const entry of deltaEntries) {
    if (!entry || seen.has(entry.seq)) continue;
    seen.add(entry.seq);
    merged.push(entry);
  }
  merged.sort((a, b) => (Number(a && a.seq) || 0) - (Number(b && b.seq) || 0));
  return merged;
}

function applyStructuredData(data) {
  if (!data || typeof data !== "object") return;
  if (data.unchanged === true) {
    if (
      state.activeSwarm &&
      (!data.swarmId || data.swarmId === state.activeSwarm.swarmId)
    ) {
      if (data.updatedAt) state.activeSwarm.updatedAt = data.updatedAt;
      if (Number.isInteger(data.revision)) state.activeRevision = data.revision;
      if (data.status && data.status !== state.activeSwarm.status) {
        state.activeSwarm.status = data.status;
        syncTimers();
      }
      if (typeof data.canRetryLive === "boolean" && data.canRetryLive !== state.activeSwarm.canRetryLive) {
        state.activeSwarm.canRetryLive = data.canRetryLive;
        renderHeader();
        renderDagLanes();
      }
    }
    return;
  }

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
  if (data.delta === true && data.swarm && typeof data.swarm === "object" && data.swarm.swarmId) {
    if (state.activeSwarm && state.activeSwarm.swarmId === data.swarm.swarmId) {
      const mergedBoard = mergeBoardEntries(state.activeSwarm.board, data.swarm.boardDelta);
      const nextSwarm = Object.assign({}, state.activeSwarm, data.swarm, {
        board: mergedBoard,
      });
      delete nextSwarm.boardDelta;
      state.activeSwarm = nextSwarm;
      state.pollFailCount = 0;
      state.pollError = null;
      state.pausedElapsedMs = null;
      state.activeRevision = Number.isInteger(nextSwarm.revision)
        ? nextSwarm.revision
        : state.activeRevision;
      state.activeLastSeq = computeLastBoardSeq(mergedBoard);
      if (nextSwarm.status !== "running") {
        state.stopConfirmOpen = false;
      }
      if (!hasPreservedWorktrees(nextSwarm)) {
        state.discardConfirmOpen = false;
      }
      if (!state.stopConfirmOpen && !state.discardConfirmOpen) {
        state.stopConfirmError = null;
      }
      upsertSwarmSummary(nextSwarm);
    }
  } else if (data.swarm && typeof data.swarm === "object" && data.swarm.swarmId) {
    const switching =
      !state.activeSwarm || state.activeSwarm.swarmId !== data.swarm.swarmId;
    state.activeSwarm = data.swarm;
    state.pollFailCount = 0;
    state.pollError = null;
    state.pausedElapsedMs = null;
    state.activeRevision = Number.isInteger(data.swarm.revision)
      ? data.swarm.revision
      : null;
    state.activeLastSeq = computeLastBoardSeq(data.swarm.board);
    if (switching) {
      swarmEpoch++;
      state.filterWorker = "all";
      state.filterKind = "all";
      state.mergeResult = null;
      state.stopConfirmOpen = false;
      state.discardConfirmOpen = false;
      state.stopConfirmError = null;
      resetReviewDrawerState();
      state.expandedVerifyLogs.clear();
      resetRenderGuards();
    }
    if (data.swarm.status !== "running") {
      state.stopConfirmOpen = false;
    }
    if (!hasPreservedWorktrees(data.swarm)) {
      state.discardConfirmOpen = false;
    }
    if (!state.stopConfirmOpen && !state.discardConfirmOpen) {
      state.stopConfirmError = null;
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
    state.loadingNote = "正在启动蜂群：" + String(args.title) + "...";
  } else if (args.swarmId) {
    state.loadingNote = "正在加载蜂群 " + String(args.swarmId) + "...";
  } else {
    state.loadingNote = "正在加载 Magpie 蜂群看板...";
  }
  renderAll();
};

app.ontoolresult = (result) => {
  receivedInitialResult = true;
  if (result && result.isError) {
    state.loading = false;
    state.errorBanner = extractTextFromResult(result) || "工具调用返回错误。";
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
  showToast("工具调用已取消。", "info");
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
    state.activeSwarm &&
    state.activeSwarm.status === "running" &&
    state.pollFailCount === 0 &&
    !document.hidden;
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

async function pollActiveSwarm(opts) {
  const manual = Boolean(opts && opts.manual);
  if (
    (!manual && pollInFlightEpoch === swarmEpoch) ||
    (!manual && document.hidden) ||
    !state.activeSwarm ||
    state.activeSwarm.status !== "running"
  ) {
    return;
  }
  const requestEpoch = swarmEpoch;
  const swarmId = state.activeSwarm.swarmId;
  const pollArgs = { swarmId };
  if (Number.isInteger(state.activeRevision)) {
    pollArgs.sinceRevision = state.activeRevision;
    pollArgs.sinceSeq = Number.isInteger(state.activeLastSeq) ? state.activeLastSeq : 0;
  }
  pollInFlightEpoch = requestEpoch;
  if (manual) {
    state.busyAction = "retry-poll";
    renderAlertsAndTelemetry();
  }
  try {
    const res = await callServerToolSafe(
      "magpie_ui_get_swarm",
      pollArgs,
      { isPoll: !manual }
    );
    if (!res) return;
    if (requestEpoch !== swarmEpoch || !state.activeSwarm || state.activeSwarm.swarmId !== swarmId) {
      return;
    }
    if (res.isError) {
      throw new Error(extractTextFromResult(res) || "轮询蜂群状态返回错误");
    }
    if (!res.structuredContent) return;
    const hadFailure = state.pollFailCount > 0;
    if (res.structuredContent.unchanged === true) {
      if (
        !res.structuredContent.swarmId ||
        res.structuredContent.swarmId === swarmId
      ) {
        if (res.structuredContent.updatedAt) {
          state.activeSwarm.updatedAt = res.structuredContent.updatedAt;
        }
        if (Number.isInteger(res.structuredContent.revision)) {
          state.activeRevision = res.structuredContent.revision;
        }
        if (hadFailure) {
          state.pollFailCount = 0;
          state.pollError = null;
          state.pausedElapsedMs = null;
          syncTimers();
          renderAlertsAndTelemetry();
          showToast("连接已恢复，状态已同步。", "success");
        }
      }
      return;
    }
    if (res.structuredContent.swarm) {
      if (
        res.structuredContent.swarm.swarmId &&
        res.structuredContent.swarm.swarmId !== swarmId
      ) {
        return;
      }
      const prevStatus = state.activeSwarm ? state.activeSwarm.status : null;
      state.pollFailCount = 0;
      state.pollError = null;
      state.pausedElapsedMs = null;
      applyStructuredData(res.structuredContent);
      if (hadFailure) {
        showToast("连接已恢复，状态已同步。", "success");
      }
      if (prevStatus === "running" && state.activeSwarm.status !== "running") {
        // One quiet list refresh on completion to sync counts
        refreshSwarmsList({ silent: true });
      }
    }
  } catch (err) {
    if (requestEpoch !== swarmEpoch) return;
    if (state.pollFailCount === 0 && state.activeSwarm) {
      state.pausedElapsedMs = getSwarmElapsedMs(state.activeSwarm);
    }
    state.pollFailCount += 1;
    state.pollError = err && err.message ? err.message : "网络连接中断";
    syncTimers();
    renderAlertsAndTelemetry();
    if (manual) {
      showToast("重试轮询失败：" + state.pollError, "danger");
    }
  } finally {
    if (pollInFlightEpoch === requestEpoch) {
      pollInFlightEpoch = null;
    }
    if (manual && state.busyAction === "retry-poll") {
      state.busyAction = null;
      renderAlertsAndTelemetry();
    }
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
      if (!silent) showToast(extractTextFromResult(res) || "获取蜂群列表失败", "danger");
      return;
    }
    if (res && res.structuredContent) {
      applyStructuredData(res.structuredContent);
    }
  } catch (err) {
    if (!silent) showToast("获取蜂群列表失败：" + err.message, "danger");
  }
}

async function selectSwarm(swarmId) {
  const requestEpoch = ++swarmEpoch;
  const mySelectSeq = ++selectRequestSeq;
  if (!swarmId) {
    state.activeSwarm = null;
    state.activeRevision = null;
    state.activeLastSeq = 0;
    state.drawerOpen = false;
    state.mergeResult = null;
    state.stopConfirmOpen = false;
    state.discardConfirmOpen = false;
    state.stopConfirmError = null;
    resetReviewDrawerState();
    state.pollFailCount = 0;
    state.pollError = null;
    state.pausedElapsedMs = null;
    state.busyAction = null;
    state.expandedVerifyLogs.clear();
    resetRenderGuards();
    syncTimers();
    renderAll();
    return;
  }
  if (!state.activeSwarm || state.activeSwarm.swarmId !== swarmId) {
    state.activeRevision = null;
    state.activeLastSeq = 0;
  }
  state.busyAction = "load";
  renderHeader();
  try {
    const res = await callServerToolSafe("magpie_ui_get_swarm", { swarmId });
    if (requestEpoch !== swarmEpoch) return;
    if (res && res.isError) {
      showToast(extractTextFromResult(res) || "无法加载该蜂群", "danger");
      return;
    }
    if (res && res.structuredContent) {
      applyStructuredData(res.structuredContent);
    }
  } catch (err) {
    if (requestEpoch !== swarmEpoch) return;
    showToast("加载蜂群失败：" + err.message, "danger");
  } finally {
    if (mySelectSeq === selectRequestSeq && state.busyAction === "load") {
      state.busyAction = null;
      renderHeader();
    }
  }
}

async function handleRefreshClick() {
  const requestEpoch = swarmEpoch;
  const targetSwarmId = state.activeSwarm && state.activeSwarm.swarmId;
  state.busyAction = "refresh";
  renderHeader();
  try {
    if (targetSwarmId) {
      const res = await callServerToolSafe("magpie_ui_get_swarm", {
        swarmId: targetSwarmId,
      });
      if (
        requestEpoch === swarmEpoch &&
        res &&
        res.structuredContent &&
        (!res.structuredContent.swarm ||
          !res.structuredContent.swarm.swarmId ||
          res.structuredContent.swarm.swarmId === targetSwarmId)
      ) {
        applyStructuredData(res.structuredContent);
      }
    }
    await refreshSwarmsList({ silent: true });
  } catch (err) {
    if (requestEpoch === swarmEpoch) {
      showToast("刷新失败：" + err.message, "danger");
    }
  } finally {
    if (requestEpoch === swarmEpoch && state.busyAction === "refresh") {
      state.busyAction = null;
      renderHeader();
    }
  }
}

async function handleStopSwarm(opts) {
  if (!state.activeSwarm) return;
  const requestEpoch = swarmEpoch;
  const targetSwarmId = state.activeSwarm.swarmId;
  const cleanupWorktrees = Boolean(opts && opts.cleanupWorktrees);
  const wasTerminal = isTerminalSwarmStatus(state.activeSwarm.status);
  const hadWorktrees = hasPreservedWorktrees(state.activeSwarm);
  state.busyAction = "stop";
  state.stopConfirmError = null;
  renderHeader();
  renderStopConfirmPanel();
  try {
    const res = await callServerToolSafe("magpie_ui_stop_swarm", {
      swarmId: targetSwarmId,
      cleanupWorktrees,
    });
    if (res && res.isError) {
      if (requestEpoch === swarmEpoch) {
        const errMsg = extractTextFromResult(res) || "停止蜂群失败";
        state.stopConfirmError = errMsg;
        showToast(errMsg, "danger");
      }
      return;
    }
    if (requestEpoch === swarmEpoch) {
      state.stopConfirmOpen = false;
      state.discardConfirmOpen = false;
      state.stopConfirmError = null;
    }
    if (res && res.structuredContent) {
      if (requestEpoch === swarmEpoch) {
        applyStructuredData(res.structuredContent);
        const updatedSwarm = res.structuredContent.swarm || state.activeSwarm;
        const remainingWt = getRemainingWorktreeWorkers(updatedSwarm);
        const cleanupFailed =
          cleanupWorktrees &&
          (hasWorktreeCleanupErrors(updatedSwarm) ||
            (remainingWt.length > 0 && !(updatedSwarm && updatedSwarm.worktreesCleanedUp)));
        if (cleanupFailed) {
          showToast(
            "工作树清理未完成，已保留 " +
              remainingWt.length +
              " 个残留工作树路径，请检查目录是否被占用后重试。",
            "danger"
          );
        } else if (wasTerminal && cleanupWorktrees) {
          showToast("已丢弃并清理临时隔离工作树。", "info");
        } else if (hadWorktrees && cleanupWorktrees) {
          showToast("已停止蜂群并删除临时工作树。", "info");
        } else if (hadWorktrees && !cleanupWorktrees) {
          showToast("已停止蜂群，隔离工作树已保留在磁盘上。", "success");
        } else {
          showToast("已停止蜂群。", "info");
        }
      } else if (res.structuredContent.swarm) {
        upsertSwarmSummary(res.structuredContent.swarm);
        renderHeader();
      }
    }
  } catch (err) {
    if (requestEpoch === swarmEpoch) {
      const errMsg = "停止蜂群失败：" + err.message;
      state.stopConfirmError = errMsg;
      showToast(errMsg, "danger");
    }
  } finally {
    if (requestEpoch === swarmEpoch && state.busyAction === "stop") {
      state.busyAction = null;
      renderHeader();
      renderStopConfirmPanel();
      renderAlertsAndTelemetry();
    }
  }
}

async function handleRetryGatewayStatus() {
  if (!state.connected || !state.canCallTools) {
    await connectToHost({ isRetry: true });
    return;
  }
  state.busyAction = "retry-gateway";
  renderIdleView();
  try {
    await refreshSwarmsList();
  } finally {
    state.busyAction = null;
    renderAll();
  }
}

function resolveClonedPermission(sw, workers, key) {
  const topLevel = sw && typeof sw[key] === "boolean" ? sw[key] : undefined;
  if (!Array.isArray(workers) || workers.length === 0) {
    if (typeof topLevel === "boolean") {
      return { value: topLevel, defaultedOff: false, reason: "explicit" };
    }
    return { value: false, defaultedOff: true, reason: "missing" };
  }
  const resolved = workers.map((w) => {
    if (w && typeof w[key] === "boolean") return w[key];
    return topLevel;
  });
  if (resolved.some((v) => typeof v !== "boolean")) {
    return { value: false, defaultedOff: true, reason: "missing" };
  }
  const first = resolved[0];
  if (resolved.some((v) => v !== first)) {
    return { value: false, defaultedOff: true, reason: "mixed" };
  }
  return { value: first, defaultedOff: false, reason: "explicit" };
}

function parseCmdPrefixes(raw) {
  return String(raw || "")
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeShellMode(shellMode, allowShell, allowedCommands) {
  if (shellMode === "disabled" || shellMode === "scoped" || shellMode === "full") {
    return shellMode;
  }
  if (parseCmdPrefixes(allowedCommands).length > 0) return "scoped";
  return allowShell ? "full" : "disabled";
}

function getEffectiveDeniedCommands(deniedCommandsRaw, keepDefaultDenied) {
  const custom = parseCmdPrefixes(deniedCommandsRaw);
  if (keepDefaultDenied !== false) {
    return normalizeCmdList([...DEFAULT_DENIED_COMMANDS, ...custom]);
  }
  return normalizeCmdList(custom);
}

function buildDraftShellPolicy(draft) {
  const d = draft || state.draft;
  const mode = normalizeShellMode(d.shellMode, d.allowShell, d.allowedCommands);
  const keepDefaults = d.keepDefaultDenied !== false;
  const deniedCommands = getEffectiveDeniedCommands(d.deniedCommands, keepDefaults);
  if (mode === "disabled") {
    return {
      draftMode: "disabled",
      policy: resolveShellPolicy({ allowShell: false, allowedCommands: [], deniedCommands }),
    };
  }
  if (mode === "scoped") {
    return {
      draftMode: "scoped",
      policy: resolveShellPolicy({
        allowShell: false,
        allowedCommands: parseCmdPrefixes(d.allowedCommands),
        deniedCommands,
      }),
    };
  }
  return {
    draftMode: "full",
    policy: resolveShellPolicy({ allowShell: true, allowedCommands: [], deniedCommands }),
  };
}

function extractSuggestedAllowPrefixes(verifyCommand, policy, decision, draftMode) {
  const parsed = parseShellCommand(verifyCommand, { scoped: true });
  if (!parsed.ok || !Array.isArray(parsed.segments) || parsed.segments.length === 0) {
    return [];
  }
  let candidates = [];
  if (decision.reason === "shell_disabled") {
    candidates = normalizeCmdList(parsed.segments);
  } else if (decision.reason === "not_in_allowlist") {
    const uncovered = parsed.segments.filter((seg) => {
      const res = evaluateShellPolicy(seg, policy, { purpose: "verify" });
      return !res.allowed && res.reason === "not_in_allowlist";
    });
    candidates = normalizeCmdList(uncovered.length > 0 ? uncovered : decision.segment ? [decision.segment] : []);
  }
  if (candidates.length === 0) return [];
  if (candidates.some((c) => /[\r\n,]/.test(c))) {
    return [];
  }
  const baseAllowed = draftMode === "scoped" ? policy.allowedCommands || [] : [];
  const roundTrippedAllowed = parseCmdPrefixes(
    normalizeCmdList([...baseAllowed, ...candidates]).join(", ")
  );
  const simulatedPolicy = resolveShellPolicy({
    allowShell: false,
    allowedCommands: roundTrippedAllowed,
    deniedCommands: policy.deniedCommands || [],
  });
  const simulatedDecision = evaluateShellPolicy(verifyCommand, simulatedPolicy, { purpose: "verify" });
  return simulatedDecision.allowed ? candidates : [];
}

function evaluateVerifyCommandForDraft(verifyCommand, policyCtx) {
  const ctx = policyCtx || buildDraftShellPolicy(state.draft);
  const { draftMode, policy } = ctx;
  const cmd = String(verifyCommand || "").trim();
  if (!cmd) {
    if (draftMode === "disabled") {
      return {
        state: "note",
        reason: "shell_disabled",
        key: "note:disabled",
        decision: null,
        suggestedPrefixes: [],
        draftMode,
      };
    }
    if (draftMode === "scoped" && policy.allowedCommands.length === 0) {
      return {
        state: "note",
        reason: "empty_allowlist",
        key: "note:empty_allowlist",
        decision: null,
        suggestedPrefixes: [],
        draftMode,
      };
    }
    return {
      state: "enabled",
      reason: "empty",
      key: "enabled",
      decision: null,
      suggestedPrefixes: [],
      draftMode,
    };
  }
  const decision = evaluateShellPolicy(cmd, policy, { purpose: "verify" });
  if (decision.allowed) {
    return {
      state: "enabled",
      reason: decision.reason,
      key: "enabled",
      decision,
      suggestedPrefixes: [],
      draftMode,
    };
  }
  const canSuggestPrefix =
    decision.reason === "shell_disabled" || decision.reason === "not_in_allowlist";
  const suggestedPrefixes = canSuggestPrefix
    ? extractSuggestedAllowPrefixes(cmd, policy, decision, draftMode)
    : [];
  const key =
    "warn:" +
    draftMode +
    ":" +
    decision.reason +
    ":" +
    (decision.segment || cmd) +
    ":" +
    (decision.matchedRule || "") +
    ":" +
    suggestedPrefixes.join(",");
  return {
    state: "warn",
    reason: decision.reason,
    key,
    decision,
    suggestedPrefixes,
    draftMode,
  };
}

function normalizeCmdList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const trimmed = String(item || "").trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function serializeCmdListKey(list) {
  return JSON.stringify(list.map((s) => s.toLowerCase()).sort());
}

function resolveClonedCommandList(sw, workers, key, { unionOnMismatch = false } = {}) {
  const topList = normalizeCmdList(sw && sw[key]);
  if (!Array.isArray(workers) || workers.length === 0) {
    return { value: topList, defaultedOff: false, reason: "explicit" };
  }
  const workerLists = workers.map((w) => {
    if (w && Array.isArray(w[key])) {
      return normalizeCmdList(w[key]);
    }
    return topList;
  });
  const firstKey = serializeCmdListKey(workerLists[0]);
  if (workerLists.some((list) => serializeCmdListKey(list) !== firstKey)) {
    if (unionOnMismatch) {
      return { value: normalizeCmdList(workerLists.flat()), defaultedOff: true, reason: "mixed" };
    }
    return { value: [], defaultedOff: true, reason: "mixed" };
  }
  return { value: workerLists[0], defaultedOff: false, reason: "explicit" };
}

function handleCloneSwarm(triggerEl) {
  const sw = state.activeSwarm;
  if (!sw) return;
  const workers = Array.isArray(sw.workers) ? sw.workers : [];
  const baseTitle = String(sw.title || sw.swarmId || "").trim();
  const nextTitle = baseTitle.endsWith("（副本）")
    ? baseTitle
    : baseTitle
    ? baseTitle + "（副本）"
    : "";

  const writePerm = resolveClonedPermission(sw, workers, "allowWrite");
  const shellPerm = resolveClonedPermission(sw, workers, "allowShell");
  const allowedCmdsPerm = resolveClonedCommandList(sw, workers, "allowedCommands");
  const deniedCmdsPerm = resolveClonedCommandList(sw, workers, "deniedCommands", {
    unionOnMismatch: true,
  });
  const shellPolicyMismatch =
    shellPerm.defaultedOff || allowedCmdsPerm.defaultedOff || deniedCmdsPerm.defaultedOff;
  const effectiveAllowShell = shellPolicyMismatch ? false : Boolean(shellPerm.value);
  const effectiveAllowedCommands = shellPolicyMismatch ? [] : allowedCmdsPerm.value;
  const canCloneVerify = effectiveAllowShell || effectiveAllowedCommands.length > 0;

  state.draft.title = nextTitle;
  state.draft.workspaceRoot = sw.workspaceRoot || state.draft.workspaceRoot || "";
  state.draft.maxBudgetUsd =
    typeof sw.maxBudgetUsd === "number" && Number.isFinite(sw.maxBudgetUsd)
      ? String(sw.maxBudgetUsd)
      : "";
  state.draft.isolatedWorktree = hasIsolatedWorktrees(sw);
  state.draft.allowWrite = writePerm.value;
  state.draft.shellMode =
    effectiveAllowedCommands.length > 0
      ? "scoped"
      : effectiveAllowShell
      ? "full"
      : "disabled";
  state.draft.allowShell = state.draft.shellMode === "full";
  state.draft.allowedCommands = effectiveAllowedCommands.join(", ");
  const clonedDenied = deniedCmdsPerm.value;
  if (clonedDenied.length === 0) {
    state.draft.keepDefaultDenied = true;
    state.draft.deniedCommands = "";
  } else {
    const clonedLower = new Set(clonedDenied.map((s) => s.toLowerCase()));
    const hasAllDefaults = DEFAULT_DENIED_COMMANDS.every((def) =>
      clonedLower.has(def.toLowerCase())
    );
    if (hasAllDefaults) {
      const defaultLower = new Set(DEFAULT_DENIED_COMMANDS.map((def) => def.toLowerCase()));
      state.draft.keepDefaultDenied = true;
      state.draft.deniedCommands = clonedDenied
        .filter((s) => !defaultLower.has(s.toLowerCase()))
        .join(", ");
    } else {
      state.draft.keepDefaultDenied = false;
      state.draft.deniedCommands = clonedDenied.join(", ");
    }
  }
  state.draft.model = (workers[0] && workers[0].model) || state.draft.model || "";
  let clearedVerifyCount = 0;
  if (workers.length > 0) {
    state.draft.workers = workers.map((w) => {
      const sourceVerifyCommand = String(
        (w && w.verifyCommand) || (w && w.verifyResult && w.verifyResult.command) || ""
      ).trim();
      if (!canCloneVerify && sourceVerifyCommand) {
        clearedVerifyCount += 1;
      }
      return {
        name: String((w && w.name) || "worker"),
        role: String((w && w.role) || "author"),
        model: String((w && w.model) || ""),
        dependsOn: Array.isArray(w && w.dependsOn) ? w.dependsOn.join(", ") : "",
        verifyCommand: canCloneVerify ? sourceVerifyCommand : "",
        task: String(
          (w && w.task) ||
            (w && w.lastSummary
              ? "继续之前的工作：" + String(w.lastSummary).slice(0, 200)
              : "继续 @" + String((w && w.name) || "worker") + " 的任务。")
        ),
      };
    });
  }

  state.presetUndo = null;
  const resolvedTrigger =
    triggerEl ||
    (document.activeElement && document.activeElement !== document.body
      ? document.activeElement
      : document.getElementById("btn-clone-swarm"));
  openLauncherDrawer(resolvedTrigger);
  if (writePerm.defaultedOff || shellPolicyMismatch) {
    const clearedSuffix =
      clearedVerifyCount > 0
        ? "；已清空 " + clearedVerifyCount + " 个 Worker 的校验命令"
        : "";
    showToast(
      "已将蜂群配置克隆至新建草稿（原快照缺少权限字段或各成员权限不一致，已默认关闭相应开关，请按需手动勾选" +
        clearedSuffix +
        "）。",
      "info"
    );
  } else if (clearedVerifyCount > 0) {
    showToast(
      "已将蜂群配置克隆至新建草稿（因未开启「允许执行命令」，已清空 " +
        clearedVerifyCount +
        " 个 Worker 的校验命令）。",
      "info"
    );
  } else {
    showToast("已将蜂群配置克隆至新建草稿。", "info");
  }
}

async function handleMergeWorktrees(workerNames) {
  if (!state.activeSwarm) return;
  const requestEpoch = swarmEpoch;
  const targetSwarmId = state.activeSwarm.swarmId;
  const cleanWorkers = Array.isArray(workerNames)
    ? workerNames.map((n) => String(n || "").replace(/^@/, "").trim()).filter(Boolean)
    : [];
  if (workerNames !== undefined && cleanWorkers.length === 0) return;
  const payload = { swarmId: targetSwarmId };
  if (cleanWorkers.length > 0) payload.workers = cleanWorkers;

  state.busyAction = "merge";
  state.reviewDrawer.confirmAction = null;
  renderHeader();
  renderWorktreeReviewDrawer();
  try {
    const res = await callServerToolSafe("magpie_ui_merge_worktrees", payload);
    if (res && res.isError) {
      if (requestEpoch === swarmEpoch) {
        const errMsg = extractTextFromResult(res) || "合并工作树失败";
        state.reviewDrawer.error = errMsg;
        showToast(errMsg, "danger");
      }
      return;
    }
    if (res && res.structuredContent) {
      if (requestEpoch === swarmEpoch) {
        applyStructuredData(res.structuredContent);
        const mr = res.structuredContent.mergeResult;
        const skipped = getSkippedMergeWorkers(mr);
        const conflicts = mr && Array.isArray(mr.conflicts) ? mr.conflicts : [];
        if (mr && mr.ok) {
          const count = Array.isArray(mr.filesApplied) ? mr.filesApplied.length : 0;
          if (skipped.length > 0) {
            showToast(
              "工作树部分合并（已应用 " +
                count +
                " 个文件，跳过 " +
                skipped.length +
                " 个未合并 Worker）。",
              "warning"
            );
          } else {
            showToast("工作树合并成功（已应用 " + count + " 个文件）。", "success");
          }
          if (state.reviewDrawer.open) {
            if (!hasPreservedWorktrees(state.activeSwarm)) {
              closeWorktreeReviewDrawer({ restoreFocus: true });
            } else {
              for (const mergedName of Array.isArray(mr.mergedWorkers) ? mr.mergedWorkers : []) {
                state.reviewDrawer.selectedWorkers.delete(mergedName);
              }
              await loadWorktreeDiffPreview({ refreshPreflight: true });
            }
          }
        } else if (conflicts.length > 0) {
          showToast("合并存在冲突，请查看提示详情。", "danger");
          if (state.reviewDrawer.open) {
            await loadWorktreeDiffPreview({ refreshPreflight: true });
          }
        } else {
          const reason =
            mr && typeof mr.reason === "string" && mr.reason.trim()
              ? mr.reason.trim()
              : "没有可合并的已完成独立工作树。";
          showToast("工作树合并已跳过：" + reason, "warning");
        }
      } else if (res.structuredContent.swarm) {
        upsertSwarmSummary(res.structuredContent.swarm);
        renderHeader();
      }
    }
  } catch (err) {
    if (requestEpoch === swarmEpoch) {
      const errMsg = "合并工作树失败：" + err.message;
      state.reviewDrawer.error = errMsg;
      showToast(errMsg, "danger");
    }
  } finally {
    if (requestEpoch === swarmEpoch && state.busyAction === "merge") {
      state.busyAction = null;
      renderHeader();
      renderAlertsAndTelemetry();
      renderWorktreeReviewDrawer();
    }
  }
}

async function handleDiscardWorktrees(workerNames) {
  if (!state.activeSwarm) return;
  const requestEpoch = swarmEpoch;
  const targetSwarmId = state.activeSwarm.swarmId;
  const cleanWorkers = Array.isArray(workerNames)
    ? workerNames.map((n) => String(n || "").replace(/^@/, "").trim()).filter(Boolean)
    : [];
  if (workerNames !== undefined && cleanWorkers.length === 0) return;
  const payload = { swarmId: targetSwarmId };
  if (cleanWorkers.length > 0) payload.workers = cleanWorkers;

  state.busyAction = "discard";
  state.reviewDrawer.confirmAction = null;
  state.reviewDrawer.error = null;
  renderHeader();
  renderWorktreeReviewDrawer();
  try {
    const res = await callServerToolSafe("magpie_ui_discard_worktrees", payload);
    if (res && res.isError) {
      if (requestEpoch === swarmEpoch) {
        const errMsg = extractTextFromResult(res) || "丢弃工作树失败";
        state.reviewDrawer.error = errMsg;
        showToast(errMsg, "danger");
      }
      return;
    }
    if (res && res.structuredContent) {
      if (requestEpoch === swarmEpoch) {
        applyStructuredData(res.structuredContent);
        const dr = res.structuredContent.discardResult || {};
        const discarded = Array.isArray(dr.discardedWorkers) ? dr.discardedWorkers : [];
        const remaining = Array.isArray(dr.remainingWorkers) ? dr.remainingWorkers : [];
        const errors = Array.isArray(dr.errors) ? dr.errors : [];
        if (errors.length > 0 || dr.ok === false) {
          const errMsg = "工作树丢弃未完成：" + (errors.join("; ") || "请检查目录是否被占用后重试。");
          state.reviewDrawer.error = errMsg;
          showToast(errMsg, "danger");
        } else if (discarded.length > 0) {
          const namesLabel = discarded.map((n) => "@" + n).join("、");
          if (remaining.length > 0) {
            showToast("已丢弃并清理 " + namesLabel + " 的隔离工作树（仍保留 " + remaining.length + " 个工作树）。", "info");
          } else {
            showToast("已丢弃并清理临时隔离工作树（" + namesLabel + "）。", "info");
          }
        } else {
          showToast("没有需要清理的隔离工作树。", "info");
        }
        if (state.reviewDrawer.open) {
          for (const dName of discarded) {
            state.reviewDrawer.selectedWorkers.delete(dName);
          }
          if (!hasPreservedWorktrees(state.activeSwarm) || getRemainingWorktreeWorkers(state.activeSwarm).length === 0) {
            closeWorktreeReviewDrawer({ restoreFocus: true });
          } else {
            await loadWorktreeDiffPreview({ refreshPreflight: true });
          }
        }
      } else if (res.structuredContent.swarm) {
        upsertSwarmSummary(res.structuredContent.swarm);
        renderHeader();
      }
    }
  } catch (err) {
    if (requestEpoch === swarmEpoch) {
      const errMsg = "丢弃工作树失败：" + err.message;
      state.reviewDrawer.error = errMsg;
      showToast(errMsg, "danger");
    }
  } finally {
    if (requestEpoch === swarmEpoch && state.busyAction === "discard") {
      state.busyAction = null;
      renderHeader();
      renderAlertsAndTelemetry();
      renderWorktreeReviewDrawer();
    }
  }
}

async function handleRetrySwarm(workerNames) {
  if (!state.activeSwarm || state.activeSwarm.status !== "failed") return;
  if (state.busyAction === "retry") return;
  if (!isSwarmRetryableLive(state.activeSwarm)) {
    showToast("仅磁盘历史蜂群无活跃运行时，无法直接重试；请点击「克隆为新蜂群」重新运行。", "warning");
    return;
  }
  const requestEpoch = swarmEpoch;
  const targetSwarmId = state.activeSwarm.swarmId;
  const cleanWorkers = Array.isArray(workerNames)
    ? workerNames.map((n) => String(n || "").replace(/^@/, "").trim()).filter(Boolean)
    : [];
  const payload = { swarmId: targetSwarmId };
  if (cleanWorkers.length > 0) payload.workers = cleanWorkers;

  state.busyAction = "retry";
  renderHeader();
  renderDagLanes();
  try {
    const res = await callServerToolSafe("magpie_ui_retry_swarm", payload);
    if (res && res.isError) {
      if (requestEpoch === swarmEpoch) {
        showToast(extractTextFromResult(res) || "重试失败 Worker 出错", "danger");
      }
      return;
    }
    if (res && res.structuredContent) {
      if (requestEpoch === swarmEpoch) {
        applyStructuredData(res.structuredContent);
        const toastMsg =
          cleanWorkers.length > 0
            ? "已重试 " + cleanWorkers.map((n) => "@" + n).join("、") + "，蜂群恢复运行。"
            : "已重试失败 Worker，蜂群恢复运行。";
        showToast(toastMsg, "success");
      } else if (res.structuredContent.swarm) {
        upsertSwarmSummary(res.structuredContent.swarm);
        renderHeader();
      }
    }
  } catch (err) {
    if (requestEpoch === swarmEpoch) {
      showToast("重试失败：" + err.message, "danger");
    }
  } finally {
    if (requestEpoch === swarmEpoch && state.busyAction === "retry") {
      state.busyAction = null;
      renderHeader();
      renderDagLanes();
    }
  }
}

async function handleSendMessage(e) {
  if (e) e.preventDefault();
  if (!state.activeSwarm) return;
  const requestEpoch = swarmEpoch;
  const targetSwarmId = state.activeSwarm.swarmId;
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
      swarmId: targetSwarmId,
      to: [target],
      kind,
      text,
    });
    if (res && res.isError) {
      if (requestEpoch === swarmEpoch) {
        showToast(extractTextFromResult(res) || "发送消息失败", "danger");
      }
      return;
    }
    if (requestEpoch === swarmEpoch && input) input.value = "";
    if (res && res.structuredContent) {
      if (requestEpoch === swarmEpoch) {
        applyStructuredData(res.structuredContent);
        if (res.structuredContent.deliveryWarning) {
          const warnMsg =
            res.structuredContent.deliveryWarningMessage ||
            extractTextFromResult(res) ||
            "已发送至 " + target + "，但当前蜂群无活跃 Worker 可被唤醒。";
          showToast("\u26a0 " + warnMsg, "warning");
        } else {
          showToast("已发送至 " + target, "success");
        }
      } else if (res.structuredContent.swarm) {
        upsertSwarmSummary(res.structuredContent.swarm);
        renderHeader();
      }
    }
  } catch (err) {
    if (requestEpoch === swarmEpoch) {
      showToast("发送失败：" + err.message, "danger");
    }
  } finally {
    if (requestEpoch === swarmEpoch && state.busyAction === "send") {
      state.busyAction = null;
      updateComposerDisabled();
    }
  }
}

async function handleSendSummaryToChat() {
  if (!state.activeSwarm || !state.canMessage) return;
  const sw = state.activeSwarm;
  const workers = Array.isArray(sw.workers) ? sw.workers : [];
  const lines = [
    "### Magpie 蜂群摘要：" + (sw.title || sw.swarmId),
    "- **蜂群 ID**：" + sw.swarmId,
    "- **状态**：" + formatStatusLabel(sw.status) + "（耗时 " + formatDuration(getSwarmElapsedMs(sw)) + "）",
  ];
  if (sw.workspaceRoot) lines.push("- **工作区**：" + sw.workspaceRoot);
  if (workers.length > 0) {
    lines.push("", "**Worker 状态：**");
    for (const w of workers) {
      const mods = Array.isArray(w.filesModified) && w.filesModified.length
        ? " | 已改文件：" + w.filesModified.join(", ")
        : "";
      const summary = w.lastSummary ? " — " + w.lastSummary.slice(0, 220) : "";
      lines.push(
        "- @" + w.name + " [" + formatRoleLabel(w.role || "author") + "，阶段 " + (w.phase ?? 0) + "，" + formatStatusLabel(w.status) + "]" + mods + summary
      );
    }
  }
  const board = Array.isArray(sw.board) ? sw.board : [];
  const recentDone = board.filter((m) => m.kind === "done" || m.kind === "review").slice(-4);
  if (recentDone.length > 0) {
    lines.push("", "**近期关键动态：**");
    for (const m of recentDone) {
      lines.push("- #" + m.seq + "（" + m.from + "，" + formatKindLabel(m.kind) + "）：" + String(m.text || "").slice(0, 260));
    }
  }

  state.busyAction = "chat";
  updateComposerDisabled();
  try {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: lines.join("\n") }],
    });
    showToast("摘要已发送至对话。", "success");
  } catch (err) {
    showToast("无法发送到对话：" + err.message, "danger");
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
      showToast("侧边栏无法打开文件 " + getBasename(filePath), "info");
    }
  } catch (_) {
    showToast("当前视图不支持在侧边栏打开文件。", "info");
  }
}

function cloneDraft(draft) {
  const d = draft || {};
  return {
    title: String(d.title || ""),
    model: String(d.model || ""),
    workspaceRoot: String(d.workspaceRoot || ""),
    maxBudgetUsd: String(d.maxBudgetUsd || ""),
    allowWrite: Boolean(d.allowWrite),
    shellMode: normalizeShellMode(d.shellMode, d.allowShell, d.allowedCommands),
    allowShell: normalizeShellMode(d.shellMode, d.allowShell, d.allowedCommands) === "full",
    allowedCommands: String(d.allowedCommands || ""),
    deniedCommands: String(d.deniedCommands || ""),
    keepDefaultDenied: d.keepDefaultDenied !== false,
    isolatedWorktree: Boolean(d.isolatedWorktree),
    workers: Array.isArray(d.workers)
      ? d.workers.map((w) => ({
          name: String((w && w.name) || ""),
          role: String((w && w.role) || "author"),
          model: String((w && w.model) || ""),
          dependsOn: String((w && w.dependsOn) || ""),
          verifyCommand: String((w && w.verifyCommand) || ""),
          task: String((w && w.task) || ""),
          taskPlaceholder: String((w && w.taskPlaceholder) || ""),
        }))
      : [],
  };
}

function hasNonEmptyUserTasks(draft) {
  if (!draft || !Array.isArray(draft.workers)) return false;
  return draft.workers.some((w) => w && String(w.task || "").trim().length > 0);
}

function clearLaunchFieldError(control) {
  if (!control) return;
  control.removeAttribute("aria-invalid");
  const errId = control.getAttribute("aria-describedby");
  if (errId) {
    const errEl = document.getElementById(errId);
    if (errEl) {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }
    control.removeAttribute("aria-describedby");
  }
  const formRoot = control.closest ? control.closest(".launch-form") : null;
  if (formRoot) {
    const remaining = formRoot.querySelectorAll('[aria-invalid="true"]').length;
    if (remaining === 0) {
      const summary = formRoot.querySelector(".form-error-summary");
      if (summary && summary.getAttribute("data-has-fieldless") !== "true") {
        summary.innerHTML = "";
        summary.classList.remove("has-errors");
      }
    }
  }
}

function clearLaunchValidation(formRoot) {
  if (!formRoot) return;
  formRoot.querySelectorAll('[aria-invalid="true"]').forEach((el) => {
    clearLaunchFieldError(el);
  });
  formRoot.querySelectorAll(".field-error").forEach((el) => {
    el.textContent = "";
    el.classList.add("hidden");
  });
  const summary = formRoot.querySelector(".form-error-summary");
  if (summary) {
    summary.innerHTML = "";
    summary.classList.remove("has-errors");
    summary.removeAttribute("data-has-fieldless");
  }
}

function applyLaunchValidation(formRoot, errors) {
  clearLaunchValidation(formRoot);
  if (!formRoot || !Array.isArray(errors) || errors.length === 0) return;

  let firstInvalidControl = null;
  const boundFields = new Set();
  const summaryItems = [];
  let hasFieldless = false;

  for (const err of errors) {
    if (err.fieldId) {
      const control = document.getElementById(err.fieldId);
      if (control && !boundFields.has(err.fieldId)) {
        boundFields.add(err.fieldId);
        const errId = getLaunchErrorId(err.fieldId);
        control.setAttribute("aria-invalid", "true");
        control.setAttribute("aria-describedby", errId);
        const errEl = document.getElementById(errId);
        if (errEl) {
          errEl.textContent = err.message;
          errEl.classList.remove("hidden");
        }
        if (!firstInvalidControl) firstInvalidControl = control;
      }
      summaryItems.push(
        '<li><a href="#' +
          escapeHtml(err.fieldId) +
          '" data-focus-target="' +
          escapeHtml(err.fieldId) +
          '">' +
          escapeHtml(err.message) +
          "</a></li>"
      );
    } else {
      hasFieldless = true;
      summaryItems.push("<li>" + escapeHtml(err.message) + "</li>");
    }
  }

  const summary = formRoot.querySelector(".form-error-summary");
  if (summary) {
    summary.classList.add("has-errors");
    if (hasFieldless) {
      summary.setAttribute("data-has-fieldless", "true");
    } else {
      summary.removeAttribute("data-has-fieldless");
    }
    summary.innerHTML =
      '<div class="form-error-summary-title">请修正以下 ' +
      errors.length +
      " 项表单错误：</div><ul>" +
      summaryItems.join("") +
      "</ul>";
  }

  if (firstInvalidControl) {
    if (typeof firstInvalidControl.scrollIntoView === "function") {
      firstInvalidControl.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    firstInvalidControl.focus();
  }
}

function showLaunchSubmitError(formRoot, message) {
  if (!formRoot) return;
  const summary = formRoot.querySelector(".form-error-summary");
  if (!summary) return;
  const msg = String(message || "启动蜂群失败");
  summary.classList.add("has-errors");
  summary.setAttribute("data-has-fieldless", "true");
  summary.innerHTML =
    '<div class="form-error-summary-title">启动蜂群失败</div>' +
    '<p class="form-error-summary-msg">' +
    escapeHtml(msg) +
    "</p>";
  if (typeof summary.scrollIntoView === "function") {
    summary.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

function validateDraft(draft, scope) {
  const d = draft || { workers: [] };
  const workersList = Array.isArray(d.workers) ? d.workers : [];
  const cleanedWorkers = [];
  const byName = new Map();
  const errors = [];
  const depErrorFields = new Set();

  let parsedMaxBudgetUsd = null;
  const rawBudget = String(d.maxBudgetUsd == null ? "" : d.maxBudgetUsd).trim();
  if (rawBudget) {
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(rawBudget)) {
      errors.push({
        fieldId: getLaunchFieldId(scope, "maxBudgetUsd"),
        message: "预算上限 (USD) 必须是大于 0 的数字（例如 5.00）。",
      });
    } else {
      const budgetNum = Number(rawBudget);
      if (!Number.isFinite(budgetNum) || budgetNum <= 0) {
        errors.push({
          fieldId: getLaunchFieldId(scope, "maxBudgetUsd"),
          message: "预算上限 (USD) 必须大于 0。",
        });
      } else {
        parsedMaxBudgetUsd = budgetNum;
      }
    }
  }

  if (workersList.length === 0) {
    errors.push({
      fieldId: null,
      message: "请至少添加 1 个 Worker。",
    });
    return { ok: false, errors, workers: [] };
  }

  const parsedEntries = [];
  for (let i = 0; i < workersList.length; i++) {
    const w = workersList[i] || {};
    const name = String(w.name || "").trim();
    const task = String(w.task || "").trim();
    let nameValid = true;
    let workerValid = true;

    if (!name) {
      errors.push({
        fieldId: getLaunchFieldId(scope, "name", i),
        message: "第 " + (i + 1) + " 个 Worker 缺少名称。",
      });
      nameValid = false;
      workerValid = false;
    } else if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
      errors.push({
        fieldId: getLaunchFieldId(scope, "name", i),
        message: "Worker 名称 '" + name + "' 无效（仅支持字母、数字、-、_）。",
      });
      nameValid = false;
      workerValid = false;
    } else if (byName.has(name)) {
      errors.push({
        fieldId: getLaunchFieldId(scope, "name", i),
        message: "Worker 名称重复：" + name,
      });
      nameValid = false;
      workerValid = false;
    }

    if (!task) {
      errors.push({
        fieldId: getLaunchFieldId(scope, "task", i),
        message: "请为 @" + (name || "Worker " + (i + 1)) + " 填写任务说明。",
      });
      workerValid = false;
    }

    const deps = String(w.dependsOn || "")
      .split(",")
      .map((s) => s.trim().replace(/^@/, ""))
      .filter(Boolean);

    const entry = { idx: i, name, nameValid, deps };
    parsedEntries.push(entry);
    if (nameValid) {
      byName.set(name, entry);
    }

    const policyCtx = buildDraftShellPolicy(d);
    const verifyCommand = String(w.verifyCommand || "").trim();
    const verifyEval = evaluateVerifyCommandForDraft(verifyCommand, policyCtx);
    if (verifyCommand && verifyEval.state === "warn") {
      const workerTag = "@" + (name || "Worker " + (i + 1));
      const dec = verifyEval.decision || {};
      let errMsg = "";
      if (dec.reason === "shell_disabled") {
        errMsg =
          policyCtx.draftMode === "scoped"
            ? workerTag +
              " 填写了校验命令「" +
              verifyCommand +
              "」，请配置允许命令前缀或点击一键允许该前缀。"
            : workerTag +
              " 填写了校验命令「" +
              verifyCommand +
              "」，当前已禁用命令执行，请在上方调整「命令执行权限」或清空校验命令。";
      } else if (dec.reason === "not_in_allowlist") {
        const missingSeg = dec.segment || verifyCommand;
        errMsg =
          workerTag +
          " 的校验命令「" +
          verifyCommand +
          "」不在当前允许命令前缀中（未匹配「" +
          missingSeg +
          "」），请添加对应前缀或改为允许全部命令。";
      } else if (dec.reason === "denied_by_rule") {
        errMsg =
          workerTag +
          " 的校验命令「" +
          verifyCommand +
          "」被安全拦截规则「" +
          (dec.matchedRule || "") +
          "」禁止，请修改校验命令或调整安全拦截规则。";
      } else {
        errMsg =
          workerTag +
          " 的校验命令「" +
          verifyCommand +
          "」不被当前命令策略允许（" +
          (dec.detail || dec.reason || "策略拒绝") +
          "）。";
      }
      errors.push({
        fieldId: getLaunchFieldId(scope, "verifyCommand", i),
        message: errMsg,
      });
      workerValid = false;
    }

    const spec = {
      name,
      role: w.role || "author",
      task,
    };
    if (w.model && String(w.model).trim()) spec.model = String(w.model).trim();
    if (deps.length > 0) spec.dependsOn = deps;
    if (verifyCommand && verifyEval.state === "enabled") {
      spec.verifyCommand = verifyCommand;
    }
    if (workerValid) {
      cleanedWorkers.push(spec);
    }
  }

  // Validate dependsOn references (self-dependency and unknown dependency)
  for (const entry of parsedEntries) {
    const depFieldId = getLaunchFieldId(scope, "dependsOn", entry.idx);
    for (const dep of entry.deps) {
      if (entry.name && dep === entry.name) {
        errors.push({
          fieldId: depFieldId,
          message: "Worker @" + entry.name + " 不能依赖自身。",
        });
        depErrorFields.add(depFieldId);
        break;
      }
      if (!byName.has(dep)) {
        errors.push({
          fieldId: depFieldId,
          message: "@" + (entry.name || "Worker " + (entry.idx + 1)) + " 引用了未知的依赖 @" + dep,
        });
        depErrorFields.add(depFieldId);
        break;
      }
    }
  }

  // DFS multi-node DAG cycle detection matching scripts/swarm-engine.mjs validateAndPhaseDag
  const visitState = new Map(); // 0=unvisited, 1=visiting, 2=visited
  function visit(name, stack) {
    const st = visitState.get(name) || 0;
    if (st === 1) {
      const cycleStart = stack.indexOf(name);
      const cyclePath = [...stack.slice(cycleStart), name].join(" -> ");
      const closingName = stack.length > 0 ? stack[stack.length - 1] : name;
      const targetEntry = byName.get(closingName) || byName.get(name);
      if (targetEntry) {
        const depFieldId = getLaunchFieldId(scope, "dependsOn", targetEntry.idx);
        if (!depErrorFields.has(depFieldId)) {
          depErrorFields.add(depFieldId);
          errors.push({
            fieldId: depFieldId,
            message: "检测到 Worker 依赖循环：" + cyclePath + "（请移除其中一个依赖以打破循环）。",
          });
        }
      }
      return;
    }
    if (st === 2) {
      return;
    }

    visitState.set(name, 1);
    const entry = byName.get(name);
    if (entry) {
      const nextStack = [...stack, name];
      for (const dep of entry.deps) {
        if (dep === name || !byName.has(dep)) continue;
        visit(dep, nextStack);
      }
    }
    visitState.set(name, 2);
  }

  for (const name of byName.keys()) {
    if ((visitState.get(name) || 0) === 0) {
      visit(name, []);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    workers: errors.length === 0 ? cleanedWorkers : [],
    maxBudgetUsd: errors.length === 0 ? parsedMaxBudgetUsd : null,
  };
}

async function handleLaunchSwarm(formRoot) {
  syncDraftFromForm(formRoot);
  syncLaunchFormVerifyShellHints(formRoot, buildDraftShellPolicy(state.draft));
  const scope = (formRoot && formRoot.getAttribute("data-launch-scope")) || "idle";
  const d = state.draft;
  const validation = validateDraft(d, scope);

  if (!validation.ok) {
    applyLaunchValidation(formRoot, validation.errors);
    return;
  }

  clearLaunchValidation(formRoot);
  const finalWorkers = validation.workers;

  const shellMode = normalizeShellMode(d.shellMode, d.allowShell, d.allowedCommands);
  const keepDefaultDenied = d.keepDefaultDenied !== false;
  const payload = {
    title: d.title.trim() || "Magpie 蜂群（" + finalWorkers.length + " 个 Worker）",
    allowWrite: Boolean(d.allowWrite),
    allowShell: shellMode === "full",
    isolatedWorktree: Boolean(d.isolatedWorktree),
    workers: finalWorkers,
  };
  if (d.model && d.model.trim()) payload.model = d.model.trim();
  if (d.workspaceRoot && d.workspaceRoot.trim()) {
    payload.workspaceRoot = d.workspaceRoot.trim();
  }
  const parsedAllowed = parseCmdPrefixes(d.allowedCommands);
  const parsedDenied = parseCmdPrefixes(d.deniedCommands);
  if (shellMode === "scoped" && parsedAllowed.length > 0) {
    payload.allowedCommands = parsedAllowed;
  }
  if (!keepDefaultDenied) {
    payload.deniedCommands = parsedDenied;
  } else if (parsedDenied.length > 0) {
    payload.deniedCommands = normalizeCmdList([...DEFAULT_DENIED_COMMANDS, ...parsedDenied]);
  }
  if (validation.maxBudgetUsd !== null) {
    payload.maxBudgetUsd = validation.maxBudgetUsd;
  }

  state.busyAction = "launch";
  renderLauncherPanels({ busyOnly: true });
  try {
    const res = await callServerToolSafe("magpie_ui_start_swarm", payload);
    if (res && res.isError) {
      const errMsg = extractTextFromResult(res) || "启动蜂群失败";
      showLaunchSubmitError(formRoot, errMsg);
      showToast(errMsg, "danger");
      return;
    }
    state.presetUndo = null;
    state.drawerOpen = false;
    if (res && res.structuredContent) {
      applyStructuredData(res.structuredContent);
      showToast("蜂群已启动！", "success");
    }
  } catch (err) {
    const errMsg = "启动失败：" + err.message;
    showLaunchSubmitError(formRoot, errMsg);
    showToast(errMsg, "danger");
  } finally {
    state.busyAction = null;
    renderLauncherPanels({ busyOnly: true });
  }
}

// -----------------------------------------------------------------------------
// Keyed DOM Reconciliation Helpers (Zero-dependency, focus-preserving)
// -----------------------------------------------------------------------------

function setTextIfChanged(el, text) {
  const next = String(text);
  if (el.textContent !== next) el.textContent = next;
}

function setAttrIfChanged(el, name, value) {
  if (value == null) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
    return;
  }
  const next = String(value);
  if (el.getAttribute(name) !== next) el.setAttribute(name, next);
}

function setClassIfChanged(el, className) {
  if (el.className !== className) el.className = className;
}

function syncChildOrder(parent, desiredNodes) {
  const desiredSet = new Set(desiredNodes);
  for (let i = parent.childNodes.length - 1; i >= 0; i--) {
    const child = parent.childNodes[i];
    if (!desiredSet.has(child)) {
      parent.removeChild(child);
    }
  }
  for (let i = 0; i < desiredNodes.length; i++) {
    const node = desiredNodes[i];
    const current = parent.children[i] || null;
    if (current !== node) {
      parent.insertBefore(node, current);
    }
  }
}

function reconcileSelectOptions(selectEl, items, selectedValue) {
  const existingByVal = new Map();
  for (const child of Array.from(selectEl.children)) {
    if (child.tagName === "OPTION") {
      const val = String(child.value);
      if (!existingByVal.has(val)) {
        existingByVal.set(val, child);
      }
    }
  }

  const targetVal = String(selectedValue == null ? "" : selectedValue);
  const hasTarget = items.some((it) => String(it.value) === targetVal);
  const effectiveVal = hasTarget ? targetVal : items.length > 0 ? String(items[0].value) : "";

  const desiredNodes = [];
  for (const item of items) {
    const val = String(item.value);
    const label = String(item.label);
    let opt = existingByVal.get(val);
    if (opt) {
      existingByVal.delete(val);
    } else {
      opt = document.createElement("option");
      opt.value = val;
    }
    setTextIfChanged(opt, label);
    const wantSelected = val === effectiveVal;
    if (opt.selected !== wantSelected) {
      opt.selected = wantSelected;
    }
    desiredNodes.push(opt);
  }

  syncChildOrder(selectEl, desiredNodes);
  if (selectEl.value !== effectiveVal) {
    selectEl.value = effectiveVal;
  }
}

// -----------------------------------------------------------------------------
// Rendering: Header, Telemetry/Banners, DAG Workflow, Board, Composer, Idle
// -----------------------------------------------------------------------------

function renderHeader() {
  const sw = state.activeSwarm;
  const select = document.getElementById("swarm-select");
  if (select) {
    const prevVal = sw ? String(sw.swarmId || "") : "";
    const selectKey =
      prevVal +
      "|" +
      state.swarms
        .map((item) =>
          [
            item.swarmId || "",
            item.title || "",
            item.status || "",
            item.doneCount ?? "",
            item.workerCount ?? "",
          ].join(":")
        )
        .join(",");
    if (selectKey !== state.lastHeaderSelectKey) {
      state.lastHeaderSelectKey = selectKey;
      const items = [
        { value: "", label: "概览 / 全部蜂群（" + state.swarms.length + "）" },
      ];
      for (const item of state.swarms) {
        const id = String(item.swarmId || "");
        const label =
          (item.title || id) +
          " [" +
          formatStatusLabel(item.status) +
          (item.workerCount != null ? " " + (item.doneCount || 0) + "/" + item.workerCount : "") +
          "]";
        items.push({ value: id, label });
      }
      reconcileSelectOptions(select, items, prevVal);
    }
  }

  const statusLive = document.getElementById("header-status-live");
  const elapsedEl = document.getElementById("elapsed-display");
  if (statusLive) {
    if (!sw) {
      if (state.gateway) {
        const on = Boolean(state.gateway.online);
        const key = "gateway:" + (on ? "online" : "offline");
        const html =
          '<span class="status-pill ' +
          (on ? "st-completed" : "st-failed") +
          '"><span class="status-dot"></span>' +
          (on ? "网关在线" : "网关离线") +
          "</span>";
        updateLiveRegion(statusLive, key, html);
      } else {
        updateLiveRegion(statusLive, "empty", "");
      }
    } else {
      const st = String(sw.status || "running");
      const label = formatStatusLabel(st);
      const pulse = st === "running" ? " pulse" : "";
      const key = "swarm:" + sw.swarmId + ":" + st;
      const html =
        '<span class="status-pill st-' +
        escapeHtml(st) +
        '"><span class="status-dot' +
        pulse +
        '"></span>' +
        escapeHtml(label) +
        "</span>";
      updateLiveRegion(statusLive, key, html);
    }
  }
  if (elapsedEl) {
    if (sw) {
      const elapsedText = formatDuration(getSwarmElapsedMs(sw));
      if (elapsedEl.textContent !== elapsedText) {
        elapsedEl.textContent = elapsedText;
      }
      elapsedEl.classList.remove("hidden");
    } else {
      if (elapsedEl.textContent !== "") {
        elapsedEl.textContent = "";
      }
      elapsedEl.classList.add("hidden");
    }
  }

  const stopBtn = document.getElementById("btn-stop");
  if (stopBtn) {
    const showStop = Boolean(sw && sw.status === "running");
    stopBtn.classList.toggle("hidden", !showStop);
    stopBtn.disabled = state.busyAction === "stop";
    stopBtn.setAttribute("aria-expanded", state.stopConfirmOpen ? "true" : "false");
  }

  const preservedWt = Boolean(sw && hasPreservedWorktrees(sw));
  const terminalSwarm = Boolean(sw && isTerminalSwarmStatus(sw.status));
  const mergeBtn = document.getElementById("btn-merge");
  if (mergeBtn) {
    const showMerge = Boolean(
      terminalSwarm && preservedWt && hasEligibleUnmergedDoneWorkers(sw)
    );
    mergeBtn.classList.toggle("hidden", !showMerge);
    mergeBtn.disabled = state.busyAction === "merge" || state.busyAction === "discard";
    mergeBtn.setAttribute("aria-expanded", state.reviewDrawer.open ? "true" : "false");
  }

  const discardBtn = document.getElementById("btn-discard-worktrees");
  if (discardBtn) {
    const showDiscard = Boolean(terminalSwarm && preservedWt);
    discardBtn.classList.toggle("hidden", !showDiscard);
    discardBtn.disabled = state.busyAction === "stop" || state.busyAction === "merge" || state.busyAction === "discard";
    discardBtn.setAttribute("aria-expanded", state.reviewDrawer.open ? "true" : "false");
  }

  const retryBtn = document.getElementById("btn-retry-swarm");
  let retryIsPrimary = false;
  if (retryBtn) {
    const showRetry = Boolean(sw && sw.status === "failed");
    retryBtn.classList.toggle("hidden", !showRetry);
    if (showRetry) {
      const liveRecoverable = isSwarmRetryableLive(sw);
      const retryableWorkers = getRetryableFailedWorkers(sw);
      const canRetryNow =
        liveRecoverable &&
        retryableWorkers.length > 0 &&
        state.canCallTools &&
        state.busyAction !== "retry";
      retryBtn.disabled = !canRetryNow;
      retryIsPrimary = canRetryNow;
      setTextIfChanged(
        retryBtn,
        state.busyAction === "retry" ? "重试中..." : "\u21bb 重试失败 Worker"
      );
      if (!liveRecoverable) {
        setAttrIfChanged(
          retryBtn,
          "title",
          "仅磁盘历史蜂群无活跃运行时，无法直接重试；请点击下方「克隆为新蜂群」重新运行。"
        );
      } else if (retryableWorkers.length === 0) {
        setAttrIfChanged(retryBtn, "title", "当前没有上游依赖已完成的失败 Worker 可重试");
      } else {
        setAttrIfChanged(
          retryBtn,
          "title",
          "重试所有上游依赖已完成的失败 Worker（已完成的 Worker 不会重新执行）"
        );
      }
    }
  }

  const refreshBtn = document.getElementById("btn-refresh");
  if (refreshBtn) {
    refreshBtn.disabled = state.busyAction === "refresh" || !state.canCallTools;
  }

  const newBtn = document.getElementById("btn-new-swarm");
  if (newBtn) {
    const drawerVisible = Boolean(state.drawerOpen && state.activeSwarm);
    setTextIfChanged(newBtn, drawerVisible ? "关闭" : "+ 新建蜂群");
    newBtn.classList.toggle("btn-primary", !drawerVisible && !retryIsPrimary);
    setAttrIfChanged(newBtn, "aria-expanded", drawerVisible ? "true" : "false");
  }
}

function renderStopConfirmPanel(opts) {
  const panel = document.getElementById("stop-confirm-panel");
  if (!panel) return;
  const o = opts || {};
  const sw = state.activeSwarm;

  const showStopConfirm = Boolean(sw && sw.status === "running" && state.stopConfirmOpen);
  const showDiscardConfirm = Boolean(
    sw && isTerminalSwarmStatus(sw.status) && hasPreservedWorktrees(sw) && state.discardConfirmOpen
  );

  if (!showStopConfirm && !showDiscardConfirm) {
    const focusWasInside = Boolean(document.activeElement && panel.contains(document.activeElement));
    panel.classList.add("hidden");
    panel.classList.remove("confirm-danger");
    panel.innerHTML = "";
    if (overlayState.activeId === "stop-confirm-panel") {
      deactivateOverlay("stop-confirm-panel", {
        restoreFocus: o.restoreFocus !== undefined ? Boolean(o.restoreFocus) : focusWasInside,
      });
    }
    return;
  }

  const wasActive = overlayState.activeId === "stop-confirm-panel";
  const prevFocusedAction =
    wasActive &&
    document.activeElement &&
    panel.contains(document.activeElement) &&
    typeof document.activeElement.getAttribute === "function"
      ? document.activeElement.getAttribute("data-action")
      : null;

  const workers = Array.isArray(sw.workers) ? sw.workers : [];
  const isolatedWorkers = workers.filter((w) => w && (w.isolatedWorktree || w.worktreePath));
  const busy = state.busyAction === "stop";
  const confirmErrorHtml =
    '<div class="confirm-error' +
    (state.stopConfirmError ? " has-error" : "") +
    '" role="alert" aria-live="assertive" aria-atomic="true">' +
    (state.stopConfirmError ? escapeHtml(state.stopConfirmError) : "") +
    "</div>";

  if (showDiscardConfirm) {
    const remainingWorkers = getRemainingWorktreeWorkers(sw);
    const discardTargets = remainingWorkers.length > 0 ? remainingWorkers : isolatedWorkers;
    const wtItems = discardTargets
      .map((w) => {
        const mods = Array.isArray(w.filesModified) ? w.filesModified.length : 0;
        return (
          "<li><strong>@" +
          escapeHtml(w.name) +
          "</strong>" +
          (mods > 0 ? "（已改 " + mods + " 个文件）" : "") +
          (w.worktreePath ? " — <code>" + escapeHtml(w.worktreePath) + "</code>" : "") +
          "</li>"
        );
      })
      .join("");

    panel.classList.remove("hidden");
    panel.classList.add("confirm-danger");
    panel.innerHTML =
      '<div class="confirm-card" role="alertdialog" aria-modal="true" aria-labelledby="stop-confirm-heading" tabindex="-1">' +
      '<h3 id="stop-confirm-heading" class="confirm-title">确认丢弃已保留的独立工作树？</h3>' +
      '<p class="confirm-desc">删除后以下临时 Git Worktree 及未合并改动将永久清除，无法恢复：</p>' +
      (wtItems ? '<ul class="confirm-list">' + wtItems + "</ul>" : "") +
      confirmErrorHtml +
      '<div class="confirm-actions">' +
      '<button type="button" class="btn btn-sm btn-danger" data-action="confirm-discard-worktrees"' +
      (busy ? " disabled" : "") +
      ">" +
      (busy ? "正在清理..." : "确认删除工作树") +
      "</button>" +
      '<button type="button" class="btn btn-sm btn-ghost" data-action="cancel-stop-confirm"' +
      (busy ? " disabled" : "") +
      ">取消</button>" +
      "</div></div>";
  } else {
    const activeWorkers = workers.filter(
      (w) => w && (w.status === "working" || w.status === "waiting" || w.status === "pending")
    );
    const activeSummary =
      activeWorkers.length > 0
        ? activeWorkers
            .map((w) => "@" + escapeHtml(w.name) + "（" + escapeHtml(formatStatusLabel(w.status)) + "）")
            .join("、")
        : "无正在执行的 Worker";
    const hasWt = hasPreservedWorktrees(sw);
    const wtItems = hasWt
      ? isolatedWorkers
          .map((w) => {
            const mods = Array.isArray(w.filesModified) ? w.filesModified.length : 0;
            return (
              "<li><strong>@" +
              escapeHtml(w.name) +
              "</strong>" +
              (mods > 0 ? "（已改 " + mods + " 个文件）" : "") +
              (w.worktreePath ? " — <code>" + escapeHtml(w.worktreePath) + "</code>" : "") +
              "</li>"
            );
          })
          .join("")
      : "";

    panel.classList.remove("hidden", "confirm-danger");
    panel.innerHTML =
      '<div class="confirm-card" role="alertdialog" aria-modal="true" aria-labelledby="stop-confirm-heading" tabindex="-1">' +
      '<h3 id="stop-confirm-heading" class="confirm-title">确认停止蜂群？</h3>' +
      '<p class="confirm-desc">当前活跃 Worker：' +
      activeSummary +
      "。" +
      (hasWt
        ? "默认操作会保留独立 Git Worktree 以便后续检查、合并或丢弃。"
        : "停止后将中止正在运行的 Worker，您之后可以克隆为新蜂群继续。") +
      "</p>" +
      (wtItems ? '<ul class="confirm-list">' + wtItems + "</ul>" : "") +
      confirmErrorHtml +
      '<div class="confirm-actions">' +
      (hasWt
        ? '<button type="button" class="btn btn-sm btn-primary" data-action="confirm-stop-keep"' +
          (busy ? " disabled" : "") +
          ">" +
          (busy ? "正在停止..." : "停止并保留工作树") +
          "</button>" +
          '<button type="button" class="btn btn-sm btn-danger" data-action="confirm-stop-delete"' +
          (busy ? " disabled" : "") +
          ">停止并删除工作树</button>"
        : '<button type="button" class="btn btn-sm btn-danger" data-action="confirm-stop-keep"' +
          (busy ? " disabled" : "") +
          ">" +
          (busy ? "正在停止..." : "确认停止蜂群") +
          "</button>") +
      '<button type="button" class="btn btn-sm btn-ghost" data-action="cancel-stop-confirm"' +
      (busy ? " disabled" : "") +
      ">取消</button>" +
      "</div></div>";
  }

  const dialogCard = panel.querySelector('[role="alertdialog"]');
  const defaultFocusBtn = showDiscardConfirm
    ? panel.querySelector('[data-action="cancel-stop-confirm"]')
    : null;
  if (wasActive) {
    overlayState.dialogEl = dialogCard || panel;
    if (dialogCard) dialogCard.setAttribute("aria-modal", "true");
    if (prevFocusedAction) {
      const sameBtn = panel.querySelector('[data-action="' + prevFocusedAction + '"]');
      if (sameBtn && !sameBtn.disabled) {
        sameBtn.focus({ preventScroll: true });
        return;
      }
    }
    if (!panel.contains(document.activeElement)) {
      focusOverlayInitialControl(panel, dialogCard || panel, defaultFocusBtn);
    }
  } else {
    activateOverlay("stop-confirm-panel", panel, {
      dialogEl: dialogCard || panel,
      triggerEl: o.triggerEl,
      initialFocusEl: defaultFocusBtn,
    });
  }
}

function renderMergeConflictBannerHtml(sw, mergeObj) {
  const conflicts = Array.isArray(mergeObj.conflicts) ? mergeObj.conflicts : [];
  const applied = Array.isArray(mergeObj.filesApplied) ? mergeObj.filesApplied : [];
  const workers = Array.isArray(sw && sw.workers) ? sw.workers : [];
  const workerMap = new Map();
  for (const w of workers) {
    if (w && w.name) workerMap.set(w.name, w);
  }
  const retrying = state.busyAction === "merge";
  const appliedNote =
    applied.length > 0
      ? "（其余 " + applied.length + " 个无冲突文件已应用，工作树已保留在磁盘上）"
      : "（本次未应用任何文件，所有工作树已保留在磁盘上，解决冲突后可重试合并）";

  const itemsHtml = conflicts
    .map((c) => {
      const isObj = c && typeof c === "object";
      const file = isObj
        ? String(c.file || c.path || "未知文件")
        : String(c || "未知文件");
      const reason = isObj ? String(c.reason || "") : "";
      const involved =
        isObj && Array.isArray(c.workers)
          ? c.workers.map((n) => String(n || "").trim()).filter(Boolean)
          : [];

      let reasonLabel = "合并冲突";
      let guidance = "请检查目标文件并手动解决冲突，完成后点击「重试合并」。";
      if (reason === "worker-overlap") {
        reasonLabel = "多 Worker 修改重叠";
        guidance =
          "多个 Worker（" +
          (involved.length ? involved.map((n) => "@" + n).join("、") : "多个成员") +
          "）同时修改了该文件。请先对比各工作树中的改动并手动合并至主工作区，再点击「重试合并」。";
      } else if (reason === "dirty-main") {
        reasonLabel = "主工作区存在未提交改动";
        guidance =
          "主工作区中的该文件包含未提交的本地修改，与工作树改动冲突。请先提交、暂存或还原主工作区改动，再点击「重试合并」。";
      } else if (reason === "main-advanced" || reason === "main-diverged") {
        reasonLabel = "主分支已产生新提交";
        guidance =
          "自工作树创建后，主分支 HEAD 已提交对该文件的修改。请先对比主工作区与工作树中的改动并手动合并，完成后点击「重试合并」。";
      } else if (reason === "unresolved-base-commit") {
        reasonLabel = "无法解析基准提交";
        guidance =
          "无法验证该工作树的基准提交（baseCommit 无效或历史无关），为防止遗漏提交已中止合并。请检查对应工作树分支后手动合并或修复快照。";
      } else if (reason) {
        reasonLabel = reason;
      }

      const workerBadges = involved
        .map((n) => '<span class="badge">@' + escapeHtml(n) + "</span>")
        .join("");

      const inspectBtns = [];
      if (file && file !== "未知文件" && file !== "*") {
        inspectBtns.push(
          '<button type="button" class="btn btn-sm" data-action="open-file" data-file-path="' +
            escapeHtml(file) +
            '" data-base-dir="' +
            escapeHtml((sw && sw.workspaceRoot) || "") +
            '">查看主工作区文件</button>'
        );
        for (const wName of involved) {
          const wObj = workerMap.get(wName);
          if (wObj && wObj.worktreePath) {
            inspectBtns.push(
              '<button type="button" class="btn btn-sm" data-action="open-file" data-file-path="' +
                escapeHtml(file) +
                '" data-base-dir="' +
                escapeHtml(wObj.worktreePath) +
                '">查看 @' +
                escapeHtml(wName) +
                " 改动</button>"
            );
          }
        }
      }

      return (
        '<div class="conflict-item">' +
        '<div class="conflict-item-head">' +
        '<span class="conflict-file">' +
        escapeHtml(file) +
        "</span>" +
        '<span class="badge badge-fail">' +
        escapeHtml(reasonLabel) +
        "</span>" +
        workerBadges +
        "</div>" +
        '<div class="conflict-guide">' +
        escapeHtml(guidance) +
        "</div>" +
        (inspectBtns.length
          ? '<div class="conflict-actions">' + inspectBtns.join("") + "</div>"
          : "") +
        "</div>"
      );
    })
    .join("");

  return (
    '<div class="banner banner-danger banner-stack">' +
    '<div class="banner-head">' +
    "<span><strong>工作树合并存在冲突（" +
    conflicts.length +
    " 个文件）</strong>" +
    escapeHtml(appliedNote) +
    "</span>" +
    '<button type="button" class="btn btn-sm btn-primary" data-action="retry-merge"' +
    (retrying || !state.canCallTools ? " disabled" : "") +
    ">" +
    (retrying ? "正在重试..." : "重试合并") +
    "</button>" +
    "</div>" +
    (itemsHtml ? '<div class="conflict-list">' + itemsHtml + "</div>" : "") +
    "</div>"
  );
}

function renderWorktreeCleanupErrorBannerHtml(sw) {
  const errors = Array.isArray(sw && sw.worktreeCleanupErrors) ? sw.worktreeCleanupErrors : [];
  const remaining = getRemainingWorktreeWorkers(sw);
  const busy = state.busyAction === "stop";
  const remainingHtml = remaining
    .map(
      (w) =>
        '<div class="conflict-item">' +
        '<div class="conflict-item-head"><span class="badge">@' +
        escapeHtml(w.name) +
        "</span><code>" +
        escapeHtml(w.worktreePath) +
        "</code></div>" +
        "</div>"
    )
    .join("");
  const errorsHtml = errors
    .map(
      (err) =>
        '<div class="conflict-reason">' + escapeHtml(String(err)) + "</div>"
    )
    .join("");

  return (
    '<div class="banner banner-danger banner-conflict">' +
    '<div class="conflict-header">' +
    "<div><strong>工作树清理未完成：</strong>" +
    (remaining.length > 0
      ? "仍有 " + remaining.length + " 个残留工作树未能删除，路径已保留以便排查占用后重试。"
      : "部分清理步骤返回错误，请检查后重试。") +
    "</div>" +
    '<button type="button" class="btn btn-sm btn-danger" data-action="retry-cleanup-worktrees"' +
    (busy ? " disabled" : "") +
    ">" +
    (busy ? "正在重试..." : "重试清理工作树") +
    "</button>" +
    "</div>" +
    (remainingHtml || errorsHtml
      ? '<div class="conflict-list">' + remainingHtml + errorsHtml + "</div>"
      : "") +
    "</div>"
  );
}

function renderAlertsAndTelemetry() {
  const telemetryEl = document.getElementById("telemetry-region");
  const assertiveEl = document.getElementById("alerts-assertive");
  const politeEl = document.getElementById("alerts-polite");
  if (!telemetryEl && !assertiveEl && !politeEl) return;

  const telemetryParts = [];
  const assertiveParts = [];
  const politeParts = [];
  const sw = state.activeSwarm;

  const workers = sw && Array.isArray(sw.workers) ? sw.workers : [];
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
  const boardLen = sw && Array.isArray(sw.board) ? sw.board.length : 0;
  const overlaps = sw ? normalizeOverlaps(sw.overlappingFiles) : [];
  const mergeObj = sw ? state.mergeResult || sw.worktreeMergeSummary : null;
  const remainingWtKey = sw
    ? getRemainingWorktreeWorkers(sw).map((w) => [w.name || "", w.worktreePath || ""])
    : [];
  const cleanupErrorsKey =
    sw && Array.isArray(sw.worktreeCleanupErrors) ? sw.worktreeCleanupErrors : [];
  const swarmCostUsd =
    sw && typeof sw.estimatedCostUsd === "number" && Number.isFinite(sw.estimatedCostUsd)
      ? sw.estimatedCostUsd
      : sw && sw.usage && typeof sw.usage.estimatedCostUsd === "number" && Number.isFinite(sw.usage.estimatedCostUsd)
      ? sw.usage.estimatedCostUsd
      : null;
  const swarmBudgetCap =
    sw && typeof sw.maxBudgetUsd === "number" && Number.isFinite(sw.maxBudgetUsd)
      ? sw.maxBudgetUsd
      : null;
  const budgetExceeded = Boolean(sw && sw.budgetExceeded);
  const budgetStopReason = (sw && sw.budgetStopReason) || "";
  const unpricedWorkerNames = workers
    .filter((w) => hasWorkerUnpricedSpend(w))
    .map((w) => "@" + String(w.name || "worker"));
  const swarmUnpricedCalls =
    Number((sw && sw.usage && sw.usage.unpricedCalls) || 0) +
    Number((sw && sw.usage && sw.usage.failedAttemptUsage && sw.usage.failedAttemptUsage.unpricedCalls) || 0);
  const swarmMissingUsageCalls =
    Number((sw && sw.usage && sw.usage.missingUsageCalls) || 0) +
    Number((sw && sw.usage && sw.usage.failedAttemptUsage && sw.usage.failedAttemptUsage.missingUsageCalls) || 0);
  const hasPartialPricing = swarmCostUsd !== null && (unpricedWorkerNames.length > 0 || swarmUnpricedCalls > 0);
  const hasAnyBudgetCap =
    swarmBudgetCap !== null ||
    workers.some((w) => typeof w.maxBudgetUsd === "number" && Number.isFinite(w.maxBudgetUsd));
  let budgetWarning = (sw && sw.budgetWarning) || "";
  if (!budgetWarning && hasAnyBudgetCap) {
    if (hasPartialPricing) {
      const targetLabel =
        unpricedWorkerNames.length > 0
          ? unpricedWorkerNames.join("、")
          : swarmUnpricedCalls + " 次模型调用";
      budgetWarning =
        "部分模型缺少计价信息（" +
        targetLabel +
        "），当前总计 " +
        formatUsd(swarmCostUsd) +
        " 仅为已计价部分，预算上限无法覆盖未计价调用。";
    } else if (swarmCostUsd === null && (unpricedWorkerNames.length > 0 || swarmUnpricedCalls > 0 || swarmMissingUsageCalls > 0)) {
      budgetWarning = "缺少模型计价或用量信息，无法精确执行 USD 预算上限。";
    } else if (swarmMissingUsageCalls > 0) {
      budgetWarning = "有 " + swarmMissingUsageCalls + " 次模型调用缺少用量信息，预算上限无法完全覆盖。";
    }
  }

  const alertsKey = JSON.stringify([
    Boolean(state.loading && !sw),
    state.loading && !sw ? state.loadingNote || "" : "",
    state.errorBanner || "",
    state.pollFailCount,
    state.pollError || "",
    state.busyAction || "",
    sw ? sw.swarmId : "",
    sw ? sw.status || "" : "",
    sw ? sw.workspaceRoot || "" : "",
    doneCount,
    workers.length,
    totalSteps,
    totalPrompt,
    totalComp,
    swarmCostUsd,
    swarmBudgetCap,
    hasPartialPricing,
    unpricedWorkerNames.join(","),
    budgetExceeded,
    budgetStopReason,
    budgetWarning,
    boardLen,
    sw ? hasIsolatedWorktrees(sw) : false,
    sw ? isWorktreeMergedCleanly(sw) : false,
    sw ? isWorktreePartiallyMerged(sw) : false,
    sw ? hasPreservedWorktrees(sw) : false,
    sw ? Boolean(sw.worktreesCleanedUp) : false,
    cleanupErrorsKey,
    remainingWtKey,
    overlaps,
    mergeObj || null,
  ]);
  if (alertsKey === state.lastAlertsKey) return;
  state.lastAlertsKey = alertsKey;

  if (state.loading && !sw) {
    politeParts.push(
      renderBannerHtml("info", escapeHtml(state.loadingNote || "加载中..."))
    );
  }

  if (state.errorBanner) {
    assertiveParts.push(
      renderBannerHtml(
        "danger",
        escapeHtml(state.errorBanner),
        '<button type="button" class="btn btn-sm btn-ghost" data-action="dismiss-error">关闭</button>'
      )
    );
  }

  if (sw) {
    telemetryParts.push(
      '<div class="telemetry-bar">' +
        (sw.workspaceRoot
          ? '<span class="telemetry-item"><span>工作区：</span><span class="telemetry-path" title="' +
            escapeHtml(sw.workspaceRoot) +
            '">' +
            escapeHtml(sw.workspaceRoot) +
            "</span></span>"
          : "") +
        '<span class="telemetry-item">Worker：<strong>' +
        doneCount +
        "/" +
        workers.length +
        "</strong></span>" +
        '<span class="telemetry-item">步数：<strong>' +
        totalSteps +
        "</strong></span>" +
        '<span class="telemetry-item">Tokens：<strong>' +
        escapeHtml(formatTokens(totalPrompt + totalComp)) +
        "</strong>（" +
        escapeHtml(formatTokens(totalPrompt)) +
        " 输入 / " +
        escapeHtml(formatTokens(totalComp)) +
        " 输出）</span>" +
        (swarmCostUsd !== null || swarmBudgetCap !== null
          ? '<span class="telemetry-item" data-telemetry="cost" title="' +
            escapeHtml(
              (swarmBudgetCap !== null
                ? "蜂群费用：" +
                    (swarmCostUsd !== null ? formatUsd(swarmCostUsd) + (hasPartialPricing ? "+" : "") : "未计价") +
                    " / 预算上限 " +
                    formatUsd(swarmBudgetCap)
                : "蜂群估算费用：" + formatUsd(swarmCostUsd) + (hasPartialPricing ? "+" : "")) +
                (hasPartialPricing
                  ? "（部分计价：缺少 " +
                    (unpricedWorkerNames.length > 0 ? unpricedWorkerNames.join("、") : swarmUnpricedCalls + " 次调用") +
                    " 的计价信息）"
                  : "")
            ) +
            '">' +
            (swarmBudgetCap !== null
              ? "预算：<strong>" +
                escapeHtml(
                  swarmCostUsd !== null
                    ? formatUsd(swarmCostUsd) + (hasPartialPricing ? "+（部分计价）" : "")
                    : "未计价"
                ) +
                " / " +
                escapeHtml(formatUsd(swarmBudgetCap)) +
                "</strong>"
              : "费用：<strong>" +
                escapeHtml(formatUsd(swarmCostUsd) + (hasPartialPricing ? "+（部分计价）" : "")) +
                "</strong>") +
            "</span>"
          : "") +
        '<span class="telemetry-item">留言板：<strong>' +
        boardLen +
        " 条</strong></span>" +
        (hasIsolatedWorktrees(sw)
          ? '<span class="badge badge-worktree">' +
            (isWorktreeMergedCleanly(sw)
              ? "工作树已合并"
              : sw.worktreesCleanedUp
              ? "工作树已清理"
              : hasWorktreeCleanupErrors(sw)
              ? "工作树清理未完成"
              : isWorktreePartiallyMerged(sw)
              ? "工作树部分合并"
              : sw.status === "stopped" || sw.status === "failed"
              ? "工作树已保留"
              : "独立工作树隔离") +
            "</span>"
          : "") +
        "</div>"
    );

    if (budgetExceeded) {
      assertiveParts.push(
        renderBannerHtml(
          "warning",
          "<strong>已触发 USD 预算上限：</strong>" +
            escapeHtml(budgetStopReason || "蜂群费用已达到预算上限并停止，已保留隔离工作树供检查或合并。")
        )
      );
    }
    if (budgetWarning) {
      politeParts.push(
        renderBannerHtml("warning", "<strong>预算提示：</strong>" + escapeHtml(budgetWarning))
      );
    }

    if (sw.status === "running" && state.pollFailCount > 0) {
      const retryingPoll = state.busyAction === "retry-poll";
      assertiveParts.push(
        renderBannerHtml(
          "warning",
          "<strong>连接中断，正在重连：</strong>已连续 " +
            state.pollFailCount +
            " 次轮询失败（" +
            escapeHtml(state.pollError || "网络连接异常") +
            "），计时器已暂停，恢复连接后将自动同步。",
          '<button type="button" class="btn btn-sm" data-action="retry-poll"' +
            (retryingPoll ? " disabled" : "") +
            ">" +
            (retryingPoll ? "重试中..." : "立即重试") +
            "</button>"
        )
      );
    }

    if (hasWorktreeCleanupErrors(sw)) {
      assertiveParts.push(renderWorktreeCleanupErrorBannerHtml(sw));
    }
    if (overlaps.length > 0) {
      assertiveParts.push(
        renderBannerHtml(
          "warning",
          "<strong>检测到文件编辑冲突：</strong>" + escapeHtml(overlaps.join("、"))
        )
      );
    }

    if (mergeObj) {
      if (typeof mergeObj === "string") {
        politeParts.push(
          renderBannerHtml("info", "<strong>工作树合并：</strong>" + escapeHtml(mergeObj))
        );
      } else if (typeof mergeObj === "object") {
        const ok = Boolean(mergeObj.ok);
        const applied = Array.isArray(mergeObj.filesApplied) ? mergeObj.filesApplied : [];
        const conflicts = Array.isArray(mergeObj.conflicts) ? mergeObj.conflicts : [];
        const mergedWorkers = Array.isArray(mergeObj.mergedWorkers)
          ? mergeObj.mergedWorkers
          : [];
        const skippedWorkers = getSkippedMergeWorkers(mergeObj);
        if (ok && skippedWorkers.length > 0) {
          const mergedText = mergedWorkers.length
            ? mergedWorkers.map(formatWorkerMention).join("、")
            : "工作树";
          const skippedText = formatSkippedWorkersList(skippedWorkers);
          const preservedNote = hasPreservedWorktrees(sw)
            ? "，独立工作树已保留在磁盘上。"
            : "。";
          const detail =
            "已合并 " +
            mergedText +
            "（共应用 " +
            applied.length +
            " 个文件），已跳过 " +
            skippedWorkers.length +
            " 个未完成 Worker：" +
            skippedText +
            preservedNote;
          const canDiscardRemaining =
            isTerminalSwarmStatus(sw.status) && hasPreservedWorktrees(sw);
          const discardActionHtml = canDiscardRemaining
            ? '<button type="button" class="btn btn-sm btn-danger" data-action="open-discard-confirm"' +
              (state.busyAction === "stop" || state.busyAction === "merge" ? " disabled" : "") +
              ">丢弃剩余工作树</button>"
            : "";
          assertiveParts.push(
            renderBannerHtml(
              "warning",
              "<strong>工作树部分合并：</strong>" + escapeHtml(detail),
              discardActionHtml
            )
          );
        } else if (ok) {
          const detail =
            "已合并 " +
            (mergedWorkers.length ? mergedWorkers.join("、") : "工作树") +
            "（已应用 " +
            applied.length +
            " 个文件）";
          const contentHtml =
            "<strong>工作树合并：</strong>" +
            escapeHtml(mergeObj.summary || mergeObj.message || detail);
          politeParts.push(renderBannerHtml("success", contentHtml));
        } else if (conflicts.length > 0) {
          assertiveParts.push(renderMergeConflictBannerHtml(sw, mergeObj));
        } else {
          const detail =
            (typeof mergeObj.reason === "string" && mergeObj.reason.trim()) ||
            mergeObj.summary ||
            mergeObj.message ||
            "没有可合并的已完成独立工作树。";
          assertiveParts.push(
            renderBannerHtml(
              "warning",
              "<strong>工作树合并已跳过：</strong>" + escapeHtml(detail)
            )
          );
        }
      }
    }
  }

  if (telemetryEl) {
    telemetryEl.innerHTML = telemetryParts.join("");
  }
  const assertiveHtml = assertiveParts.join("");
  const politeHtml = politeParts.join("");
  if (assertiveEl) {
    updateLiveRegion(assertiveEl, assertiveHtml, assertiveHtml);
  }
  if (politeEl) {
    updateLiveRegion(politeEl, politeHtml, politeHtml);
  }
}

function createWorkerCardElement(workerName) {
  const card = document.createElement("article");
  card.className = "worker-card";
  card.setAttribute("data-worker", workerName);

  const top = document.createElement("div");
  top.className = "worker-top";
  const identity = document.createElement("div");
  identity.className = "worker-identity";
  const dot = document.createElement("span");
  dot.className = "worker-dot";
  const nameBtn = document.createElement("button");
  nameBtn.type = "button";
  nameBtn.className = "worker-name-btn";
  nameBtn.setAttribute("data-action", "focus-worker");
  nameBtn.setAttribute("data-worker", workerName);
  identity.appendChild(dot);
  identity.appendChild(nameBtn);
  const topRight = document.createElement("div");
  topRight.className = "worker-top-right";
  const roleBadge = document.createElement("span");
  roleBadge.className = "badge worker-role-badge";
  topRight.appendChild(roleBadge);
  top.appendChild(identity);
  top.appendChild(topRight);

  const subrow = document.createElement("div");
  subrow.className = "worker-subrow";

  const metrics = document.createElement("div");
  metrics.className = "worker-metrics";
  const stepsSpan = document.createElement("span");
  stepsSpan.setAttribute("data-metric", "steps");
  const wakeupsSpan = document.createElement("span");
  wakeupsSpan.setAttribute("data-metric", "wakeups");
  const tokensSpan = document.createElement("span");
  tokensSpan.setAttribute("data-metric", "tokens");
  metrics.appendChild(stepsSpan);
  metrics.appendChild(wakeupsSpan);
  metrics.appendChild(tokensSpan);

  card.appendChild(top);
  card.appendChild(subrow);
  card.appendChild(metrics);
  return card;
}

function getDirectChildByClass(parent, cls) {
  for (const child of parent.children) {
    if (child.classList && child.classList.contains(cls)) return child;
  }
  return null;
}

function patchWorkerCard(card, w, statusByName, baseDir) {
  const name = String(w.name || "");
  const st = String(w.status || "pending");
  const stLabel = formatStatusLabel(st);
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
  const expanded = state.expandedWorkers.has(name);
  const verifyExpanded = Boolean(verify && state.expandedVerifyLogs.has(name));
  const verifyDrawerId = "verify-drawer-" + encodeURIComponent(name).replace(/%/g, "_");
  const sw = state.activeSwarm;
  const liveRecoverable = isSwarmRetryableLive(sw);
  const blockingDeps = deps.filter((dep) => statusByName.get(dep) !== "done");
  const canRetryWorker = Boolean(
    sw &&
      sw.status === "failed" &&
      st === "failed" &&
      liveRecoverable &&
      blockingDeps.length === 0 &&
      state.canCallTools &&
      state.busyAction !== "retry"
  );
  let retryDisabledTitle = "重试 @" + name;
  if (!sw || sw.status !== "failed") {
    retryDisabledTitle = "仅在蜂群失败后支持重试该 Worker";
  } else if (!liveRecoverable) {
    retryDisabledTitle = "仅磁盘历史蜂群无活跃运行时，无法直接重试；请克隆为新蜂群";
  } else if (blockingDeps.length > 0) {
    retryDisabledTitle =
      "上游依赖未完成（" + blockingDeps.map((d) => "@" + d).join("、") + "），请先重试上游 Worker";
  } else if (!state.canCallTools) {
    retryDisabledTitle = "当前宿主环境不支持调用工具";
  } else if (state.busyAction === "retry") {
    retryDisabledTitle = "正在重试中...";
  }

  setClassIfChanged(card, "worker-card st-" + st);
  setAttrIfChanged(card, "data-worker", name);

  // 1. Top row
  const top = getDirectChildByClass(card, "worker-top");
  if (top) {
    const dot = top.querySelector(".worker-dot");
    if (dot) {
      setClassIfChanged(dot, "worker-dot st-" + st);
      setAttrIfChanged(dot, "title", "状态：" + stLabel);
    }
    const nameBtn = top.querySelector(".worker-name-btn");
    if (nameBtn) {
      const isFocusedWorker = state.filterWorker === name;
      setAttrIfChanged(nameBtn, "data-worker", name);
      setAttrIfChanged(nameBtn, "aria-pressed", isFocusedWorker ? "true" : "false");
      nameBtn.classList.toggle("active", isFocusedWorker);
      setAttrIfChanged(nameBtn, "title", "按 @" + name + " 筛选留言板并设为发送对象");
      setTextIfChanged(nameBtn, "@" + name);
    }
    const topRight = getDirectChildByClass(top, "worker-top-right");
    if (topRight) {
      const roleBadge = topRight.querySelector(".worker-role-badge");
      if (roleBadge) {
        setClassIfChanged(roleBadge, "badge worker-role-badge " + roleCls);
        setTextIfChanged(roleBadge, formatRoleLabel(role));
      }
      const showCardRetry = Boolean(sw && sw.status === "failed" && st === "failed");
      let retryBtn = topRight.querySelector(".worker-retry-btn");
      if (showCardRetry) {
        if (!retryBtn) {
          retryBtn = document.createElement("button");
          retryBtn.type = "button";
          retryBtn.className = "btn worker-retry-btn";
          retryBtn.setAttribute("data-action", "retry-worker");
          retryBtn.textContent = "\u21bb 重试";
        }
        setAttrIfChanged(retryBtn, "data-worker", name);
        setAttrIfChanged(retryBtn, "aria-label", "重试 @" + name);
        retryBtn.disabled = !canRetryWorker;
        setAttrIfChanged(retryBtn, "title", retryDisabledTitle);
        if (roleBadge) {
          syncChildOrder(topRight, [roleBadge, retryBtn]);
        }
      } else if (roleBadge) {
        syncChildOrder(topRight, [roleBadge]);
      }
    }
  }

  // 2. Subrow badges (keyed by data-badge-slot)
  const subrow = getDirectChildByClass(card, "worker-subrow");
  if (subrow) {
    const existingBadges = new Map();
    for (const child of Array.from(subrow.children)) {
      const slot = child.getAttribute("data-badge-slot");
      if (slot) existingBadges.set(slot, child);
    }
    const ensureBadge = (slot, cls, text, title) => {
      let el = existingBadges.get(slot);
      if (!el) {
        el = document.createElement("span");
        el.setAttribute("data-badge-slot", slot);
      }
      setClassIfChanged(el, cls);
      setTextIfChanged(el, text);
      setAttrIfChanged(el, "title", title);
      return el;
    };
    const desiredBadges = [];
    if (w.model) {
      desiredBadges.push(ensureBadge("model", "badge badge-model", w.model, w.model));
    }
    desiredBadges.push(ensureBadge("status", "badge", stLabel, null));
    if (verify) {
      let verifyBtn = existingBadges.get("verify");
      if (!verifyBtn || verifyBtn.tagName !== "BUTTON") {
        verifyBtn = document.createElement("button");
        verifyBtn.type = "button";
        verifyBtn.setAttribute("data-badge-slot", "verify");
        verifyBtn.setAttribute("data-action", "toggle-verify-log");
      }
      setClassIfChanged(
        verifyBtn,
        "badge badge-verify-toggle " +
          (verify.ok ? "badge-pass" : "badge-fail") +
          (verifyExpanded ? " expanded" : "")
      );
      setAttrIfChanged(verifyBtn, "data-worker", name);
      setAttrIfChanged(verifyBtn, "aria-expanded", verifyExpanded ? "true" : "false");
      setAttrIfChanged(verifyBtn, "aria-controls", verifyDrawerId);
      setAttrIfChanged(
        verifyBtn,
        "title",
        verify.detail ? "点击展开/收起校验日志：" + verify.detail : "点击展开/收起校验日志"
      );
      setTextIfChanged(verifyBtn, verify.label + " " + (verifyExpanded ? "\u25be" : "\u25b8"));
      desiredBadges.push(verifyBtn);
    }
    if (w.isolatedWorktree) {
      desiredBadges.push(
        ensureBadge(
          "worktree",
          "badge badge-worktree",
          "工作树",
          w.worktreePath || "独立 Git Worktree 隔离工作树"
        )
      );
    }
    syncChildOrder(subrow, desiredBadges);
  }

  // 3. Dependencies (optional)
  let depRow = getDirectChildByClass(card, "dep-row");
  if (deps.length > 0) {
    if (!depRow) {
      depRow = document.createElement("div");
      depRow.className = "dep-row";
      const lbl = document.createElement("span");
      lbl.textContent = "依赖";
      depRow.appendChild(lbl);
    }
    const labelSpan = depRow.firstElementChild;
    const existingPills = new Map();
    for (let i = 1; i < depRow.children.length; i++) {
      const child = depRow.children[i];
      const depKey = child.getAttribute("data-dep");
      if (depKey != null && !existingPills.has(depKey)) {
        existingPills.set(depKey, child);
      }
    }
    const desiredDepChildren = [labelSpan];
    for (const dep of deps) {
      const depKey = String(dep);
      let pill = existingPills.get(depKey);
      if (pill) {
        existingPills.delete(depKey);
      } else {
        pill = document.createElement("span");
        pill.setAttribute("data-dep", depKey);
      }
      const depDone = statusByName.get(dep) === "done";
      setClassIfChanged(pill, "dep-pill" + (depDone ? " dep-done" : ""));
      setTextIfChanged(pill, "@" + depKey);
      desiredDepChildren.push(pill);
    }
    syncChildOrder(depRow, desiredDepChildren);
  } else {
    depRow = null;
  }

  // 4. Metrics
  const metrics = getDirectChildByClass(card, "worker-metrics");
  if (metrics) {
    const metricMap = new Map();
    for (const child of Array.from(metrics.children)) {
      const key = child.getAttribute("data-metric");
      if (key) metricMap.set(key, child);
    }
    const stepsEl = metricMap.get("steps") || document.createElement("span");
    setAttrIfChanged(stepsEl, "data-metric", "steps");
    setTextIfChanged(stepsEl, "步数:" + (Number(w.stepsExecuted) || 0));

    const wakeupsEl = metricMap.get("wakeups") || document.createElement("span");
    setAttrIfChanged(wakeupsEl, "data-metric", "wakeups");
    setTextIfChanged(wakeupsEl, "唤醒:" + (Number(w.wakeups) || 0));

    const tokensEl = metricMap.get("tokens") || document.createElement("span");
    setAttrIfChanged(tokensEl, "data-metric", "tokens");
    setAttrIfChanged(tokensEl, "title", "输入：" + tokIn + " / 输出：" + tokOut);
    setTextIfChanged(tokensEl, "Token:" + formatTokens(tokIn + tokOut));

    const desiredMetrics = [stepsEl, wakeupsEl, tokensEl];
    const wCostUsd =
      w.tokens && typeof w.tokens.estimatedCostUsd === "number" && Number.isFinite(w.tokens.estimatedCostUsd)
        ? w.tokens.estimatedCostUsd
        : null;
    const wBudgetCap =
      typeof w.maxBudgetUsd === "number" && Number.isFinite(w.maxBudgetUsd)
        ? w.maxBudgetUsd
        : null;
    const wUnpriced = hasWorkerUnpricedSpend(w);
    const activeSwarm = state.activeSwarm;
    const swarmHasCostOrCap =
      activeSwarm &&
      ((typeof activeSwarm.maxBudgetUsd === "number" && Number.isFinite(activeSwarm.maxBudgetUsd)) ||
        (typeof activeSwarm.estimatedCostUsd === "number" && Number.isFinite(activeSwarm.estimatedCostUsd)) ||
        (activeSwarm.usage &&
          typeof activeSwarm.usage.estimatedCostUsd === "number" &&
          Number.isFinite(activeSwarm.usage.estimatedCostUsd)));
    if (wCostUsd !== null || wBudgetCap !== null || (wUnpriced && swarmHasCostOrCap)) {
      const costEl = metricMap.get("cost") || document.createElement("span");
      setAttrIfChanged(costEl, "data-metric", "cost");
      const costSuffix = wCostUsd !== null && wUnpriced ? "+" : "";
      const costText =
        wCostUsd !== null && wBudgetCap !== null
          ? "费用:" + formatUsd(wCostUsd) + costSuffix + "/" + formatUsd(wBudgetCap)
          : wCostUsd !== null
          ? "费用:" + formatUsd(wCostUsd) + costSuffix
          : wUnpriced && wBudgetCap !== null
          ? "费用:未计价/" + formatUsd(wBudgetCap)
          : wUnpriced
          ? "费用:未计价"
          : "上限:" + formatUsd(wBudgetCap);
      const costTitle =
        wCostUsd !== null && wBudgetCap !== null
          ? "估算费用：" +
            formatUsd(wCostUsd) +
            costSuffix +
            (wUnpriced ? "（含未计价调用）" : "") +
            " / 成员预算上限：" +
            formatUsd(wBudgetCap) +
            (w.exhaustedBudget ? "（已达上限）" : "")
          : wCostUsd !== null
          ? "估算费用：" + formatUsd(wCostUsd) + costSuffix + (wUnpriced ? "（含未计价调用）" : "")
          : wUnpriced && wBudgetCap !== null
          ? "缺少模型计价信息，未计入成员预算上限：" + formatUsd(wBudgetCap)
          : wUnpriced
          ? "缺少模型计价信息，未计入 USD 费用统计"
          : "成员预算上限：" + formatUsd(wBudgetCap);
      setAttrIfChanged(costEl, "title", costTitle);
      setTextIfChanged(costEl, costText);
      desiredMetrics.push(costEl);
    }
    if (reads.length > 0) {
      const readsEl = metricMap.get("reads") || document.createElement("span");
      setAttrIfChanged(readsEl, "data-metric", "reads");
      setClassIfChanged(readsEl, "files-read-hint");
      setAttrIfChanged(readsEl, "title", "已读文件：\n" + reads.join("\n"));
      setTextIfChanged(readsEl, "已读:" + reads.length);
      desiredMetrics.push(readsEl);
    }
    syncChildOrder(metrics, desiredMetrics);
  }

  // 5. Error block (optional)
  let errorEl = getDirectChildByClass(card, "worker-error");
  if (w.error) {
    if (!errorEl) {
      errorEl = document.createElement("div");
      errorEl.className = "worker-error";
    }
    setTextIfChanged(errorEl, w.error);
  } else {
    errorEl = null;
  }

  // 5b. Inline verification log drawer (optional, toggled by verify badge)
  let verifyDrawerEl = getDirectChildByClass(card, "verify-drawer");
  if (verify && verifyExpanded) {
    if (!verifyDrawerEl) {
      verifyDrawerEl = document.createElement("div");
      verifyDrawerEl.className = "verify-drawer";

      const header = document.createElement("div");
      header.className = "verify-drawer-header";
      const cmdEl = document.createElement("code");
      cmdEl.className = "verify-drawer-cmd";
      const metaEl = document.createElement("div");
      metaEl.className = "verify-drawer-meta";
      header.appendChild(cmdEl);
      header.appendChild(metaEl);

      const body = document.createElement("div");
      body.className = "verify-drawer-body";

      const stderrPane = document.createElement("div");
      stderrPane.className = "verify-pane verify-pane-stderr";
      const stderrLabel = document.createElement("div");
      stderrLabel.className = "verify-pane-label";
      stderrLabel.textContent = "STDERR";
      const stderrPre = document.createElement("pre");
      stderrPre.className = "verify-pane-pre";
      stderrPane.appendChild(stderrLabel);
      stderrPane.appendChild(stderrPre);

      const stdoutPane = document.createElement("div");
      stdoutPane.className = "verify-pane verify-pane-stdout";
      const stdoutLabel = document.createElement("div");
      stdoutLabel.className = "verify-pane-label";
      stdoutLabel.textContent = "STDOUT";
      const stdoutPre = document.createElement("pre");
      stdoutPre.className = "verify-pane-pre";
      stdoutPane.appendChild(stdoutLabel);
      stdoutPane.appendChild(stdoutPre);

      body.appendChild(stderrPane);
      body.appendChild(stdoutPane);

      const actions = document.createElement("div");
      actions.className = "verify-drawer-actions";
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "btn verify-copy-btn";
      copyBtn.setAttribute("data-action", "copy-verify-log");
      copyBtn.textContent = "复制错误";
      actions.appendChild(copyBtn);

      verifyDrawerEl.appendChild(header);
      verifyDrawerEl.appendChild(body);
      verifyDrawerEl.appendChild(actions);
    }

    setAttrIfChanged(verifyDrawerEl, "id", verifyDrawerId);
    setAttrIfChanged(verifyDrawerEl, "data-worker", name);

    const cmdEl = verifyDrawerEl.querySelector(".verify-drawer-cmd");
    if (cmdEl) {
      const cmdText = verify.command || "(未记录校验命令)";
      setTextIfChanged(cmdEl, cmdText);
      setAttrIfChanged(cmdEl, "title", verify.command || null);
    }

    const metaEl = verifyDrawerEl.querySelector(".verify-drawer-meta");
    if (metaEl) {
      const existingMeta = new Map();
      for (const child of Array.from(metaEl.children)) {
        const slot = child.getAttribute("data-meta-slot");
        if (slot) existingMeta.set(slot, child);
      }
      const ensureMeta = (slot, cls, text) => {
        let el = existingMeta.get(slot);
        if (!el) {
          el = document.createElement("span");
          el.setAttribute("data-meta-slot", slot);
        }
        setClassIfChanged(el, cls);
        setTextIfChanged(el, text);
        return el;
      };
      const desiredMeta = [];
      if (verify.timedOut) {
        desiredMeta.push(ensureMeta("timeout", "badge badge-fail", "TIMEOUT"));
      }
      if (verify.exitCode != null) {
        desiredMeta.push(
          ensureMeta(
            "exit",
            "badge " + (verify.ok ? "badge-pass" : "badge-fail"),
            "EXIT " + verify.exitCode
          )
        );
      } else if (!verify.timedOut) {
        desiredMeta.push(
          ensureMeta(
            "exit",
            "badge " + (verify.ok ? "badge-pass" : "badge-fail"),
            verify.ok ? "PASS" : "FAIL"
          )
        );
      }
      const durText = formatVerifyDuration(verify.durationMs);
      if (durText) {
        desiredMeta.push(ensureMeta("duration", "verify-drawer-duration", durText));
      }
      syncChildOrder(metaEl, desiredMeta);
    }

    const stderrPre = verifyDrawerEl.querySelector(".verify-pane-stderr .verify-pane-pre");
    if (stderrPre) {
      const hasStderr = Boolean(verify.stderr);
      setClassIfChanged(stderrPre, "verify-pane-pre" + (hasStderr ? "" : " verify-pane-empty"));
      setTextIfChanged(stderrPre, hasStderr ? verify.stderr : "(无 stderr 输出)");
    }

    const stdoutPre = verifyDrawerEl.querySelector(".verify-pane-stdout .verify-pane-pre");
    if (stdoutPre) {
      const hasStdout = Boolean(verify.stdout);
      setClassIfChanged(stdoutPre, "verify-pane-pre" + (hasStdout ? "" : " verify-pane-empty"));
      setTextIfChanged(stdoutPre, hasStdout ? verify.stdout : "(无 stdout 输出)");
    }

    const actions = verifyDrawerEl.querySelector(".verify-drawer-actions");
    if (actions) {
      const copyBtn = actions.querySelector(".verify-copy-btn");
      if (copyBtn) {
        setAttrIfChanged(copyBtn, "data-worker", name);
        setTextIfChanged(copyBtn, verify.ok ? "复制日志" : "复制错误");
      }
      const desiredActionBtns = [];
      if (copyBtn) desiredActionBtns.push(copyBtn);
      if (st === "failed" || !verify.ok) {
        let drawerRetryBtn = actions.querySelector(".verify-retry-btn");
        if (!drawerRetryBtn) {
          drawerRetryBtn = document.createElement("button");
          drawerRetryBtn.type = "button";
          drawerRetryBtn.className = "btn btn-primary verify-retry-btn";
          drawerRetryBtn.setAttribute("data-action", "retry-worker");
          drawerRetryBtn.textContent = "\u21bb 重试 Worker";
        }
        setAttrIfChanged(drawerRetryBtn, "data-worker", name);
        setAttrIfChanged(drawerRetryBtn, "aria-label", "重试 @" + name);
        drawerRetryBtn.disabled = !canRetryWorker;
        setAttrIfChanged(drawerRetryBtn, "title", retryDisabledTitle);
        desiredActionBtns.push(drawerRetryBtn);
      }
      syncChildOrder(actions, desiredActionBtns);
    }
  } else {
    verifyDrawerEl = null;
  }

  // 6. Summary toggle button (optional, native <button type="button"> with aria-expanded)
  let summaryEl = getDirectChildByClass(card, "worker-summary");
  if (w.lastSummary) {
    if (!summaryEl || summaryEl.tagName !== "BUTTON") {
      summaryEl = document.createElement("button");
      summaryEl.type = "button";
      summaryEl.setAttribute("data-action", "toggle-summary");
      const textSpan = document.createElement("span");
      textSpan.className = "worker-summary-text";
      summaryEl.appendChild(textSpan);
    }
    setClassIfChanged(summaryEl, "worker-summary" + (expanded ? "" : " clamped"));
    setAttrIfChanged(summaryEl, "data-worker", name);
    setAttrIfChanged(summaryEl, "aria-expanded", expanded ? "true" : "false");
    setAttrIfChanged(summaryEl, "title", "点击展开/收起完整摘要");
    let textSpan = summaryEl.firstElementChild;
    if (!textSpan || !textSpan.classList.contains("worker-summary-text")) {
      textSpan = document.createElement("span");
      textSpan.className = "worker-summary-text";
      syncChildOrder(summaryEl, [textSpan]);
    }
    setTextIfChanged(textSpan, w.lastSummary);
  } else {
    summaryEl = null;
  }

  // 7. Modified file chips (optional, keyed by data-file-path)
  let filesRow = getDirectChildByClass(card, "files-row");
  if (mods.length > 0) {
    if (!filesRow) {
      filesRow = document.createElement("div");
      filesRow.className = "files-row";
      const hint = document.createElement("span");
      hint.className = "files-read-hint";
      filesRow.appendChild(hint);
    }
    const hintEl = filesRow.firstElementChild;
    setTextIfChanged(hintEl, "已改文件（" + mods.length + "）：");

    const existingChips = new Map();
    for (let i = 1; i < filesRow.children.length; i++) {
      const child = filesRow.children[i];
      const fpKey = child.getAttribute("data-file-path");
      if (fpKey != null && !existingChips.has(fpKey)) {
        existingChips.set(fpKey, child);
      }
    }
    const hasPreservedWorkerWt = Boolean(
      w.isolatedWorktree && w.worktreePath && !isWorktreeMergedCleanly(state.activeSwarm)
    );
    const desiredFileNodes = [hintEl];
    for (const fp of mods) {
      const fpStr = String(fp);
      let chip = existingChips.get(fpStr);
      if (chip) {
        existingChips.delete(fpStr);
      } else {
        chip = document.createElement("button");
        chip.type = "button";
        chip.className = "file-chip";
        chip.setAttribute("data-file-path", fpStr);
        const iconSpan = document.createElement("span");
        iconSpan.setAttribute("aria-hidden", "true");
        iconSpan.textContent = "\u{1F4C4}";
        const nameSpan = document.createElement("span");
        nameSpan.className = "file-chip-name";
        chip.appendChild(iconSpan);
        chip.appendChild(nameSpan);
      }
      if (hasPreservedWorkerWt) {
        setAttrIfChanged(chip, "data-action", "review-worktree-file");
        setAttrIfChanged(chip, "data-worker-name", w.name || "");
        setAttrIfChanged(chip, "data-base-dir", baseDir);
        setAttrIfChanged(chip, "title", "点击审查工作树差异 " + fpStr);
      } else {
        setAttrIfChanged(chip, "data-action", "open-file");
        chip.removeAttribute("data-worker-name");
        setAttrIfChanged(chip, "data-base-dir", baseDir);
        setAttrIfChanged(chip, "title", "点击在侧边栏打开 " + fpStr);
      }
      const nameSpan = chip.querySelector(".file-chip-name");
      if (nameSpan) setTextIfChanged(nameSpan, getBasename(fpStr));
      desiredFileNodes.push(chip);
    }
    syncChildOrder(filesRow, desiredFileNodes);
  } else {
    filesRow = null;
  }

  const desiredCardChildren = [top, subrow];
  if (depRow) desiredCardChildren.push(depRow);
  desiredCardChildren.push(metrics);
  if (errorEl) desiredCardChildren.push(errorEl);
  if (verifyDrawerEl) desiredCardChildren.push(verifyDrawerEl);
  if (summaryEl) desiredCardChildren.push(summaryEl);
  if (filesRow) desiredCardChildren.push(filesRow);
  syncChildOrder(card, desiredCardChildren);
}

function renderDagLanes() {
  const container = document.getElementById("dag-lanes");
  const countEl = document.getElementById("workflow-count");
  if (!container) return;

  const activeEl = document.activeElement;
  const focusWasInDag = Boolean(activeEl && container.contains(activeEl));

  const sw = state.activeSwarm;
  const workers = sw && Array.isArray(sw.workers) ? sw.workers : [];
  const mergedClean = isWorktreeMergedCleanly(sw);
  const dagKey = JSON.stringify([
    sw ? sw.swarmId : "",
    sw ? sw.status || "" : "",
    isSwarmRetryableLive(sw),
    state.busyAction === "retry",
    state.canCallTools,
    sw ? sw.workspaceRoot || "" : "",
    mergedClean,
    Array.from(state.expandedWorkers).sort(),
    Array.from(state.expandedVerifyLogs).sort(),
    workers.map((w) => [
      w.name,
      w.role,
      w.model,
      w.phase,
      w.status,
      w.dependsOn,
      w.stepsExecuted,
      w.wakeups,
      w.tokens ? w.tokens.prompt : 0,
      w.tokens ? w.tokens.completion : 0,
      w.filesRead,
      w.filesModified,
      w.verifyResult,
      Boolean(w.isolatedWorktree),
      w.worktreePath || "",
      w.error || "",
      w.lastSummary || "",
    ]),
  ]);
  if (dagKey === state.lastDagKey) return;
  state.lastDagKey = dagKey;

  if (countEl) {
    const done = workers.filter((w) => w.status === "done").length;
    setTextIfChanged(countEl, "已完成 " + done + "/" + workers.length);
  }

  if (workers.length === 0) {
    const existingEmpty =
      container.children.length === 1 &&
      container.firstElementChild.classList.contains("empty-note")
        ? container.firstElementChild
        : null;
    if (!existingEmpty) {
      const emptyNote = document.createElement("div");
      emptyNote.className = "empty-note";
      emptyNote.textContent = "当前蜂群暂无 Worker。";
      syncChildOrder(container, [emptyNote]);
    }
    if (focusWasInDag && (!activeEl.isConnected || document.activeElement !== activeEl)) {
      const fallback = document.getElementById("swarm-select");
      if (fallback) fallback.focus({ preventScroll: true });
    }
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

  // Index existing phase sections, arrows, and worker cards across the container
  const existingPhases = new Map();
  const existingArrows = new Map();
  const existingCards = new Map();
  for (const child of Array.from(container.children)) {
    if (child.classList.contains("phase-lane")) {
      const pKey = child.getAttribute("data-phase");
      if (pKey != null && !existingPhases.has(pKey)) {
        existingPhases.set(pKey, child);
      }
      const grid = getDirectChildByClass(child, "workers-grid");
      if (grid) {
        for (const card of Array.from(grid.children)) {
          const wKey = card.getAttribute("data-worker");
          if (wKey != null && !existingCards.has(wKey)) {
            existingCards.set(wKey, card);
          }
        }
      }
    } else if (child.classList.contains("phase-arrow")) {
      const aKey = child.getAttribute("data-phase-arrow");
      if (aKey != null && !existingArrows.has(aKey)) {
        existingArrows.set(aKey, child);
      }
    }
  }

  const desiredTopChildren = [];
  phases.forEach((phaseNum, pIdx) => {
    const pKey = String(phaseNum);
    if (pIdx > 0) {
      let arrow = existingArrows.get(pKey);
      if (!arrow) {
        arrow = document.createElement("div");
        arrow.className = "phase-arrow";
        arrow.setAttribute("aria-hidden", "true");
        arrow.setAttribute("data-phase-arrow", pKey);
        arrow.textContent = "\u2193";
      }
      desiredTopChildren.push(arrow);
    }

    const group = phaseMap.get(phaseNum);
    const groupDone = group.filter((w) => w.status === "done").length;

    const phaseHeadingId = "phase-lane-heading-" + pKey;
    let section = existingPhases.get(pKey);
    if (!section) {
      section = document.createElement("section");
      section.className = "phase-lane";
      section.setAttribute("data-phase", pKey);
      section.setAttribute("aria-labelledby", phaseHeadingId);

      const header = document.createElement("div");
      header.className = "phase-header";
      const tag = document.createElement("h3");
      tag.id = phaseHeadingId;
      tag.className = "phase-tag";
      const meta = document.createElement("span");
      meta.className = "phase-meta";
      const divider = document.createElement("span");
      divider.className = "phase-divider";
      header.appendChild(tag);
      header.appendChild(meta);
      header.appendChild(divider);

      const grid = document.createElement("div");
      grid.className = "workers-grid";

      section.appendChild(header);
      section.appendChild(grid);
    }

    setAttrIfChanged(section, "aria-labelledby", phaseHeadingId);
    const tagEl = section.querySelector(".phase-tag");
    if (tagEl) {
      setAttrIfChanged(tagEl, "id", phaseHeadingId);
      setTextIfChanged(tagEl, "阶段 " + phaseNum);
    }
    const metaEl = section.querySelector(".phase-meta");
    if (metaEl) setTextIfChanged(metaEl, "已完成 " + groupDone + "/" + group.length);

    const grid = getDirectChildByClass(section, "workers-grid");
    const desiredCards = [];
    for (const w of group) {
      const wKey = String(w.name || "");
      let card = existingCards.get(wKey);
      if (card) {
        existingCards.delete(wKey);
      } else {
        card = createWorkerCardElement(wKey);
      }
      const baseDir =
        w.isolatedWorktree && w.worktreePath && !mergedClean
          ? w.worktreePath
          : sw.workspaceRoot || "";
      patchWorkerCard(card, w, statusByName, baseDir);
      desiredCards.push(card);
    }
    if (grid) {
      syncChildOrder(grid, desiredCards);
    }

    desiredTopChildren.push(section);
  });

  syncChildOrder(container, desiredTopChildren);

  // Restore focus if a focused worker card moved across phases or disappeared
  if (focusWasInDag && document.activeElement !== activeEl) {
    if (activeEl.isConnected) {
      activeEl.focus({ preventScroll: true });
    } else {
      const fallback =
        container.querySelector("button:not([disabled]), [tabindex]:not([tabindex='-1'])") ||
        document.getElementById("swarm-select");
      if (fallback) fallback.focus({ preventScroll: true });
    }
  }
}

function syncWorkerFilterButtons() {
  document.querySelectorAll(".worker-name-btn[data-worker]").forEach((btn) => {
    const isSelected = btn.getAttribute("data-worker") === state.filterWorker;
    btn.setAttribute("aria-pressed", isSelected ? "true" : "false");
    btn.classList.toggle("active", isSelected);
  });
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
    const workerFilterKey =
      sw.swarmId + "|" + (state.filterWorker || "all") + "|" + names.join(",");
    if (workerFilterKey !== state.lastFilterWorkerKey) {
      state.lastFilterWorkerKey = workerFilterKey;
      const items = [{ value: "all", label: "全部成员" }];
      for (const n of names) {
        items.push({ value: String(n), label: "@" + String(n) });
      }
      reconcileSelectOptions(workerSelect, items, state.filterWorker || "all");
    }
  }

  if (kindWrap) {
    const kindFilterKey = String(state.filterKind);
    if (kindFilterKey !== state.lastFilterKindsKey) {
      state.lastFilterKindsKey = kindFilterKey;
      const kinds = [
        { id: "all", label: "全部类型" },
        { id: "brief", label: "任务指派" },
        { id: "message", label: "消息" },
        { id: "handoff", label: "交接" },
        { id: "review", label: "审查" },
        { id: "fix_request", label: "返工要求" },
        { id: "done", label: "完成" },
        { id: "system", label: "系统" },
      ];
      const existingByKind = new Map();
      for (const child of Array.from(kindWrap.children)) {
        const kindKey = child.getAttribute("data-kind");
        if (kindKey != null && !existingByKind.has(kindKey)) {
          existingByKind.set(kindKey, child);
        }
      }
      const desiredChips = [];
      for (const k of kinds) {
        let btn = existingByKind.get(k.id);
        if (!btn || btn.tagName !== "BUTTON") {
          btn = document.createElement("button");
          btn.type = "button";
          btn.className = "chip-toggle";
          btn.setAttribute("data-action", "filter-kind");
          btn.setAttribute("data-kind", k.id);
        }
        setTextIfChanged(btn, k.label);
        const isActive = state.filterKind === k.id;
        btn.classList.toggle("active", isActive);
        setAttrIfChanged(btn, "aria-pressed", isActive ? "true" : "false");
        desiredChips.push(btn);
      }
      syncChildOrder(kindWrap, desiredChips);
    }
  }

  syncWorkerFilterButtons();

  const autoEl = document.getElementById("chk-autoscroll");
  if (autoEl && autoEl.checked !== state.autoScroll) {
    autoEl.checked = state.autoScroll;
  }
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
        ? board.length + " 条消息"
        : filtered.length + "/" + board.length + " 条消息";
  }

  const firstSeq = filtered.length ? filtered[0].seq : 0;
  const lastSeq = filtered.length ? filtered[filtered.length - 1].seq : 0;
  const filterKey =
    state.activeSwarm.swarmId + "|" + state.filterWorker + "|" + state.filterKind;
  const renderKey =
    filterKey + "|" + filtered.length + "|" + firstSeq + "|" + lastSeq;

  if (renderKey === state.lastRenderedBoardKey) return;
  const hadNewMessages = filtered.length > state.lastRenderedSeqCount;
  const prevFilterKey = state.lastBoardFilterKey;
  const prevSeqs = state.lastRenderedBoardSeqs;
  state.lastRenderedBoardKey = renderKey;
  state.lastRenderedSeqCount = filtered.length;
  state.lastBoardFilterKey = filterKey;
  state.lastRenderedBoardSeqs = filtered.map((m) => m.seq);

  if (filtered.length === 0) {
    const emptyHtml =
      '<div class="empty-note">' +
      (board.length === 0
        ? "暂无留言板消息。"
        : "没有符合当前筛选条件的消息。") +
      "</div>";
    updateLiveRegion(feed, renderKey, emptyHtml);
    return;
  }

  const renderMessageCard = (m) => {
    const kind = String(m.kind || "message");
    const toChips = normalizeRecipients(m.to)
      .map((r) => '<span class="msg-to-chip">' + escapeHtml(r) + "</span>")
      .join("");
    return (
      '<article class="msg-card kind-' +
      escapeHtml(kind) +
      '">' +
      '<div class="msg-meta">' +
      '<span class="msg-seq">#' +
      escapeHtml(m.seq) +
      "</span>" +
      '<span class="msg-from">' +
      escapeHtml(m.from || "系统") +
      "</span>" +
      (toChips ? '<span class="msg-arrow">&#8594;</span>' + toChips : "") +
      '<span class="kind-badge k-' +
      escapeHtml(kind) +
      '">' +
      escapeHtml(formatKindLabel(kind)) +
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
  };

  const canAppend =
    prevFilterKey === filterKey &&
    prevSeqs.length > 0 &&
    filtered.length > prevSeqs.length &&
    prevSeqs.every((seq, idx) => filtered[idx] && filtered[idx].seq === seq);

  if (canAppend) {
    const appendedHtml = filtered.slice(prevSeqs.length).map(renderMessageCard).join("");
    updateLiveRegion(feed, renderKey, appendedHtml, { append: true });
  } else {
    const fullHtml = filtered.map(renderMessageCard).join("");
    updateLiveRegion(feed, renderKey, fullHtml);
  }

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
    const opts = ['<option value="@all">@all（全体）</option>'];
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
  const cloneBtn = document.getElementById("btn-clone-swarm");
  const chatBtn = document.getElementById("btn-send-summary");
  const st = state.activeSwarm ? String(state.activeSwarm.status || "") : "";
  const isStopped = st === "stopped";
  const canClone = st === "stopped" || st === "failed" || st === "completed";
  if (sendBtn) {
    sendBtn.disabled =
      state.busyAction === "send" || !state.canCallTools || isStopped;
    sendBtn.title = isStopped ? "蜂群已停止" : "发送消息到留言板";
  }
  if (cloneBtn) {
    cloneBtn.classList.toggle("hidden", !canClone);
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

function getLaunchFieldId(scope, fieldName, workerIdx) {
  return workerIdx != null
    ? "launch-" + scope + "-w" + workerIdx + "-" + fieldName
    : "launch-" + scope + "-" + fieldName;
}

function getLaunchErrorId(fieldId) {
  return fieldId + "-error";
}

function renderFormField(opts) {
  const id = escapeHtml(opts.id);
  const errId = escapeHtml(getLaunchErrorId(opts.id));
  const fieldCls = opts.className ? "field " + opts.className : "field";
  const labelCls = opts.labelClassName ? ' class="' + opts.labelClassName + '"' : "";
  const afterControlHtml = opts.afterControlHtml ? String(opts.afterControlHtml) : "";
  return (
    '<div class="' +
    fieldCls +
    '">' +
    '<label for="' +
    id +
    '"' +
    labelCls +
    ">" +
    escapeHtml(opts.label) +
    "</label>" +
    opts.controlHtml +
    afterControlHtml +
    '<div id="' +
    errId +
    '" class="field-error hidden"></div>' +
    "</div>"
  );
}

function formatPrefixButtonLabel(prefixes) {
  const joined = Array.isArray(prefixes) ? prefixes.join(", ") : String(prefixes || "");
  const display = joined.length > 28 ? joined.slice(0, 27) + "…" : joined;
  return "仅允许 " + display + " 前缀";
}

function renderVerifyShellHintHtml(verifyCommand, policyCtx) {
  const info = evaluateVerifyCommandForDraft(verifyCommand, policyCtx);
  if (info.state === "enabled") return "";
  if (info.state === "warn") {
    const cmd = String(verifyCommand || "").trim();
    const dec = info.decision || {};
    const targetSeg = dec.segment || cmd;
    let msgHtml = "";
    if (dec.reason === "shell_disabled") {
      msgHtml =
        info.draftMode === "scoped"
          ? "已选择「仅限指定前缀」，但尚未配置允许前缀，无法运行 <code class=\"verify-shell-warning-code\">" +
            escapeHtml(targetSeg) +
            "</code>"
          : "当前已禁用命令执行，无法运行校验命令 <code class=\"verify-shell-warning-code\">" +
            escapeHtml(targetSeg) +
            "</code>";
    } else if (dec.reason === "not_in_allowlist") {
      msgHtml =
        "校验命令 <code class=\"verify-shell-warning-code\">" +
        escapeHtml(targetSeg) +
        "</code> 不在当前允许前缀中";
    } else if (dec.reason === "denied_by_rule") {
      msgHtml =
        "校验命令 <code class=\"verify-shell-warning-code\">" +
        escapeHtml(targetSeg) +
        "</code> 被安全拦截规则 <code class=\"verify-shell-warning-code\">" +
        escapeHtml(dec.matchedRule || "") +
        "</code> 禁止";
    } else {
      msgHtml =
        "校验命令 <code class=\"verify-shell-warning-code\">" +
        escapeHtml(targetSeg) +
        "</code> 不被当前命令策略允许";
    }

    const actions = [];
    if (info.suggestedPrefixes.length > 0) {
      const prefixPayload = info.suggestedPrefixes.join(", ");
      actions.push(
        '<button type="button" class="btn btn-sm btn-primary verify-shell-prefix-btn" data-action="allow-verify-prefix" data-prefix="' +
          escapeHtml(prefixPayload) +
          '">' +
          escapeHtml(formatPrefixButtonLabel(info.suggestedPrefixes)) +
          "</button>"
      );
    }
    if (
      (dec.reason === "shell_disabled" || dec.reason === "not_in_allowlist") &&
      info.draftMode !== "full"
    ) {
      actions.push(
        '<button type="button" class="btn btn-sm verify-shell-enable-btn" data-action="enable-allow-shell">改为允许全部命令</button>'
      );
    }

    return (
      '<div class="verify-shell-warning" role="status">' +
      '<span class="verify-shell-warning-text">' +
      '<span class="verify-shell-warning-icon" aria-hidden="true">&#9888;</span>' +
      "<span>" +
      msgHtml +
      "</span>" +
      "</span>" +
      (actions.length > 0
        ? '<span class="verify-shell-warning-actions">' + actions.join("") + "</span>"
        : "") +
      "</div>"
    );
  }
  if (info.reason === "empty_allowlist") {
    return '<div class="verify-shell-note">请先配置允许命令前缀，或在填写校验命令后一键添加对应前缀。</div>';
  }
  return '<div class="verify-shell-note">当前已禁用命令执行；如需运行校验命令，请在上方选择「仅限指定前缀」或「允许全部命令」。</div>';
}

function syncVerifyShellHintInRow(rowEl, policyCtx, verifyCommandOverride) {
  if (!rowEl) return;
  const ctx = policyCtx || buildDraftShellPolicy(state.draft);
  const verifyInput = rowEl.querySelector('[data-field="verifyCommand"]');
  const cmdVal =
    verifyCommandOverride !== undefined
      ? verifyCommandOverride
      : verifyInput
      ? verifyInput.value
      : "";
  const info = evaluateVerifyCommandForDraft(cmdVal, ctx);
  if (verifyInput) {
    verifyInput.classList.toggle("input-warning", info.state === "warn");
    if (info.state === "enabled" && verifyInput.getAttribute("aria-invalid") === "true") {
      clearLaunchFieldError(verifyInput);
    }
  }
  const slot = rowEl.querySelector("[data-verify-shell-slot]");
  if (slot && slot.getAttribute("data-verify-shell-state") !== info.key) {
    slot.setAttribute("data-verify-shell-state", info.key);
    slot.innerHTML = renderVerifyShellHintHtml(cmdVal, ctx);
  }
}

function getFormShellPolicy(formRoot) {
  const activeModeBtn = formRoot
    ? formRoot.querySelector('[data-action="set-shell-mode"].is-active')
    : null;
  const allowedEl = formRoot ? formRoot.querySelector('[data-top-field="allowedCommands"]') : null;
  const deniedEl = formRoot ? formRoot.querySelector('[data-top-field="deniedCommands"]') : null;
  const keepDefEl = formRoot
    ? formRoot.querySelector('[data-top-check="keepDefaultDenied"]')
    : null;
  const draftMode = normalizeShellMode(
    activeModeBtn ? activeModeBtn.getAttribute("data-shell-mode") : state.draft.shellMode,
    state.draft.allowShell,
    allowedEl ? allowedEl.value : state.draft.allowedCommands
  );
  return buildDraftShellPolicy({
    shellMode: draftMode,
    allowShell: draftMode === "full",
    allowedCommands: allowedEl ? allowedEl.value : state.draft.allowedCommands,
    deniedCommands: deniedEl ? deniedEl.value : state.draft.deniedCommands,
    keepDefaultDenied: keepDefEl ? Boolean(keepDefEl.checked) : state.draft.keepDefaultDenied,
  });
}

function syncShellPolicyControls(formRoot) {
  if (!formRoot) return;
  const mode = normalizeShellMode(
    state.draft.shellMode,
    state.draft.allowShell,
    state.draft.allowedCommands
  );
  const keepDefaultDenied = state.draft.keepDefaultDenied !== false;
  formRoot.querySelectorAll('[data-action="set-shell-mode"]').forEach((btn) => {
    const isActive = btn.getAttribute("data-shell-mode") === mode;
    btn.classList.toggle("is-active", isActive);
    btn.setAttribute("aria-checked", isActive ? "true" : "false");
  });
  const policyPanel = formRoot.querySelector("[data-shell-policy-panel]");
  if (policyPanel) {
    policyPanel.classList.toggle("hidden", mode === "disabled");
  }
  const policyGrid = formRoot.querySelector("[data-shell-policy-grid]");
  if (policyGrid) {
    policyGrid.classList.toggle("single-col", mode !== "scoped");
  }
  const allowSection = formRoot.querySelector("[data-shell-allowlist-section]");
  if (allowSection) {
    allowSection.classList.toggle("hidden", mode !== "scoped");
  }
  const keepDefEl = formRoot.querySelector('[data-top-check="keepDefaultDenied"]');
  if (keepDefEl) {
    keepDefEl.checked = keepDefaultDenied;
  }
  const guardChips = formRoot.querySelector("[data-default-guard-chips]");
  if (guardChips) {
    guardChips.classList.toggle("is-disabled", !keepDefaultDenied);
  }
}

function syncLaunchFormVerifyShellHints(formRoot, policyCtxOverride) {
  if (!formRoot) return;
  const ctx = policyCtxOverride || getFormShellPolicy(formRoot);
  formRoot.querySelectorAll(".worker-draft-row").forEach((rowEl) => {
    syncVerifyShellHintInRow(rowEl, ctx);
  });
}

function getWorkerTaskPlaceholder(w) {
  if (w && w.taskPlaceholder) return String(w.taskPlaceholder);
  return "给 @" + ((w && w.name) || "worker") + " 的任务说明（明确负责的文件与完成标准）";
}

function renderPresetUndoBannerHtml() {
  if (!state.presetUndo) return "";
  return (
    '<div class="preset-undo-banner" role="status" aria-live="polite">' +
    "<span>已切换为「" +
    escapeHtml(state.presetUndo.presetLabel) +
    "」模板，已暂存之前的自定义任务草稿。</span>" +
    '<span class="preset-undo-actions">' +
    '<button type="button" class="btn btn-sm" data-action="undo-preset">撤销恢复草稿</button>' +
    '<button type="button" class="btn btn-sm btn-ghost" data-action="dismiss-preset-undo">忽略</button>' +
    "</span>" +
    "</div>"
  );
}

function renderWorkerFieldset(scope, w, idx, totalWorkers, listId) {
  const nameId = getLaunchFieldId(scope, "name", idx);
  const roleId = getLaunchFieldId(scope, "role", idx);
  const modelId = getLaunchFieldId(scope, "model", idx);
  const depsId = getLaunchFieldId(scope, "dependsOn", idx);
  const taskId = getLaunchFieldId(scope, "task", idx);
  const verifyId = getLaunchFieldId(scope, "verifyCommand", idx);
  const workerLabel = "Worker " + (idx + 1) + (w.name ? " (@" + w.name + ")" : "");
  const taskPh = getWorkerTaskPlaceholder(w);

  return (
    '<fieldset class="worker-draft-row" data-draft-idx="' +
    idx +
    '" data-task-placeholder="' +
    escapeHtml(w.taskPlaceholder || "") +
    '">' +
    '<legend class="worker-draft-legend">' +
    escapeHtml(workerLabel) +
    "</legend>" +
    '<div class="worker-draft-top">' +
    renderFormField({
      id: nameId,
      label: "名称",
      controlHtml:
        '<input id="' +
        escapeHtml(nameId) +
        '" class="input mono" data-field="name" placeholder="名称（如 author）" value="' +
        escapeHtml(w.name) +
        '" />',
    }) +
    renderFormField({
      id: roleId,
      label: "角色",
      controlHtml:
        '<select id="' +
        escapeHtml(roleId) +
        '" class="select" data-field="role">' +
        '<option value="author"' +
        (w.role === "author" ? " selected" : "") +
        ">开发</option>" +
        '<option value="verifier"' +
        (w.role === "verifier" ? " selected" : "") +
        ">验收</option>" +
        '<option value="researcher"' +
        (w.role === "researcher" ? " selected" : "") +
        ">调研</option>" +
        "</select>",
    }) +
    renderFormField({
      id: modelId,
      label: "模型",
      controlHtml:
        '<input id="' +
        escapeHtml(modelId) +
        '" class="input mono" data-field="model" list="' +
        escapeHtml(listId) +
        '" placeholder="模型（留空继承默认）" value="' +
        escapeHtml(w.model) +
        '" />',
    }) +
    renderFormField({
      id: depsId,
      label: "依赖",
      controlHtml:
        '<input id="' +
        escapeHtml(depsId) +
        '" class="input mono" data-field="dependsOn" placeholder="依赖（逗号分隔，如 author）" value="' +
        escapeHtml(w.dependsOn) +
        '" />',
    }) +
    '<button type="button" class="btn btn-sm btn-ghost worker-remove-btn" data-action="remove-worker" data-idx="' +
    idx +
    '"' +
    (totalWorkers <= 1 ? " disabled" : "") +
    ' title="移除 Worker" aria-label="移除 Worker ' +
    (idx + 1) +
    '">移除</button>' +
    "</div>" +
    renderFormField({
      id: taskId,
      label: "任务说明",
      controlHtml:
        '<textarea id="' +
        escapeHtml(taskId) +
        '" class="textarea" data-field="task" placeholder="' +
        escapeHtml(taskPh) +
        '">' +
        escapeHtml(w.task) +
        "</textarea>",
    }) +
    renderFormField({
      id: verifyId,
      label: "校验命令",
      controlHtml: (() => {
        const policyCtx = buildDraftShellPolicy(state.draft);
        const evalInfo = evaluateVerifyCommandForDraft(w.verifyCommand, policyCtx);
        return (
          '<input id="' +
          escapeHtml(verifyId) +
          '" class="input mono' +
          (evalInfo.state === "warn" ? " input-warning" : "") +
          '" data-field="verifyCommand" placeholder="校验命令（可选，如 npm test 或 node --check ...）" value="' +
          escapeHtml(w.verifyCommand) +
          '" />'
        );
      })(),
      afterControlHtml: (() => {
        const policyCtx = buildDraftShellPolicy(state.draft);
        const evalInfo = evaluateVerifyCommandForDraft(w.verifyCommand, policyCtx);
        return (
          '<div class="verify-shell-hint-slot" data-verify-shell-slot data-verify-shell-state="' +
          escapeHtml(evalInfo.key) +
          '">' +
          renderVerifyShellHintHtml(w.verifyCommand, policyCtx) +
          "</div>"
        );
      })(),
    }) +
    "</fieldset>"
  );
}

function buildLaunchFormHtml(scope) {
  const d = state.draft;
  const models = normalizeModels(state.gateway && state.gateway.models);
  const defaultPlaceholder =
    (state.gateway && state.gateway.defaultModel) ||
    (models[0] && models[0].id) ||
    "网关默认模型";
  const listId = "magpie-models-" + scope;
  const datalist =
    '<datalist id="' +
    listId +
    '">' +
    buildModelsDatalistOptions(models) +
    "</datalist>";

  const workerRows = d.workers
    .map((w, idx) => renderWorkerFieldset(scope, w, idx, d.workers.length, listId))
    .join("");

  const titleId = getLaunchFieldId(scope, "title");
  const modelId = getLaunchFieldId(scope, "model");
  const wsId = getLaunchFieldId(scope, "workspaceRoot");
  const budgetId = getLaunchFieldId(scope, "maxBudgetUsd");
  const allowWriteId = getLaunchFieldId(scope, "allowWrite");
  const isolatedId = getLaunchFieldId(scope, "isolatedWorktree");
  const allowedCmdsId = getLaunchFieldId(scope, "allowedCommands");
  const deniedCmdsId = getLaunchFieldId(scope, "deniedCommands");
  const keepDefaultDeniedId = getLaunchFieldId(scope, "keepDefaultDenied");
  const shellMode = normalizeShellMode(d.shellMode, d.allowShell, d.allowedCommands);
  const keepDefaultDenied = d.keepDefaultDenied !== false;
  const defaultGuardChipsHtml = DEFAULT_DENIED_COMMANDS.map(
    (cmd) => '<span class="shell-guard-chip">' + escapeHtml(cmd) + "</span>"
  ).join("");
  const shellModeOptions = [
    { value: "disabled", label: "禁用命令" },
    { value: "scoped", label: "仅限指定前缀" },
    { value: "full", label: "允许全部命令" },
  ];
  const shellModeButtonsHtml = shellModeOptions
    .map((opt) => {
      const active = shellMode === opt.value;
      return (
        '<button type="button" role="radio" aria-checked="' +
        (active ? "true" : "false") +
        '" class="shell-mode-btn' +
        (active ? " is-active" : "") +
        '" data-action="set-shell-mode" data-shell-mode="' +
        opt.value +
        '">' +
        opt.label +
        "</button>"
      );
    })
    .join("");

  const launching = state.busyAction === "launch";
  const isGatewayOffline = Boolean(state.gateway && state.gateway.online === false);
  const launchDisabled =
    launching || !state.connected || !state.canCallTools || isGatewayOffline;
  const launchTitle = !state.connected
    ? "宿主未连接，请先重新连接"
    : isGatewayOffline
    ? "Magpie 网关离线，请先恢复网关连接"
    : !state.canCallTools
    ? "当前宿主环境不支持调用服务端工具"
    : "启动新蜂群";
  return (
    '<div class="launch-form" data-launch-scope="' +
    escapeHtml(scope) +
    '">' +
    datalist +
    '<div class="form-error-summary" role="alert" aria-atomic="true"></div>' +
    '<div class="preset-row">' +
    '<span style="font-size:11px;color:var(--tx-2);font-weight:600;">快速模板：</span>' +
    '<button type="button" class="btn btn-sm" data-action="preset-dag">开发 &#8594; 验收 DAG</button>' +
    '<button type="button" class="btn btn-sm" data-action="preset-parallel">并行调研</button>' +
    '<button type="button" class="btn btn-sm" data-action="preset-single">单 Worker</button>' +
    "</div>" +
    '<div class="preset-undo-slot">' +
    renderPresetUndoBannerHtml() +
    "</div>" +
    '<div class="form-grid">' +
    renderFormField({
      id: titleId,
      label: "任务标题",
      controlHtml:
        '<input id="' +
        escapeHtml(titleId) +
        '" class="input" data-top-field="title" placeholder="例如：重构解析器并运行测试验证" value="' +
        escapeHtml(d.title) +
        '" />',
    }) +
    renderFormField({
      id: modelId,
      label: "默认模型",
      controlHtml:
        '<input id="' +
        escapeHtml(modelId) +
        '" class="input mono" data-top-field="model" list="' +
        escapeHtml(listId) +
        '" placeholder="' +
        escapeHtml(defaultPlaceholder) +
        '" value="' +
        escapeHtml(d.model) +
        '" />',
    }) +
    renderFormField({
      id: wsId,
      label: "工作区路径",
      controlHtml:
        '<input id="' +
        escapeHtml(wsId) +
        '" class="input mono" data-top-field="workspaceRoot" placeholder="可选：绝对路径（默认当前工作区）" value="' +
        escapeHtml(d.workspaceRoot) +
        '" />',
    }) +
    renderFormField({
      id: budgetId,
      label: "预算上限 (USD)",
      controlHtml:
        '<input id="' +
        escapeHtml(budgetId) +
        '" class="input mono" type="number" step="any" min="0" inputmode="decimal" data-top-field="maxBudgetUsd" placeholder="可选：例如 5.00（留空不限）" value="' +
        escapeHtml(d.maxBudgetUsd == null ? "" : d.maxBudgetUsd) +
        '" />',
    }) +
    "</div>" +
    '<div class="checks-row">' +
    '<div class="checks-group">' +
    '<label class="check-label" for="' +
    escapeHtml(allowWriteId) +
    '"><input id="' +
    escapeHtml(allowWriteId) +
    '" type="checkbox" data-top-check="allowWrite"' +
    (d.allowWrite ? " checked" : "") +
    " /> 允许写文件</label>" +
    '<label class="check-label" for="' +
    escapeHtml(isolatedId) +
    '"><input id="' +
    escapeHtml(isolatedId) +
    '" type="checkbox" data-top-check="isolatedWorktree"' +
    (d.isolatedWorktree ? " checked" : "") +
    " /> 独立 Git Worktree 隔离</label>" +
    "</div>" +
    '<div class="shell-mode-wrap">' +
    '<span class="shell-mode-label">命令执行权限</span>' +
    '<div class="shell-mode-group" role="radiogroup" aria-label="命令执行权限">' +
    shellModeButtonsHtml +
    "</div>" +
    "</div>" +
    "</div>" +
    '<div class="shell-policy-panel' +
    (shellMode === "disabled" ? " hidden" : "") +
    '" data-shell-policy-panel>' +
    '<div class="shell-policy-grid' +
    (shellMode !== "scoped" ? " single-col" : "") +
    '" data-shell-policy-grid>' +
    '<div class="shell-allowlist-section' +
    (shellMode !== "scoped" ? " hidden" : "") +
    '" data-shell-allowlist-section>' +
    renderFormField({
      id: allowedCmdsId,
      label: "允许命令前缀",
      controlHtml:
        '<input id="' +
        escapeHtml(allowedCmdsId) +
        '" class="input mono" data-top-field="allowedCommands" placeholder="逗号分隔，如 npm test, git status" value="' +
        escapeHtml(d.allowedCommands) +
        '" />',
      afterControlHtml: '<span class="shell-field-hint">仅允许匹配前缀的命令运行</span>',
    }) +
    "</div>" +
    '<div class="shell-denylist-section" data-shell-denylist-section>' +
    '<div class="shell-guard-head">' +
    '<span class="shell-guard-title">安全拦截规则</span>' +
    '<label class="check-label shell-guard-toggle" for="' +
    escapeHtml(keepDefaultDeniedId) +
    '"><input id="' +
    escapeHtml(keepDefaultDeniedId) +
    '" type="checkbox" data-top-check="keepDefaultDenied"' +
    (keepDefaultDenied ? " checked" : "") +
    " /> 保留默认安全拦截</label>" +
    "</div>" +
    '<div class="shell-guard-chips' +
    (keepDefaultDenied ? "" : " is-disabled") +
    '" data-default-guard-chips aria-label="默认安全拦截命令">' +
    defaultGuardChipsHtml +
    "</div>" +
    '<div class="shell-extra-deny-row">' +
    '<label class="shell-extra-deny-label" for="' +
    escapeHtml(deniedCmdsId) +
    '">额外禁止命令</label>' +
    '<input id="' +
    escapeHtml(deniedCmdsId) +
    '" class="input mono" data-top-field="deniedCommands" placeholder="可选，逗号分隔，如 docker, curl" value="' +
    escapeHtml(d.deniedCommands) +
    '" />' +
    "</div>" +
    "</div>" +
    "</div>" +
    "</div>" +
    '<div class="worker-draft-list">' +
    workerRows +
    "</div>" +
    '<div class="form-actions">' +
    '<button type="button" class="btn btn-sm" data-action="add-worker">+ 添加 Worker</button>' +
    '<button type="button" class="btn btn-primary" data-action="submit-launch"' +
    (launchDisabled ? " disabled" : "") +
    ' title="' +
    escapeHtml(launchTitle) +
    '">' +
    (launching ? "启动中..." : "启动蜂群") +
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
  const allowedCmdsEl = formRoot.querySelector('[data-top-field="allowedCommands"]');
  const deniedCmdsEl = formRoot.querySelector('[data-top-field="deniedCommands"]');
  const budgetEl = formRoot.querySelector('[data-top-field="maxBudgetUsd"]');
  const writeEl = formRoot.querySelector('[data-top-check="allowWrite"]');
  const wtEl = formRoot.querySelector('[data-top-check="isolatedWorktree"]');
  const keepDefEl = formRoot.querySelector('[data-top-check="keepDefaultDenied"]');
  const activeModeBtn = formRoot.querySelector('[data-action="set-shell-mode"].is-active');

  if (titleEl) state.draft.title = titleEl.value;
  if (modelEl) state.draft.model = modelEl.value;
  if (wsEl) state.draft.workspaceRoot = wsEl.value;
  if (allowedCmdsEl) state.draft.allowedCommands = allowedCmdsEl.value;
  if (deniedCmdsEl) state.draft.deniedCommands = deniedCmdsEl.value;
  if (budgetEl) state.draft.maxBudgetUsd = budgetEl.value;
  if (writeEl) state.draft.allowWrite = writeEl.checked;
  if (wtEl) state.draft.isolatedWorktree = wtEl.checked;
  if (keepDefEl) state.draft.keepDefaultDenied = keepDefEl.checked;
  if (activeModeBtn) {
    state.draft.shellMode = normalizeShellMode(
      activeModeBtn.getAttribute("data-shell-mode"),
      state.draft.allowShell,
      state.draft.allowedCommands
    );
    state.draft.allowShell = state.draft.shellMode === "full";
  }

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
        taskPlaceholder: row.getAttribute("data-task-placeholder") || "",
      });
    });
    state.draft.workers = nextWorkers;
  }
}

function patchWorkerRowElement(rowEl, scope, w, idx, totalWorkers, listId, forceSyncValues) {
  rowEl.setAttribute("data-draft-idx", String(idx));
  rowEl.setAttribute("data-task-placeholder", w.taskPlaceholder || "");
  const legend = rowEl.querySelector(".worker-draft-legend");
  if (legend) {
    legend.textContent = "Worker " + (idx + 1) + (w.name ? " (@" + w.name + ")" : "");
  }

  const fieldNames = ["name", "role", "model", "dependsOn", "task", "verifyCommand"];
  for (const fieldName of fieldNames) {
    const control = rowEl.querySelector('[data-field="' + fieldName + '"]');
    if (!control) continue;
    const newId = getLaunchFieldId(scope, fieldName, idx);
    const newErrId = getLaunchErrorId(newId);
    const fieldWrap = control.closest(".field");
    if (fieldWrap) {
      const label = fieldWrap.querySelector("label");
      if (label) label.setAttribute("for", newId);
      const errEl = fieldWrap.querySelector(".field-error");
      if (errEl) errEl.id = newErrId;
    }
    control.id = newId;
    if (control.getAttribute("aria-invalid") === "true") {
      control.setAttribute("aria-describedby", newErrId);
    }
    if (fieldName === "model") {
      control.setAttribute("list", listId);
    }
    if (fieldName === "task") {
      control.placeholder = getWorkerTaskPlaceholder(w);
    }
    if (forceSyncValues || document.activeElement !== control) {
      const nextVal = fieldName === "role" ? w.role || "author" : String(w[fieldName] || "");
      if (control.value !== nextVal) {
        control.value = nextVal;
      }
    }
  }

  syncVerifyShellHintInRow(rowEl, buildDraftShellPolicy(state.draft));

  const removeBtn = rowEl.querySelector('[data-action="remove-worker"]');
  if (removeBtn) {
    removeBtn.setAttribute("data-idx", String(idx));
    removeBtn.setAttribute("aria-label", "移除 Worker " + (idx + 1));
    removeBtn.disabled = totalWorkers <= 1;
  }
}

function patchLaunchForm(formRoot, scope, opts) {
  if (!formRoot) return;
  const o = opts || {};
  const d = state.draft;
  const listId = "magpie-models-" + scope;

  // 1. Submit button busy / disabled state in place
  const submitBtn = formRoot.querySelector('[data-action="submit-launch"]');
  if (submitBtn) {
    const launching = state.busyAction === "launch";
    const isGatewayOffline = Boolean(state.gateway && state.gateway.online === false);
    submitBtn.disabled =
      launching || !state.connected || !state.canCallTools || isGatewayOffline;
    submitBtn.title = !state.connected
      ? "宿主未连接，请先重新连接"
      : isGatewayOffline
      ? "Magpie 网关离线，请先恢复网关连接"
      : !state.canCallTools
      ? "当前宿主环境不支持调用服务端工具"
      : "启动新蜂群";
    submitBtn.textContent = launching ? "启动中..." : "启动蜂群";
  }

  // 2. Preset undo banner in place
  const undoSlot = formRoot.querySelector(".preset-undo-slot");
  if (undoSlot) {
    const nextUndoHtml = renderPresetUndoBannerHtml();
    if (undoSlot.innerHTML !== nextUndoHtml) {
      undoSlot.innerHTML = nextUndoHtml;
    }
  }

  if (o.busyOnly) return;

  // 3. Dynamic datalist / placeholders
  syncLaunchFormDynamicHints(formRoot, scope);

  // 4. Optional top-level field sync
  if (o.syncTopFields) {
    const topFields = [
      ["title", d.title],
      ["model", d.model],
      ["workspaceRoot", d.workspaceRoot],
      ["allowedCommands", d.allowedCommands],
      ["deniedCommands", d.deniedCommands],
      ["maxBudgetUsd", d.maxBudgetUsd],
    ];
    for (const [key, val] of topFields) {
      const el = formRoot.querySelector('[data-top-field="' + key + '"]');
      if (el && (o.forceSyncValues || document.activeElement !== el)) {
        const strVal = String(val || "");
        if (el.value !== strVal) el.value = strVal;
      }
    }
    const topChecks = [
      ["allowWrite", d.allowWrite],
      ["isolatedWorktree", d.isolatedWorktree],
      ["keepDefaultDenied", d.keepDefaultDenied !== false],
    ];
    for (const [key, val] of topChecks) {
      const el = formRoot.querySelector('[data-top-check="' + key + '"]');
      if (el) el.checked = Boolean(val);
    }
    syncShellPolicyControls(formRoot);
  }

  // 5. Reconcile worker rows in place
  const listEl = formRoot.querySelector(".worker-draft-list");
  if (!listEl) return;
  const existingRows = Array.from(listEl.querySelectorAll(":scope > .worker-draft-row"));
  if (!o.syncWorkers && existingRows.length === d.workers.length) {
    if (o.syncTopFields) {
      syncLaunchFormVerifyShellHints(formRoot, buildDraftShellPolicy(d));
    }
    return;
  }

  const total = d.workers.length;
  const sharedCount = Math.min(existingRows.length, total);
  for (let i = 0; i < sharedCount; i++) {
    patchWorkerRowElement(existingRows[i], scope, d.workers[i], i, total, listId, Boolean(o.forceSyncValues));
  }
  if (total > existingRows.length) {
    for (let i = existingRows.length; i < total; i++) {
      const temp = document.createElement("div");
      temp.innerHTML = renderWorkerFieldset(scope, d.workers[i], i, total, listId);
      if (temp.firstElementChild) {
        listEl.appendChild(temp.firstElementChild);
      }
    }
  } else if (existingRows.length > total) {
    for (let i = existingRows.length - 1; i >= total; i--) {
      existingRows[i].remove();
    }
  }
}

function appendWorkerRowInPlace(formRoot, scope, worker) {
  const listEl = formRoot && formRoot.querySelector(".worker-draft-list");
  if (!listEl) {
    renderLauncherPanels({ syncWorkers: true });
    return;
  }
  const listId = "magpie-models-" + scope;
  const total = state.draft.workers.length;
  const idx = total - 1;

  // Update remove button disabled state on existing rows without touching inputs
  listEl.querySelectorAll(":scope > .worker-draft-row").forEach((rowEl) => {
    const removeBtn = rowEl.querySelector('[data-action="remove-worker"]');
    if (removeBtn) removeBtn.disabled = total <= 1;
  });

  const temp = document.createElement("div");
  temp.innerHTML = renderWorkerFieldset(scope, worker, idx, total, listId);
  if (temp.firstElementChild) {
    listEl.appendChild(temp.firstElementChild);
  }
}

function removeWorkerRowInPlace(formRoot, scope, idx) {
  const listEl = formRoot && formRoot.querySelector(".worker-draft-list");
  if (!listEl) {
    renderLauncherPanels({ syncWorkers: true });
    return;
  }
  const rows = Array.from(listEl.querySelectorAll(":scope > .worker-draft-row"));
  const targetRow = rows[idx];
  const hadFocusInRemoved = targetRow && targetRow.contains(document.activeElement);
  if (targetRow) {
    targetRow.remove();
  }

  const remainingRows = Array.from(listEl.querySelectorAll(":scope > .worker-draft-row"));
  const total = state.draft.workers.length;
  const listId = "magpie-models-" + scope;
  for (let i = 0; i < remainingRows.length && i < total; i++) {
    patchWorkerRowElement(remainingRows[i], scope, state.draft.workers[i], i, total, listId, false);
  }

  if (hadFocusInRemoved) {
    const nextIdx = Math.min(idx, remainingRows.length - 1);
    const focusTarget =
      (remainingRows[nextIdx] && remainingRows[nextIdx].querySelector('[data-field="name"]')) ||
      formRoot.querySelector('[data-action="add-worker"]');
    if (focusTarget) focusTarget.focus();
  }
}

function buildDrawerShellHtml() {
  return (
    '<div class="drawer-backdrop" data-action="close-drawer" aria-hidden="true"></div>' +
    '<section class="drawer-sheet panel-card" aria-labelledby="launcher-drawer-title">' +
    '<div class="panel-card-head"><h2 id="launcher-drawer-title" class="panel-card-title">新建 Magpie 蜂群</h2>' +
    '<button type="button" class="btn btn-sm btn-ghost" data-action="close-drawer">关闭</button></div>' +
    '<div class="panel-card-body">' +
    buildLaunchFormHtml("drawer") +
    "</div></section>"
  );
}

const overlayState = {
  activeId: null,
  containerEl: null,
  dialogEl: null,
  triggerEl: null,
  inertElements: [],
};

const OVERLAY_FOCUSABLE_SELECTOR =
  'a[href], area[href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), iframe, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

function isElementVisibleFocusable(el) {
  if (!el || el.nodeType !== 1 || !el.isConnected || el.disabled) return false;
  if (typeof el.closest === "function" && el.closest('.hidden, [hidden], [inert], [aria-hidden="true"]')) {
    return false;
  }
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    const style = window.getComputedStyle(el);
    if (style && (style.display === "none" || style.visibility === "hidden")) return false;
  }
  return true;
}

function getOverlayFocusableElements(root) {
  if (!root || typeof root.querySelectorAll !== "function") return [];
  return Array.from(root.querySelectorAll(OVERLAY_FOCUSABLE_SELECTOR)).filter(isElementVisibleFocusable);
}

function setElementInert(el, value) {
  if (!el || el.nodeType !== 1) return;
  if (value) {
    el.setAttribute("inert", "");
    el.inert = true;
  } else {
    el.inert = false;
    el.removeAttribute("inert");
  }
}

function collectBackgroundSiblingsForOverlay(containerEl) {
  const targets = [];
  const seen = new Set();
  const addTarget = (el) => {
    if (!el || el.nodeType !== 1 || el === containerEl || seen.has(el)) return;
    if (typeof el.contains === "function" && el.contains(containerEl)) return;
    seen.add(el);
    targets.push(el);
  };

  const mainEl = document.getElementById("main-content");
  if (mainEl) {
    const appShell = mainEl.parentNode;
    if (appShell && appShell.children) {
      for (const sibling of Array.from(appShell.children)) {
        if (sibling !== mainEl) addTarget(sibling);
      }
    }
    if (mainEl.children) {
      for (const child of Array.from(mainEl.children)) {
        if (child !== containerEl && !(typeof child.contains === "function" && child.contains(containerEl))) {
          addTarget(child);
        }
      }
    }
  }
  return targets;
}

function clearBackgroundInert() {
  for (const el of overlayState.inertElements) {
    setElementInert(el, false);
  }
  overlayState.inertElements = [];
  const skipLink = document.querySelector(".skip-link");
  if (skipLink) setElementInert(skipLink, false);
  const topbar = document.querySelector("header.topbar");
  if (topbar) setElementInert(topbar, false);
  const mainEl = document.getElementById("main-content");
  if (mainEl) {
    setElementInert(mainEl, false);
    if (mainEl.children) {
      for (const child of Array.from(mainEl.children)) {
        setElementInert(child, false);
      }
    }
  }
}

function focusOverlayInitialControl(containerEl, dialogEl, initialFocusEl) {
  if (initialFocusEl && isElementVisibleFocusable(initialFocusEl)) {
    initialFocusEl.focus({ preventScroll: true });
    return true;
  }
  const root = dialogEl || containerEl;
  if (!root) return false;
  if (focusFirstControl(root)) return true;
  if (!root.hasAttribute("tabindex")) root.setAttribute("tabindex", "-1");
  root.focus({ preventScroll: true });
  return true;
}

function focusSafeFallback() {
  const candidates = [
    document.getElementById("btn-new-swarm"),
    document.getElementById("swarm-select"),
    document.getElementById("main-content"),
  ];
  for (const el of candidates) {
    if (el && el.isConnected && !el.disabled && !(typeof el.closest === "function" && el.closest(".hidden, [hidden], [inert]"))) {
      el.focus({ preventScroll: true });
      return true;
    }
  }
  return false;
}

function activateOverlay(id, containerEl, opts) {
  if (!containerEl || containerEl.classList.contains("hidden")) return;
  const o = opts || {};
  if (overlayState.activeId && overlayState.activeId !== id) {
    deactivateOverlay(overlayState.activeId, { restoreFocus: false });
  }
  const dialogEl = o.dialogEl || containerEl;
  dialogEl.setAttribute("aria-modal", "true");

  const recordedTrigger =
    o.triggerEl ||
    (document.activeElement &&
    document.activeElement !== document.body &&
    !containerEl.contains(document.activeElement)
      ? document.activeElement
      : null);

  clearBackgroundInert();
  const bgTargets = collectBackgroundSiblingsForOverlay(containerEl);
  for (const el of bgTargets) {
    setElementInert(el, true);
  }

  overlayState.activeId = id;
  overlayState.containerEl = containerEl;
  overlayState.dialogEl = dialogEl;
  overlayState.triggerEl = recordedTrigger;
  overlayState.inertElements = bgTargets;

  focusOverlayInitialControl(containerEl, dialogEl, o.initialFocusEl);
}

function deactivateOverlay(id, opts) {
  const o = opts || {};
  if (id && overlayState.activeId && overlayState.activeId !== id) {
    return;
  }
  const prevContainer = overlayState.containerEl;
  const prevTrigger = overlayState.triggerEl;
  const hadActive = Boolean(overlayState.activeId);
  const focusWasInside = Boolean(
    prevContainer && document.activeElement && prevContainer.contains(document.activeElement)
  );

  overlayState.activeId = null;
  overlayState.containerEl = null;
  overlayState.dialogEl = null;
  overlayState.triggerEl = null;
  clearBackgroundInert();

  if (!hadActive) return;

  if (o.restoreFocus) {
    if (isElementVisibleFocusable(prevTrigger)) {
      prevTrigger.focus({ preventScroll: true });
      return;
    }
    focusSafeFallback();
    return;
  }

  if (focusWasInside || (prevContainer && document.activeElement === document.body)) {
    focusSafeFallback();
  }
}

function handleOverlayKeydown(ev) {
  if (!overlayState.activeId) return;
  const containerEl = overlayState.containerEl;
  if (!containerEl || !containerEl.isConnected || containerEl.classList.contains("hidden")) {
    deactivateOverlay(overlayState.activeId, { restoreFocus: false });
    return;
  }

  if (ev.key === "Escape") {
    if (overlayState.activeId === "launcher-drawer") {
      ev.preventDefault();
      closeLauncherDrawer({ restoreFocus: true });
      return;
    }
    if (overlayState.activeId === "stop-confirm-panel") {
      ev.preventDefault();
      if (state.busyAction === "stop") return;
      closeStopConfirmPanel({ restoreFocus: true });
      return;
    }
    if (overlayState.activeId === "worktree-review-drawer") {
      ev.preventDefault();
      if (state.busyAction === "merge" || state.busyAction === "discard") return;
      if (state.reviewDrawer.confirmAction) {
        state.reviewDrawer.confirmAction = null;
        renderWorktreeReviewDrawer();
        return;
      }
      closeWorktreeReviewDrawer({ restoreFocus: true });
      return;
    }
    return;
  }

  if (ev.key === "Tab") {
    const focusables = getOverlayFocusableElements(containerEl);
    if (focusables.length === 0) {
      ev.preventDefault();
      const target = overlayState.dialogEl || containerEl;
      if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
      target.focus({ preventScroll: true });
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (!containerEl.contains(active)) {
      ev.preventDefault();
      (ev.shiftKey ? last : first).focus({ preventScroll: true });
      return;
    }
    if (ev.shiftKey) {
      if (active === first || active === containerEl || active === overlayState.dialogEl) {
        ev.preventDefault();
        last.focus({ preventScroll: true });
      }
    } else if (active === last) {
      ev.preventDefault();
      first.focus({ preventScroll: true });
    }
  }
}

function closeStopConfirmPanel(opts) {
  const restoreFocus = opts ? opts.restoreFocus !== false : true;
  state.stopConfirmOpen = false;
  state.discardConfirmOpen = false;
  state.stopConfirmError = null;
  renderHeader();
  renderStopConfirmPanel({ restoreFocus });
}

function clearReviewPreflightTimer() {
  if (state.reviewDrawer.preflight.timerId != null) {
    clearTimeout(state.reviewDrawer.preflight.timerId);
    state.reviewDrawer.preflight.timerId = null;
  }
}

function resetReviewSlotSignatures() {
  state.reviewDrawer.slotSignatures = {
    header: "",
    alerts: "",
    sidebar: "",
    diff: "",
    footer: "",
  };
  state.reviewDrawer.lastRenderedDiffFileKey = "";
}

function resetReviewDrawerState() {
  clearReviewPreflightTimer();
  state.reviewDrawer.open = false;
  state.reviewDrawer.loading = false;
  state.reviewDrawer.fileLoadingKey = null;
  state.reviewDrawer.fileErrorKey = null;
  state.reviewDrawer.fileError = null;
  state.reviewDrawer.error = null;
  state.reviewDrawer.previewNeedsRefresh = false;
  state.reviewDrawer.preview = null;
  state.reviewDrawer.selectedWorkers = new Set();
  state.reviewDrawer.activeWorker = null;
  state.reviewDrawer.activeFile = null;
  state.reviewDrawer.confirmAction = null;
  state.reviewDrawer.initialMode = "merge";
  state.reviewDrawer.preflight.requestId += 1;
  state.reviewDrawer.preflight.status = "loading";
  state.reviewDrawer.preflight.conflicts = [];
  state.reviewDrawer.preflight.workerConflicts = {};
  state.reviewDrawer.preflight.error = null;
  state.reviewDrawer.preflight.needsRefresh = false;
  state.reviewDrawer.preflight.checkedWorkers = [];
  resetReviewSlotSignatures();
}

function formatConflictReasonLabel(reason) {
  if (reason === "worker-overlap") return "多 Worker 修改重叠";
  if (reason === "dirty-main") return "主工作区有未提交改动";
  if (reason === "main-advanced" || reason === "main-diverged") return "主分支已产生新提交";
  if (reason === "unmerged-dependency") return "存在未合并的上游依赖";
  if (reason === "unresolved-base-commit") return "无法解析基准提交";
  if (reason === "symlink-blocked") return "符号链接被拦截";
  if (reason === "path-outside-repo") return "路径越界";
  return String(reason || "合并冲突");
}

function renderUnifiedDiffHtml(fileObj, workerName) {
  if (!fileObj) {
    return '<div class="empty-note">请从左侧选择要查看的文件。</div>';
  }
  const fileKey = workerName && fileObj.path ? workerName + "::" + fileObj.path : "";
  if (fileKey && state.reviewDrawer.fileErrorKey === fileKey && state.reviewDrawer.fileError) {
    return (
      '<div class="review-diff-notice is-error" role="alert">' +
      "<span>" +
      escapeHtml(state.reviewDrawer.fileError) +
      "</span>" +
      '<button type="button" class="btn btn-sm" data-action="review-retry-file" data-worker="' +
      escapeHtml(workerName) +
      '" data-file-path="' +
      escapeHtml(fileObj.path) +
      '">重试加载差异</button>' +
      "</div>"
    );
  }
  if (fileObj.binary) {
    return (
      '<div class="empty-note">' +
      escapeHtml(fileObj.patch || "二进制文件已变更（已省略原始二进制内容预览）。") +
      "</div>"
    );
  }
  if (fileObj.omitted && fileObj.patch == null) {
    return (
      '<div class="review-diff-notice">' +
      "<span>该文件差异因大小预算未随初始预览返回，可按需加载完整差异。</span>" +
      (workerName && fileObj.path
        ? '<button type="button" class="btn btn-sm" data-action="review-retry-file" data-worker="' +
          escapeHtml(workerName) +
          '" data-file-path="' +
          escapeHtml(fileObj.path) +
          '">加载完整差异</button>'
        : "") +
      "</div>"
    );
  }
  const rawPatch = typeof fileObj.patch === "string" ? fileObj.patch : "";
  if (!rawPatch.trim()) {
    return '<div class="empty-note">该文件无文本差异内容。</div>';
  }
  const lines = rawPatch.split("\n");
  const htmlLines = lines.map((line) => {
    let cls = "diff-line";
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) {
      cls += " diff-meta";
    } else if (line.startsWith("@@")) {
      cls += " diff-hunk";
    } else if (line.startsWith("+")) {
      cls += " diff-add";
    } else if (line.startsWith("-")) {
      cls += " diff-del";
    }
    return '<span class="' + cls + '">' + escapeHtml(line || " ") + "</span>";
  });
  return '<pre class="review-diff-code" tabindex="0">' + htmlLines.join("") + "</pre>";
}

function getReviewDrawerWorkers(sw) {
  const preview = state.reviewDrawer.preview;
  if (preview && Array.isArray(preview.workers)) {
    return preview.workers;
  }
  const workers = sw && Array.isArray(sw.workers) ? sw.workers : [];
  return workers
    .filter((w) => w && w.isolatedWorktree && w.worktreePath)
    .map((w) => ({
      name: w.name,
      status: w.status || "unknown",
      role: w.role || "author",
      worktreePath: w.worktreePath,
      diffStat: typeof w.diffStat === "string" ? w.diffStat : "",
      conflicts: [],
      files: Array.isArray(w.filesModified)
        ? w.filesModified.map((fp) => ({
            path: String(fp),
            status: "modified",
            binary: false,
            patch: null,
            omitted: true,
            truncated: false,
            conflicts: [],
          }))
        : [],
    }));
}

function validatePreviewWorkers(dp, expectedWorkers) {
  const dpWorkers = dp && Array.isArray(dp.workers) ? dp.workers : [];
  const returnedByName = new Map();
  for (const w of dpWorkers) {
    if (w && typeof w.name === "string" && w.name) {
      returnedByName.set(w.name, w);
    }
  }
  const missingWorkers = [];
  const mismatchedStates = [];
  for (const exp of expectedWorkers) {
    if (!exp || !exp.name) continue;
    const returned = returnedByName.get(exp.name);
    if (!returned) {
      missingWorkers.push(exp.name);
      continue;
    }
    const actualStatus = typeof returned.status === "string" ? returned.status.trim() : "";
    if (!actualStatus || (exp.status && actualStatus !== exp.status)) {
      mismatchedStates.push({
        name: exp.name,
        expected: exp.status || "unknown",
        actual: actualStatus || "unknown",
      });
    }
  }
  return {
    ok: missingWorkers.length === 0 && mismatchedStates.length === 0,
    missingWorkers,
    mismatchedStates,
    returnedByName,
  };
}

function formatIncompletePreviewMessage(prefix, validation) {
  const reasons = [];
  if (validation.missingWorkers.length > 0) {
    reasons.push("缺少工作树（" + validation.missingWorkers.map((n) => "@" + n).join("、") + "）");
  }
  if (validation.mismatchedStates.length > 0) {
    reasons.push(
      "状态已变更（" +
        validation.mismatchedStates
          .map((m) => "@" + m.name + ": " + m.expected + " -> " + m.actual)
          .join("、") +
        "）"
    );
  }
  return prefix + "：" + reasons.join("；") + "，工作树目录可能已移除或快照已过期，请刷新差异后重试。";
}

function buildWorkerConflictsMap(dp) {
  const map = {};
  const addFor = (name, conflict) => {
    if (!name || !conflict) return;
    if (!map[name]) map[name] = [];
    map[name].push(conflict);
  };
  const dpWorkers = dp && Array.isArray(dp.workers) ? dp.workers : [];
  let populatedFromWorkers = false;
  for (const w of dpWorkers) {
    if (w && w.name && Array.isArray(w.conflicts) && w.conflicts.length > 0) {
      map[w.name] = w.conflicts.slice();
      populatedFromWorkers = true;
    }
  }
  if (!populatedFromWorkers) {
    const conflicts = dp && Array.isArray(dp.conflicts) ? dp.conflicts : [];
    for (const c of conflicts) {
      if (c && Array.isArray(c.workers)) {
        for (const wName of c.workers) {
          addFor(wName, c);
        }
      }
    }
  }
  return map;
}

async function runSelectionPreflight(reqId, workerNames) {
  if (!state.activeSwarm || !state.reviewDrawer.open) return;
  if (state.reviewDrawer.preflight.requestId !== reqId) return;
  const requestEpoch = swarmEpoch;
  const targetSwarmId = state.activeSwarm.swarmId;
  const cleanWorkers = Array.isArray(workerNames) ? workerNames.filter(Boolean) : [];
  if (cleanWorkers.length === 0) {
    state.reviewDrawer.preflight.status = "no-selection";
    state.reviewDrawer.preflight.conflicts = [];
    state.reviewDrawer.preflight.workerConflicts = {};
    state.reviewDrawer.preflight.error = null;
    state.reviewDrawer.preflight.needsRefresh = false;
    state.reviewDrawer.preflight.checkedWorkers = [];
    renderWorktreeReviewDrawer();
    return;
  }

  const currentWorkers = getReviewDrawerWorkers(state.activeSwarm);
  const currentByName = new Map(currentWorkers.map((w) => [w.name, w]));
  const snapshotWorkers =
    state.activeSwarm && Array.isArray(state.activeSwarm.workers) ? state.activeSwarm.workers : [];
  const snapshotByName = new Map(snapshotWorkers.map((w) => [w.name, w]));
  const expectedWorkers = cleanWorkers.map((name) => {
    const w = currentByName.get(name) || snapshotByName.get(name);
    return { name, status: w && typeof w.status === "string" ? w.status : "" };
  });

  try {
    const res = await callServerToolSafe("magpie_ui_preview_worktree_diff", {
      swarmId: targetSwarmId,
      workers: cleanWorkers,
      preflightOnly: true,
    });
    if (
      requestEpoch !== swarmEpoch ||
      !state.reviewDrawer.open ||
      state.reviewDrawer.preflight.requestId !== reqId
    ) {
      return;
    }
    if (res && res.isError) {
      state.reviewDrawer.preflight.status = "error";
      state.reviewDrawer.preflight.error = extractTextFromResult(res) || "工作树预检失败";
      state.reviewDrawer.preflight.needsRefresh = false;
      state.reviewDrawer.preflight.conflicts = [];
      state.reviewDrawer.preflight.workerConflicts = {};
      renderWorktreeReviewDrawer();
      return;
    }
    const sc = res && res.structuredContent ? res.structuredContent : null;
    const dp = sc && sc.diffPreview ? sc.diffPreview : null;
    if (!dp) {
      state.reviewDrawer.preflight.status = "error";
      state.reviewDrawer.preflight.error = "工作树预检响应缺少 diffPreview 数据";
      state.reviewDrawer.preflight.needsRefresh = false;
      state.reviewDrawer.preflight.conflicts = [];
      state.reviewDrawer.preflight.workerConflicts = {};
      renderWorktreeReviewDrawer();
      return;
    }
    const validation = validatePreviewWorkers(dp, expectedWorkers);
    if (!validation.ok) {
      state.reviewDrawer.preflight.status = "error";
      state.reviewDrawer.preflight.error = formatIncompletePreviewMessage("工作树预检结果不完整", validation);
      state.reviewDrawer.preflight.needsRefresh = true;
      state.reviewDrawer.preflight.conflicts = [];
      state.reviewDrawer.preflight.workerConflicts = {};
      renderWorktreeReviewDrawer();
      return;
    }
    const conflicts = Array.isArray(dp.conflicts) ? dp.conflicts : [];
    const workerConflicts = buildWorkerConflictsMap(dp);
    const selectedDoneCount = cleanWorkers.filter((name) => {
      const rw = validation.returnedByName.get(name);
      return rw && rw.status === "done";
    }).length;

    state.reviewDrawer.preflight.conflicts = conflicts;
    state.reviewDrawer.preflight.workerConflicts = workerConflicts;
    state.reviewDrawer.preflight.error = null;
    state.reviewDrawer.preflight.needsRefresh = false;
    state.reviewDrawer.preflight.checkedWorkers = cleanWorkers.slice();
    if (conflicts.length > 0) {
      state.reviewDrawer.preflight.status = "conflicts";
    } else if (dp.ok === false) {
      state.reviewDrawer.preflight.status = "error";
      state.reviewDrawer.preflight.error = "工作树预检未通过，请刷新差异后重试。";
      state.reviewDrawer.preflight.needsRefresh = true;
    } else if (selectedDoneCount === 0) {
      state.reviewDrawer.preflight.status = "no-selection";
    } else {
      state.reviewDrawer.preflight.status = "passed";
    }
    renderWorktreeReviewDrawer();
  } catch (err) {
    if (
      requestEpoch !== swarmEpoch ||
      !state.reviewDrawer.open ||
      state.reviewDrawer.preflight.requestId !== reqId
    ) {
      return;
    }
    state.reviewDrawer.preflight.status = "error";
    state.reviewDrawer.preflight.error = "工作树预检失败：" + err.message;
    state.reviewDrawer.preflight.needsRefresh = false;
    state.reviewDrawer.preflight.conflicts = [];
    state.reviewDrawer.preflight.workerConflicts = {};
    renderWorktreeReviewDrawer();
  }
}

function scheduleSelectionPreflight(opts) {
  if (!state.activeSwarm || !state.reviewDrawer.open) return;
  const o = opts || {};
  clearReviewPreflightTimer();
  const workers = getReviewDrawerWorkers(state.activeSwarm);
  const selectedNames = workers
    .filter((w) => state.reviewDrawer.selectedWorkers.has(w.name))
    .map((w) => w.name);

  state.reviewDrawer.preflight.requestId += 1;
  const reqId = state.reviewDrawer.preflight.requestId;

  if (selectedNames.length === 0) {
    state.reviewDrawer.preflight.status = "no-selection";
    state.reviewDrawer.preflight.conflicts = [];
    state.reviewDrawer.preflight.workerConflicts = {};
    state.reviewDrawer.preflight.error = null;
    state.reviewDrawer.preflight.needsRefresh = false;
    state.reviewDrawer.preflight.checkedWorkers = [];
    renderWorktreeReviewDrawer();
    return;
  }

  state.reviewDrawer.preflight.status = "loading";
  state.reviewDrawer.preflight.error = null;
  state.reviewDrawer.preflight.needsRefresh = false;
  state.reviewDrawer.preflight.checkedWorkers = selectedNames.slice();
  renderWorktreeReviewDrawer();

  const delayMs = typeof o.delayMs === "number" ? o.delayMs : 120;
  if (o.immediate || delayMs <= 0) {
    void runSelectionPreflight(reqId, selectedNames);
    return;
  }
  state.reviewDrawer.preflight.timerId = setTimeout(() => {
    state.reviewDrawer.preflight.timerId = null;
    void runSelectionPreflight(reqId, selectedNames);
  }, delayMs);
}

function resolveEffectivePreflightState(selectedList, selectedDoneList) {
  if (state.reviewDrawer.error) return "error";
  if (state.reviewDrawer.loading) return "loading";
  if (!state.reviewDrawer.preview) return "error";
  if (selectedList.length === 0) return "no-selection";
  const pf = state.reviewDrawer.preflight;
  if (pf.status === "loading") return "loading";
  if (pf.status === "error") return "error";
  if (pf.status === "conflicts" || (Array.isArray(pf.conflicts) && pf.conflicts.length > 0)) {
    return "conflicts";
  }
  if (selectedDoneList.length === 0) return "no-selection";
  if (pf.status === "passed" && (!Array.isArray(pf.conflicts) || pf.conflicts.length === 0)) {
    return "passed";
  }
  return "loading";
}

async function loadWorktreeDiffPreview(opts) {
  if (!state.activeSwarm) return;
  const o = opts || {};
  const requestEpoch = swarmEpoch;
  const targetSwarmId = state.activeSwarm.swarmId;
  const isSingleFile = Boolean(o.file && o.worker);
  const singleFileKey = isSingleFile ? o.worker + "::" + o.file : null;
  if (isSingleFile) {
    state.reviewDrawer.fileLoadingKey = singleFileKey;
    if (state.reviewDrawer.fileErrorKey === singleFileKey) {
      state.reviewDrawer.fileErrorKey = null;
      state.reviewDrawer.fileError = null;
    }
  } else {
    state.reviewDrawer.loading = true;
    state.reviewDrawer.error = null;
    state.reviewDrawer.previewNeedsRefresh = false;
    state.reviewDrawer.fileErrorKey = null;
    state.reviewDrawer.fileError = null;
  }
  renderWorktreeReviewDrawer();

  const payload = { swarmId: targetSwarmId };
  if (isSingleFile) {
    payload.workers = [o.worker];
    payload.file = o.file;
  } else if (Array.isArray(o.workers) && o.workers.length > 0) {
    payload.workers = o.workers;
  }
  if (o.file && !isSingleFile) {
    payload.file = o.file;
  }

  const snapshotWorkersForPreview =
    state.activeSwarm && Array.isArray(state.activeSwarm.workers) ? state.activeSwarm.workers : [];
  const snapshotByNameForPreview = new Map(snapshotWorkersForPreview.map((w) => [w.name, w]));
  const expectedPreviewWorkers = !isSingleFile
    ? Array.isArray(o.workers) && o.workers.length > 0
      ? o.workers.filter(Boolean).map((name) => {
          const swW = snapshotByNameForPreview.get(name);
          return { name, status: swW && typeof swW.status === "string" ? swW.status : "" };
        })
      : getRemainingWorktreeWorkers(state.activeSwarm)
          .filter((w) => w && w.isolatedWorktree && w.worktreePath)
          .map((w) => ({ name: w.name, status: typeof w.status === "string" ? w.status : "" }))
    : [];

  let autoFetchTarget = null;
  let selectionPruned = false;

  try {
    const res = await callServerToolSafe("magpie_ui_preview_worktree_diff", payload);
    if (requestEpoch !== swarmEpoch || !state.reviewDrawer.open) return;
    if (res && res.isError) {
      const errMsg = extractTextFromResult(res) || "获取工作树差异预览失败";
      if (isSingleFile) {
        state.reviewDrawer.fileErrorKey = singleFileKey;
        state.reviewDrawer.fileError = "加载文件差异失败：" + errMsg;
      } else {
        state.reviewDrawer.error = errMsg;
        state.reviewDrawer.previewNeedsRefresh = false;
      }
      return;
    }
    const sc = res && res.structuredContent ? res.structuredContent : null;
    if (sc && sc.diffPreview) {
      let previewIncomplete = false;
      if (isSingleFile && state.reviewDrawer.preview && Array.isArray(state.reviewDrawer.preview.workers)) {
        const incomingW = (sc.diffPreview.workers || []).find((w) => w && w.name === o.worker);
        const incomingF =
          incomingW && Array.isArray(incomingW.files)
            ? incomingW.files.find((f) => f && f.path === o.file)
            : null;
        const existingW = state.reviewDrawer.preview.workers.find((w) => w && w.name === o.worker);
        if (existingW && incomingF && Array.isArray(existingW.files)) {
          const idx = existingW.files.findIndex((f) => f && f.path === o.file);
          if (idx >= 0) {
            existingW.files[idx] = incomingF;
          } else {
            existingW.files.push(incomingF);
          }
        } else {
          state.reviewDrawer.fileErrorKey = singleFileKey;
          state.reviewDrawer.fileError = "加载文件差异失败：未返回该文件的差异数据，请刷新差异后重试。";
        }
      } else {
        state.reviewDrawer.preview = sc.diffPreview;
        const previewValidation = validatePreviewWorkers(sc.diffPreview, expectedPreviewWorkers);
        if (!previewValidation.ok) {
          previewIncomplete = true;
          state.reviewDrawer.error = formatIncompletePreviewMessage("工作树差异预览不完整", previewValidation);
          state.reviewDrawer.previewNeedsRefresh = true;
        }
      }

      const workers = getReviewDrawerWorkers(state.activeSwarm);
      const workerNames = new Set(workers.map((w) => w.name));
      if (!previewIncomplete) {
        for (const sel of Array.from(state.reviewDrawer.selectedWorkers)) {
          if (!workerNames.has(sel)) {
            state.reviewDrawer.selectedWorkers.delete(sel);
            selectionPruned = true;
          }
        }
      }
      if (!state.reviewDrawer.activeWorker || !workerNames.has(state.reviewDrawer.activeWorker)) {
        const firstWithFiles = workers.find((w) => Array.isArray(w.files) && w.files.length > 0) || workers[0] || null;
        state.reviewDrawer.activeWorker = firstWithFiles ? firstWithFiles.name : null;
        state.reviewDrawer.activeFile =
          firstWithFiles && Array.isArray(firstWithFiles.files) && firstWithFiles.files[0]
            ? firstWithFiles.files[0].path
            : null;
      } else if (state.reviewDrawer.activeWorker) {
        const activeW = workers.find((w) => w.name === state.reviewDrawer.activeWorker);
        const hasActiveFile =
          activeW &&
          Array.isArray(activeW.files) &&
          activeW.files.some((f) => f && f.path === state.reviewDrawer.activeFile);
        if (!hasActiveFile) {
          state.reviewDrawer.activeFile =
            activeW && Array.isArray(activeW.files) && activeW.files[0] ? activeW.files[0].path : null;
        }
      }

      if (!isSingleFile && state.reviewDrawer.activeWorker && state.reviewDrawer.activeFile) {
        const resolvedW = workers.find((w) => w.name === state.reviewDrawer.activeWorker);
        const resolvedF =
          resolvedW && Array.isArray(resolvedW.files)
            ? resolvedW.files.find((f) => f && f.path === state.reviewDrawer.activeFile)
            : null;
        if (resolvedF && resolvedF.omitted && resolvedF.patch == null) {
          autoFetchTarget = { worker: resolvedW.name, file: resolvedF.path };
        }
      }
    } else if (!isSingleFile) {
      state.reviewDrawer.error = "获取工作树差异预览失败：响应缺少 diffPreview 数据";
    } else {
      state.reviewDrawer.fileErrorKey = singleFileKey;
      state.reviewDrawer.fileError = "加载文件差异失败：响应缺少 diffPreview 数据";
    }
  } catch (err) {
    if (requestEpoch === swarmEpoch) {
      if (isSingleFile) {
        state.reviewDrawer.fileErrorKey = singleFileKey;
        state.reviewDrawer.fileError = "加载文件差异失败：" + err.message;
      } else {
        state.reviewDrawer.error = "加载工作树差异失败：" + err.message;
      }
    }
  } finally {
    if (requestEpoch === swarmEpoch) {
      if (isSingleFile) {
        if (state.reviewDrawer.fileLoadingKey === singleFileKey) {
          state.reviewDrawer.fileLoadingKey = null;
        }
      } else {
        state.reviewDrawer.loading = false;
      }
      renderWorktreeReviewDrawer();
    }
  }

  if (requestEpoch === swarmEpoch && state.reviewDrawer.open) {
    if (!isSingleFile && !state.reviewDrawer.error && (o.refreshPreflight || selectionPruned)) {
      scheduleSelectionPreflight({ immediate: Boolean(o.refreshPreflight) });
    }
    if (autoFetchTarget && state.reviewDrawer.fileLoadingKey !== autoFetchTarget.worker + "::" + autoFetchTarget.file) {
      void loadWorktreeDiffPreview(autoFetchTarget);
    }
  }
}

function openWorktreeReviewDrawer(opts) {
  const sw = state.activeSwarm;
  if (!sw || !hasPreservedWorktrees(sw)) return;
  const o = opts || {};
  const mode = o.mode || "merge";
  const drawerBefore = document.getElementById("worktree-review-drawer");
  const resolvedTrigger =
    o.triggerEl ||
    (document.activeElement &&
    document.activeElement !== document.body &&
    !(drawerBefore && drawerBefore.contains(document.activeElement))
      ? document.activeElement
      : null);

  if (state.drawerOpen) closeLauncherDrawer({ restoreFocus: false });
  if (state.stopConfirmOpen || state.discardConfirmOpen) {
    state.stopConfirmOpen = false;
    state.discardConfirmOpen = false;
    state.stopConfirmError = null;
    renderStopConfirmPanel({ restoreFocus: false });
  }

  const remainingWorkers = getRemainingWorktreeWorkers(sw);
  const selected = new Set();
  if (mode === "discard") {
    for (const w of remainingWorkers) {
      if (w && w.name) selected.add(w.name);
    }
  } else {
    for (const w of remainingWorkers) {
      if (w && w.name && w.status === "done") selected.add(w.name);
    }
  }

  clearReviewPreflightTimer();
  state.reviewDrawer.open = true;
  state.reviewDrawer.initialMode = mode;
  state.reviewDrawer.preview = null;
  state.reviewDrawer.previewNeedsRefresh = false;
  state.reviewDrawer.selectedWorkers = selected;
  state.reviewDrawer.confirmAction = null;
  state.reviewDrawer.error = null;
  state.reviewDrawer.fileErrorKey = null;
  state.reviewDrawer.fileError = null;
  state.reviewDrawer.activeWorker = o.worker || (remainingWorkers[0] ? remainingWorkers[0].name : null);
  state.reviewDrawer.activeFile = o.file || null;
  state.reviewDrawer.preflight.status = selected.size > 0 ? "loading" : "no-selection";
  state.reviewDrawer.preflight.conflicts = [];
  state.reviewDrawer.preflight.workerConflicts = {};
  state.reviewDrawer.preflight.error = null;
  state.reviewDrawer.preflight.needsRefresh = false;
  state.reviewDrawer.preflight.checkedWorkers = Array.from(selected);

  renderHeader();
  renderWorktreeReviewDrawer({ triggerEl: resolvedTrigger });
  void loadWorktreeDiffPreview();
  scheduleSelectionPreflight({ delayMs: 120 });
}

function closeWorktreeReviewDrawer(opts) {
  const restoreFocus = opts ? opts.restoreFocus !== false : true;
  clearReviewPreflightTimer();
  state.reviewDrawer.preflight.requestId += 1;
  state.reviewDrawer.open = false;
  state.reviewDrawer.confirmAction = null;
  state.reviewDrawer.error = null;
  state.reviewDrawer.fileErrorKey = null;
  state.reviewDrawer.fileError = null;
  renderHeader();
  renderWorktreeReviewDrawer({ restoreFocus });
}

function captureSlotFocusDescriptor(slotEl) {
  if (!slotEl || !document.activeElement || !slotEl.contains(document.activeElement)) return null;
  const el = document.activeElement;
  return {
    action: el.getAttribute("data-action"),
    worker: el.getAttribute("data-worker"),
    filePath: el.getAttribute("data-file-path"),
    isDiffCode: el.classList && el.classList.contains("review-diff-code"),
  };
}

function restoreSlotFocusDescriptor(slotEl, desc) {
  if (!slotEl || !desc) return false;
  if (desc.action) {
    let selector = '[data-action="' + desc.action + '"]';
    if (desc.worker) selector += '[data-worker="' + desc.worker.replace(/"/g, '\\"') + '"]';
    if (desc.filePath) {
      selector += '[data-file-path="' + desc.filePath.replace(/"/g, '\\"') + '"]';
    }
    const target = slotEl.querySelector(selector);
    if (target && !target.disabled) {
      target.focus({ preventScroll: true });
      return true;
    }
  }
  if (desc.isDiffCode) {
    const codeEl = slotEl.querySelector(".review-diff-code");
    if (codeEl) {
      codeEl.focus({ preventScroll: true });
      return true;
    }
  }
  return false;
}

function ensureReviewDrawerShell(drawer) {
  if (drawer.querySelector('[data-review-slot="header-status"]')) {
    return false;
  }
  drawer.innerHTML =
    '<div class="drawer-backdrop" data-action="close-review-drawer"></div>' +
    '<div class="drawer-sheet review-drawer-sheet">' +
    '<div class="review-drawer-head">' +
    '<div class="review-drawer-title-group">' +
    '<h2 id="worktree-review-title" class="review-drawer-title">工作树差异审查与选择性操作</h2>' +
    '<span data-review-slot="header-status"></span>' +
    "</div>" +
    '<div class="review-foot-actions">' +
    '<button type="button" class="btn btn-sm" data-action="review-refresh">刷新差异</button>' +
    '<button type="button" class="btn btn-sm btn-ghost" data-action="close-review-drawer" aria-label="关闭差异审查抽屉">关闭</button>' +
    "</div>" +
    "</div>" +
    '<div data-review-slot="alerts" class="hidden"></div>' +
    '<div class="review-drawer-body">' +
    '<div class="review-sidebar" data-review-slot="sidebar"></div>' +
    '<div class="review-diff-pane" data-review-slot="diff"></div>' +
    "</div>" +
    '<div class="review-drawer-foot" data-review-slot="footer"></div>' +
    "</div>";
  resetReviewSlotSignatures();
  return true;
}

function renderWorktreeReviewDrawer(opts) {
  const drawer = document.getElementById("worktree-review-drawer");
  if (!drawer) return;
  const o = opts || {};
  const sw = state.activeSwarm;
  const showDrawer = Boolean(sw && state.reviewDrawer.open && hasPreservedWorktrees(sw));

  if (!showDrawer) {
    const focusWasInside = Boolean(document.activeElement && drawer.contains(document.activeElement));
    drawer.classList.add("hidden");
    drawer.innerHTML = "";
    resetReviewSlotSignatures();
    if (overlayState.activeId === "worktree-review-drawer") {
      deactivateOverlay("worktree-review-drawer", {
        restoreFocus: o.restoreFocus !== undefined ? Boolean(o.restoreFocus) : focusWasInside,
      });
    }
    return;
  }

  const wasActive = overlayState.activeId === "worktree-review-drawer";
  drawer.classList.remove("hidden");
  ensureReviewDrawerShell(drawer);

  const workers = getReviewDrawerWorkers(sw);
  const workerNameSet = new Set(workers.map((w) => w.name));
  const busy = state.busyAction === "merge" || state.busyAction === "discard";

  const selectedList = workers.filter((w) => state.reviewDrawer.selectedWorkers.has(w.name));
  const selectedDoneList = selectedList.filter((w) => w.status === "done");

  const activeW = workers.find((w) => w.name === state.reviewDrawer.activeWorker) || workers[0] || null;
  const activeF =
    activeW && Array.isArray(activeW.files)
      ? activeW.files.find((f) => f && f.path === state.reviewDrawer.activeFile) || activeW.files[0] || null
      : null;

  const preflightState = resolveEffectivePreflightState(selectedList, selectedDoneList);
  const preflightConflicts =
    preflightState === "conflicts" && Array.isArray(state.reviewDrawer.preflight.conflicts)
      ? state.reviewDrawer.preflight.conflicts
      : [];
  const workerConflictsMap =
    preflightState === "conflicts" && state.reviewDrawer.preflight.workerConflicts
      ? state.reviewDrawer.preflight.workerConflicts
      : {};

  // 1. Header status slot
  let preflightBadge = "";
  if (preflightState === "loading") {
    preflightBadge =
      '<span class="badge">' + (state.reviewDrawer.loading ? "正在加载差异..." : "正在预检...") + "</span>";
  } else if (preflightState === "error") {
    preflightBadge = '<span class="badge badge-fail">预检失败</span>';
  } else if (preflightState === "no-selection") {
    preflightBadge =
      '<span class="badge">' + (selectedList.length === 0 ? "未选择 Worker" : "未选择可合并项") + "</span>";
  } else if (preflightState === "conflicts") {
    preflightBadge =
      '<span class="badge badge-fail">' +
      preflightConflicts.length +
      " 项预检冲突（针对当前所选 " +
      selectedList.length +
      " 项）</span>";
  } else {
    preflightBadge = '<span class="badge badge-pass">预检通过</span>';
  }

  const refreshDisabled = Boolean(busy || state.reviewDrawer.loading);
  const headerSig = preflightState + "|" + preflightBadge + "|" + (refreshDisabled ? "1" : "0");
  if (headerSig !== state.reviewDrawer.slotSignatures.header) {
    const headerSlot = drawer.querySelector('[data-review-slot="header-status"]');
    if (headerSlot) headerSlot.innerHTML = preflightBadge;
    const refreshBtn = drawer.querySelector('[data-action="review-refresh"]');
    if (refreshBtn) refreshBtn.disabled = refreshDisabled;
    state.reviewDrawer.slotSignatures.header = headerSig;
  }

  // 2. Alerts slot (errors + selection-scoped conflicts)
  const previewErrMsg = state.reviewDrawer.error || "";
  const preflightErrMsg =
    !previewErrMsg && preflightState === "error"
      ? state.reviewDrawer.preflight.error || "加载工作树差异预览失败，请重试。"
      : "";
  const alertsParts = [];
  if (previewErrMsg) {
    alertsParts.push(
      '<div class="review-conflicts-box" role="alert">' +
        '<div class="review-error-row">' +
        "<span>" +
        escapeHtml(previewErrMsg) +
        "</span>" +
        '<button type="button" class="btn btn-sm" data-action="review-retry-preview"' +
        (busy || state.reviewDrawer.loading ? " disabled" : "") +
        ">" +
        (state.reviewDrawer.previewNeedsRefresh ? "刷新差异" : "重试") +
        "</button>" +
        "</div></div>"
    );
  } else if (preflightErrMsg) {
    const needsRefresh = Boolean(state.reviewDrawer.preflight.needsRefresh);
    alertsParts.push(
      '<div class="review-conflicts-box" role="alert">' +
        '<div class="review-error-row">' +
        "<span>" +
        escapeHtml(preflightErrMsg) +
        "</span>" +
        (needsRefresh
          ? '<button type="button" class="btn btn-sm" data-action="review-refresh"' +
            (busy || state.reviewDrawer.loading ? " disabled" : "") +
            ">刷新差异</button>"
          : '<button type="button" class="btn btn-sm" data-action="review-retry-preflight"' +
            (busy ? " disabled" : "") +
            ">重试预检</button>") +
        "</div></div>"
    );
  }
  if (preflightConflicts.length > 0) {
    alertsParts.push(
      '<div class="review-conflicts-box" role="alert">' +
        "<strong>预检冲突提示（合并前需处理或调整所选 Worker）：</strong>" +
        preflightConflicts
          .map((c) => {
            const ws =
              Array.isArray(c.workers) && c.workers.length
                ? "（" + c.workers.map((n) => "@" + n).join("、") + "）"
                : "";
            const missingList = Array.isArray(c.missingDependencies) ? c.missingDependencies : [];
            const missing =
              missingList.length > 0 ? " — 缺少未合并依赖：" + missingList.map((d) => "@" + d).join("、") : "";
            const actions = [];
            if (c.file && c.file !== "*" && Array.isArray(c.workers) && c.workers.length > 0) {
              const targetWorker = c.workers.find((n) => workerNameSet.has(n)) || c.workers[0];
              if (targetWorker && workerNameSet.has(targetWorker)) {
                actions.push(
                  '<button type="button" class="review-conflict-link" data-action="review-select-file" data-worker="' +
                    escapeHtml(targetWorker) +
                    '" data-file-path="' +
                    escapeHtml(c.file) +
                    '">定位文件</button>'
                );
              }
            }
            if (c.reason === "unmerged-dependency" && missingList.length > 0) {
              for (const dep of missingList) {
                if (workerNameSet.has(dep) && !state.reviewDrawer.selectedWorkers.has(dep)) {
                  actions.push(
                    '<button type="button" class="review-conflict-link" data-action="review-check-worker" data-worker="' +
                      escapeHtml(dep) +
                      '">勾选 @' +
                      escapeHtml(dep) +
                      "</button>"
                  );
                }
              }
            }
            return (
              '<div class="review-conflict-row">' +
              "<div><code>" +
              escapeHtml(c.file || "*") +
              "</code>：" +
              escapeHtml(formatConflictReasonLabel(c.reason)) +
              escapeHtml(ws + missing) +
              "</div>" +
              (actions.length > 0 ? '<div class="review-conflict-actions">' + actions.join("") + "</div>" : "") +
              "</div>"
            );
          })
          .join("") +
        "</div>"
    );
  }
  const alertsHtml = alertsParts.join("");
  const alertsSig = alertsHtml;
  if (alertsSig !== state.reviewDrawer.slotSignatures.alerts) {
    const alertsSlot = drawer.querySelector('[data-review-slot="alerts"]');
    if (alertsSlot) {
      const focusDesc = captureSlotFocusDescriptor(alertsSlot);
      alertsSlot.innerHTML = alertsHtml;
      alertsSlot.classList.toggle("hidden", !alertsHtml);
      if (focusDesc) restoreSlotFocusDescriptor(alertsSlot, focusDesc);
    }
    state.reviewDrawer.slotSignatures.alerts = alertsSig;
  }

  // 3. Sidebar slot
  const sidebarHtml =
    workers.length === 0
      ? '<div class="empty-note">当前没有保留的隔离工作树。</div>'
      : workers
          .map((w) => {
            const checked = state.reviewDrawer.selectedWorkers.has(w.name);
            const isActiveW = activeW && activeW.name === w.name;
            const wConflicts = Array.isArray(workerConflictsMap[w.name]) ? workerConflictsMap[w.name] : [];
            const files = Array.isArray(w.files) ? w.files : [];
            const filesHtml =
              files.length === 0
                ? '<div class="phase-meta">无文件改动</div>'
                : '<div class="review-file-list">' +
                  files
                    .map((f) => {
                      const isActiveF = Boolean(isActiveW && activeF && activeF.path === f.path);
                      const stShort = f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M";
                      const stCls =
                        f.status === "added"
                          ? "st-added"
                          : f.status === "deleted"
                          ? "st-deleted"
                          : "st-modified";
                      const fConf = wConflicts.some((c) => c && (c.file === f.path || c.file === "*"));
                      return (
                        '<button type="button" class="review-file-btn' +
                        (isActiveF ? " active" : "") +
                        '" data-action="review-select-file" data-worker="' +
                        escapeHtml(w.name) +
                        '" data-file-path="' +
                        escapeHtml(f.path) +
                        '" title="' +
                        escapeHtml(f.path) +
                        '">' +
                        '<span class="review-file-path">' +
                        escapeHtml(f.path) +
                        "</span>" +
                        (fConf ? '<span class="badge badge-fail">冲突</span>' : "") +
                        (f.binary ? '<span class="badge">BIN</span>' : "") +
                        '<span class="review-file-status ' +
                        stCls +
                        '">' +
                        stShort +
                        "</span>" +
                        "</button>"
                      );
                    })
                    .join("") +
                  "</div>";

            return (
              '<div class="review-worker-card' +
              (isActiveW ? " is-active" : "") +
              '">' +
              '<div class="review-worker-head">' +
              '<label class="review-worker-check">' +
              '<input type="checkbox" class="review-worker-checkbox" data-action="review-toggle-worker" data-worker="' +
              escapeHtml(w.name) +
              '"' +
              (checked ? " checked" : "") +
              (busy ? " disabled" : "") +
              " />" +
              "<span>@" +
              escapeHtml(w.name) +
              "</span>" +
              "</label>" +
              '<div style="display:inline-flex;align-items:center;gap:4px;">' +
              '<span class="status-pill st-' +
              escapeHtml(w.status || "done") +
              '">' +
              escapeHtml(formatStatusLabel(w.status || "done")) +
              "</span>" +
              (wConflicts.length > 0
                ? '<span class="badge badge-fail">' + wConflicts.length + " 冲突</span>"
                : "") +
              "</div>" +
              "</div>" +
              (w.diffStat ? '<pre class="review-diffstat">' + escapeHtml(w.diffStat) + "</pre>" : "") +
              filesHtml +
              "</div>"
            );
          })
          .join("");

  const sidebarSig = sidebarHtml;
  if (sidebarSig !== state.reviewDrawer.slotSignatures.sidebar) {
    const sidebarSlot = drawer.querySelector('[data-review-slot="sidebar"]');
    if (sidebarSlot) {
      const prevScrollTop = sidebarSlot.scrollTop || 0;
      const focusDesc = captureSlotFocusDescriptor(sidebarSlot);
      sidebarSlot.innerHTML = sidebarHtml;
      sidebarSlot.scrollTop = prevScrollTop;
      if (focusDesc) restoreSlotFocusDescriptor(sidebarSlot, focusDesc);
    }
    state.reviewDrawer.slotSignatures.sidebar = sidebarSig;
  }

  // 4. Diff pane slot
  const activeFileKey = activeW && activeF ? activeW.name + "::" + activeF.path : "";
  const activeFileLoading = Boolean(activeFileKey && state.reviewDrawer.fileLoadingKey === activeFileKey);
  const activeFileError =
    activeFileKey && state.reviewDrawer.fileErrorKey === activeFileKey ? state.reviewDrawer.fileError || "" : "";

  const diffSig = [
    activeFileKey,
    activeF ? activeF.status || "" : "",
    activeF && activeF.truncated ? "1" : "0",
    activeF && activeF.binary ? "1" : "0",
    activeF && activeF.omitted ? "1" : "0",
    activeF && typeof activeF.patch === "string"
      ? activeF.patch.length + ":" + activeF.patch.slice(0, 64) + ":" + activeF.patch.slice(-64)
      : "null",
    activeFileLoading ? "1" : "0",
    activeFileError,
    state.reviewDrawer.loading ? "1" : "0",
  ].join("|");

  if (diffSig !== state.reviewDrawer.slotSignatures.diff) {
    const diffSlot = drawer.querySelector('[data-review-slot="diff"]');
    if (diffSlot) {
      const sameFile = Boolean(activeFileKey && activeFileKey === state.reviewDrawer.lastRenderedDiffFileKey);
      const prevCodeEl = sameFile ? diffSlot.querySelector(".review-diff-code") : null;
      const prevCodeScrollTop = prevCodeEl ? prevCodeEl.scrollTop || 0 : 0;
      const prevCodeScrollLeft = prevCodeEl ? prevCodeEl.scrollLeft || 0 : 0;
      const focusDesc = captureSlotFocusDescriptor(diffSlot);

      const diffPaneHtml = activeF
        ? '<div class="review-diff-head">' +
          '<span class="review-diff-path">@' +
          escapeHtml(activeW.name) +
          " / " +
          escapeHtml(activeF.path) +
          "</span>" +
          '<div style="display:inline-flex;align-items:center;gap:6px;">' +
          '<span class="badge">' +
          escapeHtml(activeF.status || "modified") +
          "</span>" +
          (activeF.truncated ? '<span class="badge badge-warn">已截断</span>' : "") +
          "</div>" +
          "</div>" +
          (activeFileLoading
            ? '<div class="empty-note">正在加载该文件差异...</div>'
            : renderUnifiedDiffHtml(activeF, activeW ? activeW.name : ""))
        : '<div class="empty-note">' +
          (state.reviewDrawer.loading ? "正在加载工作树统一差异..." : "请从左侧选择一个文件查看统一差异。") +
          "</div>";

      diffSlot.innerHTML = diffPaneHtml;
      if (sameFile) {
        const nextCodeEl = diffSlot.querySelector(".review-diff-code");
        if (nextCodeEl) {
          nextCodeEl.scrollTop = prevCodeScrollTop;
          if ("scrollLeft" in nextCodeEl) nextCodeEl.scrollLeft = prevCodeScrollLeft;
        }
      }
      if (focusDesc) restoreSlotFocusDescriptor(diffSlot, focusDesc);
    }
    state.reviewDrawer.slotSignatures.diff = diffSig;
    state.reviewDrawer.lastRenderedDiffFileKey = activeFileKey;
  }

  // 5. Footer slot
  let confirmBarHtml = "";
  if (state.reviewDrawer.confirmAction === "merge") {
    const names = selectedDoneList.map((w) => "@" + w.name).join("、");
    confirmBarHtml =
      '<div class="review-confirm-bar" role="alert">' +
      "<span>确认将所选已完成工作树（" +
      escapeHtml(names) +
      "）原子合并到主仓库？未勾选的工作树将保持原样保留在磁盘上。</span>" +
      '<div class="review-foot-actions">' +
      '<button type="button" class="btn btn-sm btn-success" data-action="review-confirm-merge"' +
      (busy ? " disabled" : "") +
      ">" +
      (state.busyAction === "merge" ? "正在合并..." : "确认合并所选") +
      "</button>" +
      '<button type="button" class="btn btn-sm btn-ghost" data-action="review-cancel-confirm"' +
      (busy ? " disabled" : "") +
      ">取消</button>" +
      "</div></div>";
  } else if (state.reviewDrawer.confirmAction === "discard") {
    const names = selectedList.map((w) => "@" + w.name).join("、");
    confirmBarHtml =
      '<div class="review-confirm-bar is-danger" role="alert">' +
      "<span>确认永久丢弃所选工作树（" +
      escapeHtml(names) +
      "）？此操作仅删除勾选的工作树，不会影响未勾选的工作树。</span>" +
      '<div class="review-foot-actions">' +
      '<button type="button" class="btn btn-sm btn-danger" data-action="review-confirm-discard"' +
      (busy ? " disabled" : "") +
      ">" +
      (state.busyAction === "discard" ? "正在丢弃..." : "确认丢弃所选") +
      "</button>" +
      '<button type="button" class="btn btn-sm btn-ghost" data-action="review-cancel-confirm"' +
      (busy ? " disabled" : "") +
      ">取消</button>" +
      "</div></div>";
  }

  const footerHtml =
    confirmBarHtml +
    '<div class="review-foot-row">' +
    '<span class="review-selection-note">已选 ' +
    selectedList.length +
    " / " +
    workers.length +
    " 个工作树（" +
    selectedDoneList.length +
    " 个已完成可合并）</span>" +
    '<div class="review-foot-actions">' +
    '<button type="button" class="btn btn-sm btn-success" data-action="review-request-merge"' +
    (busy || selectedDoneList.length === 0 || preflightState === "error" ? " disabled" : "") +
    ">合并所选 (" +
    selectedDoneList.length +
    ")</button>" +
    '<button type="button" class="btn btn-sm btn-danger" data-action="review-request-discard"' +
    (busy || selectedList.length === 0 ? " disabled" : "") +
    ">丢弃所选 (" +
    selectedList.length +
    ")</button>" +
    "</div>" +
    "</div>";

  const footerSig = footerHtml;
  if (footerSig !== state.reviewDrawer.slotSignatures.footer) {
    const footerSlot = drawer.querySelector('[data-review-slot="footer"]');
    if (footerSlot) {
      const focusDesc = captureSlotFocusDescriptor(footerSlot);
      footerSlot.innerHTML = footerHtml;
      if (focusDesc) restoreSlotFocusDescriptor(footerSlot, focusDesc);
    }
    state.reviewDrawer.slotSignatures.footer = footerSig;
  }

  if (wasActive) {
    overlayState.dialogEl = drawer;
    if (!drawer.contains(document.activeElement)) {
      focusOverlayInitialControl(drawer, drawer, null);
    }
  } else {
    activateOverlay("worktree-review-drawer", drawer, {
      dialogEl: drawer,
      triggerEl: o.triggerEl,
    });
  }
}

function renderLauncherPanels(opts) {
  const o = opts || {};
  const drawer = document.getElementById("launcher-drawer");
  if (drawer) {
    const showDrawer = Boolean(state.drawerOpen && state.activeSwarm);
    drawer.classList.toggle("hidden", !showDrawer);
    if (showDrawer) {
      const existingForm = drawer.querySelector(".launch-form");
      if (!existingForm) {
        drawer.innerHTML = buildDrawerShellHtml();
      } else {
        patchLaunchForm(existingForm, "drawer", o);
      }
    } else if (overlayState.activeId === "launcher-drawer") {
      deactivateOverlay("launcher-drawer", { restoreFocus: Boolean(o.restoreFocus) });
    }
  }

  const idleLaunch = document.getElementById("idle-launch-body");
  if (idleLaunch && !state.activeSwarm) {
    const existingForm = idleLaunch.querySelector(".launch-form");
    if (!existingForm) {
      idleLaunch.innerHTML = buildLaunchFormHtml("idle");
    } else {
      patchLaunchForm(existingForm, "idle", o);
    }
  }
}

function focusFirstControl(root) {
  if (!root) return false;
  const target =
    root.querySelector(
      '.launch-form input:not([disabled]):not([type="hidden"]), .launch-form textarea:not([disabled]), .launch-form select:not([disabled])'
    ) ||
    root.querySelector(
      'input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
  if (target) {
    target.focus({ preventScroll: true });
    return true;
  }
  return false;
}

function openLauncherDrawer(triggerEl) {
  const drawerBefore = document.getElementById("launcher-drawer");
  const resolvedTrigger =
    triggerEl ||
    (document.activeElement &&
    document.activeElement !== document.body &&
    !(drawerBefore && drawerBefore.contains(document.activeElement))
      ? document.activeElement
      : null);
  if (state.stopConfirmOpen || state.discardConfirmOpen) {
    state.stopConfirmOpen = false;
    state.discardConfirmOpen = false;
    state.stopConfirmError = null;
    renderStopConfirmPanel({ restoreFocus: false });
  }
  if (state.reviewDrawer.open) {
    closeWorktreeReviewDrawer({ restoreFocus: false });
  }
  state.drawerOpen = true;
  renderHeader();
  renderLauncherPanels({ syncTopFields: true, syncWorkers: true, forceSyncValues: true });
  const drawer = document.getElementById("launcher-drawer");
  if (drawer && !drawer.classList.contains("hidden")) {
    clearLaunchValidation(drawer.querySelector(".launch-form"));
    activateOverlay("launcher-drawer", drawer, {
      dialogEl: drawer,
      triggerEl: resolvedTrigger || document.getElementById("btn-new-swarm"),
    });
  }
}

function closeLauncherDrawer(opts) {
  const restoreFocus = Boolean(opts && opts.restoreFocus);
  state.drawerOpen = false;
  renderHeader();
  renderLauncherPanels({ restoreFocus });
  if (overlayState.activeId === "launcher-drawer") {
    deactivateOverlay("launcher-drawer", { restoreFocus });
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
    const retryingGw =
      state.busyAction === "retry-gateway" || state.busyAction === "reconnect";
    if (!gw) {
      if (state.connectError) {
        gwBody.innerHTML =
          '<div class="gateway-meta">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
          '<span class="status-pill st-failed"><span class="status-dot"></span>宿主未连接</span>' +
          "</div>" +
          '<div class="gateway-error-box">' +
          "无法完成 MCP App 宿主握手：" +
          escapeHtml(state.connectError) +
          "</div>" +
          '<div class="gateway-actions">' +
          '<button type="button" class="btn btn-sm btn-primary" data-action="reconnect-host"' +
          (retryingGw ? " disabled" : "") +
          ">" +
          (retryingGw ? "正在重连..." : "重新连接") +
          "</button>" +
          "</div>" +
          "</div>";
      } else if (!state.loading && state.connected) {
        gwBody.innerHTML =
          '<div class="gateway-meta">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
          '<span class="status-pill st-failed"><span class="status-dot"></span>状态未知</span>' +
          "</div>" +
          '<div class="gateway-error-box">尚未获取到 Magpie 网关状态，请尝试重新检查。</div>' +
          '<div class="gateway-actions">' +
          '<button type="button" class="btn btn-sm" data-action="retry-gateway"' +
          (retryingGw ? " disabled" : "") +
          ">" +
          (retryingGw ? "检查中..." : "重试状态检查") +
          "</button>" +
          "</div>" +
          "</div>";
      } else {
        gwBody.innerHTML =
          '<div class="empty-note">正在获取 Magpie 网关状态...</div>';
      }
    } else {
      const models = normalizeModels(gw.models);
      const shown = models.slice(0, 12);
      const count = gw.modelCount != null ? gw.modelCount : models.length;
      const offlineErrorHtml = !gw.online
        ? '<div class="gateway-error-box">' +
          (gw.error
            ? "网关错误：" + escapeHtml(gw.error)
            : "无法连接到本地 Magpie 网关，请确认网关服务已启动。") +
          "</div>" +
          '<div class="gateway-actions">' +
          '<button type="button" class="btn btn-sm" data-action="retry-gateway"' +
          (retryingGw ? " disabled" : "") +
          ">" +
          (retryingGw ? "检查中..." : "重试状态检查") +
          "</button>" +
          "</div>"
        : "";
      gwBody.innerHTML =
        '<div class="gateway-meta">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
        '<span class="status-pill ' +
        (gw.online ? "st-completed" : "st-failed") +
        '"><span class="status-dot"></span>' +
        (gw.online ? "在线" : "离线") +
        "</span>" +
        '<span class="badge">' +
        escapeHtml(count) +
        " 个可用模型</span>" +
        "</div>" +
        '<div class="gateway-url">' +
        escapeHtml(gw.baseUrl || "本地 Magpie 网关") +
        (gw.defaultModel
          ? ' &middot; 默认模型：<strong>' + escapeHtml(gw.defaultModel) + "</strong>"
          : "") +
        "</div>" +
        offlineErrorHtml +
        (shown.length > 0
          ? '<div class="model-chips">' +
            shown
              .map((m) => {
                const tip =
                  m.displayName +
                  (m.provider ? " [" + m.provider + "]" : "") +
                  (m.reasoning ? " · 支持推理" : "") +
                  (m.toolCall ? " · 支持工具调用" : "");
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
              ? '<span class="badge">还有 ' + (models.length - shown.length) + " 个</span>"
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
        '<div class="empty-note">暂无蜂群记录，可在右侧「快速启动蜂群」创建新任务。</div>';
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
              " 个 Worker &middot; " +
              escapeHtml(s.boardCount || 0) +
              " 条消息" +
              (s.updatedAt ? " &middot; " + escapeHtml(formatClockTime(s.updatedAt)) : "") +
              "</div>" +
              "</div>" +
              '<span class="status-pill st-' +
              escapeHtml(st) +
              '"><span class="status-dot' +
              (st === "running" ? " pulse" : "") +
              '"></span>' +
              escapeHtml(formatStatusLabel(st)) +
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
      "网关默认模型";
    modelInput.placeholder = ph;
  }
  const wsInput = root.querySelector('[data-top-field="workspaceRoot"]');
  if (wsInput && !wsInput.value && document.activeElement !== wsInput && state.draft.workspaceRoot) {
    wsInput.value = state.draft.workspaceRoot;
  }
  const submitBtn = root.querySelector('[data-action="submit-launch"]');
  if (submitBtn) {
    const launching = state.busyAction === "launch";
    const isGatewayOffline = Boolean(state.gateway && state.gateway.online === false);
    submitBtn.disabled =
      launching || !state.connected || !state.canCallTools || isGatewayOffline;
    submitBtn.title = !state.connected
      ? "宿主未连接，请先重新连接"
      : isGatewayOffline
      ? "Magpie 网关离线，请先恢复网关连接"
      : !state.canCallTools
      ? "当前宿主环境不支持调用服务端工具"
      : "启动新蜂群";
  }
}

function renderAll() {
  renderHeader();
  renderAlertsAndTelemetry();
  renderStopConfirmPanel();
  renderWorktreeReviewDrawer();
  renderIdleView();
  if (state.activeSwarm) {
    renderDagLanes();
    renderBoardFilters();
    renderBoardFeed();
    renderComposer();
  }
  if (state.drawerOpen && state.activeSwarm) {
    const drawer = document.getElementById("launcher-drawer");
    if (drawer) {
      if (!drawer.querySelector(".launch-form")) {
        renderLauncherPanels();
      } else {
        syncLaunchFormDynamicHints(drawer, "drawer");
      }
    }
  } else {
    const drawer = document.getElementById("launcher-drawer");
    if (drawer && !drawer.classList.contains("hidden")) {
      drawer.classList.add("hidden");
    }
    if (overlayState.activeId === "launcher-drawer") {
      deactivateOverlay("launcher-drawer", { restoreFocus: false });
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

  const retryBtn = document.getElementById("btn-retry-swarm");
  if (retryBtn) {
    retryBtn.addEventListener("click", () => {
      handleRetrySwarm();
    });
  }

  const stopBtn = document.getElementById("btn-stop");
  if (stopBtn) {
    stopBtn.addEventListener("click", () => {
      if (!state.activeSwarm || state.activeSwarm.status !== "running") return;
      if (state.stopConfirmOpen) {
        closeStopConfirmPanel({ restoreFocus: true });
        return;
      }
      if (state.drawerOpen) closeLauncherDrawer({ restoreFocus: false });
      state.discardConfirmOpen = false;
      state.stopConfirmError = null;
      state.stopConfirmOpen = true;
      renderHeader();
      renderStopConfirmPanel({ triggerEl: stopBtn });
    });
  }

  const mergeBtn = document.getElementById("btn-merge");
  if (mergeBtn) {
    mergeBtn.addEventListener("click", () => {
      if (!state.activeSwarm || !hasPreservedWorktrees(state.activeSwarm)) return;
      if (state.reviewDrawer.open) {
        closeWorktreeReviewDrawer({ restoreFocus: true });
        return;
      }
      openWorktreeReviewDrawer({ mode: "merge", triggerEl: mergeBtn });
    });
  }

  const discardBtn = document.getElementById("btn-discard-worktrees");
  if (discardBtn) {
    discardBtn.addEventListener("click", () => {
      if (
        !state.activeSwarm ||
        !isTerminalSwarmStatus(state.activeSwarm.status) ||
        !hasPreservedWorktrees(state.activeSwarm)
      ) {
        return;
      }
      if (state.reviewDrawer.open) {
        closeWorktreeReviewDrawer({ restoreFocus: true });
        return;
      }
      openWorktreeReviewDrawer({ mode: "discard", triggerEl: discardBtn });
    });
  }

  const newBtn = document.getElementById("btn-new-swarm");
  if (newBtn) {
    newBtn.addEventListener("click", () => {
      if (!state.activeSwarm) {
        const el = document.getElementById("idle-launch-card");
        if (el) {
          const reducedMotion =
            typeof window.matchMedia === "function" &&
            window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          el.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth" });
          if (!focusFirstControl(el)) {
            if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
            el.focus({ preventScroll: true });
          }
        }
        return;
      }
      if (state.drawerOpen) {
        closeLauncherDrawer({ restoreFocus: true });
      } else {
        openLauncherDrawer(newBtn);
      }
    });
  }

  document.addEventListener("keydown", handleOverlayKeydown);

  const filterWorker = document.getElementById("filter-worker");
  if (filterWorker) {
    filterWorker.addEventListener("change", () => {
      state.filterWorker = filterWorker.value;
      syncWorkerFilterButtons();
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

  const handleLaunchFieldEdit = (ev) => {
    const target = ev.target;
    const formRoot = target && target.closest ? target.closest(".launch-form") : null;
    if (!formRoot) return;
    if (target.getAttribute("aria-invalid") === "true") {
      clearLaunchFieldError(target);
    }
    if (target.getAttribute("data-top-field") === "allowedCommands") {
      state.draft.allowedCommands = target.value;
      syncLaunchFormVerifyShellHints(formRoot, getFormShellPolicy(formRoot));
    } else if (target.getAttribute("data-top-field") === "deniedCommands") {
      state.draft.deniedCommands = target.value;
      syncLaunchFormVerifyShellHints(formRoot, getFormShellPolicy(formRoot));
    } else if (target.getAttribute("data-top-check") === "keepDefaultDenied") {
      state.draft.keepDefaultDenied = Boolean(target.checked);
      syncShellPolicyControls(formRoot);
      syncLaunchFormVerifyShellHints(formRoot, getFormShellPolicy(formRoot));
    } else if (target.getAttribute("data-field") === "verifyCommand") {
      const rowEl = target.closest(".worker-draft-row");
      syncVerifyShellHintInRow(rowEl, getFormShellPolicy(formRoot), target.value);
    }
  };
  document.addEventListener("input", handleLaunchFieldEdit);
  document.addEventListener("change", handleLaunchFieldEdit);

  document.addEventListener("click", (ev) => {
    const focusLink = ev.target.closest("a[data-focus-target]");
    if (focusLink) {
      const targetId = focusLink.getAttribute("data-focus-target");
      const targetEl = targetId ? document.getElementById(targetId) : null;
      if (targetEl) {
        ev.preventDefault();
        targetEl.focus();
      }
      return;
    }

    const btn = ev.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");

    if (action === "dismiss-error") {
      state.errorBanner = null;
      renderAlertsAndTelemetry();
      return;
    }

    if (action === "confirm-stop-keep") {
      handleStopSwarm({ cleanupWorktrees: false });
      return;
    }

    if (
      action === "confirm-stop-delete" ||
      action === "confirm-discard-worktrees" ||
      action === "retry-cleanup-worktrees"
    ) {
      handleStopSwarm({ cleanupWorktrees: true });
      return;
    }

    if (action === "open-discard-confirm") {
      if (
        !state.activeSwarm ||
        !isTerminalSwarmStatus(state.activeSwarm.status) ||
        !hasPreservedWorktrees(state.activeSwarm)
      ) {
        return;
      }
      if (state.drawerOpen) closeLauncherDrawer({ restoreFocus: false });
      state.stopConfirmOpen = false;
      state.stopConfirmError = null;
      state.discardConfirmOpen = true;
      renderHeader();
      renderStopConfirmPanel({ triggerEl: btn });
      return;
    }

    if (action === "cancel-stop-confirm") {
      closeStopConfirmPanel({ restoreFocus: true });
      return;
    }

    if (action === "clone-swarm") {
      handleCloneSwarm(btn);
      return;
    }

    if (action === "retry-gateway") {
      handleRetryGatewayStatus();
      return;
    }

    if (action === "reconnect-host") {
      connectToHost({ isRetry: true });
      return;
    }

    if (action === "retry-poll") {
      pollActiveSwarm({ manual: true });
      return;
    }

    if (action === "retry-worker") {
      const name = btn.getAttribute("data-worker");
      if (name) handleRetrySwarm([name]);
      return;
    }

    if (action === "retry-merge") {
      openWorktreeReviewDrawer({ mode: "merge", triggerEl: btn });
      return;
    }

    if (action === "review-worktree-file") {
      const workerName = btn.getAttribute("data-worker-name") || "";
      const fp = btn.getAttribute("data-file-path") || "";
      openWorktreeReviewDrawer({ mode: "file", worker: workerName, file: fp, triggerEl: btn });
      return;
    }

    if (action === "close-review-drawer") {
      closeWorktreeReviewDrawer({ restoreFocus: true });
      return;
    }

    if (action === "review-refresh" || action === "review-retry-preview") {
      void loadWorktreeDiffPreview({ refreshPreflight: true });
      return;
    }

    if (action === "review-retry-preflight") {
      scheduleSelectionPreflight({ immediate: true });
      return;
    }

    if (action === "review-retry-file") {
      const workerName = btn.getAttribute("data-worker") || "";
      const fp = btn.getAttribute("data-file-path") || "";
      if (!workerName || !fp) return;
      state.reviewDrawer.fileErrorKey = null;
      state.reviewDrawer.fileError = null;
      void loadWorktreeDiffPreview({ worker: workerName, file: fp });
      return;
    }

    if (action === "review-toggle-worker") {
      const workerName = btn.getAttribute("data-worker") || "";
      if (!workerName) return;
      if (btn.checked) state.reviewDrawer.selectedWorkers.add(workerName);
      else state.reviewDrawer.selectedWorkers.delete(workerName);
      state.reviewDrawer.confirmAction = null;
      scheduleSelectionPreflight({ delayMs: 120 });
      return;
    }

    if (action === "review-check-worker") {
      const workerName = btn.getAttribute("data-worker") || "";
      if (!workerName) return;
      state.reviewDrawer.selectedWorkers.add(workerName);
      state.reviewDrawer.confirmAction = null;
      scheduleSelectionPreflight({ delayMs: 120 });
      return;
    }

    if (action === "review-select-file") {
      const workerName = btn.getAttribute("data-worker") || "";
      const fp = btn.getAttribute("data-file-path") || "";
      if (!workerName || !fp) return;
      state.reviewDrawer.activeWorker = workerName;
      state.reviewDrawer.activeFile = fp;
      state.reviewDrawer.fileErrorKey = null;
      state.reviewDrawer.fileError = null;
      renderWorktreeReviewDrawer();
      const workers = getReviewDrawerWorkers(state.activeSwarm);
      const wObj = workers.find((w) => w.name === workerName);
      const fObj = wObj && Array.isArray(wObj.files) ? wObj.files.find((f) => f && f.path === fp) : null;
      if (fObj && fObj.omitted && fObj.patch == null) {
        void loadWorktreeDiffPreview({ worker: workerName, file: fp });
      }
      return;
    }

    if (action === "review-request-merge") {
      state.reviewDrawer.confirmAction = "merge";
      renderWorktreeReviewDrawer();
      return;
    }

    if (action === "review-request-discard") {
      state.reviewDrawer.confirmAction = "discard";
      renderWorktreeReviewDrawer();
      return;
    }

    if (action === "review-cancel-confirm") {
      state.reviewDrawer.confirmAction = null;
      renderWorktreeReviewDrawer();
      return;
    }

    if (action === "review-confirm-merge") {
      const workers = getReviewDrawerWorkers(state.activeSwarm);
      const selectedDone = workers
        .filter((w) => state.reviewDrawer.selectedWorkers.has(w.name) && w.status === "done")
        .map((w) => w.name);
      if (selectedDone.length > 0) {
        void handleMergeWorktrees(selectedDone);
      }
      return;
    }

    if (action === "review-confirm-discard") {
      const workers = getReviewDrawerWorkers(state.activeSwarm);
      const selected = workers
        .filter((w) => state.reviewDrawer.selectedWorkers.has(w.name))
        .map((w) => w.name);
      if (selected.length > 0) {
        void handleDiscardWorktrees(selected);
      }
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

    if (action === "toggle-verify-log") {
      const name = btn.getAttribute("data-worker");
      if (!name) return;
      if (state.expandedVerifyLogs.has(name)) state.expandedVerifyLogs.delete(name);
      else state.expandedVerifyLogs.add(name);
      renderDagLanes();
      return;
    }

    if (action === "copy-verify-log") {
      const name = btn.getAttribute("data-worker");
      if (!name || !state.activeSwarm || !Array.isArray(state.activeSwarm.workers)) return;
      const targetWorker = state.activeSwarm.workers.find((item) => item && item.name === name);
      const verifyInfo = targetWorker ? getVerifyBadgeInfo(targetWorker.verifyResult) : null;
      if (!verifyInfo) return;
      const payloadText = formatVerifyClipboardText(name, verifyInfo);
      copyTextToClipboard(payloadText).then((copied) => {
        if (copied) {
          showToast("已复制 @" + name + " 的校验日志。", "success");
        } else {
          showToast("复制失败，请手动选中日志内容复制。", "warning");
        }
      });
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
      closeLauncherDrawer({ restoreFocus: true });
      return;
    }

    const formRoot = btn.closest(".launch-form");
    if (formRoot) {
      const scope = formRoot.getAttribute("data-launch-scope") || "idle";
      if (action === "add-worker") {
        syncDraftFromForm(formRoot);
        const nextWorker = {
          name: "worker-" + (state.draft.workers.length + 1),
          role: "author",
          model: "",
          dependsOn: "",
          verifyCommand: "",
          task: "",
          taskPlaceholder: "",
        };
        state.draft.workers.push(nextWorker);
        appendWorkerRowInPlace(formRoot, scope, nextWorker);
        return;
      }
      if (action === "remove-worker") {
        syncDraftFromForm(formRoot);
        const idx = Number(btn.getAttribute("data-idx"));
        if (state.draft.workers.length > 1 && idx >= 0 && idx < state.draft.workers.length) {
          state.draft.workers.splice(idx, 1);
          removeWorkerRowInPlace(formRoot, scope, idx);
        }
        return;
      }
      if (action === "preset-dag" || action === "preset-parallel" || action === "preset-single") {
        syncDraftFromForm(formRoot);
        const presetConfigs = {
          "preset-dag": {
            label: "开发 → 验收 DAG",
            workers: [
              {
                name: "author",
                role: "author",
                model: "",
                dependsOn: "",
                verifyCommand: "",
                task: "",
                taskPlaceholder: "例如：按需求完成代码修改，完成后在留言板向 @verifier 发送简明交接说明。",
              },
              {
                name: "verifier",
                role: "verifier",
                model: "",
                dependsOn: "author",
                verifyCommand: "",
                task: "",
                taskPlaceholder: "例如：审查 @author 的改动并验证正确性；如发现问题请向 @author 发送返工要求（fix_request），确认无误后调用 finish_task。",
              },
            ],
          },
          "preset-parallel": {
            label: "并行调研",
            workers: [
              {
                name: "analyst-a",
                role: "researcher",
                model: "",
                dependsOn: "",
                verifyCommand: "",
                task: "",
                taskPlaceholder: "例如：检查工作区内的架构设计、接口契约与边界条件，并将关键结论发布到留言板。",
              },
              {
                name: "analyst-b",
                role: "researcher",
                model: "",
                dependsOn: "",
                verifyCommand: "",
                task: "",
                taskPlaceholder: "例如：审计工作区内的错误处理、性能瓶颈与测试覆盖率，并与 @analyst-a 交叉核对。",
              },
            ],
          },
          "preset-single": {
            label: "单 Worker",
            workers: [
              {
                name: "worker",
                role: "author",
                model: "",
                dependsOn: "",
                verifyCommand: "",
                task: "",
                taskPlaceholder: "例如：描述该 Worker 负责的文件、改动目标与完成标准。",
              },
            ],
          },
        };
        const chosen = presetConfigs[action];
        if (hasNonEmptyUserTasks(state.draft)) {
          state.presetUndo = {
            presetLabel: chosen.label,
            snapshot: cloneDraft(state.draft),
          };
        } else if (state.presetUndo && state.presetUndo.snapshot) {
          state.presetUndo = {
            presetLabel: chosen.label,
            snapshot: state.presetUndo.snapshot,
          };
        } else {
          state.presetUndo = null;
        }
        state.draft.workers = chosen.workers;
        clearLaunchValidation(formRoot);
        patchLaunchForm(formRoot, scope, { syncWorkers: true, forceSyncValues: true });
        return;
      }
      if (action === "undo-preset") {
        if (state.presetUndo && state.presetUndo.snapshot) {
          state.draft = cloneDraft(state.presetUndo.snapshot);
          state.presetUndo = null;
          clearLaunchValidation(formRoot);
          patchLaunchForm(formRoot, scope, {
            syncTopFields: true,
            syncWorkers: true,
            forceSyncValues: true,
          });
        }
        return;
      }
      if (action === "dismiss-preset-undo") {
        state.presetUndo = null;
        patchLaunchForm(formRoot, scope, { busyOnly: true });
        return;
      }
      if (action === "set-shell-mode") {
        const nextMode = normalizeShellMode(
          btn.getAttribute("data-shell-mode"),
          false,
          state.draft.allowedCommands
        );
        state.draft.shellMode = nextMode;
        state.draft.allowShell = nextMode === "full";
        syncShellPolicyControls(formRoot);
        syncLaunchFormVerifyShellHints(formRoot, buildDraftShellPolicy(state.draft));
        return;
      }
      if (action === "allow-verify-prefix") {
        const rowEl = btn.closest(".worker-draft-row");
        const verifyInput = rowEl && rowEl.querySelector('[data-field="verifyCommand"]');
        const prefixToAdd = String(btn.getAttribute("data-prefix") || "").trim();
        const prefixesToAdd = parseCmdPrefixes(prefixToAdd);
        if (prefixesToAdd.length === 0) return;
        const allowedEl = formRoot.querySelector('[data-top-field="allowedCommands"]');
        const activeModeBtn = formRoot.querySelector('[data-action="set-shell-mode"].is-active');
        const currentMode = normalizeShellMode(
          activeModeBtn ? activeModeBtn.getAttribute("data-shell-mode") : state.draft.shellMode,
          state.draft.allowShell,
          allowedEl ? allowedEl.value : state.draft.allowedCommands
        );
        const existingAllowed =
          currentMode === "scoped"
            ? parseCmdPrefixes(allowedEl ? allowedEl.value : state.draft.allowedCommands)
            : [];
        const mergedAllowed = normalizeCmdList([...existingAllowed, ...prefixesToAdd]);
        state.draft.shellMode = "scoped";
        state.draft.allowShell = false;
        state.draft.allowedCommands = mergedAllowed.join(", ");
        if (allowedEl) allowedEl.value = state.draft.allowedCommands;
        syncShellPolicyControls(formRoot);
        syncLaunchFormVerifyShellHints(formRoot, buildDraftShellPolicy(state.draft));
        if (verifyInput && typeof verifyInput.focus === "function") {
          verifyInput.focus();
        } else if (allowedEl && typeof allowedEl.focus === "function") {
          allowedEl.focus();
        }
        return;
      }
      if (action === "enable-allow-shell") {
        const rowEl = btn.closest(".worker-draft-row");
        const verifyInput = rowEl && rowEl.querySelector('[data-field="verifyCommand"]');
        state.draft.shellMode = "full";
        state.draft.allowShell = true;
        syncShellPolicyControls(formRoot);
        syncLaunchFormVerifyShellHints(formRoot, buildDraftShellPolicy(state.draft));
        if (verifyInput && typeof verifyInput.focus === "function") {
          verifyInput.focus();
        }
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

async function connectToHost(opts) {
  const isRetry = Boolean(opts && opts.isRetry);
  if (isRetry) {
    state.busyAction = "reconnect";
    state.loading = true;
    renderAll();
  }
  try {
    await app.connect();
    state.connected = true;
    state.connectError = null;
    state.errorBanner = null;
    const ctx = app.getHostContext();
    applyHostContext(ctx);
    const caps = app.getHostCapabilities() || {};
    state.canMessage = Boolean(caps.message);
    state.canCallTools = caps.serverTools !== false;
    state.busyAction = null;
    renderAll();

    if (isRetry && state.canCallTools) {
      await refreshSwarmsList();
      state.loading = false;
      renderAll();
      return;
    }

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
    state.busyAction = null;
    const msg = err && err.message ? err.message : "独立预览模式";
    state.connectError = msg;
    state.errorBanner =
      "MCP App 宿主握手未完成（" +
      msg +
      "）。请在 Antigravity 中通过「Magpie 蜂群看板」打开。";
    renderAll();
    if (isRetry) {
      showToast("重新连接失败：" + msg, "danger");
    }
  }
}

async function main() {
  wireEvents();
  renderAll();
  await connectToHost({ isRetry: false });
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
<html lang="zh-CN" data-surface="full">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Magpie 蜂群看板</title>
<style>${safeCss}</style>
</head>
<body>
<div class="app-shell">
  <a class="skip-link" href="#main-content">跳转到主要内容</a>
  <header class="topbar">
    <div class="topbar-left">
      <h1 class="brand-mark">
        <svg viewBox="0 0 256 256" fill="none" aria-hidden="true">
          <rect x="16" y="16" width="224" height="224" rx="48" fill="#0F172A" stroke="#38BDF8" stroke-width="12"/>
          <path d="M68 170C88 140 112 108 156 84C174 75 190 78 202 90C186 94 176 102 168 116C186 114 198 122 204 134C178 138 154 150 128 178L68 170Z" fill="#F8FAFC"/>
          <path d="M96 158C116 138 138 120 168 114C158 134 140 152 114 172L96 158Z" fill="#38BDF8"/>
          <circle cx="72" cy="94" r="12" fill="#38BDF8"/>
          <circle cx="72" cy="134" r="12" fill="#818CF8"/>
        </svg>
        <span>Magpie 蜂群看板</span>
      </h1>
      <select id="swarm-select" class="swarm-select" aria-label="选择蜂群"></select>
      <div id="header-status" style="display:inline-flex;align-items:center;gap:6px;">
        <span id="header-status-live" role="status" aria-live="polite" aria-atomic="true"></span>
        <span id="elapsed-display" class="elapsed-badge hidden" title="已运行耗时"></span>
      </div>
    </div>
    <div class="topbar-right">
      <button id="btn-refresh" type="button" class="btn" title="刷新蜂群状态" aria-label="刷新">&#8635; 刷新</button>
      <button id="btn-retry-swarm" type="button" class="btn btn-primary hidden">&#8635; 重试失败 Worker</button>
      <button id="btn-stop" type="button" class="btn btn-danger hidden" aria-expanded="false">停止</button>
      <button id="btn-merge" type="button" class="btn btn-success hidden" aria-controls="worktree-review-drawer" aria-expanded="false">合并工作树</button>
      <button id="btn-discard-worktrees" type="button" class="btn btn-danger hidden" aria-controls="worktree-review-drawer" aria-expanded="false">丢弃工作树</button>
      <button id="btn-new-swarm" type="button" class="btn btn-primary" aria-controls="launcher-drawer" aria-expanded="false">+ 新建蜂群</button>
    </div>
  </header>

  <main id="main-content" class="main-content" tabindex="-1">
    <div id="alerts-wrap">
      <div id="telemetry-region"></div>
      <div id="alerts-assertive" role="alert" aria-live="assertive" aria-atomic="false"></div>
      <div id="alerts-polite" role="status" aria-live="polite" aria-atomic="false"></div>
    </div>
    <div id="stop-confirm-panel" class="confirm-panel hidden"></div>
    <div id="worktree-review-drawer" class="drawer-panel review-drawer hidden" role="dialog" aria-modal="true" aria-labelledby="worktree-review-title"></div>
    <div id="launcher-drawer" class="drawer-panel hidden" role="dialog" aria-modal="true" aria-labelledby="launcher-drawer-title"></div>

    <div id="idle-view" class="idle-wrap">
      <div class="idle-grid">
        <div style="display:flex;flex-direction:column;gap:14px;">
          <section class="panel-card" aria-labelledby="idle-gateway-heading">
            <div class="panel-card-head"><h2 id="idle-gateway-heading" class="panel-card-title">Magpie 网关状态</h2></div>
            <div id="idle-gateway-body" class="panel-card-body"></div>
          </section>
          <section class="panel-card" aria-labelledby="idle-recent-heading">
            <div class="panel-card-head"><h2 id="idle-recent-heading" class="panel-card-title">最近蜂群</h2></div>
            <div id="idle-recent-body" class="panel-card-body"></div>
          </section>
        </div>
        <section id="idle-launch-card" class="panel-card" aria-labelledby="idle-launch-heading">
          <div class="panel-card-head"><h2 id="idle-launch-heading" class="panel-card-title">快速启动蜂群</h2></div>
          <div id="idle-launch-body" class="panel-card-body"></div>
        </section>
      </div>
    </div>

    <div id="active-view" class="workspace hidden">
      <section class="pane pane-workflow" aria-labelledby="workflow-heading">
        <div class="pane-header">
          <h2 id="workflow-heading" class="pane-title">DAG 工作流泳道</h2>
          <span id="workflow-count" class="phase-meta"></span>
        </div>
        <div id="dag-lanes" class="pane-scroll"></div>
      </section>

      <section class="pane pane-board" aria-labelledby="board-heading">
        <div class="pane-header">
          <h2 id="board-heading" class="pane-title">共享留言板</h2>
          <span id="board-count" class="phase-meta"></span>
        </div>
        <div class="filter-bar">
          <select id="filter-worker" class="filter-select" aria-label="按成员筛选"></select>
          <div id="filter-kinds" class="filter-pills"></div>
          <label class="autoscroll-label">
            <input id="chk-autoscroll" type="checkbox" checked />
            自动滚动
          </label>
        </div>
        <div id="board-scroll" class="pane-scroll" tabindex="0" role="region" aria-labelledby="board-heading">
          <div id="board-feed" class="board-list" role="log" aria-live="polite" aria-relevant="additions text" aria-label="留言板消息流"></div>
        </div>
        <div id="composer-bar" class="composer">
          <form id="composer-form" class="composer-row">
            <select id="composer-target" class="composer-select" aria-label="发送对象"></select>
            <select id="composer-kind" class="composer-select" aria-label="消息类型">
              <option value="message">消息</option>
              <option value="fix_request">返工要求</option>
            </select>
            <label for="composer-input" class="sr-only">输入留言板消息</label>
            <input id="composer-input" class="composer-input" type="text" placeholder="输入消息并 @唤醒 Worker..." autocomplete="off" />
            <button id="btn-composer-send" type="submit" class="btn btn-primary">发送</button>
            <button id="btn-clone-swarm" type="button" class="btn btn-primary hidden" data-action="clone-swarm" title="将当前蜂群配置克隆为新草稿">克隆为新蜂群</button>
            <button id="btn-send-summary" type="button" class="btn hidden" title="将当前蜂群 Markdown 摘要发送至对话">发送摘要到对话</button>
          </form>
        </div>
      </section>
    </div>

    <div id="toast" class="toast hidden" role="status" aria-live="polite"></div>
  </main>
</div>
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

function parsePinnedPackage(spec) {
  const at = spec.lastIndexOf("@");
  if (at <= 0 || at === spec.length - 1) {
    throw new Error(`Expected pinned package spec "name@version", got: ${spec}`);
  }
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

function hasInstalledDeps(dir) {
  for (const spec of REQUIRED_PACKAGES) {
    const { name, version } = parsePinnedPackage(spec);
    const pkgJsonPath = path.join(dir, "node_modules", ...name.split("/"), "package.json");
    if (!fs.existsSync(pkgJsonPath)) return false;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      if (pkg.version !== version) return false;
    } catch {
      return false;
    }
  }
  return fs.existsSync(path.join(dir, "node_modules", "esbuild", "lib", "main.js"));
}

async function ensureDependencies(clean) {
  ensureBuildDirOutsideRepo();
  if (!clean && hasInstalledDeps(BUILD_DIR)) {
    console.log(`[build-ui] Reusing cached build deps in ${BUILD_DIR}`);
    return;
  }

  if (fs.existsSync(BUILD_DIR)) {
    await fsp.rm(BUILD_DIR, { recursive: true, force: true });
  }
  await fsp.mkdir(BUILD_DIR, { recursive: true });

  const pkgPath = path.join(BUILD_DIR, "package.json");
  await fsp.writeFile(
    pkgPath,
    JSON.stringify({ name: "magpie-swarm-ui-builder", private: true, type: "module" }, null, 2),
    "utf8",
  );

  console.log(`[build-ui] Installing ${REQUIRED_PACKAGES.join(", ")} in ${BUILD_DIR}...`);
  const isWin = process.platform === "win32";
  // On Windows, invoke via cmd.exe -> npm.cmd to bypass PowerShell npm.ps1 execution policy & Node EINVAL on .cmd
  const result = isWin
    ? spawnSync(
        "cmd.exe",
        ["/d", "/s", "/c", `npm.cmd install --no-audit --no-fund --save-exact ${REQUIRED_PACKAGES.join(" ")}`],
        { cwd: BUILD_DIR, stdio: "inherit" },
      )
    : spawnSync("npm", ["install", "--no-audit", "--no-fund", "--save-exact", ...REQUIRED_PACKAGES], {
        cwd: BUILD_DIR,
        stdio: "inherit",
      });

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
    '<html lang="zh-CN"',
    "<title>Magpie 蜂群看板</title>",
    "DAG 工作流泳道",
    "共享留言板",
    "启动蜂群",
    "合并工作树",
    "发送摘要到对话",
    "运行中",
    "校验通过",
    "校验失败",
    "任务指派",
    "返工要求",
    "已改文件",
    "独立 Git Worktree 隔离",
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
  const check = process.argv.includes("--check");
  await ensureDependencies(clean);

  const entryPath = path.join(BUILD_DIR, "swarm-ui-entry.mjs");
  await fsp.writeFile(entryPath, CLIENT_JS, "utf8");

  const esbuildUrl = pathToFileURL(path.join(BUILD_DIR, "node_modules", "esbuild", "lib", "main.js")).href;
  const esbuild = await import(esbuildUrl);

  const buildRes = await esbuild.build({
    entryPoints: [entryPath],
    alias: {
      "@magpie/shell-policy": path.join(REPO_ROOT, "scripts", "shell-policy.mjs"),
    },
    bundle: true,
    minify: true,
    charset: "utf8",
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

  const kib = (bytes / 1024).toFixed(1);
  const pct = ((bytes / MAX_HTML_BYTES) * 100).toFixed(1);

  if (check) {
    if (!fs.existsSync(OUTPUT_HTML)) {
      console.error(
        `[build-ui] Drift detected: ${OUTPUT_HTML} does not exist. Run \`node scripts/build-ui.mjs\` to generate it.`,
      );
      process.exit(1);
    }
    const committed = await fsp.readFile(OUTPUT_HTML);
    const built = Buffer.from(html, "utf8");
    if (!built.equals(committed)) {
      console.error(
        `[build-ui] Drift detected: ${OUTPUT_HTML} does not match deterministic build output (committed: ${committed.length} bytes, built: ${built.length} bytes). Run \`node scripts/build-ui.mjs\` to update.`,
      );
      process.exit(1);
    }
    console.log(`[build-ui] OK: ${OUTPUT_HTML} is up to date (${bytes} bytes, ${kib} KiB, ${pct}% of 1 MiB limit).`);
    console.log("[build-ui] Checks passed: 0 external URLs, 0 repo node_modules/package.json.");
    return;
  }

  await fsp.mkdir(path.dirname(OUTPUT_HTML), { recursive: true });
  await fsp.writeFile(OUTPUT_HTML, html, "utf8");

  console.log(`[build-ui] Built ${OUTPUT_HTML}`);
  console.log(`[build-ui] Size: ${bytes} bytes (${kib} KiB, ${pct}% of 1 MiB limit)`);
  console.log("[build-ui] Checks passed: 0 external URLs, 0 repo node_modules/package.json.");
}

main().catch((err) => {
  console.error("[build-ui] ERROR:", err?.stack ? err.stack : err);
  process.exit(1);
});
